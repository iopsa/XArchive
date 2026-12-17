# XArchive

Standalone public, read-only Google Drive viewer running as a single
Cloudflare Worker. It connects directly to **one** Google Drive account and
publishes **one** root folder: visitors can browse folders, inspect file
details, see whether Google has blocked a file as malware/spam, and
download files — no login, no upload, no delete, no admin surface at all.

It follows the same shape as the previous `xinu-archive` Worker: the Worker
handles `/api/*`, and the frontend is static files in `public/` served by
**Workers Assets** (binding `ASSETS`). Status results are cached in an
optional **KV** namespace (`STATUS_CACHE`); without the binding everything
still works, just uncached.

Only items under the configured root folder are ever served. Before listing,
checking, or downloading any non-root id, the Worker verifies ancestry by
walking Drive `parents` up to the root; anything outside is rejected.
Trashed items are hidden, folders cannot be downloaded, and native Google
formats (Docs/Sheets/Slides) return `400` — export them in Drive first if
they should be downloadable.

## Preview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/preview-dark.png">
  <img alt="XArchive viewer — folder listing with download links and a blocked-file badge" src="docs/preview-light.png">
</picture>

*Sample data. The UI follows the visitor's system theme (light/dark)
automatically; files Google blocks as malware/spam get a
"⚠ Blocked by Google" badge and no download link.*

## Routes

| Route | Description |
| --- | --- |
| `GET /` (and any non-`/api/` path) | Viewer UI from Workers Assets (`public/index.html`): list view, breadcrumb, folder filter, automatic dark mode, blocked-file badges |
| `GET /api/health` | `{ status, configured, title, root_configured, status_cache }` — configuration summary, never secrets (`/healthz` is an alias) |
| `GET /api/files?folder_id=<id>` | JSON `{ folder_id, items: [{ id, name, mime_type, is_folder, size, modified_time }], truncated }`; `folder_id` defaults to the root (`/api/list` is a compatibility alias) |
| `GET /api/files/:id/status` | JSON `{ id, name, blocked, reason, can_download, checked_at, cached }` — whether Google blocks the file (malware/spam) |
| `GET /api/download/:id` | Streams the file from Drive (`Range`/`If-Range` supported, resumable); `403` with `{ blocked: true, reason }` for blocked files (`/api/download?id=<id>` is a compatibility alias) |

Only `GET` is accepted on the API. Google errors surface as a generic `502`
JSON; Google error bodies are never relayed.

### Blocked-file status

Google flags abusive files in Drive API v3 metadata two ways: a
`contentRestrictions` entry whose reason names the abuse (malware, spam,
…), and `capabilities.canDownload` flipping to `false` — the same flag that
makes media downloads fail. The status endpoint checks both (after the same
ancestry check as download) and reports `blocked: true` with Google's reason
when available. Downloads of blocked files are refused up front with `403`
instead of failing midway.

Results are cached in KV under `status:<id>` for 6 hours when the
`STATUS_CACHE` binding exists. The binding is optional: with no KV (or a KV
error) the endpoint answers from a live Drive metadata check. The UI asks
for the status of each visible file (capped fan-out), shows a
"⚠ Blocked by Google" badge, and removes the download link for blocked
files.

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | secret | OAuth client id |
| `GOOGLE_CLIENT_SECRET` | secret | OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | secret | Refresh token for the Drive account (read-only scope is enough) |
| `ROOT_FOLDER_ID` | var in `wrangler.toml` | Drive folder id published as the archive root |
| `SITE_TITLE` | var, optional | Page title (default `Xinu Archive`), served via `/api/health` |
| `ASSETS` | Workers Assets binding | Static frontend in `public/` (configured in `wrangler.toml`) |
| `STATUS_CACHE` | KV binding, optional | Cache for blocked-file status results |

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
npm test            # node --test, mocks Google token + Drive fetch + KV
npx wrangler dev    # local Worker + assets on http://localhost:8787
```

For local development, copy `.dev.vars.example` to `.dev.vars` and fill it
in (`.dev.vars` is git-ignored). No build step and no runtime dependencies;
`src/index.js` and `public/index.html` are plain JavaScript/HTML.

## Deploy

This repo is configured to **overwrite the existing `xarchive`
Worker** (renamed from `xinu-archive`): `wrangler.toml` carries that Worker name, the real
`ROOT_FOLDER_ID`, and the existing `STATUS_CACHE` KV binding, so deploying
keeps the Google secrets and the `viewer.example.com` custom domain already
attached to the Worker — only the code changes. Secrets are never in this
repo. Connect the GitHub repo via Workers Builds (below) or deploy by hand:

```bash
npx wrangler login
npx wrangler deploy
```

For a fresh Worker instead, the one-time setup is:
npx wrangler login
# 1. Set ROOT_FOLDER_ID (and SITE_TITLE) in wrangler.toml
# 2. Create the status-cache KV namespace (optional but recommended),
#    then uncomment the [[kv_namespaces]] block in wrangler.toml and
#    fill in the id it prints:
npx wrangler kv namespace create STATUS_CACHE
# 3. Store the Google credentials as secrets:
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
# 4. Deploy (uploads the Worker and the public/ assets together):
npx wrangler deploy
```

### Workers Builds (git-connected)

Instead of deploying by hand, connect this repository in the Cloudflare
dashboard: **Workers & Pages → xarcwork → Settings → Builds → Connect**,
pick the GitHub repo (`iopsa/XArchive`) and branch `main`, leave the build
command empty and use `npx wrangler deploy` as the deploy command. Every
push then deploys automatically. Secrets, vars, and the KV binding are
still set once as above (dashboard **Settings → Variables and Secrets** /
**Settings → Bindings** works too). Note: if the KV binding is only added
in the dashboard, a later `wrangler deploy` from this repo would remove it —
keep the binding in `wrangler.toml` as the source of truth.

### Custom domain `viewer.example.com`

Either uncomment the `routes` block in `wrangler.toml` and redeploy, or in
the Cloudflare dashboard open **Workers & Pages → xarcwork → Settings →
Domains & Routes** and add route `viewer.example.com/*` on the `viewer.example.com`
zone. The zone needs a proxied DNS record for `viewer.example.com` (an `AAAA`
record pointing at `100::` works as a placeholder when only the Worker
answers). If the old `xinu-archive` Worker still holds the domain, remove
its route/custom domain first so only one Worker answers.

## Security notes

- Read-only by construction: only `GET`, only list + status + download, and
  a read-only Drive scope (`drive.readonly`) is sufficient.
- Root confinement: non-root ids are ancestry-checked against
  `ROOT_FOLDER_ID` before anything is listed, checked, or streamed; trashed
  items are never served.
- Credentials never reach the browser; the access token is cached in Worker
  memory only until near expiry. `/api/health` reports only booleans and
  the site title.
- API responses are `no-store` with `nosniff` / frame / referrer
  protections; the static frontend contains no secrets.
- Downloads stream through the Worker without buffering the whole file and
  forward `Range` / `If-Range`, so resumable downloads work. Files Google
  blocks as malware/spam are refused with `403` before any bytes flow.

## License

MIT, Copyright 2026 Viko.
