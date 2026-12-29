import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { credentials, loadConfig, parsePost, publish, validate, createNullGit, createRecordingFetch } from "../src/index.js";
import { analyzeX, checkAccounts, reservation } from "../src/x/policy.js";
import { seal, stateKey } from "../src/x/store.js";
import { createX, XWait } from "../src/x/client.js";
import { run as doctor } from "../src/cli/doctor.js";
import { git, readState, tempRepo, writeState } from "./helpers.js";

const at = "2026-09-29T08:30:00+02:00";
const file = "posts/2026-09-29-example.md";
const abc = { userId: "123", daily: 2, links: 1 };
const accounts = { abc, other: { ...abc, userId: "456" } };
const app = { clientId: "client", clientSecret: "private", stateKey: Buffer.alloc(32, 1).toString("base64") };
const store = (_, __, id) => ({
  read: async () => seal(id, stateKey(app.stateKey), { access: id, refresh: "refresh", expires: Date.now() + 7200000 }),
});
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
  store, creds: { x: app }, notify: async () => {}, ...options,
});

it("requires an explicit configured account and independent limits", async () => {
  expect(() => parsePost(input("A"), file)).toThrow(/alias/);
  expect(() => parsePost(input().replace("  account: abc\n", ""), file)).toThrow(/alias/);
  expect(() => parsePost(input("abc", "video:\n    file: a.mp4\n    alt: " + "x".repeat(1001)), file)).toThrow(/1000/);
  expect(() => checkAccounts({ abc, other: abc })).toThrow(/unique/);
  expect(() => checkAccounts({ abc: { ...abc, links: 3 } })).toThrow(/limits/);
  expect(() => checkAccounts({ abc: { ...abc, token: "forbidden" } })).toThrow();
  expect(credentials({ X_CLIENT_ID: "first" }).x.clientId).toBe("first");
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

it("uses a loopback API for chunked upload, polling and metadata", async () => {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push([req.url, raw && JSON.parse(raw), req.headers.authorization?.startsWith("Bearer ")]);
    const state = req.url.endsWith("finalize") ? "pending" : "succeeded";
    res.end(JSON.stringify({ data: { id: "42", processing_info: { state, check_after_secs: 1 } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const client = createX({ token: "mock", fetch: (url, init) => fetch(url.replace("https://api.x.com", "http://127.0.0.1:" + server.address().port), init) });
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
    const other = init.headers.authorization === "Bearer 456";
    if (url.endsWith("/me")) {
      checks++;
      return Response.json({ data: { id: other ? "456" : "123" } });
    }
    expect(init.headers["Idempotency-Key"]).toMatch(/^[a-f0-9]{64}$/);
    const last = (await readState(cwd)).at(-1);
    expect(last).toMatchObject({ status: "intent", account: other ? "other" : "abc" });
    return Response.json({ data: { id: "99" } });
  };
  const result = await run(api);
  expect(result.published).toHaveLength(3);
  expect(checks).toBe(2);
  expect(result.waiting).toHaveLength(1);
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
  expect((await run(api, { git })).waiting).toHaveLength(1);
  expect(api).toHaveBeenCalledOnce();
});

async function setupMedia(kind) {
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
}

it.each(["image", "video"])("previews a committed %s with alt text, without credentials or network", async kind => {
  await setupMedia(kind);
  const video = kind === "video";
  const recorder = createRecordingFetch();
  expect((await run(recorder.fetch, { dryRun: true, creds: {} })).published).toHaveLength(1);
  expect(recorder.requests[0].body.media_category).toBe(video ? "tweet_video" : "tweet_image");
  expect(recorder.requests.at(-2).body.metadata.alt_text.text).toBe("Demo");
  expect(recorder.requests.at(-1).body.media.media_ids).toEqual(["1"]);
  expect(JSON.stringify(recorder.requests)).not.toContain("Bearer dry");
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
    return Response.json({ data: { id: init.headers.authorization === "Bearer 123" ? "123" : "456" } });
  });
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await doctor({}, async () => ({ cwd, config, creds: { x: app } }), api, store);
    expect(api).toHaveBeenCalledTimes(2);
    expect(output.mock.calls.flat().join(" ")).toContain("access expires at");
  } finally {
    output.mockRestore();
  }
});

it("honors a disabled channel after syncing origin", async () => {
  await setup();
  const api = vi.fn();
  const git = { ...createNullGit(), preflight: () => writeFile(join(cwd, "postkasten.config.json"), '{"channels":[]}') };
  expect((await run(api, { git })).disabled).toHaveLength(1);
  expect(api).not.toHaveBeenCalled();
});

it("stops a failed processing job before metadata or post creation", async () => {
  const api = vi.fn(async () => Response.json({ data: { id: "1", processing_info: { state: "failed" } } }));
  await expect(createX({ token: "mock", fetch: api }).upload({ contentType: "video/mp4", alt: "Demo" }, Buffer.alloc(20))).rejects.toThrow(/processing failed/);
  expect(api).toHaveBeenCalledTimes(3);
});

it("waits at a zero limit after a push conflict and still publishes LinkedIn", async () => {
  await setup();
  const li = "---\nat: " + at + "\nlinkedin:\n  text: true\n---\n## linkedin\nHello";
  await writeFile(join(cwd, "posts/z.md"), li);
  // Sort the two LinkedIn files on either side of the X file.
  await writeFile(join(cwd, "posts/0.md"), li);
  await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({
    channels: ["linkedin", "x"], xAccounts: { abc: { ...abc, daily: 0, links: 0 } },
  }));
  config = await loadConfig(cwd);
  let conflicts = 0;
  const git = { ...createNullGit(), commitAndPush: async (_, __, reapply) => {
    if (conflicts++ === 0) {
      await writeState(cwd, []);
      await reapply();
    }
  } };
  const api = createRecordingFetch();
  const result = await run(api.fetch, { git, creds: credentials({ LINKEDIN_ACCESS_TOKEN: "mock" }) });
  expect(result.waiting).toHaveLength(1);
  expect(result.blocked).toEqual([]);
  expect(result.published.map(p => p.file)).toEqual(["posts/0.md", "posts/z.md"]);
  const bin = fileURLToPath(new URL("../bin/postkasten.js", import.meta.url));
  const preview = execFileSync(process.execPath, [bin, "publish", "--dry-run", "--now", at], { cwd, env: {}, stdio: "pipe" });
  expect(JSON.parse(preview).summary.waiting).toHaveLength(1);
});

it.each(["before", "after"])("handles midnight %s the intent without sending or blocking the next channel", async phase => {
  await setup();
  await writeFile(join(cwd, "posts/z.md"), "---\nat: " + at + "\nlinkedin:\n  text: true\n---\n## linkedin\nHi");
  await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({ channels: ["linkedin", "x"], xAccounts: accounts }));
  config = await loadConfig(cwd);
  const api = createRecordingFetch();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-29T21:59Z"));
  const midnight = () => now.mockReturnValue(Date.parse("2026-09-29T22:00Z"));
  const git = { ...createNullGit(), commitAndPush: async (_, message) => {
    if (phase === "after" && message.startsWith("intent: x")) midnight();
  } };
  try {
    const result = await run(async (url, init) => {
      if (url.endsWith("/me")) {
        if (phase === "before") midnight();
        return Response.json({ data: { id: "123" } });
      }
      return api.fetch(url, init);
    }, { git, creds: { x: app, linkedin: { token: "mock" } } });
    expect(result.waiting).toHaveLength(1);
    expect(result.published.map(p => p.channel)).toEqual(["linkedin"]);
    expect((await readState(cwd)).filter(e => e.channel === "x").map(e => e.status))
      .toEqual(phase === "after" ? ["intent", "resolved"] : []);
  } finally { now.mockRestore(); }
});

