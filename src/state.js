import { randomUUID } from "node:crypto";
import fs, { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * The publish log: one JSON line per event in `state/published.jsonl`,
 * committed to the content repo. Git is the single source of truth for what
 * has been posted (LinkedIn does not let an app read its own posts back).
 *
 * Statuses:
 *   processing  uploaded media awaiting processing
 *   intent     written and pushed right before a publish attempt
 *   published  the post exists on the platform (id/url when known)
 *   failed     an attempt failed; bound to `at`, three of them give up
 *   skipped    overdue beyond the due window; bound to `at`
 *
 * A `published` line ends the (file, channel) for good, whatever `at` says
 * later. `failed`/`skipped` carry `at`, so re-dating a post re-arms it.
 */

export const MAX_FAILURES = 3;

export function parseState(content) {
  const entries = [];
  const lines = content.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      entries.push(JSON.parse(line));
    } catch {
      throw new Error(`state file line ${i + 1} is not valid JSON`);
    }
  });
  return entries;
}

export function serializeEntry(entry) {
  return JSON.stringify(entry) + "\n";
}

function forKey(entries, file, channel) {
  // Filesystems can return decomposed names for composed Git paths.
  // Keep the original spelling for pairing intents with their own results.
  const key = file.normalize();
  return entries.filter((e) => e.channel === channel && e.file?.normalize() === key);
}

/**
 * Derives what should happen for a (file, channel) at a given `at`.
 * @returns {{ status: 'published'|'blocked'|'given_up'|'skipped'|'pending', entry?: object, failures: number }}
 */
export function resolveStatus(entries, file, channel, at) {
  const own = forKey(entries, file, channel);
  const open = openIntents(own).at(-1);
  if (open) return { status: "blocked", entry: open, failures: 0 };
  const published = own.find((e) => e.status === "published");
  if (published) return { status: "published", entry: published, failures: 0 };

  const failures = own.filter((e) => e.status === "failed" && e.at === at).length;
  if (failures >= MAX_FAILURES) return { status: "given_up", failures };

  const skipped = own.find((e) => e.status === "skipped" && e.at === at);
  if (skipped) return { status: "skipped", entry: skipped, failures };

  return { status: "pending", failures };
}

/** State lines whose file no longer exists in the queue. */
export function orphanedEntries(entries, files) {
  const known = new Set(files.map(file => file.normalize()));
  return entries.filter((e) => !known.has(e.file?.normalize()));
}

export function openIntents(entries) {
  const pending = new Map();
  const legacyResults = new Set();
  for (const e of entries) {
    const key = JSON.stringify([e.file, e.channel, e.attemptId]);
    if (e.status === "intent") {
      if (!pending.has(key)) pending.set(key, []);
      pending.get(key).push(e);
    } else if (["published", "failed", "resolved", "resolved_partial"].includes(e.status)) {
      // Old logs paired results by append order. A replay of the exact
      // same legacy line cannot settle a later intent.
      if (e.attemptId === undefined && e.ts) {
        const line = JSON.stringify(e);
        if (legacyResults.has(line)) continue;
        legacyResults.add(line);
      }
      const intents = pending.get(key);
      const last = intents?.at(-1);
      if (last && (!last.at || !e.at || e.at === last.at)) intents.pop();
    }
  }
  return [...pending.values()].flat();
}

// Git arbitrates pushes from separate clones. Writers sharing one checkout
// also share the index and could otherwise commit each other's intents.
export async function withCheckoutLock(cwd, action) {
  const lock = join(cwd, ".postkasten-write.lock");
  await mkdir(lock);
  try {
    return await action();
  } finally {
    await rmdir(lock);
  }
}

// Called under the checkout lock. Keep the last complete log on disk until
// the replacement is flushed, including when a write runs out of space.
export async function appendState(path, entry) {
  let content = "";
  let mode = 0o600;
  const stat = await fs.lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stat) {
    if (!stat.isFile()) throw new Error("state must be a regular file");
    mode = stat.mode & 0o777;
    content = await fs.readFile(path, "utf8");
  }
  if (content && !content.endsWith("\n")) content += "\n";
  const temp = path + "." + randomUUID();
  const handle = await fs.open(temp, "wx", mode);
  try {
    try {
      await handle.writeFile(content + serializeEntry(entry));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, path);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}
