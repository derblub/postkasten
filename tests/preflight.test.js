import { beforeEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createGit } from "../src/git.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const push = ["push", "--dry-run", "-o", "ci.skip", "origin", "HEAD:main"];
const git = createGit({ cwd: "." });
const calls = () => execFile.mock.calls.map(([, args]) => args).filter(args => args[0] === "push");

beforeEach(() => { execFile.mockReset(); });

function simulatePush(failures, error) {
  execFile.mockImplementation((_file, args, _options, callback) => {
    if (args[0] === "push" && failures-- > 0) callback(error);
    else callback(null, { stdout: "" });
  });
}

it("rechecks a broken pipe with the exact push options", async () => {
  simulatePush(1, { signal: "SIGPIPE", stderr: "" });
  await git.preflight();
  expect(calls()).toEqual([push, push]);
});

it("fails closed on persistent SIGPIPE even with empty stderr", async () => {
  simulatePush(Infinity, { signal: "SIGPIPE", stderr: "" });
  await expect(git.preflight()).rejects.toThrow("git push failed (SIGPIPE): no stderr");
  expect(calls()).toEqual([push, push, push, push]);
});

it("reports redacted git stderr and refuses other failures immediately", async () => {
  simulatePush(1, { code: 128, stderr: "fatal: denied: https://user:example@example.org/project.git\n" });
  await expect(git.preflight()).rejects.toThrow("git push failed (exit 128): fatal: denied: https://***@example.org/project.git");
  expect(calls()).toEqual([push]);
});
