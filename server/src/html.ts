/** Text that is already HTML and must not be escaped again. */
export class Html {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function render(value: unknown): string {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof Html) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  return escape(String(value));
}

/** A template that escapes every value put into it, except [Html] and arrays of it. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0]!;
  values.forEach((value, i) => { out += render(value) + strings[i + 1]!; });
  return new Html(out);
}

/** "4 min", "1 h 22 min", "3 d". */
export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))} s`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return `${Math.round(hours / 24)} d`;
}

/** "4 min 10 s" for short spans such as ad time. */
export function clock(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  return seconds % 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds / 60} min`;
}

export function ago(at: number | null, now: number): string {
  if (at === null) return 'never';
  return now - at < 60_000 ? 'just now' : `${duration(now - at)} ago`;
}

export function until(at: number, now: number): string {
  return at <= now ? 'due now' : `in ${duration(at - now)}`;
}

export function bytes(n: number): string {
  if (n < 1_048_576) return `${Math.round(n / 1024)} KB`;
  if (n < 1_073_741_824) return `${(n / 1_048_576).toFixed(0)} MB`;
  return `${(n / 1_073_741_824).toFixed(1)} GB`;
}

const STYLE = `
:root{--paper:#F6ECDA;--card:#FBF4E6;--ink:#2A1F17;--muted:#6B5A4A;--line:#D9C9AE;--rule:#E6D8BF;--ochre:#8A5A12;--ochre-bar:#C08A2E;--pine:#2F5A3D;--crimson:#A3262A;--indigo:#2F4A7A;--ad:#C9A14A}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font-family:'Zen Kaku Gothic New',system-ui,sans-serif;font-size:15px}
a{color:var(--indigo)}a:hover{color:#1F3358}
main{max-width:1120px;margin:0 auto;padding:40px 24px 64px;display:flex;flex-direction:column;gap:32px}
h1{margin:0;font-size:32px}h2{margin:0 0 12px;font-size:20px}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:2px solid var(--ink);padding-bottom:16px}
.sub{margin:4px 0 0;font-size:14px;color:var(--muted)}
.muted{color:var(--muted)}.small{font-size:13px}.tiny{font-size:12px}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.health{display:inline-flex;align-items:center;gap:6px;border:1px solid;border-radius:4px;padding:4px 10px;font-size:13px}
.health::before{content:'';width:8px;height:8px;border-radius:4px;background:currentColor}
.ok{color:var(--pine)}.bad{color:var(--crimson)}.work{color:var(--ochre)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px}
.card{border:1px solid var(--line);border-radius:4px;background:var(--card)}
.tile{padding:16px}.tile .n{font-size:32px;font-weight:700}
.row{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center;padding:14px 16px;border-bottom:1px solid var(--rule)}
.row:last-child{border-bottom:0}
.grow{flex:1 1 320px;min-width:0}
.bar{height:6px;background:var(--rule);border-radius:3px}.bar>div{height:6px;background:var(--ochre-bar);border-radius:3px}
.pair{display:flex;flex-wrap:wrap;gap:32px}.pair>section{flex:1 1 420px;min-width:0}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%}
th{text-align:left;font-weight:500;font-size:12px;color:var(--muted);padding:8px 12px;border-bottom:1px solid var(--line)}
td{padding:10px 12px;border-bottom:1px solid var(--rule);vertical-align:top}
tr:last-child td{border-bottom:0}
.ad{display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--ad);margin-right:6px}
.empty{padding:14px 16px;color:var(--muted)}
.more{padding:10px 12px;font-size:13px;display:flex;justify-content:space-between;gap:12px}
form{margin:0;display:inline}
button{font:inherit;font-size:14px;padding:8px 16px;min-height:40px;border:1px solid var(--ink);border-radius:4px;background:transparent;color:var(--ink);cursor:pointer}
button.primary{background:var(--ink);color:var(--paper)}
.filter{font-size:13px;padding:6px 12px;border:1px solid #BFAE90;border-radius:4px;color:var(--ink);text-decoration:none}
.filter.on{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.feedhead{display:flex;flex-wrap:wrap;gap:20px;align-items:flex-start;justify-content:space-between;border-bottom:2px solid var(--ink);padding-bottom:20px}
.url{overflow-wrap:anywhere}
`;

// Swaps in a fresh copy of <main> every few seconds while the tab is visible, keeping the scroll position.
const SCRIPT = `
const stamp = () => { const el = document.getElementById('updated'); if (el) el.textContent = new Date().toLocaleTimeString(); };
stamp();
setInterval(async () => {
  if (document.hidden) return;
  try {
    const response = await fetch(location.href, { headers: { 'X-Refresh': '1' } });
    if (!response.ok) return;
    const next = new DOMParser().parseFromString(await response.text(), 'text/html').querySelector('main');
    if (next) { document.querySelector('main').replaceWith(next); stamp(); }
  } catch {}
}, 5000);
`;

export function page(title: string, body: Html): string {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Zen+Kaku+Gothic+New:wght@400;500;700&display=swap" rel="stylesheet">
<style>${new Html(STYLE)}</style>
</head>
<body>
<main>${body}</main>
<script>${new Html(SCRIPT)}</script>
</body>
</html>`.value;
}
