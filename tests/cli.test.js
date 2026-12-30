import { readState, tempRepo, writeState } from "./helpers.js";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { credentials, linkedinVersion, loadConfig } from "../src/config.js";
import { createRecordingFetch } from "../src/dryrun.js";
import { expiryWarning } from "../src/cli/doctor.js";
import { openIntents, resolveStatus } from "../src/state.js";
import { imageType } from "../src/cli/bluesky.js";

const BIN = fileURLToPath(new URL("../bin/postkasten.js", import.meta.url));
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));

describe("credentials", () => {
  it("treats empty and blank values as unset", () => {
    const c = credentials({ LINKEDIN_ACCESS_TOKEN: "", LINKEDIN_VERSION: "", BLUESKY_HANDLE: "  ", NTFY_SERVER: "", NTFY_TOPIC: "t" });
    expect(c.linkedin.token).toBeUndefined();
    expect(c.linkedin.version).toBeUndefined();
    expect(c.bluesky.handle).toBeUndefined();
    expect(c.ntfyServer).toBe("https://ntfy.sh");
    expect(c.ntfyTopic).toBe("t");
  });

  it("rejects a malformed LINKEDIN_VERSION only where it is used", () => {
    const config = { linkedinVersion: "202601" };
    expect(linkedinVersion(credentials({ LINKEDIN_VERSION: "202609" }), config)).toBe("202609");
    expect(linkedinVersion(credentials({}), config)).toBe("202601");
    const bad = credentials({ LINKEDIN_VERSION: "2026-09" });
    expect(bad.linkedin.version).toBe("2026-09");
    expect(() => linkedinVersion(bad, config)).toThrow(/LINKEDIN_VERSION must be YYYYMM/);
  });
});

describe("dry-run recorder", () => {
  it("redacts secrets in headers, JSON and form bodies", async () => {
    const { fetch, requests } = createRecordingFetch();
    await fetch("https://bsky.social/xrpc/com.atproto.server.createSession", {
      method: "POST",
      headers: { Authorization: "Bearer real" },
      body: JSON.stringify({ identifier: "h.example", password: "secret-pass" }),
    });
    await fetch("https://www.linkedin.com/oauth/v2/introspectToken", {
      method: "POST",
      body: new URLSearchParams({ client_id: "id", client_secret: "cs", token: "tok" }),
    });
    const printed = JSON.stringify(requests);
    for (const s of ["real", "secret-pass", "\"cs\"", "tok\""]) expect(printed).not.toContain(s);
    expect(requests[0].body).toEqual({ identifier: "h.example", password: "***" });
    expect(requests[1].body).toEqual({ client_id: "id", client_secret: "***", token: "***" });
  });
});

describe("doctor expiryWarning", () => {
  it("warns once at 14, 7, 3 and 1 days, urgent from 3", () => {
    const fired = [];
    for (let d = 20; d >= 1; d--) if (expiryWarning(d - 0.5)) fired.push(d);
    expect(fired).toEqual([14, 7, 3, 1]);
    expect(expiryWarning(13.5)).toEqual({ days: 14, priority: "high" });
    expect(expiryWarning(6.2)).toEqual({ days: 7, priority: "high" });
    expect(expiryWarning(2.5)).toEqual({ days: 3, priority: "urgent" });
    expect(expiryWarning(0.3)).toEqual({ days: 1, priority: "urgent" });
    expect(expiryWarning(-0.1)).toEqual({ days: 0, priority: "urgent" });
    expect(expiryWarning(5)).toBeNull();
  });
});

describe("bluesky avatar type", () => {
  it("detects png and jpeg case-insensitively and rejects others", () => {
    expect(imageType("Avatar.PNG")).toBe("image/png");
    expect(imageType("a.jpeg")).toBe("image/jpeg");
    expect(imageType("a.JPG")).toBe("image/jpeg");
    expect(() => imageType("a.webp")).toThrow(/png, .jpg or .jpeg/);
  });
});

describe("bin", () => {
  it("reports unknown options as a one-line error", async () => {
    const err = await promisify(execFile)(process.execPath, [BIN, "publish", "--dryrun"]).catch((e) => e);
    expect(err.code).toBe(1);
    expect(err.stderr).toMatch(/^Unknown option '--dryrun'/);
    expect(err.stderr).toContain("postkasten --help");
    expect(err.stderr).not.toMatch(/\n\s+at /);
  });
});

describe("examples", () => {
  it("pin the current version", async () => {
    const { version } = JSON.parse(await readFile(root("package.json"), "utf8"));
    const example = JSON.parse(await readFile(root("examples/content-repo/package.json"), "utf8"));
    expect(example.dependencies.postkasten).toBe(`github:derblub/postkasten#v${version}`);
    expect(await readFile(root("README.md"), "utf8")).toContain(`npm install github:derblub/postkasten#v${version}`);
  });

  it("do not use npm ci without a lockfile", async () => {
    for (const f of ["examples/content-repo/.gitlab-ci.yml", "examples/github-actions/publish.yml"]) {
      expect(await readFile(root(f), "utf8")).not.toMatch(/npm ci\b/);
    }
  });
});

