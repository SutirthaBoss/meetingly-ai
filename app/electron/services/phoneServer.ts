import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import QRCode from "qrcode"
import { FOLLOW_UPS, type ChatService } from "./chat"
import type { SettingsStore } from "./settings"
import type { RecordingSession } from "./session"
import { PHONE_PAGE } from "./phonePage"

interface Deps {
  chat: ChatService
  session: RecordingSession
  /** The active prompt's notes are the user's background (CV, job description), editable from the phone. */
  settings: Pick<SettingsStore, "get" | "update" | "activePrompt">
  /** Where the pairing secret lives, so a phone stays paired across restarts. */
  tokenFile: string
  port: number
  log: (msg: string) => void
}

/**
 * A small LAN web server that mirrors answers to a phone in real time (Server-Sent Events).
 * Every request except /pair (this computer only) needs the secret token from the pairing link.
 */
export class PhoneServer {
  private readonly token: string
  private readonly clients = new Set<http.ServerResponse>()
  private server: http.Server | null = null
  private heartbeat: NodeJS.Timeout | null = null

  constructor(private readonly deps: Deps) {
    this.token = loadToken(deps.tokenFile)
  }

  get localUrl(): string {
    return `http://127.0.0.1:${this.deps.port}/pair`
  }

  get phoneUrl(): string {
    return `http://${lanAddress() ?? "127.0.0.1"}:${this.deps.port}/?k=${this.token}`
  }

  start(): void {
    const { chat, session } = this.deps
    chat.on("message", (m) => this.broadcast("message", m))
    chat.on("chunk", (c) => this.broadcast("chunk", c))
    chat.on("busy", (b) => this.broadcast("busy", b))
    chat.on("cleared", () => this.broadcast("cleared", null))
    session.on("utterance", (u) => this.broadcast("utterance", u))
    session.on("early-utterance", (u) => this.broadcast("utterance", u))
    // Live words as they are spoken, so the phone shows the question forming before the answer starts.
    session.on("transcript", (e: { text: string; isFinal: boolean; channel?: string | null }) => {
      if (!e.isFinal) this.broadcast("live", { text: e.text, channel: e.channel ?? null })
    })
    session.on("state", (s) => this.broadcast("status", s.status))

    this.server = http.createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()))
    this.server.on("error", (err) => this.deps.log(`phone server failed: ${err.message}`))
    this.server.listen(this.deps.port, "0.0.0.0", () => this.deps.log(`phone view on ${this.phoneUrl} (pair at ${this.localUrl})`))
    // Keeps idle connections alive through phone sleep and Wi-Fi power saving.
    this.heartbeat = setInterval(() => this.write(":\n\n"), 15_000)
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    for (const c of this.clients) c.end()
    this.clients.clear()
    this.server?.close()
  }

  private authorized(url: URL): boolean {
    const k = Buffer.from(url.searchParams.get("k") ?? "")
    const t = Buffer.from(this.token)
    return k.length === t.length && crypto.timingSafeEqual(k, t)
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x")
    const local = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress ?? "")
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")

    if (url.pathname === "/pair" && local && req.method === "GET") {
      const svg = await QRCode.toString(this.phoneUrl, { type: "svg", margin: 1, errorCorrectionLevel: "M" })
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(pairPage(svg, this.phoneUrl))
      return
    }
    if (!this.authorized(url)) {
      res.writeHead(403, { "Content-Type": "text/plain" })
      res.end("Open the link from Meetingly's pairing QR code.")
      return
    }
    if (url.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" })
      res.end(PHONE_PAGE)
      return
    }
    if (url.pathname === "/events" && req.method === "GET") {
      req.socket.setNoDelay(true)
      req.socket.setKeepAlive(true)
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive", "X-Accel-Buffering": "no" })
      res.write("retry: 1000\n\n")
      this.send(res, "snapshot", {
        history: this.deps.chat.getHistory(),
        busy: this.deps.chat.isBusy,
        status: this.deps.session.state().status
      })
      this.clients.add(res)
      req.on("close", () => this.clients.delete(res))
      return
    }
    if (url.pathname === "/answer" && req.method === "POST") {
      const ok = await this.deps.chat.answerLast()
      res.writeHead(ok ? 204 : 409)
      res.end()
      return
    }
    if (url.pathname === "/followup" && req.method === "POST") {
      const kind = url.searchParams.get("kind")
      const follow = kind === "deeper" || kind === "simpler" ? FOLLOW_UPS[kind] : null
      if (!follow || this.deps.chat.isBusy || !this.deps.chat.getHistory().some((m) => m.role === "assistant")) {
        res.writeHead(409)
        res.end()
        return
      }
      res.writeHead(202)
      res.end()
      void this.deps.chat.send(follow.label, { prompt: follow.prompt })
      return
    }
    if (url.pathname === "/notes" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ notes: this.deps.settings.activePrompt().notes ?? "" }))
      return
    }
    if (url.pathname === "/notes" && req.method === "POST") {
      let body = ""
      for await (const part of req) {
        body += part
        if (body.length > 20_000) break
      }
      const notes = body.slice(0, 20_000)
      const active = this.deps.settings.activePrompt()
      const prompts = this.deps.settings.get().prompts.map((p) => (p.id === active.id ? { ...p, notes } : p))
      this.deps.settings.update({ prompts })
      res.writeHead(204)
      res.end()
      return
    }
    if (url.pathname === "/ask" && req.method === "POST") {
      let body = ""
      for await (const part of req) {
        body += part
        if (body.length > 4000) break
      }
      const text = body.trim().slice(0, 2000)
      if (!text || this.deps.chat.isBusy) {
        res.writeHead(409)
        res.end()
        return
      }
      res.writeHead(202)
      res.end()
      void this.deps.chat.send(text)
      return
    }
    res.writeHead(404)
    res.end()
  }

  private send(res: http.ServerResponse, event: string, data: unknown): void {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  private broadcast(event: string, data: unknown): void {
    if (this.clients.size) this.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  private write(frame: string): void {
    for (const c of this.clients) c.write(frame)
  }
}

function loadToken(file: string): string {
  try {
    const saved = fs.readFileSync(file, "utf8").trim()
    if (/^[a-f0-9]{32}$/.test(saved)) return saved
  } catch {
    // First run: make one below.
  }
  const token = crypto.randomBytes(16).toString("hex")
  fs.writeFileSync(file, token, { mode: 0o600 })
  return token
}

/** This computer's Wi-Fi/Ethernet IPv4 address, preferring en0 (Wi-Fi on a Mac). */
function lanAddress(): string | null {
  const nets = os.networkInterfaces()
  const order = Object.keys(nets).sort((a, b) => (a === "en0" ? -1 : b === "en0" ? 1 : 0))
  for (const name of order) {
    if (/^(utun|awdl|llw|bridge|vmnet|docker|lo)/.test(name)) continue
    for (const n of nets[name] ?? []) if (n.family === "IPv4" && !n.internal) return n.address
  }
  return null
}

function pairPage(svg: string, link: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Meetingly on your phone</title>
<style>body{font:16px -apple-system,system-ui,sans-serif;background:#111;color:#eee;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;gap:16px;text-align:center}
.qr{background:#fff;padding:16px;border-radius:12px;width:280px}code{background:#222;padding:6px 10px;border-radius:6px;font-size:13px;word-break:break-all;max-width:90vw}p{color:#aaa;max-width:480px}</style></head>
<body><h2>Scan with your phone's camera</h2><div class="qr">${svg}</div><code>${link}</code>
<p>Your phone must be on the same Wi-Fi as this computer. Keep this link private: anyone with it on your network can read your answers.</p></body></html>`
}
