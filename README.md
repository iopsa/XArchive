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
| `SITE_TITLE` | var, optional | Page title (default `XArchive`) |
| `STATUS_CACHE` | KV binding | Blocked-file status cache |
| `ASSETS` | Assets binding | Static frontend in `public/` |

Secrets live only on the Worker, never in this repo.

## Deploy

Every push to `main` deploys automatically via **Workers Builds**
(connected to GitHub `iopsa/XArchive`):

- Build command: `npm install`
- Deploy command: `npx wrangler deploy`
- Root directory: `/`

Manual deploy works too:

```bash
npm install
npx wrangler login
npx wrangler deploy
```

`wrangler.toml` targets the existing `xarchive` Worker, so deploys keep
its Google secrets and custom domain.

### First-time Google setup

1. Google Cloud Console: create a project, enable **Google Drive API**.
2. OAuth consent screen: set to **In production** (Testing-mode refresh
   tokens expire after 7 days).
3. Create a **Web application** OAuth client; add
   `https://developers.google.com/oauthplayground` as redirect URI.
4. In [OAuth Playground](https://developers.google.com/oauthplayground),
   use your own credentials, authorize
   `https://www.googleapis.com/auth/drive.readonly`, copy the refresh token.
5. Set the secrets on the Worker (`npx wrangler secret put GOOGLE_CLIENT_ID`,
   etc., plus `ROOT_FOLDER_ID` with the archive folder's id).

## Develop

```bash
npm test          # unit tests, Google/KV mocked
npx wrangler dev  # local Worker + assets (copy .dev.vars.example to .dev.vars first)
```

## License

MIT, Copyright 2026 Viko.