it.each(["doctor", "publish"])("%s checks the whole queue and optional notification requirement", async command => {
  const cwd = await tempRepo();
  const args = command === "doctor" ? [BIN, command] : [BIN, command, "--dry-run", "--now", "2020-01-01"];
  const run = () => promisify(execFile)(process.execPath, args, { cwd, env: {} });
  const config = join(cwd, "postkasten.config.json");
  await writeFile(config, '{"channels":[],"notificationsRequired":true}');
  await expect(run()).rejects.toMatchObject({ code: 1 });
  await writeFile(config, '{"channels":[]}');
  await run();
  await writeFile(join(cwd, "posts/broken.md"), "missing front matter");
  await expect(run()).rejects.toMatchObject({ code: 1 });
});

it("packs the CLI, its command modules and the library entry point offline", async () => {
  const { stdout } = await promisify(execFile)("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], {
    cwd: root("."),
  });
  const [pkg] = JSON.parse(stdout);
  expect(pkg.files.map(f => f.path)).toEqual(expect.arrayContaining([
    "bin/postkasten.js", "src/index.js", "src/cli/doctor.js", "src/cli/publish.js", "src/accounts.js", "docs/ci.md",
  ]));
});

it.each(["--drop", "--published"])("resolves two legacy intents one at a time with %s", async action => {
  const cwd = await tempRepo();
  const file = "posts/2026-09-29-example.md";
  const channel = "linkedin";
  const at = "2026-09-29T08:30:00+02:00";
  const later = "2026-09-29T09:30:00+02:00";
  const intent = { file, channel, at, status: "intent" };
  await writeState(cwd, [intent, { ...intent, at: later }]);
  const resolve = (...args) => promisify(execFile)(process.execPath, [BIN, "resolve", file, channel, ...args], { cwd, env: {} });
  await resolve(...(action === "--drop" ? [action] : [action, "example"]));
  const partial = await readState(cwd);
  expect(partial.at(-1).at).toBe(later);
  expect(openIntents(partial)).toEqual([intent]);
  expect(resolveStatus(partial, file, channel, at).status).toBe("blocked");
  // A legacy reader retries after any failed/resolved line past the last intent.
  expect(partial.at(-1).status).toBe(action === "--drop" ? "resolved_partial" : "published");
  await resolve("--drop");
  const final = await readState(cwd);
  expect(openIntents(final)).toEqual([]);
  expect(resolveStatus(final, file, channel, at).status).toBe(action === "--drop" ? "pending" : "published");
});

it.each(["202600", "202613"])("rejects an impossible LinkedIn version month %s", async version => {
  const cwd = await tempRepo();
  await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({ linkedinVersion: version }));
  await expect(loadConfig(cwd)).rejects.toThrow(/YYYYMM/);
  expect(() => linkedinVersion(credentials({ LINKEDIN_VERSION: version }), {})).toThrow(/YYYYMM/);
});

it("previews only outstanding channels and reports an unresolved attempt", async () => {
  const cwd = await tempRepo();
  const file = "posts/2026-09-29-example.md";
  const at = "2026-09-29T08:30:00+02:00";
  const done = { file, channel: "linkedin", at, status: "published" };
  const open = { file, channel: "bluesky", at, status: "intent", attemptId: "first" };
  const preview = () => promisify(execFile)(process.execPath, [BIN, "publish", "--dry-run", "--now", at], { cwd, env: {} });
  await writeState(cwd, [done]);
  const { stdout } = await preview();
  expect(JSON.parse(stdout).summary.published.map(item => item.channel)).toEqual(["bluesky"]);
  await writeState(cwd, [done, open]);
  const blocked = await preview().catch(error => error);
  expect(blocked.code).toBe(1);
  expect(JSON.parse(blocked.stdout)).toMatchObject({
    summary: { published: [], blocked: [{ file, channel: "bluesky" }] }, requests: [],
  });
  expect(await readState(cwd)).toEqual([done, open]);
});

it("resolves a decomposed filename from a Windows path using the original log key", async () => {
  const cwd = await tempRepo();
  const file = "posts/café.md".normalize("NFD");
  await writeState(cwd, [{ file, channel: "linkedin", status: "intent", attemptId: "one" }]);
  await promisify(execFile)(process.execPath, [BIN, "resolve", ".\\posts\\café.md", "linkedin", "--drop"], { cwd, env: {} });
  const state = await readState(cwd);
  expect(state.at(-1).file).toBe(file);
  expect(openIntents(state)).toEqual([]);
});

it("rejects unsupported safety flags before resolving an intent", async () => {
  const cwd = await tempRepo();
  const intent = { file: "posts/a.md", channel: "linkedin", status: "intent" };
  await writeState(cwd, [intent]);
  for (const flag of ["--dry-run", "--offline"]) {
    const args = [BIN, "resolve", intent.file, intent.channel, "--drop", flag];
    await expect(promisify(execFile)(process.execPath, args, { cwd, env: {} })).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining(flag),
    });
    expect(await readState(cwd)).toEqual([intent]);
  }
});

it("rejects unexpected arguments in a publish preview", async () => {
  const cwd = await tempRepo();
  const args = [BIN, "publish", "--dry-run", "posts/one.md"];
  await expect(promisify(execFile)(process.execPath, args, { cwd, env: {} })).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("unexpected publish arguments"),
  });
});
