# Post format

One Markdown file per post under `posts/`. The file name is the post's identity in the publish log; name it `YYYY-MM-DD-topic.md` and never rename it after it was published.

```markdown
---
at: 2026-09-29T08:30:00+02:00
linkedin:
  link: https://example.com/de/page
  title: Optional card title
  description: Optional card description
  image: https://example.com/og/de/page.png
bluesky:
  link: https://example.com/page
  lang: en
---
## linkedin
Text for LinkedIn.

## bluesky
Text for Bluesky.
```

## Front matter

| Key | Required | Meaning |
| --- | --- | --- |
| `at` | yes | Publish time with explicit offset (`+02:00`, `+01:00`, `Z`). The post goes out in the first scheduler slot at or after this time. |
| `<channel>` | per channel | A block per channel you want to post to: `linkedin`, `bluesky`, [`x`](x-setup.md). A channel without a block and without a section is skipped. |
| `x.account` | X only | One configured alias per file. X adds the link to the text and charges more for URL posts. |
| `<channel>.text` | text only | Set to `true` to publish the section without a link or media. |
| `<channel>.link` | cards only | The URL of the link card. LinkedIn shows it as an article card, Bluesky as an external embed. |
| `<channel>.title`, `.description`, `.image` | no | Override the page's `og:title`, `og:description`, `og:image`. The image must be PNG or JPEG under 1 MB. |
| `<channel>.images` | image posts | A list of local files with alt text. |
| `<channel>.video` | video posts | One local file with alt text and optional sidecars. |
| `<channel>.lang` | no | BCP 47 language of Bluesky text and video captions, default `en`. |

The parser understands scalars, channel blocks and media fields with two-space indentation, quoted strings and `#` comments. Nothing else. In double quotes, `\"` and `\\` are escapes; in single quotes, `''` is a literal `'`. Text after a closing quote other than a comment is an error. A `#` after whitespace starts a comment, so a value containing ` #` (`Folge #3`) must be quoted. A leading UTF-8 byte order mark is ignored.

## Text only

Choose the format separately for each channel. Keep the actual words in the Markdown sections. Use exactly one heading per configured channel in the post. Repeating `## linkedin` as `## LinkedIn` also counts as a duplicate.

```markdown
---
at: 2027-01-19T09:00:00+01:00
linkedin:
  text: true
bluesky:
  text: true
  lang: fr
---
## linkedin
The workshop opens at nine.

## bluesky
L’atelier ouvre à neuf heures.
```

For LinkedIn and Bluesky, only `lang` can accompany `text: true`. X requires `account` instead. The section must be nonempty and contain no HTTP or HTTPS URL. Hashtags still work. Omitting `link` alone does not select text mode. Both `plan` and `publish --dry-run` label this format `text only`.

