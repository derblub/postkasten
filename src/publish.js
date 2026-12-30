import { notification } from "./notification-text.js";
import { VideoPending } from "./processing.js";
import { checkAccount } from "./accounts.js";
import { createHash, randomUUID } from "node:crypto";
import { sessionX } from "./x/auth.js";
import { gitStore } from "./x/store.js";
import { createX, XWait } from "./x/client.js";
import { analyzeX, reservation, localDay } from "./x/policy.js";
import { join } from "node:path";
import { createLinkedIn, postUrl as linkedinUrl } from "./linkedin/client.js";
import { mediaBytes, mediaLabel } from "./media.js";
import { createBluesky, postUrl as blueskyUrl } from "./bluesky/client.js";
import { prepareBluesky, prepareLinkedIn } from "./prepare.js";
import { fetchImage, fetchOg } from "./og.js";
import { withCheckoutLock, parseState, resolveStatus, appendState, MAX_FAILURES } from "./state.js";
import { linkedinVersion, reloadConfig } from "./config.js";
import { formatLocal, isDue, overdueHours } from "./schedule.js";
import { validate, readOptional } from "./validate.js";

/**
 * Publishes every due post. See docs/ci.md for the guarantees:
 * git preflight before anything is posted, candidates re-read from the synced
 * tree, an `intent` line pushed before each attempt, a `published` line pushed
 * right after, one failure never blocks the other candidates, a create request
 * with an unknown outcome leaves the intent open.
 *
 * @param {object} o
 * @param {string} o.cwd
 * @param {object} o.config
 * @param {ReturnType<import('./config.js').credentials>} o.creds
 * @param {number} o.nowMs
 * @param {object} o.git            createGit() or createNullGit()
 * @param {Function} o.notify       createNotifier()
 * @param {Function} o.fetch        fetch for the platform APIs (fake in dry runs)
 * @param {Function} o.fetchResource fetch for OG pages and images (omit for offline previews)
 * @param {boolean} o.dryRun
 * @param {Function} o.log
 */
export async function publish(options) {
  if (options.dryRun) return publishQueue(options);
  return withCheckoutLock(options.cwd, () => publishQueue(options));
}

