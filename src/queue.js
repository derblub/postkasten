import { alias } from "./x/policy.js";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { findUrls } from "./text/facets.js";
import { parseAt } from "./schedule.js";

export const CHANNELS = ["linkedin", "bluesky", "x"];
const CHANNEL_KEYS = new Set(["text", "link", "title", "description", "image", "lang", "images", "video"]);

/**
 * A post file: front matter with `at` and one block per channel, then a
 * `## <channel>` section with the text for that channel.
 *
 * @typedef {{ account?: string, link?: string, images?: object[], video?: object, title?: string, description?: string, image?: string, lang?: string, text: string }} ChannelPost
 * @typedef {{ file: string, at: string, atMs: number, offset: string, channels: Record<string, ChannelPost> }} Post
 */

/**
 * @param {string} source
 * @param {string} file  repo-relative path, used as the identity
 * @returns {Post}
 */
export function parsePost(source, file) {
  const { data, body } = parseFrontmatter(source);
  if (typeof data.at !== "string") throw new Error("`at` is missing");
  const { ms, offset } = parseAt(data.at);

  const sections = splitSections(body);
  const channels = {};
  for (const channel of CHANNELS) {
    const meta = data[channel];
    const text = sections[channel];
    if (meta === undefined && text === undefined) continue;
    if (meta === undefined) throw new Error(`section \`## ${channel}\` has no \`${channel}:\` block in the front matter`);
    if (typeof meta !== "object") throw new Error(`\`${channel}:\` must be a block with text: true, a link, images or video`);
    if (text === undefined) throw new Error(`\`${channel}:\` block has no \`## ${channel}\` section`);
    if (channel === "x") {
      if (!meta.account || !alias.test(meta.account)) throw new Error("x: specify a lowercase account alias");
      if (["title", "image", "description", "lang"].some(key => key in meta)) throw new Error("x: card overrides and lang are unsupported");
    }
    const accountKey = key => channel === "x" && key === "account";
    if ("text" in meta) {
      if (meta.text !== "true" || Object.keys(meta).some(key => key !== "text" && key !== "lang" && !accountKey(key))) {
        if (channel === "x") throw new Error("x: text-only posts require account and text: true");
        throw new Error(channel + ": text-only posts require text: true and allow only an optional lang");
      }
      if (findUrls(text.toLowerCase()).length) throw new Error(channel + ": text-only posts cannot contain a URL");
    } else if ("images" in meta || "video" in meta) {
      if (["link", "title", "image", "description"].some(key => key in meta) || ("images" in meta && "video" in meta)) {
        throw new Error(channel + ": choose exactly one of a link card, images or video");
      }
      const limit = channel === "linkedin" ? 20 : 4;
      if ("images" in meta && (!Array.isArray(meta.images) || !meta.images.length || meta.images.length > limit)) {
        throw new Error(channel + ": expected 1 to " + limit + " images");
      }
      if ("video" in meta && typeof meta.video !== "object") throw new Error(channel + ": video must be a block");
      const fields = ["file", "alt"];
      if (meta.video) {
        if (channel !== "x") fields.push("captions");
        if (channel === "linkedin") fields.push("thumbnail");
        if (meta.video.captions) new Intl.Locale(meta.lang ?? "en");
      }
      for (const item of meta.images ?? [meta.video]) {
        for (const key of Object.keys(item)) {
          if (!fields.includes(key) || !item[key].trim()) throw new Error(channel + ": invalid media field " + key);
        }
        if (channel === "x" && [...(item.alt ?? "")].length > 1000) throw new Error("x: alt exceeds 1000 characters");
        if (!item.file || !item.alt || item.alt.length > 4086) throw new Error(channel + ": media needs file and alt (1–4086 characters)");
      }
    } else if (!meta.link) throw new Error(`\`${channel}.link\` is missing`);
    for (const key of Object.keys(meta)) {
      if (!CHANNEL_KEYS.has(key) && !accountKey(key)) throw new Error(`unknown key \`${channel}.${key}\``);
    }
    if (!text.trim()) throw new Error(`section \`## ${channel}\` is empty`);
    channels[channel] = { ...meta, text: text.trim() };
  }
  for (const key of Object.keys(data)) {
    if (key !== "at" && !CHANNELS.includes(key)) throw new Error(`unknown front matter key \`${key}\``);
  }
  for (const name of Object.keys(sections)) {
    if (!CHANNELS.includes(name)) throw new Error(`unknown section \`## ${name}\``);
  }
  if (Object.keys(channels).length === 0) throw new Error("post has no channel");

  return { file, at: data.at.trim(), atMs: ms, offset, channels };
}

function splitSections(body) {
  const sections = Object.create(null);
  let current = null;
  for (const line of body.split(/\r?\n/)) {
    const m = /^##\s+(\S+)\s*$/.exec(line);
    if (m) {
      current = m[1].toLowerCase();
      if (Object.hasOwn(sections, current)) throw new Error(`duplicate section: ## ${current}`);
      sections[current] = "";
      continue;
    }
    if (current === null) {
      if (line.trim()) throw new Error("text before the first `## <channel>` heading");
      continue;
    }
    sections[current] += line + "\n";
  }
  return sections;
}

/**
 * Loads every `*.md` under the posts directory. Files that fail to parse are
 * returned under `errors`, so one broken file never blocks the others.
 * @returns {Promise<{ posts: Post[], errors: { file: string, error: string }[] }>}
 */
export async function loadQueue(cwd, postsDir) {
  const dir = join(cwd, postsDir);
  let names = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".md")).sort();
  } catch (err) {
    if (err.code === "ENOENT") return { posts: [], errors: [] };
    throw err;
  }
  const posts = [];
  const errors = [];
  const keys = new Map();
  for (const name of names) {
    const key = name.normalize();
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }
  for (const name of names) {
    const abs = join(dir, name);
    const file = relative(cwd, abs).split("\\").join("/");
    try {
      if (keys.get(name.normalize()) > 1) throw new Error("ambiguous Unicode filename");
      posts.push(parsePost(await readFile(abs, "utf8"), file));
    } catch (err) {
      errors.push({ file, error: err.message });
    }
  }
  posts.sort((a, b) => a.atMs - b.atMs || a.file.localeCompare(b.file));
  return { posts, errors };
}
