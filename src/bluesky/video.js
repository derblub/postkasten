import { withRetryAfter } from "../errors.js";
import { awaitVideo } from "../processing.js";

const VIDEO = "https://video.bsky.app/xrpc/app.bsky.video.";

export async function uploadVideo(fetch, xrpc, session, service, bytes, resume) {
  if (resume) return pollVideo(fetch, session, { jobId: resume });
  const pds = session.didDoc?.service?.find(s => s.type === "AtprotoPersonalDataServer")?.serviceEndpoint ?? service;
  const { token } = await xrpc("GET", "com.atproto.server.getServiceAuth", {
    params: {
      aud: "did:web:" + new URL(pds).hostname,
      lxm: "com.atproto.repo.uploadBlob",
      exp: Math.floor(Date.now() / 1000) + 1800,
    },
  });
  if (!token) throw new Error("missing Bluesky video service authorization");
  const params = new URLSearchParams({ did: session.did, name: "video.mp4" });
  const res = await fetch(VIDEO + "uploadVideo?" + params, {
    method: "POST", redirect: "error", body: bytes, signal: AbortSignal.timeout(300000),
    headers: { authorization: "Bearer " + token, "content-type": "video/mp4" },
  });
  const data = await res.json().catch(() => ({}));
  const job = data.jobStatus ?? data;
  if (!res.ok && job.error !== "already_exists") throw withRetryAfter(new Error("Bluesky video upload failed (" + res.status + ")"), res);
  return pollVideo(fetch, session, job);
}

function pollVideo(fetch, session, job) {
  const id = job.jobId;
  return awaitVideo(async signal => {
    if (job.did && job.did !== session.did) throw new Error("unexpected Bluesky video owner");
    if (job.jobId && job.state !== "JOB_STATE_FAILED" && (!job.blob || job.state !== "JOB_STATE_COMPLETED")) {
      const poll = await fetch(VIDEO + "getJobStatus?" + new URLSearchParams({ jobId: job.jobId }), {
        method: "GET", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
      if (!poll.ok) throw withRetryAfter(new Error("Bluesky video status failed (" + poll.status + ")"), poll);
      job = (await poll.json()).jobStatus;
    }
    if (!id || job?.jobId !== id || !job.state || job.state === "JOB_STATE_FAILED" ||
        (job.did && job.did !== session.did)) {
      throw new Error("Bluesky video processing failed");
    }
    if (job.state !== "JOB_STATE_COMPLETED") return;
    if (!job.did || job.did !== session.did) throw new Error("unexpected Bluesky video owner");
    if (!job.blob?.ref || job.blob.mimeType !== "video/mp4") throw new Error("missing Bluesky video blob");
    return job.blob;
  }, undefined, id);
}
