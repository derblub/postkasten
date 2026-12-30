#!/usr/bin/env node
import { parseArgs } from "node:util";
import { redact } from "../src/git.js";

const COMMANDS = {
  validate: () => import("../src/cli/validate.js"),
  plan: () => import("../src/cli/plan.js"),
  publish: () => import("../src/cli/publish.js"),
  doctor: () => import("../src/cli/doctor.js"),
  resolve: () => import("../src/cli/resolve.js"),
  "x-login": () => import("../src/cli/x-login.js"),
  linkedin: () => import("../src/cli/linkedin.js"),
  bluesky: () => import("../src/cli/bluesky.js"),
};

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean" },
      offline: { type: "boolean" },
      all: { type: "boolean" },
      drop: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      now: { type: "string" },
      text: { type: "string" },
      file: { type: "string" },
      published: { type: "string" },
      redirect: { type: "string" },
    },
  });
} catch (err) {
  process.stderr.write(`${err.message}\nRun "postkasten --help" for usage.\n`);
  process.exit(1);
}

const name = args.positionals[0];
if (!name || args.values.help || !COMMANDS[name]) {
  const mods = await Promise.all(Object.values(COMMANDS).map((load) => load()));
  process.stdout.write(`postkasten: scheduled social posts from a git repo\n\nUsage:\n  ${mods.map((m) => m.usage).join("\n  ")}\n\nCredentials come from the environment: LINKEDIN_ACCESS_TOKEN, LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET,\nBLUESKY_HANDLE, BLUESKY_APP_PASSWORD, X_CLIENT_ID, X_CLIENT_SECRET, X_STATE_KEY, NTFY_TOPIC. Configuration: postkasten.config.json.\n`);
  process.exit(name && !COMMANDS[name] ? 1 : 0);
}

try {
  // Never run a live command when the caller requested a preview.
  const preview = name === "publish" || (name === "bluesky" && args.positionals[1] === "profile");
  if (args.values["dry-run"] && !preview) throw new Error("unsupported option: --dry-run");
  if (args.values.offline && name !== "validate") throw new Error("unsupported option: --offline");
  if (name === "publish" && args.positionals.length !== 1) throw new Error("unexpected publish arguments");
  const mod = await COMMANDS[name]();
  await mod.run(args);
} catch (err) {
  process.stderr.write(`${redact(err.message)}\n`);
  process.exit(1);
}
