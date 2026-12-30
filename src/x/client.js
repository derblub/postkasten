import { withRetryAfter } from "../errors.js";
import { setTimeout as sleep } from "node:timers/promises";

export class XWait extends Error {}

function id(data) {
  if (typeof data?.id !== "string" || !/^\d{1,19}$/.test(data.id)) throw new Error("X returned no valid ID");
  return data.id;
}

// Only known problem names are safe for the shared log and notifications.
function problem(result) {
  const title = result?.title ?? result?.errors?.[0]?.title;
  const type = result?.type ?? result?.errors?.[0]?.type;
  const known = /^(unauthorized|forbidden|invalid request|bad request|too many requests|usage cap exceeded|credits depleted|not found|service unavailable|internal server error|conflict|invalid media|client forbidden)$/i;
  if (typeof title === "string" && known.test(title)) return ": " + title.slice(0, 48);
  const slug = typeof type === "string" && /^https:\/\/api\.(?:x|twitter)\.com\/2\/problems\/([a-z-]{1,48})$/.exec(type)?.[1];
  return slug && known.test(slug.replaceAll("-", " ")) ? ": " + slug : "";
}

export function createX({ fetch, token, processingMs = 300000 }) {
  if (!token) throw new Error("X access token missing");
  async function request(path, body, { method = body === undefined ? "GET" : "POST", signal, key } = {}) {
    const timeout = AbortSignal.timeout(60000);
    let response;
    try {
      response = await fetch("https://api.x.com/2/" + path, {
        method, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(key && { "Idempotency-Key": key }) },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("X request failed or timed out");
    }
    if (response.status === 204) return;
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      const reconnect = response.status === 401 ? ". Reconnect with postkasten x-login" : "";
      throw withRetryAfter(Object.assign(new Error("X HTTP " + response.status + problem(result) + reconnect), { status: response.status }), response);
    }
    if (!result || result.errors?.length) throw new Error("Invalid or partial X response" + problem(result));
    return result.data;
  }

  async function ready(media, info, resume) {
    const signal = AbortSignal.timeout(processingMs);
    try {
      while (resume || (info !== undefined && info?.state !== "succeeded")) {
        if (!resume) {
          if (!info) throw new Error("X media status unknown");
          if (info.state === "failed") throw Object.assign(new Error("X media processing failed"), { failedMediaId: media });
          if (!["pending", "in_progress"].includes(info.state)) throw new Error("X media processing failed");
          const delay = info.check_after_secs ?? 2;
          if (!Number.isSafeInteger(delay) || delay < 0 || delay > processingMs / 1000) throw new XWait("media processing");
          await sleep(Math.max(1, delay) * 1000, undefined, { signal });
        }
        resume = false;
        const data = await request("media/upload?media_id=" + media, undefined, { signal });
        if (id(data) !== media) throw new Error("X media status unknown");
        info = data.processing_info;
      }
    } catch (error) {
      if (signal.aborted) throw new XWait("media processing");
      throw error;
    }
  }

  async function upload(asset, bytes, { resume, checkpoint } = {}) {
    let media;
    if (resume) {
      media = id(resume);
      await ready(media, null, true);
    } else {
      media = id(await request("media/upload/initialize", {
        media_type: asset.contentType, total_bytes: bytes.length,
        media_category: asset.contentType === "video/mp4" ? "tweet_video" : "tweet_image",
      }));
      const chunk = 4_000_000;
      for (let i = 0; i < bytes.length; i += chunk) {
        await request("media/upload/" + media + "/append", {
          segment_index: i / chunk, media: bytes.subarray(i, i + chunk).toString("base64"),
        });
      }
      const data = await request("media/upload/" + media + "/finalize", undefined, { method: "POST" });
      if (id(data) !== media) throw new Error("X finalized the wrong media");
      if (["pending", "in_progress"].includes(data.processing_info?.state)) {
        await checkpoint?.(media, data.expires_after_secs);
      }
      await ready(media, data.processing_info, false);
    }
    const result = await request("media/metadata", { id: media, metadata: { alt_text: { text: asset.alt } } });
    if (id(result) !== media) throw new Error("X did not confirm alt text");
    return media;
  }

  return {
    async verify(userId, { login = false } = {}) {
      if (id(await request("users/me")) !== userId) {
        const hint = login ? ". Reconnect the account accidentally approved in the browser, then retry with the intended profile" : "";
        throw new Error("X account mismatch" + hint);
      }
    },
    upload,
    async createPost(body, key) {
      return id(await request("tweets", body, { key }));
    },
  };
}
