export class AccountMismatch extends Error {}

// Trust only the identity returned by the service, never the login identifier.
export function checkAccount(config, channel, { personUrn, did, handle }) {
  const expected = config.expectedAccounts?.[channel];
  const actual = channel === "linkedin" ? personUrn : `${handle} (${did})`;
  const setting = "expectedAccounts." + channel;
  if (expected === undefined) return `${channel}: ${actual} (set ${setting} to verify)`;
  const matches = channel === "linkedin" ? expected === personUrn
    : did && (expected.startsWith("did:") ? expected === did
      : expected.toLowerCase() === handle?.toLowerCase());
  if (!matches) throw new AccountMismatch(`${setting} mismatch: expected ${expected}, signed in as ${actual}`);
  return `${channel}: ${actual} verified`;
}

export async function verifyInteractiveAccount(context, channel, identity) {
  try {
    checkAccount(context.config, channel, identity);
  } catch (error) {
    await context.notify({ title: "postkasten: account mismatch", priority: "high", message: error.message });
    throw error;
  }
}
