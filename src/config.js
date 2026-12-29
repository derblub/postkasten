import { isDeepStrictEqual } from "node:util";
import { checkAccounts } from "./x/policy.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const LINKEDIN_VERSION_PATTERN = /^\d{4}(?:0[1-9]|1[0-2])$/;

/**
 * `postkasten.config.json` in the content repo, with defaults. Credentials
 * never live here; they come from the environment (see `credentials`).
 */
export const DEFAULT_CONFIG = {
  timezone: "Europe/Vienna",
  dueWindowHours: 12,
  notificationsRequired: false,
  notifyOnSuccess: true,
  notificationProject: "postkasten",
  notificationLanguage: "en",
  notifyJobLink: false,
  linkedinVersion: "202609",
  bskyService: "https://bsky.social",
  branch: "main",
  channels: ["linkedin", "bluesky"],
  postsDir: "posts",
  stateFile: "state/published.jsonl",
  rulesFile: "rules/forbidden.txt",
  profileFile: "profile/bluesky.md",
  gitUser: { name: "postkasten", email: "postkasten@localhost" },
};

// Track caller overrides separately from the safety checks on the synced file.
const loaded = new WeakMap();

export async function reloadConfig(cwd, initial) {
  const snapshot = loaded.get(initial);
  const fresh = await readConfig(cwd);
  const overrides = {};
  for (const key of Object.keys(initial)) {
    if (!snapshot || !isDeepStrictEqual(snapshot[key], initial[key])) overrides[key] = initial[key];
  }
  // A caller can narrow eligibility, never re-enable a disabled channel or
  // bypass the destination and allowance checks against the current X policy.
  return {
    ...fresh, ...overrides,
    channels: initial.channels.filter(channel => fresh.channels.includes(channel)),
    xAccounts: fresh.xAccounts,
    xError: fresh.xError,
  };
}

export async function loadConfig(cwd) {
  const config = await readConfig(cwd);
  loaded.set(config, structuredClone(config));
  return config;
}

async function readConfig(cwd) {
  let overrides = {};
  try {
    overrides = JSON.parse(await readFile(join(cwd, "postkasten.config.json"), "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`postkasten.config.json: ${err.message}`);
  }
  const config = { ...structuredClone(DEFAULT_CONFIG), ...overrides, gitUser: { ...DEFAULT_CONFIG.gitUser, ...overrides.gitUser } };
  if (!Number.isFinite(config.dueWindowHours) || config.dueWindowHours < 0) {
    throw new Error("dueWindowHours must be a non-negative number");
  }
  if (!Array.isArray(config.channels) || config.channels.some((c) => !["linkedin", "bluesky", "x"].includes(c))) {
    throw new Error(`channels must be a list of "linkedin", "bluesky" or "x", got ${JSON.stringify(config.channels)}`);
  }
  if (!LINKEDIN_VERSION_PATTERN.test(String(config.linkedinVersion))) {
    throw new Error(`linkedinVersion must be YYYYMM, got ${config.linkedinVersion}`);
  }
  for (const key of ["notificationsRequired", "notifyOnSuccess"]) {
    if (typeof config[key] !== "boolean") throw new Error(`${key} must be true or false`);
  }
  const project = config.notificationProject;
  if (typeof project !== "string" || !project || project.trim() !== project ||
      Array.from(project).length > 20 || /[:\p{Cc}\p{Zl}\p{Zp}]/u.test(project)) {
    throw new Error("notificationProject must be a single name of 1–20 characters without colons");
  }
  if (!["en", "de"].includes(config.notificationLanguage)) throw new Error("notificationLanguage must be en or de");
  if (typeof config.notifyJobLink !== "boolean") throw new Error("notifyJobLink must be true or false");
  const accounts = config.expectedAccounts;
  if (accounts !== undefined && (!accounts || typeof accounts !== "object" || Array.isArray(accounts) ||
      Object.entries(accounts).some(([channel, value]) => !["linkedin", "bluesky"].includes(channel) ||
        typeof value !== "string" || !value.trim() || value !== value.trim()))) {
    throw new Error("expectedAccounts must map linkedin or bluesky to a non-empty account name");
  }
  if (config.channels.includes("x")) {
    try { checkAccounts(config.xAccounts); }
    catch (error) { config.xError = error.message; }
  }
  return config;
}

/** Reads credentials from the environment; missing or empty ones are `undefined`. */
export function credentials(env = process.env) {
  const v = (k) => env[k]?.trim() || undefined;
  return {
    linkedin: {
      token: v("LINKEDIN_ACCESS_TOKEN"),
      clientId: v("LINKEDIN_CLIENT_ID"),
      clientSecret: v("LINKEDIN_CLIENT_SECRET"),
      version: v("LINKEDIN_VERSION"),
    },
    bluesky: {
      handle: v("BLUESKY_HANDLE"),
      appPassword: v("BLUESKY_APP_PASSWORD"),
    },
    x: { clientId: v("X_CLIENT_ID"), clientSecret: v("X_CLIENT_SECRET"), stateKey: v("X_STATE_KEY") },
    ntfyTopic: v("NTFY_TOPIC"),
    ntfyServer: v("NTFY_SERVER") ?? "https://ntfy.sh",
  };
}

/**
 * The LinkedIn-Version header to send: LINKEDIN_VERSION or the config value.
 * Checked here, where it is used, so a malformed variable only breaks LinkedIn.
 */
export function linkedinVersion(creds, config) {
  const version = creds.linkedin.version;
  if (version === undefined) return config.linkedinVersion;
  if (!LINKEDIN_VERSION_PATTERN.test(version)) throw new Error(`LINKEDIN_VERSION must be YYYYMM, got ${version}`);
  return version;
}
