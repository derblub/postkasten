import { isDeepStrictEqual } from "node:util";
import { buildFacets } from "../text/facets.js";
import { countGraphemes, truncateGraphemes } from "../text/graphemes.js";

export const BLUESKY_MAX_GRAPHEMES = 300;
export const BLUESKY_MAX_BYTES = 3000;
export const CARD_TITLE_MAX = 200;
export const CARD_DESCRIPTION_MAX = 300;

/**
 * An `app.bsky.feed.post` record with facets and a native embed or external link card.
 * `thumb` is the blob returned by uploadBlob (optional).
 */
export function buildRecord({ text, createdAt, lang = "en", link, title, description, thumb, embed }) {
  const graphemes = countGraphemes(text);
  if (graphemes > BLUESKY_MAX_GRAPHEMES) {
    throw new Error(`Bluesky text is ${graphemes} graphemes, limit is ${BLUESKY_MAX_GRAPHEMES}`);
  }
  if (Buffer.byteLength(text) > BLUESKY_MAX_BYTES) {
    throw new Error(`Bluesky text exceeds ${BLUESKY_MAX_BYTES} UTF-8 bytes`);
  }
  const record = {
    $type: "app.bsky.feed.post",
    text,
    createdAt,
    langs: [lang],
  };
  const facets = buildFacets(text);
  if (facets.length) record.facets = facets;
  if (embed) record.embed = embed;
  else if (link) {
    const external = { uri: link, title: clip(title ?? link, CARD_TITLE_MAX), description: clip(description ?? "", CARD_DESCRIPTION_MAX) };
    if (thumb) external.thumb = thumb;
    record.embed = { $type: "app.bsky.embed.external", external };
  }
  return record;
}

function clip(text, max) {
  const s = String(text).trim();
  return countGraphemes(s) > max ? truncateGraphemes(s, max - 1).trimEnd() + "…" : s;
}

/** Find a recent post with matching text and the same native embed or card URL. */
export function isDuplicate(recent, { text, link, embed, textOnly = false }) {
  return recent.find((p) => {
    if (p?.record?.text !== text) return false;
    if (textOnly) return !p.record.embed && !p.embed;
    const external = p.record.embed?.external ?? p.embed?.external;
    return (!embed || isDeepStrictEqual(p.record.embed, embed)) && (!link || external?.uri === link);
  }) ?? null;
}
