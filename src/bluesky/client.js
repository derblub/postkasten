import { uploadVideo } from "./video.js";
import { ApiError, shortBody, withRetryAfter } from "../errors.js";

const TIMEOUT_MS = 30_000;

/**
 * AT Protocol client for one account, authenticated with an app password.
 * Only the handful of XRPC methods the publisher needs.
 */
export function createBluesky({ fetch: fetchImpl = globalThis.fetch, service = "https://bsky.social" }) {
  const base = service.replace(/\/$/, "");
  let session = null;

  async function xrpc(method, nsid, { params, body, contentType = "application/json", auth = true } = {}) {
    const query = params ? "?" + new URLSearchParams(params) : "";
    const res = await fetchImpl(`${base}/xrpc/${nsid}${query}`, {
      method,
      headers: {
        ...(auth && session ? { authorization: `Bearer ${session.accessJwt}` } : {}),
        ...(body !== undefined ? { "content-type": contentType } : {}),
      },
      body: body === undefined ? undefined : contentType === "application/json" ? JSON.stringify(body) : body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) throw withRetryAfter(new ApiError("Bluesky", res.status, shortBody(text), nsid), res);
    return text ? JSON.parse(text) : {};
  }

  return {
    async login(identifier, password) {
      if (!identifier || !password) throw new Error("Bluesky handle or app password is missing (BLUESKY_HANDLE, BLUESKY_APP_PASSWORD)");
      const next = await xrpc("POST", "com.atproto.server.createSession", { body: { identifier, password }, auth: false });
      if (![next?.did, next?.handle, next?.accessJwt].every(value => typeof value === "string" && value.trim())) {
        throw new Error("Bluesky login returned an incomplete session");
      }
      session = next;
      return { did: session.did, handle: session.handle };
    },
    get session() {
      return session;
    },
    uploadVideo: (bytes, resume) => uploadVideo(fetchImpl, xrpc, session, base, bytes, resume),
    async uploadBlob(bytes, contentType) {
      const { blob } = await xrpc("POST", "com.atproto.repo.uploadBlob", { body: bytes, contentType });
      if (!blob) throw new Error("Bluesky uploadBlob returned no blob");
      return blob;
    },
    async createPost(record) {
      return xrpc("POST", "com.atproto.repo.createRecord", {
        body: { repo: session.did, collection: "app.bsky.feed.post", record },
      });
    },
    async deletePost(rkey) {
      return xrpc("POST", "com.atproto.repo.deleteRecord", {
        body: { repo: session.did, collection: "app.bsky.feed.post", rkey },
      });
    },
    async recentPosts(limit = 50) {
      const { feed } = await xrpc("GET", "app.bsky.feed.getAuthorFeed", {
        params: { actor: session.did, limit: String(limit), filter: "posts_no_replies" },
      });
      if (!Array.isArray(feed) || feed.some(item => !item?.post?.author?.did || !item.post.record)) {
        throw new Error("Bluesky returned an incomplete author feed");
      }
      return feed.map((item) => item.post).filter((p) => p?.author?.did === session.did);
    },
    /** The profile record, or null when there is none yet (any other error is thrown). */
    async getProfileRecord() {
      try {
        return await xrpc("GET", "com.atproto.repo.getRecord", {
          params: { repo: session.did, collection: "app.bsky.actor.profile", rkey: "self" },
        });
      } catch (err) {
        // Older PDS versions answer a missing record with InvalidRequest "Could not locate record".
        if (err.status === 400 && /RecordNotFound|Could not locate record/i.test(err.detail ?? "")) return null;
        throw err;
      }
    },
    async putProfileRecord(record, swapRecord) {
      return xrpc("POST", "com.atproto.repo.putRecord", {
        body: { repo: session.did, collection: "app.bsky.actor.profile", rkey: "self", record, ...(swapRecord ? { swapRecord } : {}) },
      });
    },
  };
}

/** at://did/app.bsky.feed.post/rkey  ->  https://bsky.app/profile/<handle>/post/<rkey> */
export function postUrl(uri, handle) {
  const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(uri ?? "");
  if (!m) return null;
  return `https://bsky.app/profile/${handle || m[1]}/post/${m[2]}`;
}

/** The record key from an at:// URI, a bsky.app URL, or a bare rkey. */
export function rkeyOf(target) {
  const s = String(target ?? "").trim().replace(/\/$/, "");
  if (!s) return null;
  return s.includes("/") ? s.slice(s.lastIndexOf("/") + 1) : s;
}
