# Push Notification Preview Worker

This configuration is isolated from the production Worker.

- Worker name: `roster-push-preview`
- Worker URL: `https://roster-push-preview.toxinmoy.workers.dev`
- Pages branch alias: `https://push-notifications.roster-bps.pages.dev`
- Roster KV: `roster-push-preview-data` (isolated)
- Subscription KV: `roster-push-preview-subscriptions` (isolated)
- No production roster KV or Durable Object binding is used.
- Only the Pages branch alias above is allowed to use this Preview Worker.

The Preview Worker has been deployed with a once-per-minute scheduler. The reminder weekday and time are read from Admin-managed settings and evaluated in the Asia/Dhaka timezone. The Pages branch API proxy routes this branch alias to the Preview Worker; `api-config.js` remains same-origin and does not contain a Worker secret or hard-coded production API URL.

## Required Worker secrets

The Preview Worker is currently configured with the required Secret Text values. If the Preview Worker is recreated, open **Workers & Pages → roster-push-preview → Settings → Variables and Secrets** and restore the following values.

- `SITE_PASSWORD` — use the exact existing main roster site password.
- `ADMIN_PASSWORD` — use the exact existing admin password.
- `SESSION_SECRET` — a separate random infrastructure secret of at least 32 characters. This is not a user-facing password.
- `VAPID_PUBLIC_KEY` — public key from the VAPID key pair.
- `VAPID_PRIVATE_KEY` — private key from the same pair; keep it secret.
- `VAPID_SUBJECT` — use `https://roster-bps.pages.dev/`.

**Do not create a new site password or a new admin password.** Reuse the two existing passwords only in the isolated Preview Worker settings. Do not paste passwords or private keys into GitHub, this chat, or source files.

To generate a VAPID key pair locally, run:

```sh
npx --yes web-push generate-vapid-keys --json
```

Copy the generated public and private keys directly into the corresponding Preview Worker Secret Text fields. Do not commit the generated output. Generate a separate random value for `SESSION_SECRET`; do not reuse either login password.

## Preview behaviour

- Push controls appear only after the site is installed as a PWA and the user is authenticated.
- Notification permission is requested separately; installation alone does not grant permission.
- The notification click opens the same site. If the session has expired, the user logs in with the existing main site password.
- The Admin panel provides a test notification and an emergency announcement form. Both use the existing admin authentication.
- Admins can enable or disable new-roster, roster-change, weekly-reminder, and emergency-announcement events independently. The weekly reminder weekday and time are editable in the installed Admin PWA and are stored in the Push KV settings record. Time is interpreted in Asia/Dhaka. The current defaults are Thursday at 18:00 Bangladesh time.
- The scheduler runs once per minute so Admin-selected reminder times do not require a code change or redeployment. Delivery is idempotent per Bangladesh local date.
- The recipient audience is currently everyone; the settings endpoint reports `audience: all`. Roster-change notifications are sent only after meaningful saved roster changes; metadata-only saves do not trigger a push.
- The service worker does not cache roster data, login sessions, or API responses. Offline roster viewing is not enabled.

## Local deploy command

The Preview Worker is already deployed through the Cloudflare API. For a later code update, run this from the `cloudflare` directory:

```sh
npx wrangler deploy --config wrangler.preview.toml
```

Test notification and emergency announcement delivery have already been confirmed on the user's phone and computer. Automated tests cover Admin-only settings access, event toggles, validation, and a custom weekday/time in Bangladesh timezone. A real-device roster-change test and the first scheduled reminder delivery should still be confirmed before the coordinated Production rollout.
