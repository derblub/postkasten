import { notification } from "../notification-text.js";
import { checkAccount } from "../accounts.js";
import { sessionX } from "../x/auth.js";
import { gitStore } from "../x/store.js";
import { join } from "node:path";
import { createLinkedIn, introspectToken } from "../linkedin/client.js";
import { createBluesky } from "../bluesky/client.js";
import { parseState, openIntents } from "../state.js";
import { readOptional, validate } from "../validate.js";
import { linkedinVersion } from "../config.js";
import { context, log, out } from "./context.js";

export const usage = "doctor                   check credentials, LinkedIn and X token expiry, API version age, open intents";

const WARN_DAYS = [14, 7, 3, 1];

/**
 * Daily doctor runs warn once at 14, 7, 3 and 1 days left (by `Math.ceil`),
 * and on every run within the last day. `urgent` from 3 days on.
 * @returns {{ days: number, priority: "high" | "urgent" } | null}
 */
export function expiryWarning(days) {
  const left = Math.max(0, Math.ceil(days));
  if (!(days <= 1 || WARN_DAYS.includes(left))) return null;
  return { days: left, priority: days <= 3 ? "urgent" : "high" };
}

export async function run(_args, getContext = context, fetch = globalThis.fetch, store = gitStore) {
  const { cwd, config, creds, notify } = await getContext();
  const findings = [];
  const problems = [];
  let deliveryFailed = false;

  const enabled = new Set(config.channels);

  // LinkedIn token
  if (!enabled.has("linkedin")) findings.push("LinkedIn channel disabled in config, not checked");
  else if (!creds.linkedin.token) problems.push("LINKEDIN_ACCESS_TOKEN is not set");
  else if (!creds.linkedin.clientId || !creds.linkedin.clientSecret) findings.push("LinkedIn token set; expiry unknown without LINKEDIN_CLIENT_ID/SECRET");
  else {
    try {
      const info = await introspectToken({ fetch, clientId: creds.linkedin.clientId, clientSecret: creds.linkedin.clientSecret, token: creds.linkedin.token });
      if (info.active !== true || info.expires_at * 1000 <= Date.now()) {
        problems.push("LinkedIn token is no longer active. Run: postkasten linkedin auth");
      } else {
        const days = (info.expires_at * 1000 - Date.now()) / 86_400_000;
        const when = new Date(info.expires_at * 1000).toISOString().slice(0, 10);
        findings.push(`LinkedIn token valid until ${when} (${days.toFixed(1)} days)`);
        const warning = expiryWarning(days);
        if (warning) {
          const delivered = await notify(notification(config, "expiry", {
            title: `LinkedIn token expires in ${warning.days} day(s)`,
            priority: warning.priority,
            tags: ["key"],
            message: `Valid until ${when}. Renew: postkasten linkedin auth, then update LINKEDIN_ACCESS_TOKEN in CI.`,
          }, when));
          if (delivered === false && creds.ntfyTopic) deliveryFailed = true;
        }
      }
    } catch (err) {
      problems.push(`LinkedIn introspection failed: ${err.message}`);
    }
  }

  // LinkedIn API version age
  let v, versionError;
  try {
    v = String(linkedinVersion(creds, config));
  } catch (err) {
    versionError = err.message;
  }
  const ageMonths = v && (new Date().getUTCFullYear() - Number(v.slice(0, 4))) * 12 + (new Date().getUTCMonth() + 1 - Number(v.slice(4)));
  if (!enabled.has("linkedin")) { /* nothing to check */ }
  else if (versionError) problems.push(versionError);
  else if (ageMonths >= 10) problems.push(`LinkedIn-Version ${v} is ${ageMonths} months old; versions are sunset after about a year. Bump linkedinVersion.`);
  else findings.push(`LinkedIn-Version ${v} (${ageMonths} months old)`);

  if (enabled.has("linkedin") && creds.linkedin.token && !versionError) {
    try {
      const client = createLinkedIn({ fetch, token: creds.linkedin.token, version: v });
      findings.push(checkAccount(config, "linkedin", await client.userinfo()));
    } catch (err) {
      problems.push("LinkedIn: " + err.message);
    }
  }

  // Bluesky
  if (!enabled.has("bluesky")) findings.push("Bluesky channel disabled in config, not checked");
  else try {
    const bsky = createBluesky({ fetch, service: config.bskyService });
    const identity = await bsky.login(creds.bluesky.handle, creds.bluesky.appPassword);
    findings.push(checkAccount(config, "bluesky", identity));
  } catch (err) {
    problems.push(`Bluesky: ${err.message}`);
  }

  if (enabled.has("x") && config.xError) problems.push(config.xError);
  else if (enabled.has("x")) {
    for (const [name, account] of Object.entries(config.xAccounts)) {
      try {
        const { userId } = account;
        const session = await sessionX({ app: creds.x, userId, store: store(cwd, config, userId), fetch, doctor: true });
        const when = new Date(session.expires).toISOString();
        findings.push("X " + name + (session.expired
          ? " access expired at " + when + ". Refresh pending on next publish, identity unchecked"
          : " identity verified, access expires at " + when));
      } catch (error) {
        problems.push("X " + name + ": " + error.message);
      }
    }
  }

  const queue = await validate({ cwd, config, online: false });
  for (const problem of queue.problems) {
    if (problem.level === "error" && problem.file !== "postkasten.config.json") {
      problems.push(problem.file + ": " + problem.message);
    }
  }

  // Open intents
  const intents = openIntents(parseState(await readOptional(join(cwd, config.stateFile))));
  for (const i of intents) problems.push(`open intent: ${i.file} ${i.channel} since ${i.ts}`);

  if (!creds.ntfyTopic) {
    if (config.notificationsRequired) problems.push("NTFY_TOPIC is required by notificationsRequired");
    else findings.push("NTFY_TOPIC not set: no notifications");
  }

  for (const f of findings) out(`✓ ${f}`);
  for (const p of problems) out(`✗ ${p}`);
  if (problems.length) {
    await notify(notification(config, "doctor", {
      title: "doctor", priority: "high", tags: ["stethoscope"], message: problems.join("\n"),
    }));
    process.exitCode = 1;
  } else if (deliveryFailed) {
    log("notification delivery failed");
    process.exitCode = 1;
  } else log("all good");
}
