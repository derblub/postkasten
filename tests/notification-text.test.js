import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { jobLink, notification } from "../src/notification-text.js";
import { createNotifier } from "../src/notify.js";
import { tempRepo } from "./helpers.js";

const english = { title: "post skipped", message: "private details" };

it("defaults to English and supports a custom project in either language", async () => {
  const config = await loadConfig(await tempRepo());
  expect(notification(config, "skipped", english)).toEqual({ ...english, title: "postkasten: post skipped" });
  config.notificationProject = "News";
  expect(notification(config, "skipped", english).title).toBe("News: post skipped");
  expect(notification(config, "skipped", { title: "x".repeat(90) }).title).toHaveLength(60);
});

it.each(["preflight", "invalid", "intent", "skipped", "failedState", "failed", "exhausted", "xLogin",
  "verification", "mismatch", "push", "unknown", "publishedState", "published", "doctor", "expiry"])(
  "renders a short German alert for %s without raw details", event => {
    const config = { notificationProject: "Büro", notificationLanguage: "de" };
    const alert = notification(config, event, english, "2030-01-02");
    expect(alert.title).toMatch(/^Büro: [^:]+$/);
    expect(alert.title.length).toBeLessThanOrEqual(60);
    expect(alert.priority).toBe("high");
    expect(alert.tags).toHaveLength(1);
    expect(alert.message.split(". ").length).toBeLessThanOrEqual(2);
    expect(JSON.stringify(alert)).not.toContain("private");
  },
);

it("uses ASCII headers for non-ASCII titles and retains the original UTF-8 text", async () => {
  const fetch = vi.fn(async () => new Response());
  const title = "Büro: Beitrag übersprungen";
  const send = createNotifier({ fetch, topic: String(process.pid), server: "https://example.invalid" });
  expect(await send({ title, message: "Prüfe die Planung." })).toBe(true);
  const [, request] = fetch.mock.calls[0];
  expect(request.headers.title).toMatch(/^=\?UTF-8\?B\?.+\?=$/);
  expect(Buffer.from(request.headers.title.slice(10, -2), "base64").toString()).toBe(title);
  expect(request.body).toBe("Prüfe die Planung.");
});

it.each([{ notificationLanguage: "fr" }, { notificationProject: "one\ntwo" }, { notificationProject: " " },
  { notificationProject: "x".repeat(21) }, { notifyJobLink: "yes" }])("rejects invalid alert settings", async value => {
  const dir = await tempRepo();
  await writeFile(join(dir, "postkasten.config.json"), JSON.stringify(value));
  await expect(loadConfig(dir)).rejects.toThrow();
});

it("only links to secure job pages and strips query strings and fragments", () => {
  const url = "https://example.invalid/demo/-/jobs/1";
  expect(jobLink(url + "?ref=main#log")).toBe(url);
  expect(jobLink("http://example.invalid/demo/-/jobs/1")).toBeUndefined();
  expect(jobLink("https://example.invalid/")).toBeUndefined();
  expect(jobLink(undefined)).toBeUndefined();
});
