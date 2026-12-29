# CI and operations

The content repo is private (planned posts should not be public), the tool is public. The repo needs three things: a scheduler that runs `postkasten publish` often enough, credentials as CI variables, and permission to push the publish log back.

## GitLab

Copy [`examples/content-repo/.gitlab-ci.yml`](../examples/content-repo/.gitlab-ci.yml). Jobs:

- `publish`: runs on a schedule with `TASK=publish` and on manual "Run pipeline". `resource_group: publish` serialises concurrent runs.
- `doctor`: daily schedule with `TASK=doctor`.
- `validate`: on every push, so a new post is checked immediately. State commits are pushed with `-o ci.skip` and trigger nothing.

Schedules (CI/CD > Schedules), time zone set to your zone:

| Description | Cron | Variable |
| --- | --- | --- |
| publish | `*/15 6-20 * * 1-5` | `TASK=publish` |
| doctor | `0 7 * * *` | `TASK=doctor` |

Variables (Settings > CI/CD > Variables, masked and protected):

| Variable | Used by |
| --- | --- |
| `LINKEDIN_ACCESS_TOKEN` | publish, doctor |
| `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | doctor (token introspection), local `linkedin auth` |
| `BLUESKY_HANDLE`, `BLUESKY_APP_PASSWORD` | publish, doctor |
| `NTFY_TOPIC` | notifications (optional; `NTFY_SERVER` for a self-hosted ntfy) |
| `GIT_PUSH_TOKEN` | pushing `state/published.jsonl` back |

`GIT_PUSH_TOKEN` is a project access token with role Developer and scope `write_repository`. If `main` is protected, allow the token's bot user to push (Settings > Repository > Protected branches). The job rewrites the origin URL to `https://oauth2:${GIT_PUSH_TOKEN}@…`; the token never appears in logs (git output is redacted and GitLab masks the variable).

## GitHub Actions

See [`examples/github-actions/publish.yml`](../examples/github-actions/publish.yml). Cron is UTC and does not follow daylight saving time, so the example uses `*/15 4-19 * * 1-5`: 4-19 UTC is 05:00-20:45 CET in winter and 06:00-21:45 CEST in summer, a superset of 06:00-20:45 Europe/Vienna time all year (one harmless extra hour in each season). Widen the range by one hour for your zone the same way; a post that falls outside the window by more than `dueWindowHours` (Friday evening, weekend) is skipped. Cron may run minutes late; scheduled workflows in repositories without activity for 60 days are paused. `GITHUB_TOKEN` with `contents: write` is enough for the state push.

## Plain cron

```
*/15 6-20 * * 1-5  cd /srv/social-posts && git pull -q --rebase && npx postkasten publish >> publish.log 2>&1
```

with the variables in the environment or a `.env` sourced before the command.

## What a run does

1. Reads the config and validates the queue offline. Invalid files are skipped and listed.
2. Collects due (file, channel) pairs without a `published` line, without an open `intent`, with fewer than three `failed` lines for this `at` and no `skipped` line for this `at`.
3. Nothing due and nothing to report: no remote Git access. Open intents and due invalid posts (step 6) are reported only after the preflight in step 4, so a stale checkout raises no false alarm.
4. Git preflight: fetch, `checkout -B <branch> origin/<branch>`, `push --dry-run -o ci.skip` (the same push options the real pushes use). Only a dry-run push terminated by SIGPIPE is retried, up to three more times with the same options. Local Git can close the pipe before the final packet when there are no ref updates. Git’s smart HTTP transport skips that write in dry runs. Other errors and persistent SIGPIPE stop the run before publication.
5. Steps 1 and 2 run again on the synced tree with fresh limits, rules and account settings. Only channels enabled both before and after sync are eligible. Account checks from both configurations apply. A changed Bluesky service, a changed X destination or an increased X allowance waits for the next run. A change to the branch or state path stops the run. The publisher checks the channel policy again before writing an intent and when retrying a rejected push. A changed policy defers that candidate. A retried or queued CI job that checked out an older commit therefore sees the lines earlier runs pushed and does not post twice.
6. A due post that is invalid (for example a new rule in `rules/forbidden.txt` matches it, or its `at` offset no longer fits the time zone) is not posted: one notification per run lists the files and reasons, and the run exits 1. Other invalid files, including unparseable files and posts outside the due window, also cause exit code 1. They appear in the log without a due-post notification.
7. Per candidate:
   - `skipped` if beyond the due window.
   - Preparation includes Open Graph page and image (fetched once per URL per run, the page not at all when `title`, `description` and `image` are all set), Bluesky login, LinkedIn userinfo (once per channel per run). Media jobs need Git and FFmpeg with `ffprobe`. Media posts skip Open Graph. All uploads, including card thumbnails, finish before the intent. If LinkedIn or Bluesky is still processing a video after five minutes, the publisher saves the job ID in a `processing` line. The next run within the due window checks the same job without uploading again. This requires the same file, channel, schedule, account and media inputs. Waiting uses no attempt. A processing failure writes a `failed` line without an `intent`. An open intent always blocks automatic retries, even for a resumed video.
   - `intent` → create the post → `published`, each line committed and pushed at once. A failure before the create request, or a definite rejection of it (HTTP 4xx other than 408/429), writes a `failed` line and the run continues with the next candidate.
   - When the create request may have gone through (network error, timeout, 5xx, 408, 429, no id in the answer), no `failed` line is written: the intent stays open, the post counts as blocked from the next run on, and a notification asks you to check the platform and run `postkasten resolve`.
   - If the `intent` line cannot be pushed, or another run pushed a line for the same (file, channel) or changed the post in the meantime, the run stops before posting. If the `published` line cannot be pushed after the post went out, the run stops with a "state lost" notification that carries the post's id/URL and the exact `postkasten resolve … --published <id>` command; nothing is recorded as failed.
