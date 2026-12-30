import { join } from "node:path";
import { withCheckoutLock, parseState, openIntents, appendState } from "../state.js";
import { readOptional } from "../validate.js";
import { context, log } from "./context.js";

export const usage = "resolve <file> <channel> --published <id> | --drop   close an open intent by hand";

export async function run(args) {
  const [file, channel] = args.positionals.slice(1);
  if (!file || !channel) throw new Error(usage);
  const { cwd, config } = await context();
  return withCheckoutLock(cwd, () => resolve(args, file, channel, cwd, config));
}

async function resolve(args, file, channel, cwd, config) {
  const statePath = join(cwd, config.stateFile);
  const state = parseState(await readOptional(statePath));
  const key = file.replaceAll("\\", "/").replace(/^\.\//, "").normalize();
  const pending = openIntents(state).filter(i => i.channel === channel && i.file.normalize() === key);
  const open = pending.at(-1);
  if (!open) throw new Error(`no open intent for ${file} ${channel}`);

  // Close the exact key that was written, including its Unicode spelling.
  file = open.file;
  let entry;
  if (args.values.published !== undefined) {
    entry = { file, channel, status: "published", at: open.at, id: args.values.published || null, note: "resolved by hand" };
  } else if (args.values.drop) {
    // Older readers treat any "resolved" as permission to retry the whole
    // file/channel pair. Keep their block until the last intent is closed.
    const status = pending.length > 1 ? "resolved_partial" : "resolved";
    entry = { file, channel, status, at: open.at, note: "intent dropped by hand" };
  } else {
    throw new Error("pass --published <id> (it is on the platform) or --drop (it is not)");
  }
  await appendState(statePath, { ...entry, attemptId: open.attemptId, ts: new Date().toISOString() });
  log(`wrote ${entry.status} line for ${file} ${channel}; commit and push ${config.stateFile}`);
}
