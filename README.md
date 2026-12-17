# XArcWork

Standalone public, read-only Google Drive viewer running as a single
Cloudflare Worker. It connects directly to **one** Google Drive account and
publishes **one** root folder: visitors can browse folders, inspect file
details, and download files — no login, no upload, no delete, no admin
surface at all.

Only items under the configured root folder are ever served. Before listing
or downloading any non-root id, the Worker verifies ancestry by walking
Drive `parents` up to the root; anything outside is rejected. Trashed items
are hidden, folders cannot be downloaded, and native Google formats
(Docs/Sheets/Slides) return `400` — export them in Drive first if they
should be downloadable.

## Routes

| Route | Description |
| --- | --- |
| `GET /` | Viewer UI (inline CSS/JS, list view, breadcrumb, folder filter) |
| `GET /api/list?folder_id=<id>` | JSON `{ folder_id, items: [{ id, name, mime_type, is_folder, size, modified_time }], truncated }`; `folder_id` defaults to the root |
| `GET /api/download?id=<id>` | Streams the file from Drive (`Range` supported) |
| `GET /healthz` | `{ "status": "ok" }` |

Only `GET` is accepted. Google errors surface as a generic `502` JSON;
Google error bodies are never relayed.

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | secret | OAuth client id |
| `GOOGLE_CLIENT_SECRET` | secret | OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | secret | Refresh token for the Drive account (read-only scope is enough) |
| `ROOT_FOLDER_ID` | var in `wrangler.toml` | Drive folder id published as the archive root |
| `SITE_TITLE` | var, optional | Page title (default `Xinu Archive`) |

### Google Cloud setup (one time)

1. In [Google Cloud Console](https://console.cloud.google.com/), create a
   project and enable the **Google Drive API**.
2. Configure the OAuth consent screen. Set it to **In production** —
   refresh tokens issued while the app is in *Testing* mode expire after
   7 days.
3. Create an OAuth client of type **Web application** and add
   `https://developers.google.com/oauthplayground` as an authorized
   redirect URI.
4. Get a refresh token, e.g. via the
   [OAuth 2.0 Playground](https://developers.google.com/oauthplayground):
   open the gear menu, check *Use your own OAuth credentials*, enter the
   client id/secret, then authorize the scope
   `https://www.googleapis.com/auth/drive.readonly` with the Drive account
   that owns the archive, and exchange the code for tokens. Copy the
   **refresh token**.
5. Find `ROOT_FOLDER_ID`: open the archive folder in Drive; the id is the
   last part of the URL (`.../folders/<ROOT_FOLDER_ID>`).

## Develop

```bash
npm test            # node --test, mocks Google token + Drive fetch
npx wrangler dev    # local Worker on http://localhost:8787
```

For local development, copy `.dev.vars.example` to `.dev.vars` and fill it
in (`.dev.vars` is git-ignored). No build step and no runtime dependencies;
`src/index.js` is plain JavaScript.

## Deploy

```bash
npx wrangler login
# 1. Set ROOT_FOLDER_ID (and SITE_TITLE) in wrangler.toml
# 2. Store the Google credentials as secrets:
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
# 3. Deploy:
npx wrangler deploy
```

### Workers Builds (git-connected)

Instead of deploying by hand, connect this repository in the Cloudflare
dashboard: **Workers & Pages → xarcwork → Settings → Builds → Connect**,
pick the repo and branch `main`, leave the build command empty and use
`npx wrangler deploy` as the deploy command. Every push then deploys
automatically. Secrets and vars are still set once as above (dashboard
**Settings → Variables and Secrets** works too).

### Custom domain `viewer.example.com`

Either uncomment the `routes` block in `wrangler.toml` and redeploy, or in
the Cloudflare dashboard open **Workers & Pages → xarcwork → Settings →
Domains & Routes** and add route `viewer.example.com/*` on the `viewer.example.com`
zone. The zone needs a proxied DNS record for `viewer.example.com` (an `AAAA`
record pointing at `100::` works as a placeholder when only the Worker
answers). Remove any old tunnel/origin route for that hostname first so the
Worker is the only thing answering.

## Security notes

- Read-only by construction: only `GET`, only list + download, and a
  read-only Drive scope (`drive.readonly`) is sufficient.
- Root confinement: non-root ids are ancestry-checked against
  `ROOT_FOLDER_ID` before anything is listed or streamed; trashed items
  are never served.
- Credentials never reach the browser; the access token is cached in Worker
  memory only until near expiry.
- API responses are `no-store`; the UI shell is cached briefly and served
  with a strict CSP plus `nosniff` / frame / referrer protections.
- Downloads stream through the Worker without buffering the whole file and
  forward `Range` / `If-Range`, so resumable downloads work.

## License

MIT, Copyright 2026 Viko.
