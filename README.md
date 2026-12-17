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
- Deep-link folders: the URL follows the folder, refresh and the Back
  button keep your place, folder links can be shared
- Sort by name / last modified / size (click a column header), filter the
  current folder (`/` focuses the filter), folder summary line
- Preview images, video, and audio in an overlay; copy-link button per file
- Blocked-file check: files Google flags as malware/spam get a
  "⚠ Blocked by Google" badge and cannot be downloaded
  (`GET /api/files/:id/status`, cached in KV `STATUS_CACHE`)
- Frontend in `public/` via Workers Assets, light/dark theme toggle
  (remembered), favicon + Open Graph tags
- Folder listings cached 60 s at the Cloudflare edge
- API: `GET /api/health`, `GET /api/files?folder_id=`,
  `GET /api/files/:id/status`, `GET /api/download/:id` (Range/resume, HEAD)

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | secret | OAuth client id |
| `GOOGLE_CLIENT_SECRET` | secret | OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | secret | Refresh token, `drive.readonly` scope |
| `ROOT_FOLDER_ID` | var (`wrangler.toml`) | Drive folder published as root |
| `SITE_TITLE` | var, optional | Page title (default `Xinu Archive`) |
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
5. Set the three secrets on the Worker
   (`npx wrangler secret put GOOGLE_CLIENT_ID`, etc.) and put the archive
   folder's id in `ROOT_FOLDER_ID`.

## Develop

```bash
npm test          # unit tests, Google/KV mocked
npx wrangler dev  # local Worker + assets (copy .dev.vars.example to .dev.vars first)
```

## License

MIT, Copyright 2026 Viko.
