import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validate } from "../src/validate.js";
import { loadConfig } from "../src/config.js";
import { resourceFetch, tempRepo, writeState } from "./helpers.js";

describe("validate", () => {
  it("accepts the example repo online and offline", async () => {
    const dir = await tempRepo();
    const config = await loadConfig(dir);
    expect((await validate({ cwd: dir, config, online: false })).ok).toBe(true);
    const online = await validate({ cwd: dir, config, online: true, fetch: resourceFetch });
    expect(online.ok).toBe(true);
    expect(online.problems).toEqual([]);
  });

  it("reports wrong offsets, rule violations, lengths and orphans", async () => {
    const dir = await tempRepo();
    await writeFile(join(dir, "posts/2026-11-10-bad.md"), `---
at: 2026-11-10T08:30:00+02:00
linkedin:
  link: https://pushingpixels.at/de/x?utm_source=a
  title: Neu – jetzt online
bluesky:
  link: https://pushingpixels.at/x
---
## linkedin
Dive into this — pushingpixels.at/de/x

## bluesky
${"a".repeat(301)} https://pushingpixels.at/x
`);
    await writeFile(join(dir, "posts/2026-11-11-broken.md"), "---\nat: tomorrow\n---\n## linkedin\nx\n");
    await writeState(dir, [{ file: "posts/gone.md", channel: "linkedin", status: "published", ts: "2026-01-01T00:00:00Z" }]);
    const { ok, problems } = await validate({ cwd: dir, config: await loadConfig(dir), online: false });
    expect(ok).toBe(false);
    const messages = problems.map((p) => `${p.level}:${p.message}`);
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringMatching(/error:`at` has offset \+02:00, but Europe\/Vienna is \+01:00/),
      "error:linkedin: text contains em dash (U+2014)",
      'error:linkedin: text contains "dive into"',
      "error:linkedin.link carries utm_ parameters",
      "error:linkedin: linkedin.title contains en dash (U+2013)",
      "warning:linkedin: a link without https:// is not reliably clickable",
      "error:bluesky: 328 graphemes, limit is 300",
      "warning:bluesky: text contains a URL although the link card already carries the link",
      expect.stringMatching(/error:`at` must look like/),
      expect.stringMatching(/warning:state has a `published` line for a file that no longer exists/),
    ]));
  });

  it("warns when two Bluesky posts share text and link, not when only the link repeats", async () => {
    const dir = await tempRepo();
    const post = (at, text) => `---\nat: ${at}\nbluesky:\n  link: https://pushingpixels.at/x\n---\n## bluesky\n${text}\n`;
    await writeFile(join(dir, "posts/2026-11-10-first.md"), post("2026-11-10T08:30:00+01:00", "Same text"));
    await writeFile(join(dir, "posts/2026-11-11-other.md"), post("2026-11-11T08:30:00+01:00", "Other text"));
    await writeFile(join(dir, "posts/2026-11-12-again.md"), post("2026-11-12T08:30:00+01:00", "Same text"));
    const { ok, problems } = await validate({ cwd: dir, config: await loadConfig(dir), online: false });
    expect(ok).toBe(true);
    expect(problems).toEqual([{
      file: "posts/2026-11-12-again.md",
      level: "warning",
      message: "bluesky: same text and link as posts/2026-11-10-first.md; publish would treat it as already posted",
    }]);
  });
});

it.each(["linkedin", "bluesky", "x"])("rejects repeated %s sections regardless of case", async channel => {
  const cwd = await tempRepo();
  const file = "posts/repeated.md";
  await writeFile(join(cwd, file), `---
at: 2026-09-29T08:30:00+02:00
${channel}:
  text: true
${channel === "x" ? "  account: example" : ""}
---
## ${channel}
First
## ${channel.toUpperCase()}
Second
`);
  const result = await validate({ cwd, config: await loadConfig(cwd), online: false });
  expect(result.problems).toContainEqual({ file, level: "error", message: "duplicate section: ## " + channel });
});

it("rejects oversized Bluesky text below 300 graphemes offline", async () => {
  const cwd = await tempRepo();
  await writeFile(join(cwd, "posts/large.md"), `---
at: 2026-12-30T18:00+01:00
bluesky:
  text: true
---
## bluesky
${"👨‍👩‍👧‍👦".repeat(121)}`);
  const result = await validate({ cwd, config: await loadConfig(cwd), online: false });
  expect(result.ok).toBe(false);
  expect(result.problems[0].message).toContain("3000 UTF-8 bytes");
});

it.each(["linkedin", "bluesky"])("checks %s card URLs even with all overrides offline", async channel => {
  const cwd = await tempRepo();
  const file = "posts/bad-url.md";
  await writeFile(join(cwd, file), `---
at: 2026-12-30T18:00+01:00
${channel}:
  link: https://
  title: Example
  description: Test
  image: https://bad host/image.png
---
## ${channel}
Example`);
  const result = await validate({ cwd, config: await loadConfig(cwd), online: false });
  expect(result.problems.filter(p => p.file === file && p.level === "error")).toHaveLength(2);
});

it.each(["de_AT", "en--US", "123"])("rejects malformed Bluesky language tag %s without captions", async lang => {
  const cwd = await tempRepo();
  await writeFile(join(cwd, "posts/language.md"), `---
at: 2027-01-01T12:00+01:00
bluesky:
  text: true
  lang: ${lang}
---
## bluesky
Hello`);
  const result = await validate({ cwd, config: await loadConfig(cwd), online: false });
  expect(result.problems).toContainEqual({ file: "posts/language.md", level: "error", message: "bluesky: invalid language tag" });
});

it.runIf(process.platform === "linux")("rejects both ambiguous Unicode filenames before dispatch", async () => {
  const cwd = await tempRepo();
  const name = "posts/café.md";
  for (const file of [name, name.normalize("NFD")]) {
    await writeFile(join(cwd, file), "---\nat: 2026-09-29T08:30:00+02:00\nlinkedin:\n  text: true\n---\n## linkedin\nHello");
  }
  const result = await validate({ cwd, config: await loadConfig(cwd), online: false });
  expect(result.problems.filter(p => p.message.includes("ambiguous Unicode"))).toHaveLength(2);
  expect(result.posts).toHaveLength(1);
});
