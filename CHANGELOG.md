# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.8.0] - 2026-12-30

### Changed

- Validate card URLs offline, check Bluesky language tags and UTF-8 limits, and preserve links with mixed-case schemes or trailing punctuation.
- Require a non-negative due window and a valid calendar month in the LinkedIn API version.
- Report incomplete sessions and expired tokens in account checks.

### Fixed

- Coordinate concurrent state updates and preserve complete log entries across writes.
- Check Bluesky video completion and X media status before continuing publication.
- Honor Retry-After on HTTP 429 preparation failures before retrying the same scheduled post and channel.
- Reject unsupported `--dry-run` and `--offline` options before running a command.
- Leave attempts open when LinkedIn or Bluesky returns an inconsistent post identifier.
- Check Bluesky card URLs in the original record and stop if the author feed is incomplete.
- Preserve post status across Unicode filename forms and accept Windows paths in `resolve`.
- Stop before publishing if local changes to the publish log survive Git preflight.

## [0.7.0] - 2026-12-29

### Added

- Set `notificationProject` to prefix titles with a project name. Titles are limited to 60 characters.
- Set `notificationLanguage` to `de` for concise German alerts. English remains the default.
- Enable `notifyJobLink` to open the current GitLab job from an alert.

### Fixed

- Encode non-ASCII titles for delivery and avoid logging transport error details.

## [0.6.0] - 2026-12-29

### Added

- Set `notifyOnSuccess` to `false` to silence successful post notifications while keeping warnings and errors. The default is `true`.

## [0.5.0] - 2026-12-29

### Version changes

