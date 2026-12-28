import { context, log } from "./context.js";
import { connect } from "../x/auth.js";
import { gitStore } from "../x/store.js";
import { checkAccounts } from "../x/policy.js";

export const usage = "x-login <account>        connect one X account from this computer";

export async function run(args) {
  const { config, cwd, creds } = await context();
  checkAccounts(config.xAccounts);
  const name = args.positionals[1];
  if (!name || args.positionals.length !== 2 || !Object.hasOwn(config.xAccounts, name)) throw new Error(usage);
  const { userId } = config.xAccounts[name];
  await connect({ app: creds.x, userId, store: gitStore(cwd, config, userId), fetch: globalThis.fetch,
    show: url => log("Open " + url + " locally and approve " + name) });
  log("Connected X account " + name + " and pushed encrypted state.");
}
