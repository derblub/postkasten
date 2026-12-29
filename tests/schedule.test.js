import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempRepo } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { formatLocal, isDue, overdueHours, offsetAt, parseAt } from "../src/schedule.js";

describe("parseAt", () => {
  it("requires an explicit offset", () => {
    expect(parseAt("2026-09-29T08:30:00+02:00")).toEqual({ ms: Date.parse("2026-09-29T06:30:00Z"), offset: "+02:00" });
    expect(parseAt("2026-09-29T08:30Z").offset).toBe("+00:00");
    expect(() => parseAt("2026-09-29T08:30:00")).toThrow(/explicit offset/);
    expect(() => parseAt("2026-09-29")).toThrow(/explicit offset/);
  });
  it("rejects impossible calendar days instead of rolling over", () => {
    expect(() => parseAt("2026-02-30T08:30+01:00")).toThrow(/not a valid date/);
    expect(() => parseAt("2026-04-31T08:00Z")).toThrow(/not a valid date/);
    expect(() => parseAt("2026-02-29T08:00Z")).toThrow(/not a valid date/);
    expect(() => parseAt("2026-09-00T08:00Z")).toThrow(/not a valid date/);
    expect(parseAt("2028-02-29T08:00Z").ms).toBe(Date.parse("2028-02-29T08:00Z"));
  });
});

describe("offsetAt", () => {
  it("knows Vienna summer and winter time", () => {
    expect(offsetAt(Date.parse("2026-09-29T06:30:00Z"), "Europe/Vienna")).toBe("+02:00");
    expect(offsetAt(Date.parse("2026-11-10T07:30:00Z"), "Europe/Vienna")).toBe("+01:00");
    expect(offsetAt(Date.parse("2026-11-10T07:30:00Z"), "UTC")).toBe("+00:00");
    expect(offsetAt(Date.parse("2026-11-10T07:30:00Z"), "Asia/Kolkata")).toBe("+05:30");
  });
});

describe("formatLocal", () => {
  it("prints weekday, date and time in the zone", () => {
    expect(formatLocal(Date.parse("2026-09-29T06:30:00Z"), "Europe/Vienna")).toBe("Tue 2026-09-29 08:30");
  });
});

it.each(["12h", null, -1, false])("rejects an invalid due window %j", async dueWindowHours => {
  const cwd = await tempRepo();
  await writeFile(join(cwd, "postkasten.config.json"), JSON.stringify({ dueWindowHours }));
  await expect(loadConfig(cwd)).rejects.toThrow(/dueWindowHours/);
});

it.each([
  ["2026-12-30T18:00+01:00", "2026-12-30T17:00Z"],
  ["2027-01-01T00:00+01:00", "2026-12-31T23:00Z"],
  ["2026-03-29T03:00+02:00", "2026-03-29T01:00Z"],
  ["2026-10-25T02:30+02:00", "2026-10-25T00:30Z"],
  ["2026-10-25T02:30+01:00", "2026-10-25T01:30Z"],
])("checks Vienna due time at %s", (at, utc) => {
  const { ms, offset } = parseAt(at);
  const now = Date.parse(utc);
  expect(offsetAt(ms, "Europe/Vienna")).toBe(offset);
  expect(isDue(ms, now - 1)).toBe(false);
  expect(isDue(ms, now)).toBe(true);
  expect(overdueHours(ms, now + 3600000)).toBe(1);
});
