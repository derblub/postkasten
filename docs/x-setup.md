# Publishing to X

X is optional and costs money. Existing installations keep LinkedIn and Bluesky only. Review [X pricing](https://docs.x.com/x-api/getting-started/pricing) in the Developer Console before enabling X.

## One app, three connections

1. Register a **confidential Web App** in the [Developer Console](https://developer.x.com/). Configure [OAuth 2.0 Authorization Code with PKCE](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code), read and write access, the app website and the exact callback `http://127.0.0.1:8765/callback`. The client requests only `tweet.read tweet.write users.read media offline.access`. Set a spending cap, purchase credits and check automatic recharge settings.
2. Use a password manager to generate 32 random bytes encoded in standard base64 for `X_STATE_KEY`. Supply this dedicated key, `X_CLIENT_ID` and `X_CLIENT_SECRET` locally and as protected, masked CI variables. Keep them out of Git and logs. Only trusted jobs should receive them. The private content repository needs its normal Git write permission. No CI administration token is required.
3. Add aliases and the expected numeric X user IDs as strings in `postkasten.config.json`. Use the account owner's independently verified IDs, for example from their account data. Keep the existing channel list until the accounts are connected. Commit and push the config on the private repository's configured branch.

```json
{
  "channels": ["linkedin", "bluesky"],
  "xAccounts": {
    "studio": { "userId": "123", "daily": 0, "links": 0 },
    "notes": { "userId": "456", "daily": 0, "links": 0 },
    "music": { "userId": "789", "daily": 0, "links": 0 }
  }
}
```

4. In a trusted local checkout with write access to the configured branch, run `postkasten x-login studio`. Open the printed local URL on the same machine, check which X profile is active and approve. Repeat with `postkasten x-login notes` and `postkasten x-login music` in the appropriate browser profiles. The callback validates state and uses S256 PKCE. The [code exchange](https://docs.x.com/fundamentals/authentication/oauth-2-0/user-access-token) starts immediately. The client verifies [GET /2/users/me](https://docs.x.com/x-api/users/get-my-user) against the expected ID before saving. If you approved the wrong profile, reconnect that account first, then retry with the intended browser profile.
5. The command pushes only the encrypted connection directly to the configured branch using an isolated Git index. Update your local checkout with `git pull --ff-only` before editing the config again. Add `"x"` to `channels` with both limits still zero. Run `postkasten doctor` to see access expiry and verify active identities. Expired access is reported without spending a refresh token. A read cannot prove write permission.
6. Review `postkasten validate --offline` and `postkasten plan`. Set appropriate limits in a local copy for `postkasten publish --dry-run --now 2027-03-10T09:00:00+01:00`. Zero limits also pause previews. CLI previews use no network and substitute placeholders for other channels' link cards. Use online validation for live Open Graph checks. Enable nonzero limits on the scheduled branch only after reviewing all due files.

## Connection lifecycle

Access tokens typically last two hours. Allow about six months for an unused refresh token. After prolonged inactivity you may need to reconnect with `postkasten x-login <alias>`. The client uses the expiry returned by X. Before publication it rotates an expiring token by replacing the previous sealed file with a unique marker on origin. Only the successful writer may exchange the single-use refresh token. The replacement pair must reach origin before any API use. Each `state/x-<userId>.json` uses AES-256-GCM, a fresh nonce and the account ID as authenticated data. Git history retains old ciphertext. Protect the state key separately and never restore old credentials from history.

After a temporary exchange error, the publisher restores the sealed state and waits until the next run. For `invalid_client`, check the configured app credentials. For `invalid_grant` or interrupted storage, check that no publisher is still rotating the connection, then run `postkasten x-login <alias>` again. A new state key requires reconnecting every account. Other channels continue independently. The [create endpoint](https://docs.x.com/x-api/posts/create-or-edit-post) receives a stable Idempotency-Key for the same request. X may ignore this header. The Git intent remains authoritative.

## Choose one account per file

```markdown
---
at: 2027-03-10T09:00:00+01:00
x:
  account: studio
  link: https://example.org/demo
---
## x
I put the two versions side by side.
```

An X block can sit alongside LinkedIn and Bluesky. A link goes into the post text once. X handles its preview. Replace `link` with `text: true` for plain text or one of the following media fields. Put a URL in the section text when combining a link with media. Card overrides, caption files, thumbnails and language settings are unsupported on X.

```yaml
x:
  account: notes
  images:
    - file: media/preview.png
      alt: Two versions of a page, with the navigation moved to the left.
```

```yaml
x:
  account: studio
  video:
    file: media/preview.mp4
    alt: The menu opens as the page narrows.
```

Use one to four committed JPEG or PNG files up to 5 MB each, or one H.264 MP4 from 0.5 seconds to 20 minutes up to 512 MB. Each asset requires 1–1,000 characters of alt text. Install FFmpeg with ffprobe. The client [initializes](https://docs.x.com/x-api/media/initialize-media-upload), [appends](https://docs.x.com/x-api/media/append-media-upload) 4 MB chunks, [finalizes](https://docs.x.com/x-api/media/finalize-media-upload), checks [processing status](https://docs.x.com/x-api/media/get-media-upload-status) when requested and attaches [metadata](https://docs.x.com/x-api/media/create-media-metadata) before [creating the post](https://docs.x.com/x-api/posts/create-or-edit-post). See [media limits](https://docs.x.com/x-api/media/quickstart/best-practices).

Processing media IDs are recorded against the account, file, schedule and committed media blob. After a five-minute processing budget the next run queries the same job while its ID is valid. Waiting for media or daily capacity is a normal exit. A day change between intent and dispatch closes the unsent attempt.

## Costs and recovery

- X uses [weighted length](https://docs.x.com/fundamentals/counting-characters) up to 280. URLs count as 23, emoji sequences as two. Validation normalizes to NFC and warns about links, including likely bare domains in media posts. Domain detection is conservative and may flag things like filenames. Use full HTTPS URLs. X determines the final count and price.
- The published rates checked on 2026-12-28 were USD 0.015 per create, USD 0.200 with a URL, USD 0.005 per metadata request and USD 0.010 per user read at the standard rate. For example, a single image with a URL adds up to USD 0.215 including one identity check, before any separate upload fees. Check the console for current per-endpoint rates, including upload and status operations. Never assume unlisted calls are free.
- The identity check runs once per active account per publishing run. No automatic timeline reads occur. A doctor run uses one lookup per enabled account with unexpired access. Avoid frequent doctor schedules.
- `daily` caps create attempts per numeric account ID per day in the configured time zone. `links` caps the subset containing URLs. A zero limit disables that category. An intent reserves capacity even on rejection, timeout or manual resolution. Reservations survive alias changes. Runs recheck capacity after a rejected Git push. Over-budget files stay pending until capacity returns or the due window closes. These limits apply within one shared state file. Uploads and identity checks can still incur charges, so also set a console spending limit.
- Each file has one X identity in the log. Changing the account on a published file cannot send it again. For an open intent, check the recorded account manually in the X app. If present, use `postkasten resolve posts/example.md x --published 123` with the actual file and post ID. Only after confirming absence use `postkasten resolve posts/example.md x --drop`. Commit and push the state change before restarting. Never rename a published file or retry a doubtful create.