The [LinkedIn Posts API text-only example](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api?view=li-lms-2026-09#text-only-post-creation-sample-request) sends `commentary` without `content`. The [Bluesky post schema](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/feed/post.json) requires `text` and `createdAt` and allows omitting `embed`. A recent Bluesky card or photo with the same caption does not count as a duplicate of a text-only post.

## Sections

`## linkedin`, `## bluesky` and `## x` headings, each followed by the text for that channel. Text is posted as is (line breaks included), after trimming.

- **LinkedIn**: up to 3000 characters after escaping. For cards, put the link in the text as `https://...` as well as in `link`: the card is for the look, the text link because LinkedIn treats the two differently in reach. Characters that are markup in LinkedIn's "little" format (`\ | { } @ [ ] ( ) < > # * _ ~`) are escaped for you; `#Hashtags` stay hashtags.
- **Bluesky**: up to 300 graphemes (what a person sees as one character; `Intl.Segmenter` counts). Hashtags and links in the text become facets with correct UTF-8 byte offsets. For cards, leave the URL out of the text as the card carries it. `validate` warns if both are present.

## Rules

`rules/forbidden.txt` in the content repo lists substrings that must not appear (one per line, `#` comments, case-insensitive). Em dash, en dash and `utm_` are always forbidden.

## Validation

`postkasten validate` checks every file:

- front matter schema and unknown keys
- `at` is a real calendar date (no Feb 30) with an explicit offset, and that offset matches the configured time zone at that instant
- LinkedIn length after escaping, Bluesky grapheme count, facets computable
- forbidden substrings in texts and `title`/`description` overrides, `utm_` in links
- links answer with 200 and have `og:title` (or a `title` override), card images are PNG/JPEG under 1 MB (skipped with `--offline`)
- local media format, size, duration, dimensions, alt text and Git status
- publish-log lines whose file no longer exists, open intents

## Native media

Pick one of `text: true`, `link`, `images` or `video` per channel. Only cards take `title`, `description` and `image`. With native media, put an optional full URL in the section text. Bluesky links it with a facet and counts it toward the 300 graphemes. See the [complete example](../examples/native-media.md).

```yaml
linkedin:
  images:
    - file: media/preview.jpg
      alt: "The preview shows the entire page."
bluesky:
  lang: en
  video:
    file: media/export.mp4
    alt: "A document opens in the editor and exports as a PDF."
    captions: media/export.vtt
```

Install Git and FFmpeg (including `ffprobe`) locally and in the publishing job. Commit the media before validating. Paths use forward slashes and start in the Markdown file's directory. Hidden paths, parent traversal, symbolic links, Git LFS pointers and changes since the last commit fail validation. A checkout must include the actual bytes. Checks also run offline.

| Input | LinkedIn | Bluesky |
| --- | --- | --- |
| Images | 1–20, up to 10,000,000 bytes each | 1–4, up to 2,000,000 bytes each |
| One MP4 | 75,000–500,000,000 bytes, 3–1,800 seconds | Up to 300,000,000 bytes and 600 seconds |
| Optional `video.captions` | SubRip (`.srt`) | WebVTT (`.vtt`) |
| Optional `video.thumbnail` | JPEG | Generated by the video service |

These are the limits enforced by postkasten. It accepts a conservative subset of the platform formats.

- Use JPEG or PNG with fewer than 36,152,320 pixels and a width-to-height ratio from 1:3 to 3:1. The LinkedIn image byte cap and these shared aspect bounds are local safeguards.
- Encode video with H.264 and square pixels. Use a width-to-height ratio from 1:2.4 to 2.4:1.
- Supply a meaningful `alt` for every image and video. The shared limit is 4,086 UTF-16 code units. A video thumbnail uses the video's description.
- Supply at most one UTF-8 caption file up to 20,000 bytes, with a timed cue. Set the channel's `lang` to its language (default `en`).
- Check the filenames with `postkasten plan`. Use `postkasten publish --dry-run --now 2027-03-10T09:00:00+01:00` to inspect the simulated uploads and post bodies at the example time.

### Platform references

LinkedIn version `202609` documents member publishing in the [Posts API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api?view=li-lms-2026-09), pixel and permission checks in the [Images API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api?view=li-lms-2026-09), the gallery and alt limits in the [MultiImage API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/multiimage-post-api?view=li-lms-2026-09) and the multipart workflow in the [Videos API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api?view=li-lms-2026-09). The member setup uses OpenID Connect for identity and `w_member_social` for posting. This scope alone does not permit versioned image reads. Only videos require a status check here.

Bluesky's [image schema](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/embed/images.json) and [video schema](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/embed/video.json) define blob limits. The [official client](https://github.com/bluesky-social/social-app/blob/main/src/lib/constants.ts) sets the duration limit. Images and captions use [uploadBlob](https://github.com/bluesky-social/atproto/blob/main/lexicons/com/atproto/repo/uploadBlob.json). Videos go to [uploadVideo](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/video/uploadVideo.json) with [service authorization](https://github.com/bluesky-social/social-app/blob/main/src/lib/media/video/upload.shared.ts) scoped to blob uploads on the account's data server. [getJobStatus](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/video/getJobStatus.json) returns the processed blob. Account quotas and hosting limits can be lower.
