// XArcWork — public read-only viewer for XArchive, as a Cloudflare Worker.
//
// The Worker is the only public surface. It serves the viewer UI and proxies
// two read-only calls to the XArchive origin, attaching the secret
// X-Viewer-Token header server-side. The token and the origin URL are never
// exposed to the client. There is no login and no admin surface here.
//
// Env:
//   ORIGIN_URL    (var)    XArchive origin base URL, e.g. https://origin.example.com
//   VIEWER_TOKEN  (secret) shared secret the origin checks on /api/viewer/*

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...extra,
    },
  });
}

function originBase(env) {
  const raw = (env.ORIGIN_URL || "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

async function proxyList(request, env) {
  const base = originBase(env);
  if (!base || !env.VIEWER_TOKEN) {
    return json({ error: "viewer is not configured" }, 503);
  }
  const url = new URL(request.url);
  const folderId = url.searchParams.get("folder_id") || "";
  const target = new URL(base + "/api/viewer/list");
  if (folderId) target.searchParams.set("folder_id", folderId);

  let res;
  try {
    res = await fetch(target, {
      method: "GET",
      headers: { "x-viewer-token": env.VIEWER_TOKEN, accept: "application/json" },
      redirect: "manual",
    });
  } catch {
    return json({ error: "archive origin unreachable" }, 502);
  }
  if (!res.ok) {
    // Never relay origin error bodies verbatim; they may carry internals.
    return json({ error: "archive origin error", status: res.status }, 502);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return json({ error: "archive origin returned invalid data" }, 502);
  }
  const items = Array.isArray(data.items) ? data.items : [];
  return json({
    folder_id: typeof data.folder_id === "string" ? data.folder_id : folderId,
    items: items.map((it) => ({
      id: String(it.id ?? ""),
      name: String(it.name ?? ""),
      mime_type: String(it.mime_type ?? ""),
      is_folder: Boolean(it.is_folder),
      size: Number(it.size) || 0,
      modified_time: String(it.modified_time ?? ""),
    })),
    truncated: Boolean(data.truncated),
  });
}

async function proxyDownload(request, env) {
  const base = originBase(env);
  if (!base || !env.VIEWER_TOKEN) {
    return json({ error: "viewer is not configured" }, 503);
  }
  const url = new URL(request.url);
  const id = url.searchParams.get("id") || "";
  if (!id) return json({ error: "missing id" }, 400);
  const target = new URL(base + "/api/viewer/download");
  target.searchParams.set("id", id);

  const headers = { "x-viewer-token": env.VIEWER_TOKEN };
  const range = request.headers.get("range");
  if (range) headers.range = range;
  const ifRange = request.headers.get("if-range");
  if (ifRange) headers["if-range"] = ifRange;

  let res;
  try {
    res = await fetch(target, { method: "GET", headers, redirect: "manual" });
  } catch {
    return json({ error: "archive origin unreachable" }, 502);
  }
  if (!res.ok && res.status !== 206) {
    return json({ error: "archive origin error", status: res.status }, 502);
  }
  // Stream the body through untouched (no buffering the whole file).
  const out = new Headers(SECURITY_HEADERS);
  out.set("cache-control", "private, no-store");
  for (const h of [
    "content-type",
    "content-length",
    "content-disposition",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
  ]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  if (!out.has("content-disposition")) {
    out.set("content-disposition", "attachment");
  }
  return new Response(res.body, { status: res.status, headers: out });
}

const UI_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Xinu Archive</title>
<style>
  :root{--bg:#f4f1ea;--ink:#1d1a15;--muted:#7a7263;--line:#d8d0bf;--accent:#8a5a2b;--card:#fbf9f4}
  @media (prefers-color-scheme:dark){:root{--bg:#16140f;--ink:#ece5d3;--muted:#9a917c;--line:#37321f;--accent:#d29a55;--card:#1e1b14}}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 Georgia,'Times New Roman',serif}
  .wrap{max-width:920px;margin:0 auto;padding:48px 20px 80px}
  .kicker{font:12px/1 ui-monospace,Menlo,monospace;letter-spacing:.35em;color:var(--muted);text-transform:uppercase}
  h1{font-size:44px;font-weight:400;margin:14px 0 6px}
  h1 em{color:var(--accent)}
  .lede{color:var(--muted);max-width:34em;margin:0 0 36px}
  .bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:12px 0}
  .crumbs{font:13px ui-monospace,Menlo,monospace}
  .crumbs button{background:none;border:0;color:var(--accent);cursor:pointer;font:inherit;padding:0}
  .crumbs span{color:var(--muted);margin:0 6px}
  #q{background:var(--card);border:1px solid var(--line);color:var(--ink);border-radius:999px;padding:8px 16px;font:14px ui-monospace,Menlo,monospace;min-width:200px}
  table{width:100%;border-collapse:collapse;margin-top:8px}
  th{font:11px ui-monospace,Menlo,monospace;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);text-align:left;padding:14px 8px 8px}
  td{padding:11px 8px;border-top:1px solid var(--line);vertical-align:top}
  .name button{background:none;border:0;color:var(--ink);cursor:pointer;font:inherit;text-align:left;padding:0}
  .name button:hover{color:var(--accent);text-decoration:underline}
  .meta{font:13px ui-monospace,Menlo,monospace;color:var(--muted);white-space:nowrap}
  .dl{font:12px ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--accent);text-decoration:none;border:1px solid var(--line);border-radius:999px;padding:5px 12px;white-space:nowrap}
  .dl:hover{border-color:var(--accent)}
  .state{padding:40px 8px;color:var(--muted);font-style:italic}
  .foot{margin-top:44px;font:12px ui-monospace,Menlo,monospace;letter-spacing:.25em;color:var(--muted);text-transform:uppercase}
  @media (max-width:640px){h1{font-size:32px}.hideS{display:none}}
</style>
</head>
<body>
<div class="wrap">
  <div class="kicker">蔵 · File Dossier</div>
  <h1>A quiet place<br>for <em>everything.</em></h1>
  <p class="lede">Browse folders, inspect file details, and download what you need.</p>
  <div class="bar">
    <nav class="crumbs" id="crumbs" aria-label="Breadcrumb"></nav>
    <input id="q" type="search" placeholder="Filter this folder…" aria-label="Filter this folder">
  </div>
  <table>
    <thead><tr><th>Type</th><th>Name</th><th class="hideS">Last modified</th><th>Size</th><th></th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <div class="state" id="state">Reading archive index…</div>
  <div class="foot">Xinu Archive · Read only</div>
</div>
<script>
(function(){
  var stack=[{id:'',name:'Index of /'}], items=[];
  var rows=document.getElementById('rows'), state=document.getElementById('state'),
      crumbs=document.getElementById('crumbs'), q=document.getElementById('q');
  function fmtSize(n){ if(!n) return '—'; var u=['B','KB','MB','GB','TB'],i=0;
    while(n>=1024&&i<u.length-1){n/=1024;i++;} return n.toFixed(i?n<10?1:0:0)+' '+u[i]; }
  function fmtDate(s){ if(!s) return '—'; var d=new Date(s);
    return isNaN(d)?'—':d.toISOString().slice(0,10); }
  function renderCrumbs(){
    crumbs.textContent='';
    stack.forEach(function(c,i){
      if(i){var sep=document.createElement('span');sep.textContent='/';crumbs.appendChild(sep);}
      var b=document.createElement('button');b.textContent=c.name;
      b.onclick=function(){stack=stack.slice(0,i+1);load();};
      crumbs.appendChild(b);
    });
  }
  function render(){
    var needle=q.value.trim().toLowerCase();
    rows.textContent='';
    var shown=items.filter(function(it){return !needle||it.name.toLowerCase().indexOf(needle)>=0;});
    shown.forEach(function(it){
      var tr=document.createElement('tr');
      var t=document.createElement('td');t.className='meta';
      t.textContent=it.is_folder?'DIR':(it.mime_type.split('/').pop()||'FILE').toUpperCase().slice(0,10);
      var n=document.createElement('td');n.className='name';
      if(it.is_folder){var b=document.createElement('button');b.textContent=it.name+'/';
        b.onclick=function(){stack.push({id:it.id,name:it.name});q.value='';load();};
        n.appendChild(b);}
      else n.textContent=it.name;
      var m=document.createElement('td');m.className='meta hideS';m.textContent=fmtDate(it.modified_time);
      var s=document.createElement('td');s.className='meta';s.textContent=it.is_folder?'—':fmtSize(it.size);
      var a=document.createElement('td');
      if(!it.is_folder){var link=document.createElement('a');link.className='dl';
        link.textContent='Download';
        link.href='/api/download?id='+encodeURIComponent(it.id);
        a.appendChild(link);}
      tr.append(t,n,m,s,a);rows.appendChild(tr);
    });
    state.textContent=shown.length?'':(items.length?'Nothing matches the filter.':'This folder is empty.');
  }
  function load(){
    renderCrumbs();state.textContent='Reading archive index…';rows.textContent='';
    var cur=stack[stack.length-1];
    fetch('/api/list'+(cur.id?'?folder_id='+encodeURIComponent(cur.id):''))
      .then(function(r){if(!r.ok)throw new Error(r.status);return r.json();})
      .then(function(d){items=d.items||[];render();
        if(d.truncated)state.textContent='Listing truncated — showing the first '+items.length+' items.';})
      .catch(function(){items=[];rows.textContent='';
        state.textContent='The archive could not be read right now. Please try again later.';});
  }
  q.addEventListener('input',render);
  load();
})();
</script>
</body>
</html>`;

function serveUI() {
  return new Response(UI_HTML, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ...SECURITY_HEADERS,
    },
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET") {
      return json({ error: "method not allowed" }, 405, { allow: "GET" });
    }
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/":
        return serveUI();
      case "/healthz":
        return json({ status: "ok" });
      case "/api/list":
        return proxyList(request, env);
      case "/api/download":
        return proxyDownload(request, env);
      default:
        return json({ error: "not found" }, 404);
    }
  },
};
