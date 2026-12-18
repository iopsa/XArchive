# XArchive

Public, read-only Google Drive viewer as a single Cloudflare Worker.
Visitors browse folders and download files without login. No upload, no delete, no admin surface.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/preview-dark.png">
  <img alt="XArchive viewer" src="docs/preview-light.png">
</picture>

## Features

- Browse + download one Drive folder tree, confined to `ROOT_FOLDER_ID`
  (ancestry-checked; anything outside is rejected)
- Deep-link folders with a fixed 10-character code (`/#aB3xK9pQ2m`, same
  length at any depth; code→folder mapping in KV): the URL follows the
  folder, refresh and the Back button keep your place, folder links can
  be shared (older long-hash links still work)
- Sort by name / last modified / size (click a column header), filter the
  current folder (`/` focuses the filter), folder summary line
- Global search across all folders (Enter in the filter box), with each
  result's folder path and a working breadcrumb
- Preview images, video, audio, PDF, and plain text (512 KiB cap) in an
  overlay with prev/next navigation; FOLDERS/FILES sections with an
  item-count badge on each folder row
- Stable short download links (`/d/<10-char code>`, same code every visit,
  safe to bookmark/save) via the copy button in the file details dialog;
  the toolbar button copies the current folder's link
- File details dialog (info button): type, exact size, modified time,
  folder path, and MD5 checksum with copy button for verifying downloads
- Blocked-file check: files Google flags as malware/spam get a
  "⚠ Blocked by Google" badge and cannot be downloaded
  (`GET /api/files/:id/status`, batch `GET /api/status?ids=`,
  cached in KV `STATUS_CACHE`); Google quota/rate-limit 403s are reported
  as temporary unavailability, not as a block
- Google-native files download via export (Docs/Slides → PDF,
  Sheets → XLSX, Drawings → PNG); Drive shortcuts to files and folders work
- Real Drive ids never leave the Worker: responses carry stable opaque
  AES-GCM tokens (legacy raw-id links still work, ancestry-checked)
- Frontend in `public/` via Workers Assets, light/dark theme toggle
  (remembered), favicon + Open Graph tags, `noindex` + `robots.txt`
- Versioned app assets and no-store listing fetches, so UI updates and
  folder badges appear on first load — no manual refresh needed
- API: `GET /api/health`, `GET /api/files?folder_id=`,
  `GET /api/search?q=` (`ext:<ext>` filter, `offset` pagination),
  `GET /api/files/:id/status`, `GET /api/status?ids=`,
  `GET /api/download/:id` (Range/resume, HEAD; `?inline=1` previews
  image/video/audio/PDF/plain-text only, everything else downloads as
  attachment), `GET /d/<code>` (stable short download link),
  `GET /api/thumb/:id` (image thumbnail proxy)

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | secret | OAuth client id |
| `GOOGLE_CLIENT_SECRET` | secret | OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | secret | Refresh token, `drive.readonly` scope |
| `ROOT_FOLDER_ID` | secret | Drive folder published as root |
| `ID_TOKEN_SECRET` | secret, optional | Your own random string; keeps short-link codes stable if the Google refresh token is ever replaced (set once, never change it) |
| `SITE_TITLE` | var, optional | Page title (default `XArchive`) |
| `STATUS_CACHE` | KV binding | Blocked-file status cache |
| `ASSETS` | Assets binding | Static frontend in `public/` |

Secrets live only on the Worker, never in this repo.

## Self-host your own

You need: a Google account with the Drive folder you want to publish, a
free Cloudflare account, and Node.js 18+ locally. About 15 minutes.

### 1. Google credentials (one time)

1. [Google Cloud Console](https://console.cloud.google.com): create a
   project, then enable the **Google Drive API**
   (APIs & Services → Library → Google Drive API → Enable).
2. APIs & Services → OAuth consent screen: choose **External**, fill in
   an app name and your email, then set publishing status to
   **In production**. This matters: in Testing mode the refresh token
   dies after 7 days.
3. APIs & Services → Credentials → Create credentials → OAuth client ID
   → **Web application**. Add this authorized redirect URI:
   `https://developers.google.com/oauthplayground`
   Note the client id and client secret.
4. Open the [OAuth Playground](https://developers.google.com/oauthplayground),
   click the gear icon, tick **Use your own OAuth credentials** and paste
   your client id/secret. In Step 1 authorize this scope:
   `https://www.googleapis.com/auth/drive.readonly`
   Sign in with the Google account that owns the folder, then in Step 2
   click **Exchange authorization code for tokens** and copy the
   **refresh token**.
5. Get your root folder id: open the folder in Google Drive, the id is
   the last part of the URL (`drive.google.com/drive/folders/<ID>`).

### 2. Cloudflare Worker

```bash
git clone https://github.com/iopsa/XArchive.git
cd XArchive
npm install
npx wrangler login
npx wrangler kv namespace create STATUS_CACHE
```

The last command prints a namespace `id`. Edit `wrangler.toml`:

- `name` — your Worker name (any name you like)
- the `STATUS_CACHE` binding `id` — replace it with the id just printed
  (the committed id belongs to the author's account and will not work
  for you)
- `workers_dev = true` if you want a free `*.workers.dev` address, or
  keep `false` and attach your own domain later in the dashboard
  (Worker → Settings → Domains & Routes)
- `SITE_TITLE` — your site's title

### 3. Secrets and deploy

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
npx wrangler secret put ROOT_FOLDER_ID
npx wrangler secret put ID_TOKEN_SECRET   # optional but recommended
npx wrangler deploy
```

`ID_TOKEN_SECRET` is not from Google: invent any long random string
(e.g. `openssl rand -hex 32`), set it once and never change it. It keeps
the short folder/download codes stable even if you later replace the
Google refresh token. Without it the codes derive from the refresh
token instead.

Always add these as **Secrets**, never as plain Variables — deploys
overwrite plain Variables, which silently breaks the site.

### 4. Check it works

Open your Worker URL. You should see your root folder's contents.
`GET /api/health` should answer
`{"status":"ok","configured":true,...}` — if `configured` is `false`,
a secret is missing or was added as a Variable instead of a Secret.

### Updating

```bash
git pull
npx wrangler deploy
```

Or connect the repo to **Workers Builds** (Worker → Settings → Builds)
with build command `npm install` and deploy command
`npx wrangler deploy`, and every push to `main` deploys itself.

### Troubleshooting

- **Site loads but the list is empty / health says not configured** —
  a secret is missing, or was saved as a Variable. Re-add as Secret.
- **Worked for a week, then stopped** — the OAuth consent screen is
  still in Testing mode; set it to In production and redo step 1.4.
- **Deploy fails about the KV namespace** — the `STATUS_CACHE` id in
  `wrangler.toml` is still the author's; create your own (step 2).
- **No URL after deploy** — `workers_dev = false` and no custom domain
  attached yet; set one of them (step 2).

## Develop

```bash
npm test          # unit tests, Google/KV mocked
npx wrangler dev  # local Worker + assets (copy .dev.vars.example to .dev.vars first)
```

## License

MIT, Copyright 2026 Viko.
