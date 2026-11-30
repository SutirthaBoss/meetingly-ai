/** The phone view: newest answer on top, streamed word by word over Server-Sent Events. */
export const PHONE_PAGE = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0f0f10">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>Meetingly</title>
<style>
:root{--bg:#0f0f10;--card:#1b1b1e;--fg:#f2f2f2;--dim:#9a9aa2;--acc:#8a5cf6;--ok:#2ecc71;--err:#ff6b6b}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--fg);font:18px/1.45 -apple-system,system-ui,sans-serif;-webkit-text-size-adjust:100%}
header{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:10px;padding:calc(10px + env(safe-area-inset-top)) 16px 10px;background:rgba(15,15,16,.92);backdrop-filter:blur(8px);border-bottom:1px solid #222}
header b{font-size:16px}
.pill{font-size:13px;padding:3px 10px;border-radius:99px;background:#26262b;color:var(--dim)}
.pill.live{background:rgba(46,204,113,.15);color:var(--ok)}
.pill.off{background:rgba(255,107,107,.15);color:var(--err)}
.grow{flex:1}
#size{background:none;border:1px solid #333;color:var(--fg);border-radius:8px;padding:4px 10px;font-size:15px}
main{padding:12px 16px calc(96px + env(safe-area-inset-bottom))}
#heard{color:var(--dim);font-size:15px;margin:4px 0 10px;min-height:1.4em;transition:color .2s}
#heard.live{color:#cfc6ff}
#heard .who{font-weight:600;margin-right:4px}
.turn{animation:in .18s ease-out}@keyframes in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}
.turn{background:var(--card);border-radius:14px;padding:14px 16px;margin:0 0 12px}
.turn.latest{border:1px solid rgba(138,92,246,.5)}
.turn.old{opacity:.6;font-size:.85em}
.q{color:var(--dim);font-size:.82em;margin-bottom:6px}
.err{color:var(--err)}
.a p{margin:0 0 8px}.a ul{margin:4px 0 8px;padding-left:20px}.a li{margin:2px 0}
.a strong{color:#fff}
.a code{background:#2a2a30;padding:1px 5px;border-radius:5px;font-size:.88em}
.a pre{background:#0b0b0d;border:1px solid #2a2a30;padding:10px;border-radius:8px;overflow-x:auto;font-size:13px;line-height:1.4}
.a pre code{background:none;padding:0}
.cursor::after{content:"▍";color:var(--acc);animation:b 1s steps(2) infinite}
@keyframes b{50%{opacity:0}}
.empty{color:var(--dim);text-align:center;margin-top:30vh}
footer{position:fixed;left:0;right:0;bottom:0;padding:10px 16px calc(10px + env(safe-area-inset-bottom));background:linear-gradient(transparent,var(--bg) 30%)}
#ask{display:flex;gap:8px;margin-bottom:8px}#q{flex:1;font-size:16px;padding:10px 12px;border-radius:12px;border:1px solid #333;background:#18181b;color:var(--fg)}#send{border:0;border-radius:12px;padding:0 14px;background:#2a2a30;color:var(--fg);font-size:16px}
.more{display:flex;gap:8px;margin:10px 0 0}.more button{flex:1;border:1px solid #3a3a42;background:#232329;color:var(--fg);border-radius:10px;padding:8px;font-size:15px}
#bg{display:none;position:fixed;inset:0;z-index:5;background:rgba(0,0,0,.75);padding:calc(16px + env(safe-area-inset-top)) 16px 16px}
#bg.open{display:flex;flex-direction:column;gap:10px}
#bg textarea{flex:1;width:100%;font:15px/1.4 -apple-system,system-ui,sans-serif;background:#18181b;color:var(--fg);border:1px solid #333;border-radius:12px;padding:12px}
#bg .row{display:flex;gap:8px}#bg .row button{flex:1;padding:12px;border-radius:12px;border:0;font-size:16px;font-weight:600}
#bgsave{background:var(--acc);color:#fff}#bgclose{background:#2a2a30;color:var(--fg)}
#bgbtn{background:none;border:1px solid #333;color:var(--fg);border-radius:8px;padding:4px 10px;font-size:15px}
#answer{width:100%;font-size:18px;font-weight:600;padding:14px;border:0;border-radius:14px;background:var(--acc);color:#fff}
#answer:disabled{opacity:.5}
</style></head>
<body>
<header><b>Meetingly</b><span id="status" class="pill">connecting…</span><span class="grow"></span><button id="bgbtn">Background</button><button id="size" aria-label="Text size">A±</button></header>
<div id="bg"><b>Your background</b><span style="color:var(--dim);font-size:14px">Paste your CV, the job description and anything the answers should know. Every answer uses it.</span><textarea id="bgtext" placeholder="Name, years of experience, companies, projects, skills, the role you're applying for…"></textarea><div class="row"><button id="bgclose">Close</button><button id="bgsave">Save</button></div></div>
<main><div id="heard"></div><div id="list"><div class="empty">Answers will appear here as they're written.</div></div></main>
<footer style="pointer-events:none"><form id="ask" style="pointer-events:auto"><input id="q" placeholder="Type a question…" autocomplete="off" enterkeyhint="send"><button id="send">Ask</button></form><button id="answer" style="pointer-events:auto">Answer last question</button></footer>
<script>
const k = new URLSearchParams(location.search).get("k")
const list = document.getElementById("list"), heard = document.getElementById("heard"), statusEl = document.getElementById("status"), btn = document.getElementById("answer")
let history = [], streaming = new Map(), busy = false, status = "idle", online = false, raf = 0

const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
function inline(s) {
  return esc(s).replace(/\x60([^\x60]+)\x60/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
}
function md(src) {
  const out = []; let list = false, code = null
  for (const line of src.split("\n")) {
    if (/^\s*\x60\x60\x60/.test(line)) { if (code === null) { if (list) { out.push("</ul>"); list = false } code = [] } else { out.push("<pre><code>" + esc(code.join("\n")) + "</code></pre>"); code = null } continue }
    if (code !== null) { code.push(line); continue }
    const li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/)
    if (li) { if (!list) { out.push("<ul>"); list = true } out.push("<li>" + inline(li[1]) + "</li>"); continue }
    if (list) { out.push("</ul>"); list = false }
    const h = line.replace(/^#{1,6}\s+/, "")
    if (h.trim()) out.push("<p>" + inline(h) + "</p>")
  }
  if (code !== null) out.push("<pre><code>" + esc(code.join("\n")) + "</code></pre>")
  if (list) out.push("</ul>")
  return out.join("")
}

function turns() {
  // Pair each assistant reply with the question before it; streaming replies are not in history yet.
  const t = []; let q = null
  for (const m of history) {
    if (m.role === "user") { q = m.text; continue }
    t.push({ id: m.id, q, text: m.text, kind: m.kind, done: true }); q = null
  }
  for (const [id, text] of streaming) if (!t.some((x) => x.id === id)) t.push({ id, q, text, kind: "text", done: false })
  return t.reverse()
}
function render() {
  raf = 0
  const t = turns()
  if (!t.length) { list.innerHTML = '<div class="empty">Answers will appear here as they\'re written.</div>'; }
  else list.innerHTML = t.slice(0, 15).map((x, i) =>
    '<div class="turn ' + (i === 0 ? "latest" : i > 2 ? "old" : "") + '">' +
    (x.q ? '<div class="q">' + esc(x.q.length > 220 ? x.q.slice(0, 220) + "…" : x.q) + "</div>" : "") +
    '<div class="a ' + (x.kind === "error" ? "err" : "") + (x.done ? "" : " cursor") + '">' + md(x.text) + "</div>" +
    (i === 0 && x.done && x.kind !== "error" && !busy ? '<div class="more"><button data-f="deeper">Go deeper</button><button data-f="simpler">Simpler</button></div>' : "") +
    "</div>").join("")
  statusEl.textContent = !online ? "offline" : busy ? "answering…" : status === "listening" || status === "recording" ? "listening" : status
  statusEl.className = "pill " + (!online ? "off" : status === "idle" ? "" : "live")
  btn.disabled = !online || busy
}
const schedule = () => { if (!raf) raf = requestAnimationFrame(render) }
let liveTimer = 0
function showHeard(text, channel, live) {
  heard.innerHTML = '<span class="who">' + (channel === "you" ? "Mic" : channel === "them" ? "Them" : "Heard") + ":</span>" + esc(text)
  heard.className = live ? "live" : ""
  clearTimeout(liveTimer)
  if (live) liveTimer = setTimeout(() => { heard.className = "" }, 1500)
}
// A new answer starting brings the newest card into view without a tap.
const toTop = () => window.scrollTo({ top: 0, behavior: "smooth" })

function connect() {
  const es = new EventSource("/events?k=" + encodeURIComponent(k))
  es.onopen = () => { online = true; schedule() }
  es.onerror = () => { online = false; schedule() }
  const on = (name, fn) => es.addEventListener(name, (e) => { fn(JSON.parse(e.data)); schedule() })
  on("snapshot", (s) => { history = s.history; busy = s.busy; status = s.status; streaming.clear() })
  on("message", (m) => { history.push(m); streaming.delete(m.id); if (history.length > 60) history = history.slice(-60) })
  on("chunk", (c) => { if (!streaming.has(c.id)) toTop(); streaming.set(c.id, (streaming.get(c.id) || "") + c.text) })
  on("busy", (b) => { busy = b; if (!b) streaming.clear() })
  on("cleared", () => { history = []; streaming.clear() })
  on("status", (s) => { status = s })
  on("utterance", (u) => showHeard(u.text, u.channel, false))
  on("live", (l) => showHeard(l.text, l.channel, true))
}
document.getElementById("ask").onsubmit = async (e) => {
  e.preventDefault(); const q = document.getElementById("q"); const text = q.value.trim(); if (!text) return
  q.value = ""; q.blur()
  try { await fetch("/ask?k=" + encodeURIComponent(k), { method: "POST", body: text }) } catch {}
}
list.addEventListener("click", async (e) => {
  const f = e.target.closest && e.target.closest("[data-f]")
  if (!f) return
  f.disabled = true
  try { await fetch("/followup?kind=" + f.dataset.f + "&k=" + encodeURIComponent(k), { method: "POST" }) } catch {}
})
const bg = document.getElementById("bg"), bgtext = document.getElementById("bgtext")
document.getElementById("bgbtn").onclick = async () => {
  bg.className = "open"
  try { bgtext.value = (await (await fetch("/notes?k=" + encodeURIComponent(k))).json()).notes } catch {}
}
document.getElementById("bgclose").onclick = () => { bg.className = "" }
document.getElementById("bgsave").onclick = async (e) => {
  e.target.textContent = "Saving…"
  try { await fetch("/notes?k=" + encodeURIComponent(k), { method: "POST", body: bgtext.value }); e.target.textContent = "Saved" } catch { e.target.textContent = "Failed" }
  setTimeout(() => { e.target.textContent = "Save"; bg.className = "" }, 700)
}
btn.onclick = async () => { btn.disabled = true; try { await fetch("/answer?k=" + encodeURIComponent(k), { method: "POST" }) } catch {} }
let size = Number(localStorage.getItem("size") || 18)
const applySize = () => { document.body.style.fontSize = size + "px" }
document.getElementById("size").onclick = () => { size = size >= 26 ? 15 : size + 3; try { localStorage.setItem("size", size) } catch {} applySize() }
applySize()
// Keep the screen on where the browser allows it.
const wake = () => navigator.wakeLock?.request("screen").catch(() => {})
wake(); document.addEventListener("visibilitychange", () => { if (!document.hidden) wake() })
connect(); render()
</script>
</body></html>`
