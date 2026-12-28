import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, scopes, sessionX } from "../src/x/auth.js";
import { gitStore, seal, stateKey, unseal } from "../src/x/store.js";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";
import { createGit, publish } from "../src/index.js";
import { git } from "./helpers.js";

const app = { clientId: "test", clientSecret: "private", stateKey: randomBytes(32).toString("base64") };
const key = stateKey(app.stateKey);
const userId = "123";
const expired = seal(userId, key, { access: "old", refresh: "first", expires: Date.now() - 1000 });
const result = { access_token: "new", refresh_token: "second", expires_in: 7200, scope: scopes, token_type: "bearer" };
const mock = async url => Response.json(url.endsWith("/token") ? result : { data: { id: userId } });

function memory() {
  let value = expired;
  return {
    read: async () => value,
    replace: vi.fn(async (expected, next) => {
      if (value !== expected) throw new Error("state changed");
      value = next;
    }),
  };
}

it("binds sealed state to its account and rejects altered ciphertext", () => {
  expect(() => unseal("456", key, expired)).toThrow(/Reconnect/);
  expect(() => unseal(userId, key, JSON.stringify({ ...JSON.parse(expired), data: "AAAA" }))).toThrow(/Reconnect/);
  expect(() => stateKey("invalid")).toThrow(/32/);
});

it("uses a loopback callback, checks state and PKCE, and persists only after identity verification", async () => {
  const store = memory();
  const link = Promise.withResolvers();
  let challenge;
  const api = vi.fn(async (url, init) => {
    if (url.endsWith("/token")) {
      expect(init.headers.authorization).toMatch(/^Basic /);
      expect(init.body.get("grant_type")).toBe("authorization_code");
      expect(init.body.get("code")).toBe("accepted");
      expect(createHash("sha256").update(init.body.get("code_verifier")).digest("base64url")).toBe(challenge);
    } else {
      expect(init.headers.authorization).toBe("Bearer new");
      expect(store.replace).not.toHaveBeenCalled();
    }
    return mock(url);
  });
  const task = connect({ app, store, userId, port: 0, show: link.resolve, fetch: api });
  const start = await link.promise;
  expect(start).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  const redirect = await fetch(start, { redirect: "manual" });
  const params = new URL(redirect.headers.get("location")).searchParams;
  expect(params.get("scope")).toBe("tweet.read tweet.write users.read media offline.access");
  expect(params.get("code_challenge_method")).toBe("S256");
  challenge = params.get("code_challenge");
  const callback = params.get("redirect_uri");
  expect(callback).toBe(start + "callback");
  expect((await fetch(callback + "?state=wrong&code=wrong")).status).toBe(403);
  expect(api).not.toHaveBeenCalled();
  await fetch(callback + "?state=" + params.get("state") + "&code=accepted");
  await task;
  expect(api).toHaveBeenCalledTimes(2);
  expect(unseal(userId, key, await store.read()).refresh).toBe("second");
});

it("consumes a generation once and stores its replacement before the first API call", async () => {
  const store = memory();
  const api = vi.fn(async (url, init) => {
    const current = await store.read();
    if (url.endsWith("/token")) {
      expect(JSON.parse(current).reconnect).toBeTruthy();
      expect(init.body.get("refresh_token")).toBe("first");
    } else expect(unseal(userId, key, current).refresh).toBe("second");
    return mock(url);
  });
  const connectOne = () => sessionX({ app, userId, store, fetch: api });
  const settled = await Promise.allSettled([connectOne(), connectOne()]);
  expect(settled.filter(s => s.status === "fulfilled")).toHaveLength(1);
  await connectOne();
  expect(api.mock.calls.filter(([url]) => url.endsWith("/token"))).toHaveLength(1);
});

it.each(["rejected", "save"])("leaves a durable reconnect marker when refresh is %s", async phase => {
  const store = memory();
  const api = vi.fn(async url => {
    if (phase === "rejected") return Response.json({ error: "invalid_grant", detail: "private" }, { status: 400 });
    store.replace.mockRejectedValueOnce(new Error("Reconnect"));
    return mock(url);
  });
  const run = () => sessionX({ app, userId, store, fetch: api });
  await expect(run()).rejects.toThrow(phase === "rejected" ? /HTTP 400 invalid_grant.*Reconnect/ : /Reconnect/);
  await expect(run()).rejects.toThrow(/Reconnect/);
  expect(api).toHaveBeenCalledOnce();
  expect(JSON.parse(await store.read()).reconnect).toBeTruthy();
});

it("reports expired credentials without spending a refresh token in doctor", async () => {
  const store = memory(), api = vi.fn();
  expect((await sessionX({ app, store, userId, fetch: api, doctor: true })).expired).toBe(true);
  expect(api).not.toHaveBeenCalled();
  expect(store.replace).not.toHaveBeenCalled();
});

