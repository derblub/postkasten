import { findUrls } from "../text/facets.js";
import { formatLocal } from "../schedule.js";

// Aliases identify configured accounts in Markdown and x-login.
export const alias = /^[a-z][a-z0-9_]{0,31}$/;

export function checkAccounts(accounts) {
  if (!accounts || typeof accounts !== "object" || Array.isArray(accounts) || !Object.keys(accounts).length) {
    throw new Error("xAccounts must contain at least one account");
  }
  const ids = new Set();
  for (const [name, a] of Object.entries(accounts)) {
    if (!alias.test(name) || !a || Object.keys(a).some(k => !["userId", "daily", "links"].includes(k))
      || typeof a.userId !== "string" || !/^[1-9]\d{0,18}$/.test(a.userId) || ids.has(a.userId)
      || !Number.isSafeInteger(a.daily) || a.daily < 0 || !Number.isSafeInteger(a.links) || a.links < 0 || a.links > a.daily) {
      throw new Error("xAccounts." + name + " requires a unique numeric userId string and integer limits 0 <= links <= daily");
    }
    ids.add(a.userId);
  }
}

// URL detection deliberately includes bare domains, even on media posts.
// Prefer an extra cost warning to assuming an unfamiliar TLD is free.
const url = /https?:\/\/[^\s<>]+|(?<![\p{L}\p{M}\d-])(?:[\p{L}\p{M}\d-]+[.。．｡])+(?:xn--[a-z0-9-]+|[\p{L}\p{M}]{2,})(?:[/?#][^\s<>]*)?/giu;
const single = /[\u0000-\u10ff\u2000-\u200d\u2010-\u201f\u2032-\u2037]/u;

export function analyzeX(cp) {
  let text = cp.text.normalize("NFC");
  const link = cp.link && URL.parse(cp.link);
  const sameLink = u => u.url === cp.link || (link && URL.parse(u.url)?.href === link.href);
  if (cp.link && !findUrls(text).some(sameLink) && !text.split(/\s+/).includes(cp.link)) {
    text += "\n" + cp.link;
  }
  let length = 0, linked = false;
  const rest = text.replace(url, match => {
    linked = true;
    length += 23;
    // Keep punctuation outside the shortened URL, including an unmatched
    // closing parenthesis, while preserving balanced parentheses in paths.
    const raw = match.replace(/\p{Extended_Pictographic}.*$/u, "");
    const scheme = /^https?:\/\//i.test(raw) ? "" : "https://";
    const target = scheme + raw.replace(/^https?:/i, s => s.toLowerCase());
    const parsed = findUrls(target)[0];
    return parsed ? match.slice(parsed.url.length - scheme.length) : "";
  });
  for (const [unit] of rest.matchAll(/\p{RGI_Emoji}|./gsv)) {
    length += unit.length === 1 && single.test(unit) ? 1 : 2;
  }
  return { text, linked, length };
}

export const localDay = (ms, timezone) => formatLocal(ms, timezone).split(" ")[1];

// Reserve on intent, even for an unknown result or rejected request. Count
// by numeric user ID so renaming a local alias never resets the allowance.
export function reservation(cp, config, state, ms) {
  const { userId, daily, links } = config.xAccounts[cp.account];
  const day = localDay(ms, config.timezone);
  const linked = analyzeX(cp).linked;
  const used = state.filter(e => e.channel === "x" && e.status === "intent" && e.userId === userId && e.day === day);
  if (used.length >= daily || (linked && used.filter(e => e.linked).length >= links)) return null;
  return { day, userId, linked, account: cp.account };
}
