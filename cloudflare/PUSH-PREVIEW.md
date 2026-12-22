# Push Notification Preview Worker

This configuration is isolated from the production Worker.

- Worker name: `roster-push-preview`
- Worker URL: `https://roster-push-preview.toxinmoy.workers.dev`
- Pages branch alias: `https://push-notifications.roster-bps.pages.dev`
- Roster KV: `roster-push-preview-data` (isolated)
- Subscription KV: `roster-push-preview-subscriptions` (isolated)
- No production roster KV or Durable Object binding is used.
- Only the Pages branch alias above is allowed to use this Preview Worker.

The Preview Worker has been deployed and its weekly reminder trigger is set to Thursday at 18:00 Bangladesh time (12:00 UTC). The Pages branch API proxy routes this branch alias to the Preview Worker; `api-config.js` remains same-origin and does not contain a Worker secret or hard-coded production API URL.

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
- A weekly reminder is scheduled for Thursday at 18:00 Bangladesh time. Roster changes are sent after a meaningful saved roster change; metadata-only saves do not trigger a push.
- The service worker does not cache roster data, login sessions, or API responses. Offline roster viewing is not enabled.

## Local deploy command

The Preview Worker is already deployed through the Cloudflare API. For a later code update, run this from the `cloudflare` directory:

```sh
npx wrangler deploy --config wrangler.preview.toml
```

Do not deploy the production Worker or merge the Draft PR until the roster-change notification and the Thursday reminder have also been verified end-to-end. Test notification and emergency announcement delivery have already been confirmed on the user's phone and computer.