it("serializes rotation across separate Git checkouts without changing either working tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "x-git-"));
  try {
    git(root, "init", "--bare", "-b", "main", "origin");
    git(join(root, "origin"), "config", "receive.advertisePushOptions", "true");
    git(root, "clone", "origin", "one");
    const dir = join(root, "one");
    git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "seed");
    git(dir, "push", "origin", "main");
    const first = gitStore(dir, DEFAULT_CONFIG, userId);
    await first.replace(null, expired);
    git(root, "clone", "origin", "two");
    const second = gitStore(join(root, "two"), DEFAULT_CONFIG, userId);
    await writeFile(join(dir, "unrelated"), "test");
    git(dir, "add", "unrelated");
    const api = vi.fn(mock);
    const sessions = await Promise.allSettled([first, second].map(store => sessionX({ app, store, userId, fetch: api })));
    expect(sessions.some(s => s.status === "fulfilled")).toBe(true);
    expect(api.mock.calls.filter(([url]) => url.endsWith("/token"))).toHaveLength(1);
    expect(unseal(userId, key, await first.read()).refresh).toBe("second");
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("unrelated");
    expect(git(join(root, "origin"), "ls-tree", "-r", "--name-only", "main")).toBe("state/x-123.json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("publishes through the Git intent path after a rotation advanced origin", async () => {
  const root = await mkdtemp(join(tmpdir(), "x-publish-"));
  try {
    git(root, "init", "--bare", "-b", "main", "origin");
    const remote = join(root, "origin");
    git(remote, "config", "receive.advertisePushOptions", "true");
    git(root, "clone", "origin", "one");
    const cwd = join(root, "one");
    await mkdir(join(cwd, "posts"));
    await mkdir(join(cwd, "state"));
    const at = "2026-09-29T08:30:00+02:00";
    await writeFile(join(cwd, "posts/demo.md"), "---\nat: " + at + "\nx:\n  account: demo\n  text: true\n---\n## x\nHello");
    await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({ channels: ["x"], xAccounts: { demo: { userId, daily: 1, links: 0 } } }));
    await writeFile(join(cwd, "state/published.jsonl"), "");
    await writeFile(join(cwd, "state/x-123.json"), expired);
    git(cwd, "add", "posts", "state", "postkasten.config.json");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "seed");
    git(cwd, "push", "origin", "main");
    const config = await loadConfig(cwd);
    const send = async url => {
      if (url.endsWith("/tweets")) {
        expect(JSON.parse(git(remote, "show", "main:state/published.jsonl")).status).toBe("intent");
        return Response.json({ data: { id: "987" } });
      }
      return mock(url);
    };
    const options = { cwd, config, git: createGit({ cwd, user: config.gitUser }), nowMs: Date.parse(at), creds: { x: app }, fetch: send, notify: async () => {} };
    expect((await publish(options)).published[0].id).toBe("987");
    expect((await publish(options)).published).toHaveLength(0);
    expect(unseal(userId, key, git(remote, "show", "main:state/x-123.json")).refresh).toBe("second");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([
  [429, "temporarily_unavailable", "HTTP 429 temporarily_unavailable"],
  [503, "internal text", "HTTP 503"],
  [401, "invalid_client", "HTTP 401 invalid_client"],
  [0, "", "network or timeout"],
])("restores the sealed generation after %i and reports only known names", async (status, error, expected) => {
  const store = memory();
  const api = vi.fn(async () => {
    if (!status) throw new Error("private");
    return Response.json({ error, error_description: "private" }, { status });
  });
  await expect(sessionX({ app, store, userId, fetch: api })).rejects.toMatchObject({ message: "X token exchange failed (" + expected + ")" });
  expect(await store.read()).toBe(expired);
  expect(api).toHaveBeenCalledOnce();
  await sessionX({ app, store, userId, fetch: mock });
  expect(unseal(userId, key, await store.read()).refresh).toBe("second");
});

it("accepts either media scope spelling but no additional grants", async () => {
  for (const media of ["media", "media.write", "media extra"]) {
    const store = memory();
    const fetch = async url => url.endsWith("/token")
      ? Response.json({ ...result, scope: scopes.replace("media", media) }) : mock(url);
    const attempt = sessionX({ app, store, userId, fetch });
    if (media.includes("extra")) await expect(attempt).rejects.toThrow(/Invalid X token response/);
    else expect((await attempt).expires).toBeGreaterThan(Date.now());
  }
});

it("explains which account to reconnect after approving a different profile", async () => {
  const store = memory();
  const link = Promise.withResolvers();
  const attempt = connect({ app, store, userId: "456", port: 0, show: link.resolve, fetch: mock });
  const check = expect(attempt).rejects.toThrow(/Reconnect the account accidentally approved/);
  const redirect = await fetch(await link.promise, { redirect: "manual" });
  const params = new URL(redirect.headers.get("location")).searchParams;
  await fetch(params.get("redirect_uri") + "?state=" + params.get("state") + "&code=test");
  await check;
  expect(store.replace).not.toHaveBeenCalled();
});

it("checks origin after lost acknowledgements and retries storing a new generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "x-confirm-"));
  try {
    git(root, "init", "--bare", "-b", "main", "origin");
    git(join(root, "origin"), "config", "receive.advertisePushOptions", "true");
    git(root, "clone", "origin", "one");
    const cwd = join(root, "one");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "seed");
    git(cwd, "push", "origin", "main");
    await gitStore(cwd, DEFAULT_CONFIG, userId).replace(null, expired);
    const execute = promisify(execFile);
    let pushes = 0;
    const store = gitStore(cwd, DEFAULT_CONFIG, userId, async (bin, args, opts) => {
      if (args[0] !== "push") return execute(bin, args, opts);
      pushes++;
      if (pushes === 1 || pushes === 4) await execute(bin, args, opts);
      throw new Error("no acknowledgement");
    });
    const api = vi.fn(mock);
    await sessionX({ app, userId, store, fetch: api });
    expect(pushes).toBe(4);
    expect(api.mock.calls.filter(([url]) => url.endsWith("/token"))).toHaveLength(1);
    expect(unseal(userId, key, await store.read()).refresh).toBe("second");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("documents the approximate refresh lifetime and reconnection command", async () => {
  const guide = await readFile(new URL("../docs/x-setup.md", import.meta.url), "utf8");
  expect(guide).toMatch(/about six months for an unused refresh token.*postkasten x-login/);
});