- Before upgrading or rolling back, stop all publishers and resolve every open intent with the outgoing version. Never run two versions on the same queue at once. See [the upgrade and rollback steps](docs/ci.md#upgrading-or-rolling-back).

### Added

- Optional `expectedAccounts` checks for LinkedIn and Bluesky. `doctor` shows the signed-in accounts.
- Set `notificationsRequired` to require a notification topic in `doctor` and `publish`.

### Fixed

- Recheck channel settings and limits after Git synchronization and before pushing an intent.
- Resume slow LinkedIn and Bluesky video jobs without consuming an attempt or repeating the upload.
- Report failed notification deliveries and invalid queue files through both commands’ exit codes.
- Associate results with their attempts and check for accepted writes before retrying a push.
- Keep caller-supplied settings, recheck skips and notification requirements after sync, and defer X limit increases.
- Reject conflicting LinkedIn video ownership and keep posts pending when a configured identity cannot be verified.
- Reject duplicate channel sections in a post, including mixed-case headings.

## [0.4.0] - 2026-12-28

### Added

- Optional X publishing with OAuth 2.0 PKCE, encrypted per-account token rotation, daily and URL caps, media uploads, alt text, identity checks and weighted length validation.

### Changed

- CLI dry runs use offline placeholders for Open Graph cards on mixed and single-channel posts. Use online validation for live card checks.

## [0.3.0] - 2026-12-28

### Added

- Use `text: true` per channel to publish plain text on LinkedIn or Bluesky without a card or media. A missing link still fails validation unless another format is selected.

### Fixed

- A local Git preflight can lose its final write to a closed pipe. Retry only the dry-run push on SIGPIPE and report the signal or exit code with redacted stderr.

## [0.2.0] - 2026-12-28

### Added

- Native images, galleries and MP4 video on LinkedIn and Bluesky, with required alt text, optional captions and custom LinkedIn video thumbnails.
- Offline Git and media checks using `ffprobe`, filenames in `plan` and simulated uploads in dry runs.
- The tests run in GitHub Actions on Node 24 and 26, together with `npm run lint`. Dependabot proposes updates of the actions and the npm packages once a month.
- Issue and pull request templates, a contributing guide, a code of conduct and a security policy.

### Changed

- Uploads and video processing finish before the publish intent is recorded. Failed uploads cannot close a concurrent publisher's intent.
- Vitest 5 instead of 3 for the tests.

## [0.1.3] - 2026-10-09

### Added

- `validate` warns when two Bluesky posts have the same text and the same card link: `publish` would take the second one for the first, already on the platform, and skip it.
- `publish` re-reads queue and state after the git preflight, so a stale CI checkout (a retried job, a queued run) cannot post the same item again.
- Timeouts on every request to LinkedIn, Bluesky, Open Graph pages, images and ntfy, and size limits for pages and images.
- `publish --dry-run` redacts passwords and tokens in the requests it prints.

### Changed

- A create request whose outcome is unknown (network error, timeout, 5xx, 408, 429, or an answer without an id) leaves its intent open instead of writing `failed`, so the item is never retried blindly.
- When the push of a `published` line fails, the notification says "state lost" and names the `resolve` command, instead of reporting a failure on the platform.
- Open Graph fetch, login and the LinkedIn user lookup happen before the intent is written, once per run. The Open Graph fetch is skipped when `title`, `description` and `image` are all set in the post.
- A rejected push of the state file is retried on top of origin without leaving the repository in the middle of a rebase. An intent is checked against origin again before it is written once more.
- The Bluesky duplicate check needs text and card link to match. 0.1.2 matched on the link alone and swallowed a second post about the same page.
- `doctor` warns 14, 7, 3 and 1 days before the LinkedIn token expires, urgent from 3 days, as the docs say.
- A post that is due but invalid sends a notification and makes `publish` exit with 1.
- An empty environment variable counts as unset. A malformed `LINKEDIN_VERSION` only fails the LinkedIn commands.
- `bluesky profile --file` accepts absolute paths. A wrong option prints one line instead of a stack trace.
- The GitHub Actions example runs into the evening in winter as well, and the examples use `npm install`.

### Fixed

- `at` with a day that does not exist, such as 31 September, is an error instead of rolling over into the next month.
- Front matter with a UTF-8 BOM, escaped quotes, or text after a closing quote is read correctly or rejected with a message.
- Bluesky facets: trailing punctuation outside ASCII, parentheses in URLs and hashtags with digits.
- Card titles and descriptions are cut between graphemes, never inside an emoji.
- The forbidden phrases also apply to the `title` and `description` overrides.
- `og:image` is resolved against the address after redirects. Decoding HTML entities never throws, and `>` inside a quoted attribute no longer ends a tag.
- Reading the Bluesky profile treats only `RecordNotFound` as "no profile yet".

## [0.1.2] - 2026-09-22

### Added

- `channels` in `postkasten.config.json` (default `["linkedin", "bluesky"]`) lists the channels the publisher serves. A channel that is not listed is left alone, so one account can go live before the other is connected.

## [0.1.1] - 2026-09-22

### Fixed

- `bluesky delete` accepts a bare record key as well as an `at://` URI or a bsky.app address.

## [0.1.0] - 2026-09-22

### Added

- Posts as Markdown files with front matter in a git repository, one section per channel, published to LinkedIn (personal profile, Posts API) and Bluesky (AT Protocol) by a cron job.
- `state/published.jsonl` as the publish log, with an intent committed and pushed before each post goes out and a `published` line after it.
- Commands `validate`, `plan`, `publish` with `--dry-run`, `doctor`, `resolve`, `linkedin auth`, `linkedin test-post`, `linkedin delete`, `bluesky profile`, `bluesky test-post` and `bluesky delete`.
- Link cards from the page's Open Graph tags, overridable per channel.
- Notifications through ntfy.
- Examples for a content repository with GitLab CI and for GitHub Actions.

[Unreleased]: https://github.com/derblub/postkasten/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/derblub/postkasten/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/derblub/postkasten/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/derblub/postkasten/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/derblub/postkasten/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/derblub/postkasten/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/derblub/postkasten/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/derblub/postkasten/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/derblub/postkasten/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/derblub/postkasten/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/derblub/postkasten/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/derblub/postkasten/commits/v0.1.0
