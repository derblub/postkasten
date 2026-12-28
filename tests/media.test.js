import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentials, DEFAULT_CONFIG } from "../src/config.js";
import { createRecordingFetch } from "../src/dryrun.js";
import { createNullGit } from "../src/git.js";
import { awaitVideo } from "../src/processing.js";
import { publish } from "../src/publish.js";
import { parsePost } from "../src/queue.js";
import { validate } from "../src/validate.js";
import { git, readState, tempRepo, writeState } from "./helpers.js";

const file = "posts/2026-09-29-example.md";
const at = "2026-09-29T08:30:00+02:00";
const text = "Visit https://example.org/demo";
const images = "  images:\n    - file: media/image.png\n      alt: A square";
const video = "  video:\n    file: media/demo.mp4\n    alt: A test pattern";
const post = (linkedin, bluesky) => [
  "---", "at: " + at, linkedin && "linkedin:\n" + linkedin, bluesky && "bluesky:\n" + bluesky, "---",
  linkedin && "## linkedin\n" + text, bluesky && "## bluesky\n" + text,
].filter(Boolean).join("\n");

let cwd;
afterEach(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
  cwd = undefined;
});

async function setup(source) {
  cwd = await tempRepo();
  git(cwd, "init", "-q");
  await writeFile(join(cwd, file), source);
  await mkdir(join(cwd, "posts/media"));
}

function generate(name, input, ...args) {
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", input, "-threads", "1", ...args, "posts/media/" + name], { cwd });
}

function commit() {
  git(cwd, "add", "posts");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Media");
}

const check = () => validate({ cwd, config: DEFAULT_CONFIG, fetch: () => { throw new Error("unexpected request"); } });
const run = (fetch, options = {}) => publish({
  cwd, config: DEFAULT_CONFIG, nowMs: Date.parse(at), git: createNullGit(), fetch,
  creds: credentials({ LINKEDIN_ACCESS_TOKEN: "fake", BLUESKY_HANDLE: "example.org", BLUESKY_APP_PASSWORD: "fake" }),
  notify: async () => {}, fetchResource: () => { throw new Error("unexpected request"); }, ...options,
});

describe("media validation", () => {
  it("enforces channel limits, required alt, indentation and mutually exclusive fields", () => {
    const list = n => "  images:" + images.slice(9).repeat(n);
    expect(parsePost(post(list(20), list(4)), file).channels.linkedin.images).toHaveLength(20);
    for (const bad of [
      post(list(21)), post(null, list(5)), post(images + "\n  link: https://example.org"),
      post(video + "\n" + images), post(images.replace("A square", '""')), post(video.split("\n    alt")[0]),
      post(null, video + "\n    thumbnail: test.jpg"), post(video + "\n    alt: Duplicate"),
      post(images.replace("      alt", "    alt")), post("  images: file"),
    ]) expect(() => parsePost(bad, file)).toThrow();
  });

  it("rejects uncommitted, modified, symlinked, malformed and oversized files", async () => {
    await setup(post(null, images));
    const path = join(cwd, "posts/media/image.png");
    generate("image.png", "color=s=64x64", "-frames:v", "1");
    git(cwd, "add", file);
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Post");
    expect((await check()).problems[0].message).toContain("committed");
    commit();
    expect((await check()).ok).toBe(true);
    const original = await readFile(path);
    await writeFile(path, Buffer.alloc(original.length));
    expect((await check()).problems[0].message).toContain("differs");
    commit();
    expect((await check()).ok).toBe(false);
    await writeFile(path, Buffer.alloc(2000001));
    commit();
    expect((await check()).problems[0].message).toContain("2000000");
    await rm(path);
    await symlink("../other.png", path);
    commit();
    expect((await check()).ok).toBe(false);
    await writeFile(join(cwd, file), post(null, images.replace("media/", "../")));
    expect((await check()).problems[0].message).toContain("local");
  });

  it("shows all media paths in the example calendar without connecting to a service", async () => {
    await setup(await readFile(new URL("../examples/native-media.md", import.meta.url), "utf8"));
    const bin = fileURLToPath(new URL("../bin/postkasten.js", import.meta.url));
    const calendar = execFileSync(process.execPath, [bin, "plan", "--all"], { cwd, env: {}, encoding: "utf8" });
    for (const name of ["export.mp4", "export.srt", "preview.jpg", "before.png", "after.jpg"]) {
      expect(calendar).toContain("media/" + name);
    }
  });

  it("checks actual dimensions and duration", async () => {
    await setup(post(images, video));
    generate("image.png", "color=s=640x64", "-frames:v", "1");
    generate("demo.mp4", "color=s=64x64:r=1", "-t", "601", "-c:v", "libx264", "-movflags", "+faststart");
    commit();
    expect((await check()).problems.map(p => p.message)).toEqual([expect.stringMatching(/aspect/), expect.stringMatching(/duration/)]);
  });
});

