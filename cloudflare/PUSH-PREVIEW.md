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

The preview can use separate temporary passwords; production passwords and session secrets are not needed or copied.

## Deploy from the `cloudflare` directory

```sh
npx wrangler deploy --config wrangler.preview.toml
```

The Pages preview's `api-config.js` must point to the preview Worker URL before browser testing. Do not change the production `api-config.js` or production Worker.
