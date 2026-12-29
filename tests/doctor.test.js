import { afterEach, expect, it, vi } from "vitest";
import { run } from "../src/cli/doctor.js";
import { credentials, loadConfig } from "../src/config.js";
import { createRecordingFetch } from "../src/dryrun.js";
import { tempRepo } from "./helpers.js";

const original = process.exitCode;
afterEach(() => {
  process.exitCode = original;
  vi.restoreAllMocks();
});

async function doctor(options = {}) {
  const cwd = await tempRepo();
  const config = { ...await loadConfig(cwd), linkedinVersion: "209901", ...options };
  const creds = credentials({ LINKEDIN_ACCESS_TOKEN: "fake", BLUESKY_HANDLE: "example.invalid", BLUESKY_APP_PASSWORD: "fake" });
  const notify = vi.fn();
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await run({}, async () => ({ cwd, config, creds, notify }), createRecordingFetch().fetch);
  return { notify, text: output.mock.calls.flat().join(" ") };
}

it("shows both accounts and suggests optional checks", async () => {
  const { notify, text } = await doctor();
  for (const part of ["urn:li:person:DRYRUN", "dryrun.invalid", "did:plc:dryrun", "expectedAccounts.linkedin", "expectedAccounts.bluesky"]) {
    expect(text).toContain(part);
  }
  expect(notify).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(original);
});

it("reports and notifies about unexpected accounts", async () => {
  const { notify, text } = await doctor({ expectedAccounts: { linkedin: "urn:li:person:other", bluesky: "did:plc:other" } });
  expect(text).toContain("expectedAccounts.linkedin mismatch");
  expect(notify.mock.calls[0][0].message).toContain("expectedAccounts.bluesky mismatch");
  expect(process.exitCode).toBe(1);
});

it("fails when delivery of an expiry warning fails", async () => {
  const cwd = await tempRepo();
  const config = { ...await loadConfig(cwd), channels: ["linkedin"], linkedinVersion: "209901" };
  const creds = credentials({ LINKEDIN_ACCESS_TOKEN: "fake", LINKEDIN_CLIENT_ID: "demo", LINKEDIN_CLIENT_SECRET: "fake", NTFY_TOPIC: "example" });
  const notify = vi.fn(async () => false);
  const api = createRecordingFetch();
  const fetch = (url, init) => url.endsWith("introspectToken")
    ? Response.json({ active: true, expires_at: Date.now() / 1000 + 300 })
    : api.fetch(url, init);
  await run({}, async () => ({ cwd, config, creds, notify }), fetch);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(process.exitCode).toBe(1);
});

it.each(["linkedin", "bluesky"])("fails on unusable %s credentials despite HTTP success", async channel => {
  const cwd = await tempRepo();
  const config = { ...await loadConfig(cwd), channels: [channel], linkedinVersion: "209901" };
  const creds = credentials({ LINKEDIN_ACCESS_TOKEN: "fake", LINKEDIN_CLIENT_ID: "demo",
    LINKEDIN_CLIENT_SECRET: "fake", BLUESKY_HANDLE: "test.invalid", BLUESKY_APP_PASSWORD: "fake" });
  const api = createRecordingFetch();
  const fetch = (url, init) => {
    if (url.endsWith("introspectToken")) return Response.json({ active: true, expires_at: 1 });
    if (url.endsWith("createSession")) return Response.json({ did: "did:plc:test", handle: "test.invalid" });
    return api.fetch(url, init);
  };
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await run({}, async () => ({ cwd, config, creds, notify: vi.fn() }), fetch);
  expect(process.exitCode).toBe(1);
});