describe("media publishing with simulated services", () => {
  it("uploads in order before intent, includes alt text and facets, never fetches cards", async () => {
    await setup(post(images + "\n    - file: media/second.jpg\n      alt: Another square", images));
    generate("image.png", "color=s=64x64", "-frames:v", "1");
    generate("second.jpg", "color=c=red:s=64x64", "-frames:v", "1");
    commit();
    const api = createRecordingFetch();
    const events = [];
    const result = await run(async (url, init) => {
      if (init.method === "PUT" || url.includes("uploadBlob")) events.push("upload");
      if (url.endsWith("/posts") || url.includes("createRecord")) events.push("create");
      return api.fetch(url, init);
    }, { git: { ...createNullGit(), commitAndPush: async (_, msg) => events.push(msg.split(":")[0]) } });
    expect(result.published).toHaveLength(2);
    expect(events).toEqual(["upload", "upload", "intent", "create", "published", "upload", "intent", "create", "published"]);
    expect(api.requests.find(r => r.url.endsWith("/posts")).body.content.multiImage.images.map(i => i.altText)).toEqual(["A square", "Another square"]);
    const record = api.requests.at(-1).body.record;
    expect(record.embed.images[0]).toMatchObject({ alt: "A square", aspectRatio: { width: 64, height: 64 } });
    expect(record.facets[0].features[0].uri).toBe("https://example.org/demo");
  });

  it("keeps an interrupted upload retryable and an uncertain create blocked", async () => {
    await setup(post(images));
    generate("image.png", "color=s=64x64", "-frames:v", "1");
    commit();
    const api = createRecordingFetch();
    await run((url, init) => {
      if (init.method === "PUT") throw new Error("interrupted");
      return api.fetch(url, init);
    });
    expect((await readState(cwd)).map(s => s.status)).toEqual(["failed"]);
    await run(async (url, init) => {
      const response = await api.fetch(url, init);
      if (url.endsWith("/posts")) throw new Error("lost response");
      return response;
    });
    expect((await run(api.fetch)).blocked).toHaveLength(1);
    const creates = api.requests.filter(r => r.url.endsWith("/posts"));
    expect(creates).toHaveLength(1);
    expect(creates[0].body.content.media.altText).toBe("A square");
  });

  it("does not reapply a failed upload over a concurrent intent", async () => {
    await setup(post(images));
    generate("image.png", "color=s=64x64", "-frames:v", "1");
    commit();
    const api = createRecordingFetch();
    const race = async (_, __, reapply) => {
      await writeState(cwd, [{ file, at, channel: "linkedin", status: "intent" }]);
      await reapply();
    };
    await expect(run((url, init) => init.method === "PUT" ? new Response("", { status: 500 }) : api.fetch(url, init),
      { git: { ...createNullGit(), commitAndPush: race } })).rejects.toThrow(/blocked/);
    expect((await readState(cwd)).map(s => s.status)).toEqual(["intent"]);
  });

  it("simulates both video services, captions and a thumbnail in a dry run", async () => {
    await setup(post(video + "\n    captions: media/text.srt\n    thumbnail: media/cover.jpg", video + "\n    captions: media/text.vtt"));
    generate("demo.mp4", "testsrc2=s=320x240:r=24", "-t", "4", "-c:v", "libx264");
    generate("cover.jpg", "color=s=64x64", "-frames:v", "1");
    await writeFile(join(cwd, "posts/media/text.srt"), "1\n00:00:00,000 --> 00:00:02,000\nStart");
    await writeFile(join(cwd, "posts/media/text.vtt"), "WEBVTT\n\n00:00.000 --> 00:02.000\nStart");
    commit();
    const api = createRecordingFetch();
    const logs = [];
    const result = await run(api.fetch, { dryRun: true, log: line => logs.push(line) });
    expect(result.published, logs.join("\n")).toHaveLength(2);
    expect(logs.join("\n")).toContain("media/demo.mp4");
    expect(await readState(cwd)).toEqual([]);
    const get = part => api.requests.find(r => r.url.includes(part));
    expect(get("videos?action=initialize").body.initializeUploadRequest).toMatchObject({ uploadCaptions: true, uploadThumbnail: true });
    expect(get("upload/captions").method).toBe("POST");
    expect(get("upload/thumbnail").headers["media-type-family"]).toBe("STILLIMAGE");
    expect(get("/rest/posts").body.content.media).toEqual({ id: "urn:li:video:DRYRUN", altText: "A test pattern" });
    expect(get("getServiceAuth").url).toContain("lxm=com.atproto.repo.uploadBlob");
    expect(get("getJobStatus").headers.authorization).toBeUndefined();
    expect(get("createRecord").body.record.embed).toMatchObject({
      $type: "app.bsky.embed.video", alt: "A test pattern", captions: [{ lang: "en", file: { mimeType: "text/vtt" } }],
    });
  });

  it("bounds a stalled processor", async () => {
    await expect(awaitVideo(async () => undefined, 15)).rejects.toThrow(/timed out/);
  });
});

