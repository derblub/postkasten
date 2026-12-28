import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());

// OAuth 1.0a signs URL query parameters and OAuth fields, excluding JSON.
export function authorization(method, url, keys, nonce = randomBytes(18).toString("hex"), time = Math.floor(Date.now() / 1000)) {
  const oauth = {
    oauth_consumer_key: keys.key, oauth_token: keys.token, oauth_nonce: nonce,
    oauth_timestamp: String(time), oauth_signature_method: "HMAC-SHA1", oauth_version: "1.0",
  };
  const params = [...Object.entries(oauth), ...url.searchParams]
    .map(([k, v]) => encode(k) + "=" + encode(v)).sort().join("&");
  const base = [method, url.origin + url.pathname, params].map(encode).join("&");
  oauth.oauth_signature = createHmac("sha1", encode(keys.secret) + "&" + encode(keys.tokenSecret)).update(base).digest("base64");
  return "OAuth " + Object.entries(oauth).map(([k, v]) => k + '="' + encode(v) + '"').join(", ");
}

function id(data) {
  if (typeof data?.id !== "string" || !/^\d{1,19}$/.test(data.id)) throw new Error("X returned no valid ID");
  return data.id;
}

export function createX({ fetch, keys }) {
  if (!keys?.key || !keys.secret || !keys.token || !keys.tokenSecret) throw new Error("X OAuth credentials missing");
  async function request(path, body, method = body === undefined ? "GET" : "POST") {
    const url = new URL("https://api.x.com/2/" + path);
    let response;
    try {
      response = await fetch(url.href, {
        method, redirect: "error", signal: AbortSignal.timeout(60000),
        headers: { authorization: authorization(method, url, keys), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("X request failed or timed out");
    }
    if (!response.ok) throw Object.assign(new Error("X HTTP " + response.status), { status: response.status });
    if (response.status === 204) return;
    const result = await response.json().catch(() => null);
    if (!result || result.errors?.length) throw new Error("Invalid or partial X response");
    return result.data;
  }

  async function upload(asset, bytes) {
    const media = id(await request("media/upload/initialize", {
      media_type: asset.contentType, total_bytes: bytes.length,
      media_category: asset.contentType === "video/mp4" ? "tweet_video" : "tweet_image",
    }));
    const chunk = 4_000_000;
    for (let i = 0; i < bytes.length; i += chunk) {
      await request("media/upload/" + media + "/append", {
        segment_index: i / chunk, media: bytes.subarray(i, i + chunk).toString("base64"),
      });
    }
    let data = await request("media/upload/" + media + "/finalize", undefined, "POST");
    if (id(data) !== media) throw new Error("X finalized the wrong media");
    for (let n = 0; data.processing_info && data.processing_info.state !== "succeeded"; n++) {
      const info = data.processing_info;
      if (!["pending", "in_progress"].includes(info.state) || n >= 12) throw new Error("X media processing failed or timed out");
      const delay = info.check_after_secs ?? 2;
      if (!Number.isInteger(delay) || delay < 0 || delay > 60) throw new Error("X media delay out of bounds");
      await sleep(Math.max(1, delay) * 1000);
      data = await request("media/upload?media_id=" + media);
      if (id(data) !== media || !data.processing_info) throw new Error("X media status unknown");
    }
    const result = await request("media/metadata", { id: media, metadata: { alt_text: { text: asset.alt } } });
    if (id(result) !== media) throw new Error("X did not confirm alt text");
    return media;
  }

  return {
    async verify(userId) {
      if (id(await request("users/me")) !== userId) throw new Error("X account mismatch");
    },
    upload,
    async createPost(body) {
      return id(await request("tweets", body));
    },
  };
}