it("keeps other channels on a mixed post with invalid X configuration", async () => {
  await setup(input().replace("---\n## x", "linkedin:\n  text: true\n---\n## x") + "\n## linkedin\nHello");
  await writeFile(join(cwd, "postkasten.config.json"), '{"channels":["x","linkedin"],"xAccounts":false}');
  config = await loadConfig(cwd);
  const result = await run(createRecordingFetch().fetch, { creds: credentials({ LINKEDIN_ACCESS_TOKEN: "test" }) });
  expect(result.published.map(p => p.channel)).toEqual(["linkedin"]);
  expect(result.invalidDue).toEqual([file]);
});

it("returns only recognized error names", async () => {
  const request = result => createX({ token: "mock", fetch: async () => Response.json(result, { status: 400 }) }).verify("1");
  await expect(request({ title: "Bad Request", detail: "private" })).rejects.toThrow(/^X HTTP 400: Bad Request$/);
  await expect(request({ title: "private data", type: "https://api.x.com/2/problems/client-forbidden" })).rejects.toThrow(/^X HTTP 400: client-forbidden$/);
  await expect(request({ title: "private data" })).rejects.toThrow(/^X HTTP 400$/);
});

it("resumes processing after the time budget without repeating the upload", async () => {
  let resume;
  const api = vi.fn(async url => Response.json({ data: { id: "7", processing_info: {
    state: url.endsWith("/finalize") ? "pending" : "succeeded", check_after_secs: 5,
  } } }));
  const client = createX({ fetch: api, token: "mock", processingMs: 10 });
  const asset = { contentType: "video/mp4", alt: "Demo" };
  await expect(client.upload(asset, Buffer.alloc(10), { checkpoint: id => { resume = { id }; } })).rejects.toBeInstanceOf(XWait);
  expect(await client.upload(asset, null, { resume })).toBe("7");
  expect(api.mock.calls.filter(([url]) => url.endsWith("initialize"))).toHaveLength(1);
});

