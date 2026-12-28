# Publishing to X

X is optional and costs money. Existing installations keep LinkedIn and Bluesky only. Review [X pricing](https://docs.x.com/x-api/getting-started/pricing) in the Developer Console before enabling X.

## Connect each account

1. Sign in to the [Developer Console](https://developer.x.com/) as the application owner. Register a developer account, describe the scheduling use case, create an app, buy credits and set a spending limit. Disable automatic recharge unless you specifically want it.
2. In the app settings enable OAuth 1.0a user authentication with **Read and write** permission. Supply the website and callback URL required for the app. No direct message permission is needed.
3. Save the API key and API secret in a password manager. For the account owning the app, generate its access token and access token secret **after** enabling writes. For another account, either use that account's own app or complete X's [three-legged authorization](https://docs.x.com/fundamentals/authentication/oauth-1-0a/obtaining-user-access-tokens) with a trusted OAuth client. Register its exact callback, obtain a request token, have the intended user approve it, then exchange the verifier and request token for that user's token pair. Do not supply an app-only bearer token.
4. Record the numeric user ID from the authorization result or a signed [GET /2/users/me](https://docs.x.com/x-api/users/get-my-user) request. Keep IDs as strings. Pick one lowercase local alias per ID. The alias can use letters, digits and underscores and must start with a letter.
5. Set four masked, protected environment variables per alias on a trusted runner. For `studio` set `X_STUDIO_API_KEY`, `X_STUDIO_API_SECRET`, `X_STUDIO_ACCESS_TOKEN` and `X_STUDIO_ACCESS_TOKEN_SECRET`. Use the same suffixes with `X_NOTES_` for the second account. Even a shared app needs its key pair under each prefix. Do not store credentials in Markdown, config, Git or job output.
6. Merge the following fields into `postkasten.config.json` using real user IDs. Leave `x` out of `channels` while preparing the queue. Set the limits to zero for a read-only identity check before scheduling. Enable publishing only after reviewing all due files.

```json
{
  "channels": ["linkedin", "bluesky", "x"],
  "xAccounts": {
    "studio": { "userId": "123", "daily": 2, "links": 1 },
    "notes": { "userId": "456", "daily": 1, "links": 0 }
  }
}
```

7. Run `postkasten validate --offline`, `postkasten plan` and `postkasten publish --dry-run --now 2027-03-10T09:00:00+01:00` before connecting the schedule. The CLI preview uses simulated credentials, uploads and replies. It skips identity checks and uses offline placeholders for other channels' link cards. Use online validation for real Open Graph checks.
8. With X enabled, run `postkasten doctor` on a trusted runner. It checks each expected ID against the signed user endpoint, including accounts with zero limits. A successful read verifies identity but cannot prove write permission. [OAuth 1.0a](https://docs.x.com/fundamentals/authentication/oauth-1-0a/overview) has no scheduled refresh or fixed expiration. On revocation, key rotation or a permission change, regenerate or reauthorize, replace the relevant protected variables and rerun doctor. See [token lifetime](https://docs.x.com/x-ads-api/getting-started/step-by-step-guide).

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

## Costs and recovery

- X uses [weighted length](https://docs.x.com/fundamentals/counting-characters) up to 280. URLs count as 23, emoji sequences as two. Validation normalizes to NFC and warns about links, including likely bare domains in media posts. Domain detection is conservative and may flag things like filenames. Use full HTTPS URLs. X determines the final count and price.
- The published rates checked on 2026-12-28 were USD 0.015 per create, USD 0.200 with a URL, USD 0.005 per metadata request and USD 0.010 per user read at the standard rate. For example, a single image with a URL adds up to USD 0.215 including one identity check, before any separate upload fees. Check the console for current per-endpoint rates, including upload and status operations. Never assume unlisted calls are free.
- The identity check runs once per active account per publishing run. No automatic timeline reads occur. A doctor run costs one user lookup per enabled account. Avoid frequent doctor schedules.
- `daily` caps create attempts per numeric account ID per day in the configured time zone. `links` caps the subset containing URLs. A zero limit disables that category. An intent reserves capacity even on rejection, timeout or manual resolution. Reservations survive alias changes. Runs recheck capacity after a rejected Git push. Over-budget files stay pending until capacity returns or the due window closes. These limits apply within one shared state file. Uploads and identity checks can still incur charges, so also set a console spending limit.
- Each file has one X identity in the log. Changing the account on a published file cannot send it again. For an open intent, check the recorded account manually in the X app. If present, use `postkasten resolve posts/example.md x --published 123` with the actual file and post ID. Only after confirming absence use `postkasten resolve posts/example.md x --drop`. Commit and push the state change before restarting. Never rename a published file or retry a doubtful create.