8. Exit code 1 for failures, blocked posts, invalid queue files or notification errors.

Library callers can pass the result of `loadConfig(cwd)` to `publish` to refresh file settings after Git synchronization. Top-level settings changed by the caller take precedence. A separately constructed object, including a spread copy, supplies the caller settings. In all cases a channel must also be enabled in the synced file. X destinations and allowances are always checked against that file.

New log entries carry an `attemptId` linking preparation, intent and outcome. An outcome only closes its own intent. Older entries without this field still pair by append order. Use the current `resolve` command to preserve the association.

After a rejected push, the publisher fetches origin and retries once. It skips an outcome already present on origin and refuses to append over changed history for the same file and channel. Both intents and skips require an unchanged post that is still pending under the same channel policy and due window. If a pushed intent is already on origin but its confirmation was lost, check the platform and resolve it manually.

## Upgrading or rolling back

Never run two versions against the same queue at the same time. Before either an upgrade or a rollback, pause the schedules, drain running jobs and cancel queued jobs that use the outgoing version. Sync the latest history and run `doctor` with the outgoing version. Check each open intent on the platform and use `resolve` with that version. Commit and push the resolutions. Confirm there are no open intents before switching every publisher and resuming schedules.

If several intents are open for one file and channel, resolve them one at a time. For older entries without an attempt ID, `resolve` takes the last open entry first. A partial drop writes `resolved_partial` so older readers keep the block. Each existing `failed` line still counts toward the limit for its scheduled time.

Older versions cannot associate a late failure with a particular attempt. If versions have already overlapped, inspect the history and platform with the newer version before restarting any jobs. An older reader can mistake an uncertain outcome for permission to post again.

## Expected accounts

Run `postkasten doctor` and check the returned LinkedIn author URN and Bluesky DID and handle. To require a particular destination, add either or both entries to `postkasten.config.json`:

```json
{
  "expectedAccounts": {
    "linkedin": "urn:li:person:example",
    "bluesky": "writer.example"
  }
}
```

Prefer a DID for Bluesky because handles can change. Handles compare case-insensitively without a leading @. DIDs and LinkedIn person URNs must match exactly. Leaving a channel out uses the signed-in account and prints a hint in `doctor`. A mismatch, incomplete identity or unavailable login with an expected account fails that channel and triggers a notification. The post remains pending within its due window. No media or post is sent for it and no attempt is recorded. The other channels can continue. The check also applies to test posts and Bluesky profile updates. Offline previews use simulated identities and skip this check.

## Enabling channels one at a time

`channels` in `postkasten.config.json` (default `["linkedin", "bluesky"]`) lists the channels the publisher serves. A channel that is not listed is left alone: its posts stay pending, no state line is written, `doctor` skips its checks. Useful while one account is not connected yet. When you enable it later, posts whose `at` is already past the due window get a `skipped` line on the next run; set a new `at` for the ones you still want out. A file whose other channel was already published keeps that `published` line whatever `at` says.

## Notifications

By default `notificationsRequired` is false and an unset topic disables notifications. Set `"notificationsRequired": true` in `postkasten.config.json` to report a missing topic even on idle runs. Both `doctor` and `publish` exit 1 if a required topic is missing or an attempted delivery fails. The publisher still processes eligible posts and keeps their results. Delivery failures never count as publishing attempts. Neither command sends a test notification. Both validate the queue offline, including future files.

With `NTFY_TOPIC` set, every published post, skip, failure, unknown outcome, open intent, lost state line, due invalid post and doctor finding is one ntfy message (title, priority, tags, click URL). Subscribe to the topic in the ntfy app.

## Recovering

| Symptom | Meaning | What to do |
| --- | --- | --- |
| "open intent" / "outcome unknown" | An attempt started and its result never reached the log (job killed, push failed, or the create request failed in a way that does not prove nothing was posted). | Check the platform. `postkasten resolve <file> <channel> --published <id>` if it is there, `--drop` if not. Commit, push. |
| "state lost" | The post is live but its `published` line could not be pushed. The run stopped. | Run the `postkasten resolve … --published <id>` command from the message, commit, push. Then fix the push access. |
| "due post is invalid" | A due post within `dueWindowHours` fails validation and is not posted. Past the window it is only logged. | `postkasten validate`, fix the file (or the rule/config). If it is now beyond `dueWindowHours`, set a new `at`. |
| "post skipped" | The schedule did not run for more than `dueWindowHours`. | Set a new `at`. |
| "giving up" | Three failures for the same `at`. | Read the error in the ntfy message or the log, fix, set a new `at`. |
| "git preflight failed" | Token expired, branch protection, or the remote moved. | Fix the access; the next run picks up where it stopped. |
| doctor: "token is no longer active" | LinkedIn token expired. | `postkasten linkedin auth`, update the variable. |
