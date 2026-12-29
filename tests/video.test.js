import { createServer } from "node:http";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { afterEach, expect, it } from "vitest";
import { createLinkedIn } from "../src/linkedin/client.js";
import { createBluesky } from "../src/bluesky/client.js";

const owner = "urn:li:person:example";
const upload = "https://www.linkedin.com/dms-uploads/";
let server;
afterEach(async () => {
  if (server) {
    server.close();
    await once(server, "close");
    server = undefined;
  }
});

// Route every origin to the same loopback server, including signed uploads.
async function mock(handler) {
  const calls = [];
  server = createServer(async (req, res) => {
    const body = await buffer(req);
    const call = { url: req.url, headers: req.headers, method: req.method, body };
    calls.push(call);
    res.end(JSON.stringify(handler(call, res)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { calls, fetch: (url, init) => {
    const { pathname, search } = new URL(url);
    return fetch("http://127.0.0.1:" + server.address().port + pathname + search, init);
  } };
}

it("sends inclusive LinkedIn ranges, ordered ETags and the supplied upload token", async () => {
  const video = "urn:li:video:example";
  const api = await mock(({ url }, res) => {
    if (url.includes("initializeUpload")) return { value: {
      video, uploadToken: "test", uploadInstructions: [
        { uploadUrl: upload + "one", firstByte: 0, lastByte: 1 },
        { uploadUrl: upload + "two", firstByte: 2, lastByte: 8 },
      ],
    } };
    if (url.startsWith("/dms-uploads/")) res.setHeader("etag", url.split("/").at(-1));
    return { status: "AVAILABLE" };
  });
  const client = createLinkedIn({ fetch: api.fetch, token: "member", version: "202609" });
  expect(await client.uploadVideo(owner, Buffer.from("abcde"))).toBe(video);
  const [, first, second, finalize, status] = api.calls;
  expect(first.body.toString()).toBe("ab");
  expect(second.body.toString()).toBe("cde");
  expect(first.headers.authorization).toBeUndefined();
  expect(JSON.parse(finalize.body).finalizeUploadRequest).toEqual({ video, uploadToken: "test", uploadedPartIds: ["one", "two"] });
  expect(status.url).toBe("/rest/videos/" + encodeURIComponent(video));
  expect(status.headers["linkedin-version"]).toBe("202609");
});

it("rejects foreign registration URLs before sending any bytes", async () => {
  const api = await mock(() => ({ value: { image: "urn:li:image:x", uploadUrl: "https://other.example/dms-uploads/a" } }));
  const client = createLinkedIn({ fetch: api.fetch, token: "member", version: "202609" });
  await expect(client.uploadImage(owner, Buffer.from("hello"), "image/png")).rejects.toThrow(/upload URL/);
  expect(api.calls).toHaveLength(1);
});

it("scopes the video token to the account PDS and stops on a failed job", async () => {
  const api = await mock(({ url }) => {
    if (url.includes("createSession")) return {
      did: "did:plc:test", handle: "test.invalid", accessJwt: "session",
      didDoc: { service: [{ type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example" }] },
    };
    if (url.includes("getServiceAuth")) return { token: "service" };
    if (url.includes("uploadVideo")) return { jobId: "job", state: "JOB_STATE_CREATED" };
    return { jobStatus: { jobId: "job", state: "JOB_STATE_FAILED" } };
  });
  const client = createBluesky({ fetch: api.fetch });
  await client.login("example.org", "fake");
  await expect(client.uploadVideo(Buffer.from("sample"))).rejects.toThrow(/processing failed/);
  const [, auth, video, status] = api.calls;
  expect(auth.url).toContain("aud=did%3Aweb%3Apds.example");
  expect(auth.headers.authorization).toBe("Bearer session");
  expect(video.headers.authorization).toBe("Bearer service");
  expect(status.headers.authorization).toBeUndefined();
});

it("rejects a resumed LinkedIn video owned by another member before use", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(init.method);
    return Response.json({ status: "AVAILABLE", owner: "urn:li:person:other" });
  };
  const client = createLinkedIn({ fetch, token: "fake", version: "202609" });
  await expect(client.uploadVideo(owner, undefined, { resume: "urn:li:video:example" })).rejects.toThrow(/owner/);
  expect(calls).toEqual(["GET"]);
});

it.each(["jobId", "state", "did"])("requires %s before using a resumed Bluesky blob", async field => {
  const identity = { did: "did:plc:test", handle: "test.invalid", accessJwt: "fake" };
  const jobStatus = { jobId: "job", state: "JOB_STATE_COMPLETED", did: identity.did,
    blob: { ref: { $link: "sample" }, mimeType: "video/mp4" } };
  const client = createBluesky({ fetch: async url =>
    Response.json(url.includes("createSession") ? identity : { jobStatus }) });
  await client.login("test.invalid", "fake");
  expect(await client.uploadVideo(undefined, "job")).toEqual(jobStatus.blob);
  delete jobStatus[field];
  await expect(client.uploadVideo(undefined, "job")).rejects.toThrow(/Bluesky video/);
});
