import fs from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempRepo } from "./helpers.js";
import { appendState, withCheckoutLock, openIntents, orphanedEntries, parseState, resolveStatus } from "../src/state.js";

const F = "posts/a.md";
const AT = "2026-09-29T08:30:00+02:00";
const line = (status, extra = {}, ts = "2026-09-29T06:31:00Z") => ({ file: F, channel: "linkedin", status, at: AT, ts, ...extra });

describe("resolveStatus", () => {
  it("is pending without history", () => {
    expect(resolveStatus([], F, "linkedin", AT)).toEqual({ status: "pending", failures: 0 });
  });
  it("published wins regardless of at", () => {
    expect(resolveStatus([line("published")], F, "linkedin", "2030-01-01T00:00:00Z").status).toBe("published");
  });
  it("an intent without a result blocks", () => {
    expect(resolveStatus([line("intent")], F, "linkedin", AT).status).toBe("blocked");
  });
  it("an intent followed by failed is no longer open", () => {
    const s = resolveStatus([line("intent"), line("failed", {}, "2026-09-29T06:32:00Z")], F, "linkedin", AT);
    expect(s).toEqual({ status: "pending", failures: 1 });
  });
  it("closes an intent by file order, not by ts (clocks differ between CI and a laptop)", () => {
    const skewed = [line("intent", {}, "2026-09-29T10:00:05Z"), line("resolved", {}, "2026-09-29T10:00:01Z")];
    expect(resolveStatus(skewed, F, "linkedin", AT).status).toBe("pending");
    expect(openIntents(skewed)).toEqual([]);
    const reopened = [line("resolved", {}, "2026-09-29T10:05:00Z"), line("intent", {}, "2026-09-29T10:02:00Z")];
    expect(resolveStatus(reopened, F, "linkedin", AT).status).toBe("blocked");
  });
  it("gives up after three failures for the same at, re-arms when re-dated", () => {
    const entries = [1, 2, 3].map((i) => line("failed", {}, `2026-09-29T06:3${i}:00Z`));
    expect(resolveStatus(entries, F, "linkedin", AT).status).toBe("given_up");
    expect(resolveStatus(entries, F, "linkedin", "2026-10-06T08:30:00+02:00").status).toBe("pending");
  });
  it("skipped is bound to at", () => {
    expect(resolveStatus([line("skipped")], F, "linkedin", AT).status).toBe("skipped");
    expect(resolveStatus([line("skipped")], F, "linkedin", "2026-10-06T08:30:00+02:00").status).toBe("pending");
  });
  it("channels are independent", () => {
    expect(resolveStatus([line("published")], F, "bluesky", AT).status).toBe("pending");
  });
});

describe("helpers", () => {
  it("parses jsonl and reports bad lines", () => {
    expect(parseState('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(() => parseState("{nope")).toThrow(/line 1/);
  });
  it("finds orphans and open intents", () => {
    expect(orphanedEntries([line("published")], [])).toHaveLength(1);
    expect(openIntents([line("intent"), line("intent", { channel: "bluesky" }), line("published", {}, "2026-09-29T06:32:00Z")])).toEqual([
      line("intent", { channel: "bluesky" }),
    ]);
  });
});

it.each(["failed", "published", "resolved", "processing"])("keeps a newer intent open after a stale %s", status => {
  const open = line("intent", { attemptId: "second" });
  const entries = [line("intent", { attemptId: "first" }), line("failed", { attemptId: "first" }),
    open, line(status, { attemptId: "first" }), line("failed")];
  expect(openIntents(entries)).toEqual([open]);
  expect(resolveStatus(entries, F, "linkedin", AT)).toMatchObject({ status: "blocked", entry: open });
});

it("ignores an exact replay of a legacy failure after a newer intent", () => {
  const entries = [line("intent"), line("failed"), line("intent"), line("failed")];
  expect(resolveStatus(entries, F, "linkedin", AT).status).toBe("blocked");
});

it("keeps ambiguous legacy histories blocked", () => {
  for (const entries of [
    [line("intent"), line("intent"), line("failed")],
    [line("intent"), line("failed", { at: "2030-01-01T00:00:00Z" })],
  ]) expect(resolveStatus(entries, F, "linkedin", AT).status).toBe("blocked");
});

it("still counts every legacy failed line against the scheduled attempt limit", () => {
  const failed = line("failed");
  const entries = [line("intent"), failed, failed, line("intent"), line("failed", {}, "2026-09-29T06:35:00Z")];
  expect(resolveStatus(entries, F, "linkedin", AT)).toEqual({ status: "given_up", failures: 3 });
});

it("excludes overlapping writers in one checkout and releases on failure", async () => {
  const cwd = await tempRepo();
  let writers = 0;
  await expect(withCheckoutLock(cwd, async () => {
    await expect(withCheckoutLock(cwd, () => ++writers)).rejects.toMatchObject({ code: "EEXIST" });
    throw new Error("interrupted");
  })).rejects.toThrow("interrupted");
  expect(await withCheckoutLock(cwd, () => ++writers)).toBe(1);
});

it("separates a final unterminated line and preserves the log if replacement fails", async () => {
  const path = join(await tempRepo(), "state/published.jsonl");
  await fs.writeFile(path, JSON.stringify(line("failed")));
  await appendState(path, line("intent"));
  const before = await fs.readFile(path, "utf8");
  expect(parseState(before)).toEqual([line("failed"), line("intent")]);
  const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("disk full"));
  try {
    await expect(appendState(path, line("published"))).rejects.toThrow("disk full");
    expect(await fs.readFile(path, "utf8")).toBe(before);
  } finally {
    rename.mockRestore();
  }
});

it("keeps published posts and open attempts across Unicode filesystem forms", () => {
  const file = "posts/café.md";
  const other = file.normalize("NFD");
  for (const status of ["published", "intent"]) {
    const history = [line(status, { file })];
    expect(resolveStatus(history, other, "linkedin", AT).status).toBe(status === "intent" ? "blocked" : "published");
    expect(orphanedEntries(history, [other])).toEqual([]);
    expect(resolveStatus(history, "posts/cafe.md", "linkedin", AT).status).toBe("pending");
  }
});