it("keeps LinkedIn and Bluesky running if rotated credentials cannot be saved", async () => {
  await setup();
  await writeFile(join(cwd, "posts/z.md"), [
    "---", "at: " + at, "linkedin:", "  text: true", "bluesky:", "  text: true",
    "---", "## linkedin", "Hello", "## bluesky", "Hello",
  ].join("\n"));
  await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({ channels: ["x", "linkedin", "bluesky"], xAccounts: accounts }));
  config = await loadConfig(cwd);
  let current = seal("123", stateKey(app.stateKey), { access: "old", refresh: "first", expires: 0 });
  const state = {
    read: async () => current,
    replace: async (_, next) => {
      if (!JSON.parse(next).reconnect) throw new Error("Reconnect");
      current = next;
    },
  };
  const recorder = createRecordingFetch();
  const api = async (url, init) => {
    if (url.endsWith("/token")) return Response.json({ access_token: "next", refresh_token: "replacement", expires_in: 7200, token_type: "bearer" });
    return recorder.fetch(url, init);
  };
  const creds = { ...credentials({ LINKEDIN_ACCESS_TOKEN: "mock", BLUESKY_HANDLE: "mock.invalid", BLUESKY_APP_PASSWORD: "mock" }), x: app };
  const result = await run(api, { store: () => state, creds });
  expect(result.failed[0].error).toMatch(/Reconnect/);
  expect(result.published.map(p => p.channel)).toEqual(["linkedin", "bluesky"]);
  expect(recorder.requests.some(r => r.url.includes("api.x.com"))).toBe(false);
  expect((await readState(cwd)).some(e => e.channel === "x")).toBe(false);
});

it("reports one connection error per account and never exchanges again in the same run", async () => {
  await setup();
  await writeFile(join(cwd, "posts/b.md"), input());
  await writeFile(join(cwd, "posts/c.md"), input("other"));
  const old = id => seal(id, stateKey(app.stateKey), { access: "old", refresh: "first", expires: 0 });
  const original = { "123": old("123"), "456": old("456") };
  const saved = { ...original };
  const notify = vi.fn();
  const api = vi.fn(async () => Response.json({ error: "invalid_client" }, { status: 401 }));
  const result = await run(api, { notify, store: (_, __, id) => ({
    read: async () => saved[id],
    replace: async (before, after) => {
      expect(saved[id]).toBe(before);
      saved[id] = after;
    },
  }) });
  expect(saved).toEqual(original);
  expect(result.failed).toHaveLength(3);
  expect(api).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls.map(([n]) => n.title)).toEqual(["postkasten: X abc", "postkasten: X other"]);
});

it("does not continue from an accepted checkpoint followed by a newer intent", async () => {
  await setupMedia("video");
  const recorder = createRecordingFetch();
  const api = async (url, init) => {
    if (url.endsWith("/me")) return Response.json({ data: { id: "123" } });
    if (url.endsWith("/1/finalize")) return Response.json({ data: { id: "1", processing_info: { state: "pending" } } });
    return recorder.fetch(url, init);
  };
  const git = { ...createNullGit(), commitAndPush: async (_, message, reapply) => {
    if (!message.startsWith("processing:")) return;
    const [job] = await readState(cwd);
    await writeState(cwd, [job, { file, channel: "x", at, status: "intent", attemptId: "another" }]);
    await reapply();
  } };
  expect((await run(api, { git })).waiting).toHaveLength(1);
  expect((await run(api)).blocked).toHaveLength(1);
  expect((await readState(cwd)).map(e => e.status)).toEqual(["processing", "intent"]);
  expect(recorder.requests.some(r => r.url.endsWith("/tweets"))).toBe(false);
});

