import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";

export function mediaLabel(cp) {
  if (cp.images) return "images " + cp.images.map(i => i.file).join(", ");
  if (cp.video) return "video " + [cp.video.file, cp.video.captions, cp.video.thumbnail].filter(Boolean).join(", ");
  return cp.link ? "" : "text only";
}

function spec(channel, kind) {
  const li = channel === "linkedin";
  switch (kind) {
    case "video": return { extensions: [".mp4"], min: li ? 75000 : 1, max: li ? 500000000 : channel === "x" ? 512000000 : 300000000 };
    case "captions": return { extensions: [li ? ".srt" : ".vtt"], max: 20000 };
    case "thumbnail": return { extensions: [".jpg", ".jpeg"], max: 10000000 };
    default: return { extensions: [".jpg", ".jpeg", ".png"], max: li ? 10000000 : channel === "x" ? 5000000 : 2000000 };
  }
}

// Only ordinary committed blobs below the post directory can be uploaded.
// Recheck the digest on the exact buffer passed to the platform client.
export async function mediaBytes(cwd, post, media) {
  const root = await realpath(cwd);
  const path = resolve(root, dirname(post), media.file);
  const name = relative(root, path).split("\\").join("/");
  if (name.startsWith("../") || await realpath(path) !== path) throw new Error("unsafe media path");
  const st = await lstat(path);
  if (!st.isFile() || st.size !== media.size) throw new Error(media.file + ": media changed");
  const bytes = await readFile(path);
  const hash = createHash(media.oid.length === 64 ? "sha256" : "sha1")
    .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (hash !== media.oid) throw new Error(media.file + ": file differs from committed version");
  return bytes;
}

function probe(path, ext) {
  // Restrict both demuxers and protocols. Never let a playlist open files or URLs.
  const format = ext === ".mp4" ? "mov" : ext === ".png" ? "png_pipe" : "jpeg_pipe";
  const result = spawnSync("ffprobe", [
    "-v", "error", "-protocol_whitelist", "file", "-f", format,
    ...(format === "mov" ? ["-enable_drefs", "0"] : []), "-i", path,
    "-show_entries", "stream=codec_type,codec_name,width,height,sample_aspect_ratio,duration:format=duration",
    "-of", "json",
  ], { timeout: 30000, maxBuffer: 65536 });
  if (result.error?.code === "ENOENT") throw new Error("install ffprobe to validate media");
  if (result.status !== 0 || result.stderr.length) throw new Error("ffprobe could not read media");
  return JSON.parse(result.stdout);
}

function checkVisual(path, bytes, ext, channel) {
  const video = ext === ".mp4";
  if (video && (bytes.toString("ascii", 4, 8) !== "ftyp" || !/isom|iso[2-9]|mp4[12]|avc1|M4V /.test(bytes.toString("latin1", 8, 32)))) {
    throw new Error("expected MP4");
  }
  if (ext === ".png" && (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) || bytes.subarray(-8, -4).toString("ascii") !== "IEND")) {
    throw new Error("expected a complete PNG file");
  }
  if (!video && ext !== ".png" && (bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217)) {
    throw new Error("expected a complete JPEG file");
  }
  const { streams, format } = probe(path, ext);
  const tracks = streams.filter(s => s.codec_type === "video");
  const track = tracks[0];
  const codec = video ? "h264" : ext === ".png" ? "png" : "mjpeg";
  if (tracks.length !== 1 || track.codec_name !== codec) throw new Error("expected one " + codec + " track");
  const { width, height, sample_aspect_ratio: sar } = track;
  const limit = video ? 2.4 : 3;
  if (!width || !height || width / height > limit || height / width > limit || (video && sar && sar !== "1:1")) {
    throw new Error("invalid aspect ratio or dimensions");
  }
  if (!video && width * height >= 36152320) throw new Error("image must have fewer than 36152320 pixels");
  if (video) {
    const duration = Number(format?.duration ?? track.duration);
    const li = channel === "linkedin";
    if (!(duration > 0 && duration >= (li ? 3 : channel === "x" ? 0.5 : 0) && duration <= (li ? 1800 : channel === "x" ? 1200 : 600))) throw new Error("invalid video duration");
  }
  return { width, height };
}

function checkCaptions(bytes, ext) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n").trim();
  const vtt = ext === ".vtt";
  const cue = vtt ? /^(?:\d{2,}:)?\d\d:\d\d\.\d{3} --> (?:\d{2,}:)?\d\d:\d\d\.\d{3}.*\n\S/m
    : /^\d+\n\d{2,}:\d\d:\d\d,\d{3} --> \d{2,}:\d\d:\d\d,\d{3}\n\S/m;
  if ((vtt && !/^WEBVTT(?:[ \t].*)?\n/.test(text)) || !cue.test(text) || text.includes("\0")) {
    throw new Error("invalid " + ext + " captions");
  }
}

async function inspect(cwd, post, channel, kind, file) {
  const { extensions, min = 1, max } = spec(channel, kind);
  const ext = extname(file).toLowerCase();
  if (file.split("/").some(part => !part || part.startsWith(".")) || /[\\:\x00-\x1f]/.test(file) || !extensions.includes(ext)) {
    throw new Error("expected a local " + extensions.join("/") + " file under the post directory");
  }
  const path = join(dirname(post), file).split("\\").join("/");
  const line = execFileSync("git", ["--literal-pathspecs", "ls-tree", "-l", "HEAD", "--", path],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const match = /^100(?:644|755) blob ([a-f0-9]+) +([0-9]+)\t/.exec(line);
  if (!match) throw new Error(file + ": expected a regular file committed to Git");
  const media = { file, oid: match[1], size: Number(match[2]) };
  if (media.size < min || media.size > max) throw new Error(file + ": expected " + min + " to " + max + " bytes");
  const bytes = await mediaBytes(cwd, post, media);
  if (kind === "captions") checkCaptions(bytes, ext);
  else media.aspectRatio = checkVisual(resolve(cwd, path), bytes, ext, channel);
  media.contentType = { ".mp4": "video/mp4", ".png": "image/png", ".vtt": "text/vtt", ".srt": "text/plain" }[ext] ?? "image/jpeg";
  return media;
}

export async function inspectMedia(cwd, post, channel, cp) {
  const check = (kind, file) => inspect(cwd, post, channel, kind, file);
  const assets = [];
  for (const item of cp.images ?? [cp.video]) {
    const asset = await check(cp.images ? "image" : "video", item.file);
    asset.alt = item.alt;
    for (const key of ["captions", "thumbnail"]) {
      if (item[key]) asset[key] = await check(key, item[key]);
    }
    assets.push(asset);
  }
  return assets;
}
