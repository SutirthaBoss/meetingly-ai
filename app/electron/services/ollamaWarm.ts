import type { SettingsStore } from "./settings"

/**
 * Keeps the user's local Ollama model loaded so the first answer of a call does not wait
 * several seconds for it to load. Ollama unloads idle models after 5 minutes by default, and its
 * OpenAI-compatible endpoint cannot ask otherwise, so this pins the model through the native API.
 */
export class OllamaWarmer {
  private pinned: { origin: string; model: string } | null = null

  constructor(
    private readonly settings: Pick<SettingsStore, "get" | "onChange">,
    private readonly log: (msg: string) => void = () => {}
  ) {}

  start(): void {
    void this.sync()
    this.settings.onChange(() => void this.sync())
  }

  /** Unload on quit so the model does not hold memory after Meetingly is gone. */
  async stop(): Promise<void> {
    const p = this.pinned
    this.pinned = null
    if (p) await this.post(p.origin, p.model, 0).catch(() => {})
  }

  private target(): { origin: string; model: string } | null {
    const own = this.settings.get().ownKey
    if (!own) return null
    try {
      const url = new URL(own.baseUrl)
      if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname) || url.port !== "11434") return null
      return { origin: url.origin, model: own.model }
    } catch {
      return null
    }
  }

  private async sync(): Promise<void> {
    const next = this.target()
    const prev = this.pinned
    if (prev && next && prev.origin === next.origin && prev.model === next.model) return
    this.pinned = next
    if (prev) await this.post(prev.origin, prev.model, 0).catch(() => {})
    if (!next) return
    const t0 = Date.now()
    try {
      await this.post(next.origin, next.model, -1)
      this.log(`ollama model ${next.model} loaded and pinned (${Date.now() - t0} ms)`)
    } catch (err) {
      this.log(`ollama warm-up failed: ${(err as Error).message}`)
    }
  }

  /** An empty generate request loads (keep_alive -1: keeps) or unloads (0) the model without generating. */
  private async post(origin: string, model: string, keepAlive: number): Promise<void> {
    const res = await fetch(`${origin}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: keepAlive }),
      signal: AbortSignal.timeout(120_000)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    await res.arrayBuffer()
  }
}
