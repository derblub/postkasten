import { awaitVideo } from "../processing.js";

function captionForm(bytes, lang) {
  const { language, region } = new Intl.Locale(lang).maximize();
  const data = new FormData();
  data.set("metadata", JSON.stringify({
    format: "SRT", source: "USER_PROVIDED", transcriptType: "CLOSED_CAPTION",
    locale: { language: language.toUpperCase(), country: region },
  }));
  data.set("file", new Blob([bytes], { type: "text/plain" }), "captions.srt");
  return data;
}

export async function uploadVideo(request, upload, owner, bytes, { captions, thumbnail, lang = "en", resume }) {
  if (resume) return pollVideo(request, resume, owner);
  const { json } = await request("POST", "/rest/videos?action=initializeUpload", {
    body: { initializeUploadRequest: {
      owner, fileSizeBytes: bytes.length, uploadCaptions: !!captions, uploadThumbnail: !!thumbnail,
    } },
  });
  const { video, uploadToken, uploadInstructions, captionsUploadUrl, thumbnailUploadUrl } = json?.value ?? {};
  if (!video?.startsWith("urn:li:video:") || !Array.isArray(uploadInstructions)) throw new Error("invalid LinkedIn video registration");
  const uploadedPartIds = [];
  let offset = 0;
  for (const { firstByte, lastByte, uploadUrl } of uploadInstructions) {
    if (firstByte !== offset || !Number.isSafeInteger(lastByte) || lastByte < offset || offset >= bytes.length) {
      throw new Error("invalid LinkedIn video part range");
    }
    const end = Math.min(lastByte + 1, bytes.length);
    const res = await upload(uploadUrl, bytes.subarray(offset, end));
    const etag = res.headers.get("etag");
    if (!etag) throw new Error("missing LinkedIn video part ETag");
    uploadedPartIds.push(etag);
    offset = end;
  }
  if (offset !== bytes.length) throw new Error("incomplete LinkedIn video upload instructions");
  if (captions) await upload(captionsUploadUrl, captionForm(captions, lang), {}, "POST");
  if (thumbnail) await upload(thumbnailUploadUrl, thumbnail, { "media-type-family": "STILLIMAGE" });
  await request("POST", "/rest/videos?action=finalizeUpload", {
    body: { finalizeUploadRequest: { video, uploadToken: uploadToken ?? "", uploadedPartIds } },
  });
  return pollVideo(request, video, owner);
}

function pollVideo(request, video, owner) {
  if (!video.startsWith("urn:li:video:")) throw new Error("invalid LinkedIn video ID");
  return awaitVideo(async signal => {
    const { json } = await request("GET", "/rest/videos/" + encodeURIComponent(video), { signal });
    if (json?.owner !== undefined && json.owner !== owner) throw new Error("unexpected LinkedIn video owner");
    if (json?.status === "AVAILABLE") return video;
    if (!["WAITING_UPLOAD", "PROCESSING"].includes(json?.status)) throw new Error("LinkedIn video processing failed");
  }, undefined, video);
}
