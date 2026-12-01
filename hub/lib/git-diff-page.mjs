// The "Show diff" page of the git panel: one commit's patch as plain, escaped text in a dark page. Served with the sandbox headers of
// the agents' pages (server.mjs AGENT_CONTENT), so nothing in a diff can run or reach the hub. No scripts of its own.
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function diffPage(sha, text) {
  const lines = String(text).split(/\r?\n/).map(l => {
    const cls = /^\+\+\+|^---|^diff |^index /.test(l) ? 'h' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('@@') ? 'k' : '';
    return `<span class="${cls}">${esc(l)}</span>`;
  }).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Diff ${esc(String(sha).slice(0, 7))}</title>
<style>
html{background:#0b0d11;color:#e7eaf0;color-scheme:dark}
body{margin:0;padding:14px 16px;font:12.5px/1.5 "Cascadia Mono",Consolas,ui-monospace,monospace}
h1{margin:0 0 10px;font:600 11px/1 "Cascadia Mono",Consolas,monospace;letter-spacing:.2em;color:#96e8ff;text-transform:uppercase}
pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.a{color:#5fd3ae}.d{color:#f2727a}.k{color:#8ea8ff}.h{color:#a2aab7}
</style></head><body><h1>Diff · ${esc(String(sha).slice(0, 7))}</h1><pre>${lines}</pre></body></html>`;
}
