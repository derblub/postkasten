import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parsePost, validate, loadConfig, isDuplicate } from "../src/index.js";
import { tempRepo } from "./helpers.js";

const source = (channel, fields, body = "A short note.") =>
  `---\nat: 2026-09-29T08:30:00+02:00\n${channel}:\n  ${fields}\n---\n## ${channel}\n${body}\n`;

describe.each(["linkedin", "bluesky"])("%s text-only posts", (channel) => {
  it("uses the section body and still requires an explicit choice", () => {
    const post = parsePost(source(channel, "text: true"), "note.md");
    expect(post.channels[channel]).toEqual({ text: "A short note." });
    expect(() => parsePost(source(channel, "lang: en"), "note.md")).toThrow(/link.*missing/);
    expect(() => parsePost(source(channel, "text: true", " "), "note.md")).toThrow(/empty/);
    expect(() => parsePost(source(channel, "text: false"), "note.md")).toThrow(/text: true/);
    expect(() => parsePost(source(channel, "text: true", "See HTTPS://example.org/"), "note.md")).toThrow(/URL/);
  });

  it.each(["link: https://example.org/", "title: Other", "description: Note", "image: x", "images:", "video:"])(
    "rejects text mode combined with %s", (field) => {
      expect(() => parsePost(source(channel, "text: true\n  " + field), "note.md")).toThrow(/text: true/);
    },
  );

  it("keeps the normal length and forbidden phrase checks", async () => {
    const cwd = await tempRepo();
    const body = "a".repeat(channel === "linkedin" ? 3001 : 301) + " —";
    await writeFile(join(cwd, "posts/note.md"), source(channel, "text: true", body));
    const { problems } = await validate({ cwd, config: await loadConfig(cwd), online: false });
    expect(problems.map(p => p.message)).toEqual(expect.arrayContaining([
      expect.stringMatching(/limit is/), expect.stringMatching(/em dash/),
    ]));
  });
});

it("does not mistake the caption of a card or photo for a plain Bluesky post", () => {
  const match = { text: "Same words", textOnly: true };
  const plain = { record: { text: match.text } };
  const card = { ...plain, embed: { external: { uri: "https://example.org/" } } };
  const photo = { record: { text: match.text, embed: { images: [] } } };
  expect(isDuplicate([card, photo], match)).toBeNull();
  expect(isDuplicate([card, photo, plain], match)).toBe(plain);
});
