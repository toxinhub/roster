# Push Notification Preview Worker

This configuration is deliberately separate from the production Worker.

- Worker name: `roster-push-preview`
- Roster KV: `roster-push-preview-data` (isolated)
- Subscription KV: `roster-push-preview-subscriptions` (isolated)
- No production KV or Durable Object binding is used.
- Only the Pages branch origin `https://push-notifications.roster-bps.pages.dev` is allowed to read/write this preview Worker.

## Required Worker secrets

Set these in the preview Worker only. Do not paste secret values into GitHub or chat:

- `SITE_PASSWORD` — preview-only site password
- `ADMIN_PASSWORD` — different preview-only admin password
- `SESSION_SECRET` — random secret, at least 32 characters
- `VAPID_PUBLIC_KEY`
- `VAPID_PRIVATE_KEY`
- `VAPID_SUBJECT` — an HTTPS contact URL or mailto address

Use the same existing site password and admin password that the roster already uses. Do not create or introduce any new user-facing password for Push or Preview. Configure those existing password values as secrets on the isolated preview Worker only; this does not change the production Worker. The preview still needs its own independent SESSION_SECRET (random, at least 32 characters), because session-signing secrets are infrastructure credentials rather than a user password.

## Deploy from the `cloudflare` directory

```sh
npx wrangler deploy --config wrangler.preview.toml
```

The Pages preview's `api-config.js` must point to the preview Worker URL before browser testing. Do not change the production `api-config.js` or production Worker.
