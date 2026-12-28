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