async function publishQueue({ cwd, config, creds, nowMs, git, notify: send, fetch: apiFetch, fetchResource, dryRun = false, log = () => {}, visibility = "PUBLIC", store = gitStore }) {
  const summary = { published: [], failed: [], skipped: [], blocked: [], givenUp: [], invalid: [], invalidDue: [], disabled: [], candidates: 0 };
  // Delivery errors affect the command result, never the state of a post.
  let notificationSettings = config;
  const notify = async (event, message) => {
    try {
      if (await send(notification(notificationSettings, event, message)) === false && creds.ntfyTopic) summary.notificationFailed = true;
    } catch {
      log("notification delivery failed");
      summary.notificationFailed = true;
    }
  };
  const initial = config;
  let notifyOnSuccess;
  function applyNotificationSettings(settings) {
    notificationSettings = settings;
    notifyOnSuccess = settings.notifyOnSuccess !== false;
    if (settings.notificationsRequired && !creds.ntfyTopic && !summary.notificationFailed) {
      log("NTFY_TOPIC is required by notificationsRequired");
      summary.notificationFailed = true;
    }
  }
  applyNotificationSettings(initial);
  async function refreshConfig() {
    const fresh = await reloadConfig(cwd, initial);
    applyNotificationSettings(fresh);
    return fresh;
  }
  const enabled = new Set(config.channels);
  const statePath = join(cwd, config.stateFile);
  const clock = () => dryRun ? nowMs : Date.now();
  const now = new Date(nowMs).toISOString();

  // A concurrent edit can disable the channel, change the destination, or
  // lower a limit. Never continue under a stale policy after a Git sync.
  async function checkPolicy(channel) {
    if (dryRun) return;
    const fresh = await refreshConfig();
    const keys = ["branch", "stateFile", "postsDir", "rulesFile", "timezone", "dueWindowHours"];
    if (channel === "x") keys.push("xAccounts");
    if (channel === "bluesky") keys.push("bskyService");
    if (channel === "linkedin") keys.push("linkedinVersion");
    if (!fresh.channels.includes(channel) ||
        fresh.expectedAccounts?.[channel] !== config.expectedAccounts?.[channel] ||
        keys.some(key => JSON.stringify(fresh[key]) !== JSON.stringify(config[key]))) {
      throw new XWait(channel + " policy changed during sync");
    }
  }

  // Reads queue and state from the working tree. Runs once to decide whether
  // git is needed at all and again after preflight synced the tree to origin;
  // only the second pass is reported and published.
  const collect = async () => {
    const { problems, posts } = await validate({ cwd, config, online: false });
    const errorsOf = (file) => problems.filter((p) => p.file === file && p.level === "error").map((p) => p.message);
    const invalid = [...new Set(problems.filter((p) => p.level === "error").map((p) => p.file))].map((file) => ({ file, errors: errorsOf(file) }));
    const invalidFiles = new Set(invalid.map((i) => i.file));
    const state = parseState(await readOptional(statePath));
    const pass = { state, invalid, invalidDue: [], blocked: [], givenUp: [], disabled: [], candidates: [] };
    for (const post of posts) {
      if (!isDue(post.atMs, nowMs)) continue;
      if (invalidFiles.has(post.file)) {
        // Past the due window it will never be posted; only the log lists it then.
        const open = overdueHours(post.atMs, nowMs) <= config.dueWindowHours && Object.keys(post.channels).some((ch) => enabled.has(ch) && !["published", "skipped", "given_up"].includes(resolveStatus(state, post.file, ch, post.at).status));
        if (open) pass.invalidDue.push({ file: post.file, errors: errorsOf(post.file) });
        continue;
      }
      for (const channel of Object.keys(post.channels)) {
        const status = resolveStatus(state, post.file, channel, post.at);
        if (!enabled.has(channel)) {
          if (status.status !== "published") pass.disabled.push({ file: post.file, channel });
          continue;
        }
        if (status.status === "published" || status.status === "skipped") continue;
        if (status.status === "blocked") pass.blocked.push({ file: post.file, channel, since: status.entry.ts });
        else if (status.status === "given_up") pass.givenUp.push({ file: post.file, channel });
        else pass.candidates.push({ post, channel, failures: status.failures });
      }
    }
    return pass;
  };

  // Anything to post or to report is decided on the synced tree: a stale
  // checkout must neither post again nor raise a false alarm.
  let pass = await collect();
  if (pass.candidates.length || pass.blocked.length || pass.invalidDue.length) {
    try {
      await git.preflight();
      if (!dryRun) {
        // checkout -B can preserve staged or unstaged edits when HEAD
        // already matches origin. A missing published line would re-arm a post.
        if (git.isClean && !await git.isClean([config.stateFile])) {
          throw new Error(`uncommitted changes to ${config.stateFile}`);
        }
        const fresh = await refreshConfig();
        // The Git client and state path are already bound to this run.
        if (fresh.branch !== config.branch || fresh.stateFile !== config.stateFile) {
          throw new Error("branch or stateFile changed during sync, restart publish");
        }
        config = fresh;
        // A sync may narrow this run, never opt it into another channel.
        for (const channel of enabled) if (!fresh.channels.includes(channel)) enabled.delete(channel);
      }
    } catch (err) {
      log(err.message);
      await notify("preflight", { title: "git preflight failed", priority: "high", tags: ["rotating_light"], message: err.message });
      throw err;
    }
    pass = await collect();
  }
  const { state, candidates } = pass;
  for (const { file, errors } of pass.invalid) {
    summary.invalid.push(file);
    log(`skipping ${file}: ${errors.join("; ")}`);
  }
  summary.invalidDue = pass.invalidDue.map((i) => i.file);
  for (const d of pass.disabled) {
    summary.disabled.push(d);
    log(`waiting: ${d.file} ${d.channel} (channel not enabled in config)`);
  }
  for (const b of pass.blocked) {
    summary.blocked.push({ file: b.file, channel: b.channel });
    log(`blocked: ${b.file} ${b.channel} has an open intent from ${b.since}`);
  }
  summary.givenUp.push(...pass.givenUp);
  summary.candidates = candidates.length;

  if (pass.invalidDue.length) {
    await notify("invalid", {
      title: "due post is invalid",
      priority: "high",
      tags: ["warning"],
      message: pass.invalidDue.map((i) => `${i.file}: ${i.errors.join("; ")}`).join("\n") + "\nNot posted. Fix it (postkasten validate); the next run posts it.",
    });
  }
  if (summary.blocked.length) {
    await notify("intent", {
      title: "open intent",
      priority: "high",
      tags: ["warning"],
      message: summary.blocked.map((b) => `${b.file} (${b.channel}) has an intent without a result. Check the platform and run: postkasten resolve ${b.file} ${b.channel} --published <id> | --drop`).join("\n"),
    });
  }
  if (!candidates.length) {
    log("nothing due");
    return summary;
  }

  // `recheck` runs on origin's tree before the line is appended again after a
  // rejected push, and throws when the line no longer applies.
  let treeChanged = false;
  const appendEvent = async (entry, recheck) => {
    const line = { ...entry, ts: new Date().toISOString() };
    state.push(line);
    if (dryRun) {
      log(`[dry run] state += ${JSON.stringify(line)}`);
      return;
    }
    const append = () => appendState(statePath, line);
    await append();
    await git.commitAndPush([config.stateFile], `${entry.status}: ${entry.channel} ${entry.file}`, async () => {
      treeChanged = true;
      // Results and already accepted events also see the synced requirement.
      await refreshConfig();
      const latest = parseState(await readOptional(statePath));
      const sameKey = e => e.file === line.file && e.channel === line.channel;
      const remote = latest.filter(sameKey);
      // A successful push can lose its acknowledgement. Never replay its
      // result over a later attempt, or dispatch on an ambiguous intent.
      if (remote.some(e => e.attemptId === line.attemptId && e.status === line.status && e.id === line.id)) {
        if (line.status === "intent") throw new Error("intent already on origin, check before resolving");
        // A checkpoint can be followed by another publisher's intent.
        // Resume from the synced log on the next run instead of proceeding.
        if (line.status === "processing") throw new XWait("processing already on origin");
        return false;
      }
      await recheck?.();
      const before = state.slice(0, -1).filter(sameKey);
      if (JSON.stringify(remote) !== JSON.stringify(before)) {
        throw new Error(`${line.file} ${line.channel} history changed on origin`);
      }
      await append();
    });
  };

  // Another run (or an edit) pushed while we prepared: post only if the
  // (file, channel) is still pending and the post is unchanged on origin.
  const stillPending = (post, channel) => async () => {
    await checkPolicy(channel);
    const { problems, posts } = await validate({ cwd, config, online: false });
    const fresh = posts.find((p) => p.file === post.file);
    const unchanged = fresh && fresh.at === post.at && JSON.stringify(fresh.channels[channel]) === JSON.stringify(post.channels[channel])
      && !problems.some((p) => p.file === post.file && p.level === "error");
    if (!unchanged && channel === "x") throw new XWait("post changed on origin");
    if (!unchanged) throw new Error(`${post.file} changed on origin during the run`);
    const latest = parseState(await readOptional(statePath));
    const { status } = resolveStatus(latest, post.file, channel, post.at);
    if (channel === "x" && !reservation(fresh.channels.x, config, latest, clock())) {
      throw new XWait("daily or link limit");
    }
    if (channel === "x" && status !== "pending") throw new XWait("post state changed on origin");
    if (status !== "pending") throw new Error(`${post.file} ${channel} is ${status} on origin`);
  };

  // Read-only work is cached per run: one login per channel, one fetch per URL.
  // Rejections are cached too, so a bad credential is tried once, not per post.
  const cache = new Map();
  const once = (key, fn) => {
    if (!cache.has(key)) cache.set(key, fn());
    return cache.get(key);
  };

  const reported = new Set();
  const wait = (post, channel, reason) => {
    (summary.waiting ??= []).push({ file: post.file, channel, reason });
    if (!reported.has(reason)) log("waiting: " + post.file + " " + channel + " " + reason);
    reported.add(reason);
  };

  for (const { post, channel, failures } of candidates) {
    try {
      if (channel === "bluesky" && initial.bskyService !== config.bskyService) {
        throw new XWait("Bluesky service changed during sync");
      }
      if (channel === "x") {
        if (config.xError) {
          summary.invalidDue.push(post.file);
          continue;
        }
        const account = post.channels.x.account;
        const before = initial.xAccounts?.[account];
        const current = config.xAccounts[account];
        if (before?.userId !== current.userId) {
          throw new XWait("X account changed during sync");
        }
        if (current.daily > before.daily || current.links > before.links) {
          throw new XWait("X limit increased during sync");
        }
        await checkPolicy(channel);
      }
      if (treeChanged) {
        await stillPending(post, channel)();
        state.splice(0, state.length, ...parseState(await readOptional(statePath)));
      }
    } catch (error) {
      if (error instanceof XWait) wait(post, channel, error.message);
      else {
        summary.failed.push({ file: post.file, channel, error: error.message });
        log("skipping stale candidate: " + error.message);
      }
      continue;
    }
    const cp = post.channels[channel];
    const account = channel === "x" ? "/" + cp.account : "";
    const label = `${post.file} (${channel}${account}, ${formatLocal(post.atMs, config.timezone)})`;
    const resolveHint = `postkasten resolve ${post.file} ${channel}`;

    // Preparation events precede the intent. Give them the same identity
    // without writing an intent until creation is actually possible.
    const attemptId = randomUUID();
    const record = (event, recheck) => appendEvent({ ...event, attemptId }, recheck);
    const hours = overdueHours(post.atMs, nowMs);
    if (hours > config.dueWindowHours) {
      try {
        await record({ file: post.file, channel, status: "skipped", at: post.at, reason: `overdue ${hours.toFixed(1)}h` },
          stillPending(post, channel));
      } catch (error) {
        if (!(error instanceof XWait)) throw error;
        wait(post, channel, error.message);
        continue;
      }
      summary.skipped.push({ file: post.file, channel });
      log(`skipped ${label}: overdue ${hours.toFixed(1)} h`);
      await notify("skipped", { title: "post skipped", priority: "default", tags: ["hourglass"], message: `${label} was ${hours.toFixed(1)} h overdue and was not posted. Re-date it to post it.` });
      continue;
    }

    // A definite preparation failure can carry a cooldown. Unknown create
    // outcomes still block indefinitely and overdue posts still get skipped.
    const cooldown = state.findLast(e => e.status === "failed" && e.channel === channel &&
      e.at === post.at && Number.isSafeInteger(e.retryAt) && e.retryAt <= 8.64e15 &&
      e.retryAt > clock() && e.file?.normalize() === post.file.normalize());
    if (cooldown) {
      wait(post, channel, "Retry-After " + new Date(cooldown.retryAt).toISOString());
      continue;
    }

    const fail = async (err, recheck) => {
      const n = failures + 1;
      log(`failed ${label}: ${err.message}`);
      try {
        const discard = channel === "x" && err.failedMediaId ? { failedMediaId: err.failedMediaId } : {};
        const delay = err.retryAt ? { retryAt: err.retryAt } : {};
        await record({ file: post.file, channel, status: "failed", at: post.at, error: err.message, ...discard, ...delay }, recheck);
      } catch (stateErr) {
        if (stateErr instanceof XWait) throw stateErr;
        await notify("failedState", { title: "state lost", priority: "high", tags: ["rotating_light"], message: `${label} failed (${err.message}) and the failed line could not be pushed: ${stateErr.message}` });
        throw stateErr;
      }
      summary.failed.push({ file: post.file, channel, error: err.message });
      await notify(n >= MAX_FAILURES ? "exhausted" : "failed", {
        title: n >= MAX_FAILURES ? `giving up on ${channel}` : `${channel} failed (${n}/${MAX_FAILURES})`,
        priority: "high",
        tags: ["x"],
        message: `${label}\n${err.message}${n >= MAX_FAILURES ? "\nNo more attempts. Fix the cause and re-date the post." : ""}`,
      });
    };

    const slot = channel === "x" ? reservation(cp, config, state, clock()) : undefined;
    if (slot === null) {
      wait(post, channel, "daily or link limit");
      continue;
    }

    // Everything that cannot create a post happens before the intent.
    let card, image, session, body, dup, videoKey, resume;
    try {
      if (channel === "x") {
        const { text } = analyzeX(cp);
        card = { title: "X " + cp.account + " " + (cp.link ?? mediaLabel(cp)) };
        if (dryRun) log("[dry run] " + card.title);
        try {
          session = await once("x/" + cp.account, async () => dryRun
            ? { client: createX({ fetch: apiFetch, token: "dry" }) }
            : sessionX({ app: creds.x, fetch: apiFetch, userId: slot.userId, store: store(cwd, config, slot.userId) }));
        } catch (error) {
          // A connection problem belongs to the account, not the post.
          summary.failed.push({ file: post.file, channel, error: error.message });
          log(label + " " + error.message);
          await once("notify/x/" + cp.account, () => notify("xLogin", {
            title: "X " + cp.account, priority: "high", message: error.message,
          }));
          continue;
        }
        body = { text };
        if (cp.assets) {
          const media_ids = [];
          for (const asset of cp.assets) {
            const job = state.findLast(e => e.status === "processing" && e.channel === "x" &&
              e.userId === slot.userId && e.file === post.file && e.oid === asset.oid && e.at === post.at &&
              (!e.expires || e.expires > clock()));
            const resume = job && !state.some(e => e.channel === "x" && e.failedMediaId === job.id) ? job : undefined;
            const checkpoint = (id, seconds) => record({
              file: post.file, channel, at: post.at, userId: slot.userId, status: "processing", oid: asset.oid, id,
              expires: Number.isSafeInteger(seconds) ? clock() + seconds * 1000 : null,
            }, stillPending(post, channel)).catch(error => {
              // A state conflict must never become an upload failure on the new tree.
              if (error instanceof XWait) throw error;
              throw new CheckpointError(error.message, { cause: error });
            });
            media_ids.push(await session.client.upload(asset, await mediaBytes(cwd, post.file, asset), { resume, checkpoint }));
          }
          body.media = { media_ids };
        }
      } else {
        const login = async () => channel === "bluesky"
          ? await once("bluesky", () => loginBluesky(creds, config, apiFetch))
          : await once("linkedin", () => loginLinkedIn(creds, config, apiFetch));
        if (!dryRun && (initial.expectedAccounts?.[channel] || config.expectedAccounts?.[channel])) {
          try {
            session = await login();
            // A sync cannot silently remove a caller's account restriction.
            checkAccount(initial, channel, session);
            checkAccount(config, channel, session);
          } catch (error) {
            const message = `${channel} account verification failed: ${error.message}`;
            summary.failed.push({ file: post.file, channel, error: message });
            wait(post, channel, message);
            await once("notify/" + channel, () => notify("verification", {
              title: "account verification failed", priority: "high", message,
            }));
            continue;
          }
        }
        if (cp.link && dryRun && !fetchResource) {
          card = { title: cp.title ?? cp.link, description: cp.description ?? "" };
          log("[dry run] offline card placeholder for " + cp.link);
        } else if (cp.link) {
          const needOg = cp.title === undefined || cp.description === undefined || cp.image === undefined;
          const og = needOg ? await once(`og ${cp.link}`, () => fetchOg(cp.link, fetchResource)) : {};
          card = { title: cp.title ?? og.title, description: cp.description ?? og.description, image: cp.image ?? og.image };
          if (!card.title) throw new Error(`${cp.link} has no og:title`);
          image = card.image ? await once(`image ${card.image}`, () => fetchImage(card.image, fetchResource)) : null;
        } else {
          card = { title: mediaLabel(cp) };
          if (dryRun) log("[dry run] " + card.title);
        }
        session ??= await login();
        const read = asset => mediaBytes(cwd, post.file, asset);
        if (cp.video && !dryRun) {
          const [asset] = cp.assets;
          // Include everything baked into the upload, but keep the account out of the log.
          videoKey = createHash("sha256").update(JSON.stringify([
            session.personUrn ?? session.did, channel === "bluesky" ? config.bskyService : null,
            asset.oid, asset.captions?.oid, asset.thumbnail?.oid, cp.lang,
          ])).digest("hex");
          const latest = state.findLast(e => e.channel === channel && e.file === post.file && e.at === post.at);
          if (latest?.status === "processing" && latest.videoKey === videoKey) resume = latest.id;
        }
        const options = { session, cp, read, card, image, visibility, now, resume };
        if (channel === "bluesky") ({ body, dup } = await prepareBluesky(options));
        else body = await prepareLinkedIn(options);
      }
    } catch (err) {
      if (err instanceof XWait) {
        wait(post, channel, err.message);
        continue;
      }
      if (err instanceof VideoPending && err.id && videoKey) {
        if (!resume) {
          try {
            await record({ file: post.file, channel, at: post.at, status: "processing", videoKey, id: err.id },
              stillPending(post, channel));
          } catch (error) {
            if (!(error instanceof XWait)) throw error;
            wait(post, channel, error.message);
            continue;
          }
        }
        wait(post, channel, "video processing");
        continue;
      }
      if (err instanceof CheckpointError) throw err;
      // A failed upload must never close another publisher's open intent.
      try { await fail(err, stillPending(post, channel)); }
      catch (error) {
        if (!(error instanceof XWait)) throw error;
        wait(post, channel, error.message);
      }
      continue;
    }

    try {
      await checkPolicy(channel);
      if (slot && slot.day !== localDay(clock(), config.timezone)) throw new XWait("day changed during upload");
      await record({ file: post.file, channel, status: "intent", at: post.at, ...slot }, stillPending(post, channel));
    } catch (err) {
      if (err instanceof XWait) {
        wait(post, channel, err.message);
        continue;
      }
      log(`cannot write intent, stopping: ${err.message}`);
      await notify("push", { title: "cannot push state", priority: "high", tags: ["rotating_light"], message: err.message });
      throw err;
    }

    if (slot && slot.day !== localDay(clock(), config.timezone)) {
      await record({ file: post.file, channel, at: post.at, status: "resolved", note: "day changed before dispatch" });
      wait(post, channel, "day changed before dispatch");
      continue;
    }
    let result;
    try {
      if (channel === "x") {
        const key = createHash("sha256").update(JSON.stringify([slot.userId, post.file, post.at, body])).digest("hex");
        const id = await session.client.createPost(body, key);
        result = { id, url: "https://x.com/i/status/" + id };
      } else if (channel === "bluesky") {
        const { uri } = dup ?? await session.client.createPost(body);
        const url = blueskyUrl(uri, session.handle);
        if (!url || typeof uri !== "string" || !uri.startsWith(`at://${session.did}/`)) {
          throw new Error("Bluesky returned no valid post URI for this account");
        }
        result = { id: uri, url, ...(dup ? { duplicate: true } : {}) };
      } else {
        const urn = await session.client.createPost(body);
        if (!/^urn:li:(?:share|ugcPost|activity):[a-zA-Z0-9_-]+$/.test(urn)) {
          throw new Error("LinkedIn returned no valid post id (x-restli-id)");
        }
        result = { id: urn, url: linkedinUrl(urn) };
      }
    } catch (err) {
      if (isRejection(err)) {
        await fail(err);
        continue;
      }
      // The create request may have succeeded: keep the intent open, never retry blindly.
      log(`outcome unknown ${label}: ${err.message}`);
      summary.failed.push({ file: post.file, channel, error: err.message, note: "outcome unknown, intent left open" });
      await notify("unknown", {
        title: `${channel} outcome unknown`,
        priority: "high",
        tags: ["warning"],
        message: `${label}\n${err.message}\nThe post may exist. Check ${channel} and run: ${resolveHint} --published <id> | --drop`,
      });
      continue;
    }

    try {
      await record({ file: post.file, channel, status: "published", at: post.at, id: result.id, url: result.url, ...(result.duplicate ? { note: "already on the platform" } : {}) });
    } catch (stateErr) {
      log(`published ${label} but cannot push state, stopping: ${stateErr.message}`);
      await notify("publishedState", {
        title: "state lost",
        priority: "high",
        tags: ["rotating_light"],
        click: result.url ?? undefined,
        message: `${label} is live (${result.url ?? result.id}) but the published line could not be pushed: ${stateErr.message}\nRun: ${resolveHint} --published ${result.id}\nthen commit and push ${config.stateFile}.`,
      });
      throw stateErr;
    }
    summary.published.push({ file: post.file, channel, ...result });
    log(`published ${label}: ${result.url ?? result.id}`);
    if (notifyOnSuccess) {
      await notify("published", { title: `Posted on ${channel}`, tags: ["mailbox_with_mail"], message: `${card.title}\n${result.url ?? ""}`.trim(), click: result.url ?? undefined });
    }
  }
  return summary;
}

class CheckpointError extends Error {}

/** An HTTP answer that proves nothing was created (4xx except timeout and rate limit). */
function isRejection(err) {
  const s = err?.status;
  return typeof s === "number" && s >= 400 && s < 500 && s !== 408 && s !== 429;
}

async function loginLinkedIn(creds, config, apiFetch) {
  const client = createLinkedIn({ fetch: apiFetch, token: creds.linkedin.token, version: linkedinVersion(creds, config) });
  const { personUrn } = await client.userinfo();
  return { client, personUrn };
}

async function loginBluesky(creds, config, apiFetch) {
  const client = createBluesky({ fetch: apiFetch, service: config.bskyService });
  const { handle, did } = await client.login(creds.bluesky.handle, creds.bluesky.appPassword);
  return { client, handle, did };
}
