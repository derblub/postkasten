/**
 * A fetch double for dry runs: records every request to the platform APIs
 * (Authorization and secret body fields redacted, binary bodies summarised) and answers with the
 * minimum the clients need to continue. The recorded list is what `publish
 * --dry-run` prints, and what the tests snapshot.
 */
export function createRecordingFetch() {
  const requests = [];
  let mediaId = 0;
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (headers.authorization) headers.authorization = "Bearer ***";
    requests.push({ method: init.method ?? "GET", url, headers, body: describeBody(init.body) });
    if (url === "https://api.x.com/2/media/upload/initialize") {
      return Response.json({ data: { id: String(++mediaId) } });
    }
    return fakeResponse(url, init);
  };
  return { fetch: fetchImpl, requests };
}

const SECRET_KEYS = ["password", "client_secret", "access_token", "refresh_token", "token", "code"];

function redact(obj) {
  if (obj && typeof obj === "object") for (const k of SECRET_KEYS) if (k in obj) obj[k] = "***";
  return obj;
}

function describeBody(body) {
  if (body === undefined) return undefined;
  if (typeof body === "string") {
    try {
      const data = redact(JSON.parse(body));
      if (typeof data.media === "string" && Number.isInteger(data.segment_index)) {
        data.media = { bytes: Buffer.byteLength(data.media, "base64") };
      }
      return data;
    } catch { return body; }
  }
  if (body instanceof FormData) return { captions: { bytes: body.get("file").size } };
  if (body instanceof URLSearchParams) return redact(Object.fromEntries(body));
  if (body?.byteLength !== undefined) return { bytes: body.byteLength };
  return String(body);
}

function fakeResponse(url, init) {
  const json = (obj, status = 200, headers = {}) =>
    new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
  if (url.startsWith("https://api.x.com/2/")) {
    if (url.endsWith("/tweets")) return json({ data: { id: "1" } }, 201);
    if (url.endsWith("/append")) return json({ data: {} });
    if (url.endsWith("/finalize")) return json({ data: { id: url.split("/").at(-2) } });
    if (url.endsWith("/metadata")) return json({ data: { id: JSON.parse(init.body).id } });
  }
  if (url.includes("/v2/userinfo")) return json({ sub: "DRYRUN", name: "Dry Run" });
  if (url.includes("/rest/images?action=initializeUpload")) {
    return json({ value: { uploadUrl: "https://www.linkedin.com/dms-uploads/dryrun/upload", image: "urn:li:image:DRYRUN" } });
  }
  if (url.includes("/rest/videos?action=initializeUpload")) {
    const { fileSizeBytes } = JSON.parse(init.body).initializeUploadRequest;
    return json({ value: {
      video: "urn:li:video:DRYRUN", uploadToken: "",
      uploadInstructions: [{ firstByte: 0, lastByte: fileSizeBytes - 1, uploadUrl: "https://www.linkedin.com/dms-uploads/dryrun/upload/video" }],
      captionsUploadUrl: "https://www.linkedin.com/dms-uploads/dryrun/upload/captions",
      thumbnailUploadUrl: "https://www.linkedin.com/dms-uploads/dryrun/upload/thumbnail",
    } });
  }
  if (url.includes("/rest/videos?action=finalizeUpload")) return json({});
  if (url.includes("/rest/videos/")) return json({ status: "AVAILABLE" });
  if (url.startsWith("https://www.linkedin.com/dms-uploads/dryrun/upload")) return new Response("", { status: 201, headers: { etag: "part" } });
  if (url.includes("/rest/posts")) {
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    return new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:DRYRUN" } });
  }
  if (url.includes("createSession")) return json({ did: "did:plc:dryrun", handle: "dryrun.invalid", accessJwt: "dry", refreshJwt: "dry" });
  if (url.includes("getServiceAuth")) return json({ token: "dry" });
  if (url.includes("uploadVideo")) return json({ jobStatus: { jobId: "dryrun", state: "JOB_STATE_CREATED" } });
  if (url.includes("getJobStatus")) return json({ jobStatus: {
    jobId: "dryrun", did: "did:plc:dryrun", state: "JOB_STATE_COMPLETED",
    blob: { $type: "blob", ref: { $link: "bafyvideo" }, mimeType: "video/mp4", size: 1 },
  } });
  if (url.includes("uploadBlob")) return json({ blob: {
    $type: "blob", ref: { $link: "bafydryrun" }, mimeType: init.headers["content-type"], size: init.body.byteLength,
  } });
  if (url.includes("getAuthorFeed")) return json({ feed: [] });
  if (url.includes("createRecord")) return json({ uri: "at://did:plc:dryrun/app.bsky.feed.post/dryrun", cid: "bafydryrun" });
  if (url.includes("getRecord")) return json({ uri: "at://did:plc:dryrun/app.bsky.actor.profile/self", cid: "bafyprofile", value: { $type: "app.bsky.actor.profile", displayName: "Old" } });
  if (url.includes("putRecord")) return json({ uri: "at://did:plc:dryrun/app.bsky.actor.profile/self", cid: "bafyprofile2" });
  if (url.includes("introspectToken")) return json({ active: true, expires_at: Math.floor(Date.now() / 1000) + 30 * 86400, scope: "openid,profile,w_member_social" });
  return json({ error: `no dry-run answer for ${url}` }, 500);
}
