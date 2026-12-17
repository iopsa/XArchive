# XArcWork

Public, read-only viewer for [XArchive](https://gitea.com/xinu/XArchive),
running as a single Cloudflare Worker. Visitors can browse folders, inspect
file details, and download files — no login, and no admin surface at all.

The Worker is the only public entry point. It serves the viewer UI and
proxies two read-only calls to the XArchive origin, attaching a secret
`X-Viewer-Token` header server-side. The origin URL and the token are never
exposed to the client, and only `GET` is accepted.

## Routes

| Route | Description |
| --- | --- |
| `GET /` | Viewer UI (inline CSS/JS, list view, breadcrumb, folder filter) |
| `GET /api/list?folder_id=<id>` | Proxies `GET {ORIGIN}/api/viewer/list` |
| `GET /api/download?id=<id>` | Streams `GET {ORIGIN}/api/viewer/download` (Range supported) |
| `GET /healthz` | `{ "status": "ok" }` |

Origin contract expected by the Worker:

- `GET {ORIGIN}/api/viewer/list?folder_id=<id>` with header
  `X-Viewer-Token: <secret>` →
  `{ folder_id, items: [{ id, name, mime_type, is_folder, size, modified_time }], truncated? }`
- `GET {ORIGIN}/api/viewer/download?id=<id>` with the same header → file
  stream with `Content-Type` / `Content-Disposition` (Range honored).

Origin errors are surfaced as a generic `502` JSON; origin error bodies are
never relayed.

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `ORIGIN_URL` | var in `wrangler.toml` | XArchive origin base URL, no trailing slash |
| `VIEWER_TOKEN` | secret | Shared secret the origin checks on `/api/viewer/*` |

Point `ORIGIN_URL` at a dedicated origin host for the viewer API. Do not use
the public admin panel domain if that would expose admin routes — the origin
should only answer `/api/viewer/*` to requests carrying the token.

For local development, copy `.dev.vars.example` to `.dev.vars` and fill it in
(`.dev.vars` is git-ignored).

## Develop

```bash
npm test            # node --test, mocks the origin fetch
npx wrangler dev    # local Worker on http://localhost:8787
```

No build step and no runtime dependencies; `src/index.js` is plain
JavaScript.

## Deploy

```bash
npx wrangler login
# 1. Set ORIGIN_URL in wrangler.toml
# 2. Store the shared secret (must match the origin's viewer token):
npx wrangler secret put VIEWER_TOKEN
# 3. Deploy:
npx wrangler deploy
```

### Custom domain `viewer.example.com`

Either uncomment the `routes` block in `wrangler.toml` and redeploy, or in
the Cloudflare dashboard open **Workers & Pages → xarcwork → Settings →
Domains & Routes** and add route `viewer.example.com/*` on the `viewer.example.com`
zone. The zone needs a proxied DNS record for `viewer.example.com` (an `AAAA`
record pointing at `100::` works as a placeholder when only the Worker
answers). Remove any old tunnel/origin route for that hostname first so the
Worker is the only thing answering.

## Security notes

- Read-only by construction: only `GET`, only list + download.
- `VIEWER_TOKEN` and `ORIGIN_URL` never reach the browser.
- API responses are `no-store`; the UI shell is cached briefly and served
  with a strict CSP plus `nosniff` / frame / referrer protections.
- Downloads stream through the Worker without buffering the whole file and
  forward `Range` / `If-Range`, so resumable downloads work.

## License

MIT, Copyright 2026 Viko.