it("starts a fresh upload after a resumed video fails", async () => {
  await setupMedia("video");
  const recorder = createRecordingFetch();
  const api = async (url, init) => {
    if (url.endsWith("/me")) return Response.json({ data: { id: "123" } });
    if (url.endsWith("/1/finalize")) return Response.json({ data: { id: "1", processing_info: { state: "pending", check_after_secs: 600 } } });
    if (url.endsWith("?media_id=1")) return Response.json({ data: { id: "1", processing_info: { state: "failed" } } });
    return recorder.fetch(url, init);
  };
  expect((await run(api)).waiting).toHaveLength(1);
  expect((await run(api)).failed).toHaveLength(1);
  expect((await run(api)).published).toHaveLength(1);
  expect(recorder.requests.filter(r => r.url.endsWith("/initialize"))).toHaveLength(2);
  expect(recorder.requests.at(-1).body.media.media_ids).toEqual(["2"]);
});

it("accepts a matching status without processing info and still checks the media ID", async () => {
  const upload = id => createX({ token: "mock", fetch: async () => Response.json({ data: { id } }) })
    .upload({ alt: "Demo" }, null, { resume: { id: "7" } });
  await expect(upload("7")).resolves.toBe("7");
  await expect(upload("8")).rejects.toThrow(/status unknown/);
});

it("waits if sync redirects an X alias to another destination", async () => {
  await setup();
  const api = vi.fn();
  const git = { ...createNullGit(), preflight: () => writeFile(join(cwd, "postkasten.config.json"),
    JSON.stringify({ channels: ["x"], xAccounts: { abc: accounts.other } })) };
  expect((await run(api, { git })).waiting[0].reason).toContain("account changed");
  expect(api).not.toHaveBeenCalled();
});

it.each(["daily", "links"])("waits for the next run after increasing the X %s allowance", async key => {
  await setup();
  const api = vi.fn();
  const increased = { ...abc, [key]: abc[key] + 1 };
  const git = { ...createNullGit(), preflight: () => writeFile(join(cwd, "postkasten.config.json"),
    JSON.stringify({ channels: ["x"], xAccounts: { abc: increased } })) };
  expect((await run(api, { git })).waiting[0].reason).toContain("limit increased");
  expect(api).not.toHaveBeenCalled();
  expect(await readState(cwd)).toEqual([]);
});

it.each([
  ["disabled", { channels: [] }],
  ["redirected", { channels: ["x"], xAccounts: { abc: accounts.other } }],
  ["lowered", { channels: ["x"], xAccounts: { abc: { ...abc, daily: 0, links: 0 } } }],
  ["raised", { channels: ["x"], xAccounts: { abc: { ...abc, daily: 3 } } }],
])("checks a %s X policy even with a copied config", async (_, next) => {
  await setup();
  const api = vi.fn();
  const git = { ...createNullGit(), preflight: () => writeFile(join(cwd, "postkasten.config.json"), JSON.stringify(next)) };
  const result = await run(api, { git, config: { ...config, dueWindowHours: 1 } });
  expect(result.failed).toEqual([]);
  expect(result.disabled.length + (result.waiting?.length ?? 0)).toBe(1);
  expect(api).not.toHaveBeenCalled();
  expect(await readState(cwd)).toEqual([]);
});

it("does not append a second copy of a link with different scheme or host casing", () => {
  const text = "Visit HTTPS://Example.org/Path.";
  expect(analyzeX({ text, link: "https://example.org/Path" }).text).toBe(text);
  expect(analyzeX({ text, link: "https://example.org/path" }).text).toContain("\n");
});

it.each([true, false])("rejects null processing info before metadata (resume %s)", async resume => {
  const api = vi.fn(async () => Response.json({ data: { id: "7", processing_info: null } }));
  const client = createX({ fetch: api, token: "mock" });
  await expect(client.upload({ contentType: "video/mp4", alt: "Demo" }, Buffer.alloc(10),
    resume ? { resume: { id: "7" } } : {})).rejects.toThrow(/status unknown/);
  expect(api.mock.calls.some(([url]) => url.endsWith("/metadata"))).toBe(false);
});
