import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { credentials, loadConfig, parsePost, publish, validate, createNullGit, createRecordingFetch } from "../src/index.js";
import { analyzeX, checkAccounts, reservation } from "../src/x/policy.js";
import { createX, authorization } from "../src/x/client.js";
import { run as doctor } from "../src/cli/doctor.js";
import { git, readState, tempRepo, writeState } from "./helpers.js";

const at = "2026-09-29T08:30:00+02:00";
const file = "posts/2026-09-29-example.md";
const abc = { userId: "123", daily: 2, links: 1 };
const accounts = { abc, other: { ...abc, userId: "456" } };
const keys = { key: "key", secret: "secret", token: "token", tokenSecret: "private" };
const input = (account = "abc", meta = "text: true", text = "Hello") =>
  ["---", "at: " + at, "x:", "  account: " + account, "  " + meta, "---", "## x", text].join("\n");
let cwd, config;
afterEach(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
  cwd = undefined;
});

async function setup(source = input()) {
  cwd = await tempRepo();
  await writeFile(join(cwd, file), source);
  await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({ channels: ["x"], xAccounts: accounts }));
  config = await loadConfig(cwd);
}

const run = (fetch, options = {}) => publish({
  cwd, config, nowMs: Date.parse(at), git: createNullGit(), fetch,
  creds: { x: name => ({ ...keys, key: name }) }, notify: async () => {}, ...options,
});

it("requires an explicit configured account and independent limits", async () => {
  expect(() => parsePost(input("A"), file)).toThrow(/alias/);
  expect(() => parsePost(input().replace("  account: abc\n", ""), file)).toThrow(/alias/);
  expect(() => parsePost(input("abc", "video:\n    file: a.mp4\n    alt: " + "x".repeat(1001)), file)).toThrow(/1000/);
  expect(() => checkAccounts({ abc, other: abc })).toThrow(/unique/);
  expect(() => checkAccounts({ abc: { ...abc, links: 3 } })).toThrow(/limits/);
  expect(() => checkAccounts({ abc: { ...abc, token: "forbidden" } })).toThrow();
  expect(credentials({ X_ABC_API_KEY: "first", X_OTHER_API_KEY: "second" }).x("other").key).toBe("second");
  await setup(input("missing"));
  expect((await validate({ cwd, config })).ok).toBe(false);
});

it("counts normalized Unicode, emoji and fixed length links, even bare domains", async () => {
  expect(analyzeX({ text: "e\u0301🎉👩‍💻中" }).length).toBe(7);
  expect(analyzeX({ text: "https://example.org/a(b)" }).length).toBe(23);
  expect(analyzeX({ text: "(https://example.org/a)🎉" }).length).toBe(27);
  expect(analyzeX({ text: "abc example.org." })).toMatchObject({ length: 28, linked: true });
  const link = "https://example.org/" + "a".repeat(300);
  expect(analyzeX({ text: "See " + link + ".", link }).length).toBe(28);
  await setup(input("abc", "link: " + link, "a".repeat(257)));
  const report = await validate({ cwd, config, fetch: vi.fn() });
  expect(report.problems.map(p => p.message).join(" ")).toMatch(/281.*13 times/);
});

it("reserves dispatched attempts against the local day even if unresolved", () => {
  const ms = Date.parse("2026-01-01T22:59Z");
  const cfg = { timezone: "Europe/Vienna", xAccounts: accounts };
  const cp = { account: "abc", text: "example.org" };
  const log = [{ ...reservation(cp, cfg, [], ms), channel: "x", status: "intent" }];
  expect(reservation(cp, cfg, log, ms)).toBeNull();
  expect(reservation({ ...cp, text: "hi" }, cfg, log, ms)).toBeTruthy();
  expect(reservation({ ...cp, account: "other" }, cfg, log, ms)).toBeTruthy();
  expect(reservation(cp, cfg, log, ms + 60000)).toBeTruthy();
});