it("resumes slow videos without another upload and blocks an uncertain create", async () => {
  await setup(post(video, video));
  generate("demo.mp4", "testsrc2=s=320x240:r=24", "-t", "4", "-c:v", "libx264");
  commit();
  const api = createRecordingFetch();
  let pending = true;
  const fetch = async (url, init) => {
    if (pending && url.includes("/rest/videos/")) return Response.json({ status: "PROCESSING" });
    if (pending && url.includes("getJobStatus")) return Response.json({ jobStatus: { jobId: "dryrun", state: "JOB_STATE_CREATED" } });
    const res = await api.fetch(url, init);
    if (url.endsWith("/posts") || url.includes("createRecord")) throw new Error("lost reply");
    return res;
  };
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 300000 ? 20 : ms));
  try {
    const first = await run(fetch);
    expect((await readState(cwd)).map(e => e.status)).toEqual(["processing", "processing"]);
    expect(first.waiting).toHaveLength(2);
    expect(first.failed).toEqual([]);
    expect((await run(fetch)).waiting).toHaveLength(2);
  } finally {
    timer.mockRestore();
  }
  pending = false;
  expect((await run(fetch)).failed).toHaveLength(2);
  expect((await run(fetch)).blocked).toHaveLength(2);
  expect(api.requests.filter(r => /initializeUpload|uploadVideo/.test(r.url))).toHaveLength(2);
  expect(api.requests.filter(r => /\/posts$|createRecord/.test(r.url))).toHaveLength(2);
  expect((await readState(cwd)).map(e => e.status)).toEqual(["processing", "processing", "intent", "intent"]);
});

it("skips pending videos after the due window without polling or uploading", async () => {
  await setup(post(video, video));
  generate("demo.mp4", "testsrc2=s=320x240:r=24", "-t", "4", "-c:v", "libx264");
  commit();
  await writeState(cwd, ["linkedin", "bluesky"].map(channel => ({ file, channel, at, status: "processing", id: "job" })));
  const api = createRecordingFetch();
  expect((await run(api.fetch, { nowMs: Date.parse(at) + 43200001 })).skipped).toHaveLength(2);
  expect(api.requests).toEqual([]);
});
