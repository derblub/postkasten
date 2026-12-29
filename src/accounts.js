import { notification } from "./notification-text.js";
// Trust only the identity returned by the service, never the login identifier.
export function checkAccount(config, channel, { personUrn, did, handle }) {
  const expected = config.expectedAccounts?.[channel];
  const actual = channel === "linkedin" ? personUrn : `${handle} (${did})`;
  const setting = "expectedAccounts." + channel;
  if (expected === undefined) return `${channel}: ${actual} (set ${setting} to verify)`;
  if (channel === "bluesky" && (typeof did !== "string" || !did.trim() || typeof handle !== "string" || !handle.trim())) {
    throw new Error("Bluesky login returned an incomplete identity");
  }
  const matches = channel === "linkedin" ? expected === personUrn
    : expected.startsWith("did:") ? expected === did
      : expected.toLowerCase() === handle.toLowerCase();
  if (!matches) throw new Error(`${setting} mismatch: expected ${expected}, signed in as ${actual}`);
  return `${channel}: ${actual} verified`;
}

export async function verifyInteractiveAccount(context, channel, identity) {
  try {
    checkAccount(context.config, channel, identity);
  } catch (error) {
    await context.notify(notification(context.config, "mismatch", {
      title: "account mismatch", priority: "high", message: error.message,
    }));
    throw error;
  }
}