it("signs query parameters independently of order and never sends secrets verbatim", () => {
  const auth = query => authorization("GET", new URL("https://api.x.com/2/media/upload?" + query), keys, "nonce", 123);
  expect(auth("b=1&a=2")).toContain('oauth_signature="BcPSQcmjkrEt8aPNTyKOR5BFWBQ%3D"');
  expect(auth("b=1&a=2")).toBe(auth("a=2&b=1"));
  expect(auth("b=1")).not.toBe(auth("b=2"));
  expect(auth("b=1")).not.toMatch(/secret|private/);
});

it("uses a loopback API for chunked upload, polling and metadata", async () => {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push([req.url, raw && JSON.parse(raw), req.headers.authorization?.startsWith("OAuth ")]);
    const state = req.url.endsWith("finalize") ? "pending" : "succeeded";
    res.end(JSON.stringify({ data: { id: "42", processing_info: { state, check_after_secs: 1 } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const client = createX({ keys, fetch: (url, init) => fetch(url.replace("https://api.x.com", "http://127.0.0.1:" + server.address().port), init) });
    expect(await client.upload({ contentType: "video/mp4", alt: "A test" }, Buffer.alloc(4000001))).toBe("42");
    expect(seen.map(s => s[0])).toEqual(["/2/media/upload/initialize", "/2/media/upload/42/append",
      "/2/media/upload/42/append", "/2/media/upload/42/finalize", "/2/media/upload?media_id=42", "/2/media/metadata"]);
    expect(seen[2][1]).toEqual({ segment_index: 1, media: "AA==" });
    expect(seen[5][1]).toEqual({ id: "42", metadata: { alt_text: { text: "A test" } } });
    expect(seen.every(s => s[2])).toBe(true);
  } finally {
    server.close();
    await once(server, "close");
  }
});

it("checks each identity once, persists intent first and blocks over-budget posts", async () => {
  await setup();
  for (const [name, account] of [["b", "abc"], ["c", "abc"], ["d", "other"]]) {
    await writeFile(join(cwd, "posts/" + name + ".md"), input(account, "text: true", name));
  }
  let checks = 0;
  const api = async (url, init) => {
    const other = init.headers.authorization.includes('oauth_consumer_key="other"');
    if (url.endsWith("/me")) {
      checks++;
      return Response.json({ data: { id: other ? "456" : "123" } });
    }
    const last = (await readState(cwd)).at(-1);
    expect(last).toMatchObject({ status: "intent", account: other ? "other" : "abc" });
    return Response.json({ data: { id: "99" } });
  };
  const result = await run(api);
  expect(result.published).toHaveLength(3);
  expect(checks).toBe(2);
  expect(result.blocked).toHaveLength(1);
  expect((await run(api)).published).toHaveLength(0);
  expect(checks).toBe(2);
});

it.each([429, 500, 408, 201])("leaves an ambiguous %i result open without another request", async status => {
  await setup();
  const api = vi.fn(async url => url.endsWith("/me") ? Response.json({ data: { id: "123" } }) : Response.json({}, { status }));
  expect((await run(api)).failed[0].note).toMatch(/unknown/);
  expect((await run(api)).blocked).toHaveLength(1);
  expect(api).toHaveBeenCalledTimes(2);
});

it("fails closed on a different identity or a revoked token and redacts errors", async () => {
  await setup();
  for (const status of [200, 401]) {
    const api = vi.fn(async () => Response.json({ data: { id: "456" }, detail: "private" }, { status }));
    expect((await run(api)).failed).toHaveLength(1);
    expect(api).toHaveBeenCalledOnce();
  }
  expect(JSON.stringify(await readState(cwd))).not.toContain("private");
});

it("rechecks the remaining link allowance on a concurrent git push", async () => {
  await setup(input("abc", "link: https://example.org"));
  const api = vi.fn(async () => Response.json({ data: { id: "123" } }));
  const git = { ...createNullGit(), commitAndPush: async (_, __, reapply) => {
    const [intent] = await readState(cwd);
    await writeState(cwd, [{ ...intent, file: "other.md" }]);
    await reapply();
  } };
  await expect(run(api, { git })).rejects.toThrow(/limit reached/);
  expect(api).toHaveBeenCalledOnce();
});

it.each(["image", "video"])("previews a committed %s with alt text, without credentials or network", async kind => {
  const video = kind === "video";
  const name = video ? "v.mp4" : "i.png";
  const meta = video ? "video:\n    file: media/v.mp4\n    alt: Demo" : "images:\n    - file: media/i.png\n      alt: Demo";
  await setup(input("abc", meta, "See example.org"));
  git(cwd, "init", "-q");
  await mkdir(join(cwd, "posts/media"));
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=128x128:duration=1", "-threads", "1",
    ...(video ? ["-c:v", "libx264"] : ["-frames:v", "1"]), "posts/media/" + name], { cwd });
  git(cwd, "add", "posts");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Media");
  const recorder = createRecordingFetch();
  expect((await run(recorder.fetch, { dryRun: true, creds: {} })).published).toHaveLength(1);
  expect(recorder.requests[0].body.media_category).toBe(video ? "tweet_video" : "tweet_image");
  expect(recorder.requests.at(-2).body.metadata.alt_text.text).toBe("Demo");
  expect(recorder.requests.at(-1).body.media.media_ids).toEqual(["1"]);
  expect(JSON.stringify(recorder.requests)).not.toContain("oauth_signature");
  expect(await readState(cwd)).toEqual([]);
});

it("previews mixed channel links offline without touching state", async () => {
  await setup(input("abc", "link: https://offline.invalid").replace("---\n## x", "linkedin:\n  link: https://offline.invalid\n---\n## x") + "\n## linkedin\nHere");
  await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({ channels: ["x", "linkedin"], xAccounts: accounts }));
  const bin = fileURLToPath(new URL("../bin/postkasten.js", import.meta.url));
  const result = JSON.parse(execFileSync(process.execPath, [bin, "publish", "--dry-run", "--now", at], { cwd, env: {}, stdio: "pipe" }));
  expect(result.summary.published).toHaveLength(2);
  expect(result.requests.at(-1).body).toEqual({ text: "Hello\nhttps://offline.invalid" });
  expect(await readState(cwd)).toEqual([]);
});

it("doctor verifies each enabled identity and explains expiry without publishing", async () => {
  await setup();
  const api = vi.fn(async (url, init) => {
    expect(url).toBe("https://api.x.com/2/users/me");
    expect(init.method).toBe("GET");
    return Response.json({ data: { id: init.headers.authorization.includes('oauth_consumer_key="abc"') ? "123" : "456" } });
  });
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await doctor({}, async () => ({ cwd, config, creds: { x: name => ({ ...keys, key: name }) } }), api);
    expect(api).toHaveBeenCalledTimes(2);
    expect(output.mock.calls.flat().join(" ")).toContain("no scheduled expiry");
  } finally {
    output.mockRestore();
  }
});

it("honors a disabled channel after syncing origin", async () => {
  await setup();
  const api = vi.fn();
  const git = { ...createNullGit(), preflight: () => writeFile(join(cwd, "postkasten.config.json"), '{"channels":[]}') };
  await expect(run(api, { git })).rejects.toThrow(/policy changed/);
  expect(api).not.toHaveBeenCalled();
});

it("stops a failed processing job before metadata or post creation", async () => {
  const api = vi.fn(async () => Response.json({ data: { id: "1", processing_info: { state: "failed" } } }));
  await expect(createX({ keys, fetch: api }).upload({ contentType: "video/mp4", alt: "Demo" }, Buffer.alloc(20))).rejects.toThrow(/processing failed/);
  expect(api).toHaveBeenCalledTimes(3);
});
