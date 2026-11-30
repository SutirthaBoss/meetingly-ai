import { EventEmitter } from "node:events"
import { ANSWER_FORMAT, ANSWER_LENGTHS, type ChatMessage, type Prompt, type ScreenshotResult, type Settings, type Utterance } from "../../shared/types"
import type { Capture } from "./capture"
import { describeRelayError, type Llm, type LlmMessage } from "./llm"
import type { RecordingSession } from "./session"
import type { SettingsStore } from "./settings"
import { t } from "../../shared/i18n"
import { NOTES_INSTRUCTION } from "./webLookup"

interface Deps {
  settings: SettingsStore
  llm: Llm
  session: RecordingSession
  capture: () => Promise<Capture>
  /** Hide / restore the app's own windows around a capture when they are not content-protected. */
  hideForCapture?: () => () => void
  /** Whether hands-free answering is available now (Pro, Unlimited or the user's own key); always, when not given. */
  canAutoAnswer?: () => boolean
  /** Reference facts for a factual question (webLookup.ts), fetched before the answer; null when there are none. */
  research?: (question: string) => Promise<string | null>
}

/** Kept in memory; trimmed in a block (to 150) so the prompt's start stays the same between trims. */
const MAX_HISTORY = 200
/**
 * The whole interview goes into each answer: about an hour of talk (~15k tokens of the local model's 32k) and the
 * last 30 to 40 chat turns. Both are cut in steps, never by sliding one line at a time, so the start of the prompt
 * stays identical between answers and a local model reuses its work on it (first word in ~0.3s instead of seconds).
 */
const HISTORY_IN_PROMPT = 30
const HISTORY_STEP = 10
const TRANSCRIPT_IN_PROMPT = 60000
const TRANSCRIPT_STEP = 15000
/** After someone finishes a sentence, wait this long, then load the conversation into the local model ahead of time. */
const WARM_DELAY_MS = 250
/** Utterances shorter than this (letters and digits) are never sent: "ok", "да", "yeah". */
const AUTO_ANSWER_MIN_LETTERS = 4

const SCREENSHOT_PROMPT =
  "This is the user's current screen. Describe what matters and help with it: if it shows a question or a task, " +
  "answer or solve it directly; if it shows code, explain or fix it; otherwise summarize what is on screen briefly."

/**
 * Conversation state lives here, in the main process, so every window sees
 * the same history and the LLM context is assembled in one place.
 *
 * Events: "message" (ChatMessage), "chunk" ({id,text}), "busy" (boolean), "cleared", "auto-answer" (ChatMessage)
 */
export class ChatService extends EventEmitter {
  private history: ChatMessage[] = []
  /** A visible reply or screen analysis is in flight: the UI shows it and user actions wait for it. */
  private busy = false
  /** An auto-answer check still deciding whether to answer. Invisible; a user action cancels it. */
  private probe: { superseded: boolean } | null = null
  private draining = false
  /** Utterances waiting to be checked; joined, so a question split by a pause stays whole. */
  private queued: string | null = null
  private warming = false
  private warmAgain = false
  private warmTimer: ReturnType<typeof setTimeout> | null = null
  /** The last utterance sent to hands-free answering, to drop its echo on the other channel. */
  private lastAuto: { channel: string | null; text: string; at: number } | null = null

  constructor(private readonly deps: Deps) {
    super()
  }

  /**
   * The conversation changed (a finished sentence, a new answer): have a local model read it now, in the background,
   * so the next answer only has to read the question. One at a time, never while an answer is being written.
   */
  warmSoon(): void {
    if (!this.deps.llm.prefill) return
    if (this.warmTimer) clearTimeout(this.warmTimer)
    this.warmTimer = setTimeout(() => {
      this.warmTimer = null
      void this.warm()
    }, WARM_DELAY_MS)
  }

  private async warm(): Promise<void> {
    if (this.warming || this.busy || this.probe) {
      this.warmAgain = true
      return
    }
    this.warming = true
    try {
      do {
        this.warmAgain = false
        const messages = buildMessages({ system: this.systemPrompt(), history: this.history, transcript: this.deps.session.transcriptText() })
        messages.push({ role: "user", content: "." })
        await this.deps.llm.prefill?.(messages).catch(() => {})
      } while (this.warmAgain && !this.busy)
    } finally {
      this.warming = false
    }
  }

  /** A visible reply or screen analysis is running; new asks are ignored until it ends. */
  get isBusy(): boolean {
    return this.busy
  }

  getHistory(): ChatMessage[] {
    return [...this.history]
  }

  clear(): void {
    this.history = []
    this.emit("cleared")
  }

  /** `prompt`, when given, is what the model gets while chat shows `text` (quick actions). */
  async send(text: string, opts: { prompt?: string } = {}): Promise<void> {
    const trimmed = text.trim()
    if (!trimmed || this.busy) return
    this.supersedeProbe()
    this.push({ role: "user", kind: "text", text: trimmed })
    const kind = classifyQuestion(trimmed)
    const shaped = KIND_INSTRUCTIONS[kind] ? `${trimmed}\n\n${KIND_INSTRUCTIONS[kind]}` : trimmed
    await this.reply(opts.prompt?.trim() || shaped, "text", { research: opts.prompt || !RESEARCHED.has(kind) ? undefined : trimmed })
    this.drainSoon()
  }

  /**
   * Hands-free answering, called for every finished utterance while listening. The model
   * decides whether it calls for an answer ("questions" mode) and answers in the same call;
   * when it does not, nothing appears in chat. "always" answers every utterance. The user's
   * own speech (microphone channel) is context only and never answered.
   */
  async autoAnswer(utterance: Utterance): Promise<void> {
    if (this.deps.settings.get().autoAnswer === "off" || this.deps.canAutoAnswer?.() === false) return
    const text = utterance.text.trim()
    if (letterCount(text) < AUTO_ANSWER_MIN_LETTERS) return
    // The microphone also hears questions (an in-person interviewer, a call on speaker, testing by voice). Only a
    // clear question from it is answered, so the user's own talking does not set off answers.
    if (utterance.channel === "you" && !looksLikeQuestion(text)) return
    // On speakers the microphone hears the call too: one question, two channels, answered once.
    const now = Date.now()
    const last = this.lastAuto
    if (last && last.channel !== (utterance.channel ?? null) && now - last.at < ECHO_WINDOW_MS && similar(last.text, text)) return
    this.lastAuto = { channel: utterance.channel ?? null, text, at: now }
    this.queued = this.queued ? `${this.queued} ${text}` : text
    await this.drain()
  }

  /** "Answer now": the last thing heard, always answered. */
  async answerLast(): Promise<boolean> {
    const last = this.deps.session.getLastUtterance()
    if (!last || this.busy) return false
    this.supersedeProbe()
    await this.answerUtterance(last.text.trim(), false)
    this.drainSoon()
    return true
  }

  async screenshot(prompt?: string): Promise<ScreenshotResult> {
    if (this.busy) throw new Error(t("Wait for the current answer to finish."))
    this.supersedeProbe()
    this.setBusy(true)
    const restore = this.deps.hideForCapture?.()
    try {
      const shot = await this.deps.capture()
      restore?.()
      const { text, tokens } = await this.deps.llm.vision(shot.base64, prompt?.trim() || SCREENSHOT_PROMPT, this.systemPrompt())
      this.push({ role: "assistant", kind: "screenshot", text: text || t("(no description)") })
      return { text, tokens, dimensions: `${shot.width}x${shot.height}` }
    } catch (err) {
      restore?.()
      this.push({ role: "assistant", kind: "error", text: errorText(err) })
      throw err
    } finally {
      this.setBusy(false)
      this.drainSoon()
    }
  }

  /** Check queued utterances one at a time; pauses while a visible reply runs. */
  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queued && !this.busy) {
        const next = this.queued
        this.queued = null
        const mode = this.deps.settings.get().autoAnswer
        if (mode === "off" || this.deps.canAutoAnswer?.() === false) break
        await this.answerUtterance(next, mode === "questions" && !looksLikeQuestion(next))
      }
    } finally {
      this.draining = false
    }
  }

  private drainSoon(): void {
    if (this.queued) void this.drain()
  }

  /** A user action wins over an undecided auto-answer check: its result is discarded. */
  private supersedeProbe(): void {
    if (this.probe) this.probe.superseded = true
    this.probe = null
  }

  private async answerUtterance(text: string, mayDecline: boolean): Promise<void> {
    const answer = "answer it directly: give the answer itself, ready to say out loud, never advice about how to answer"
    // The shape of the answer follows the kind of question (STAR story, system design, code...). It goes in this last
    // message, never the system prompt, so the conversation read ahead of time (warm()) is still reused.
    const kind = classifyQuestion(text)
    const shape = KIND_INSTRUCTIONS[kind] ? `\n\n${KIND_INSTRUCTIONS[kind]}` : ""
    const ask = mayDecline
      ? `Heard in the meeting: "${text}"\n\nIf this asks the user something or calls for a reply from them (a question, a request, a task, in any language), ${answer}. If it does not (small talk, a plain statement), reply with exactly ${SKIP_TOKEN} and nothing else.${shape}`
      : `Heard in the meeting: "${text}"\n\nThe user wants an answer to this: ${answer}.${shape}`
    // A clear factual or technical question gets facts looked up first; a maybe-question is not delayed for a lookup
    // it may not need, and questions about the user (HR, behavioural) are answered from their background instead.
    const research = !mayDecline && RESEARCHED.has(kind) ? text : undefined
    const message = await this.reply(ask, "auto", { heard: text, gate: mayDecline, research })
    if (message) this.emit("auto-answer", message)
  }

  /**
   * One LLM turn. For an auto-answer, `heard` is pushed to the conversation only once the
   * reply commits to answering; with `gate`, the start of the stream is held back until it
   * is clear whether the model answered or returned SKIP_TOKEN, so a skip shows nothing at all.
   */
  private async reply(userContent: string, kind: "text" | "auto", opts: { heard?: string; gate?: boolean; research?: string } = {}): Promise<ChatMessage | null> {
    // send() has already pushed the user's message; an auto-answer has not pushed anything yet.
    const history = opts.heard === undefined ? this.history.slice(0, -1) : this.history
    const messages = buildMessages({ system: this.systemPrompt(), history, transcript: this.deps.session.transcriptText() })
    messages.push({ role: "user", content: userContent })

    const id = newId()
    const probe = opts.gate ? { superseded: false } : null
    if (probe) this.probe = probe
    let state: "wait" | "skip" | "answer" = probe ? "wait" : "answer"
    let committed = false
    let head = ""
    /** Become visible: show what was heard and mark chat busy. Refused if a user action took over. */
    const commit = (): boolean => {
      if (probe) {
        if (probe.superseded || this.busy) return false
        this.probe = null
      }
      if (opts.heard !== undefined) this.push({ role: "user", kind: "auto", text: opts.heard })
      this.setBusy(true)
      committed = true
      return true
    }
    if (!probe) commit()
    try {
      if (opts.research && this.deps.research) {
        const notes = await this.deps.research(opts.research).catch(() => null)
        if (notes) messages.splice(messages.length - 1, 0, { role: "system", content: `${NOTES_INSTRUCTION}\n\n${notes}` })
      }
      const { text: reply } = await this.deps.llm.chat(messages, (delta) => {
        if (state === "skip") return
        if (state === "wait") {
          head += delta
          const decision = gateDecision(head)
          if (decision === "wait") return
          state = decision === "answer" && commit() ? "answer" : "skip"
          if (state === "answer") this.emit("chunk", { id, text: head })
          return
        }
        this.emit("chunk", { id, text: delta })
      }, probe ? "auto" : "answer")
      // `state` is changed inside the stream callback, which TypeScript's narrowing cannot see.
      const outcome = state as "wait" | "skip" | "answer"
      if (outcome !== "answer") {
        if (outcome === "skip" || gateDecision(reply ?? "") !== "answer" || !commit()) {
          if (!probe?.superseded) console.info("[auto-answer] no answer needed:", (opts.heard ?? "").slice(0, 120))
          return null
        }
      }
      return this.push({ id, role: "assistant", kind, text: reply || t("(empty reply)") })
    } catch (err) {
      if (committed) this.push({ id, role: "assistant", kind: "error", text: errorText(err) })
      else console.warn("[auto-answer] failed:", errorText(err))
      return null
    } finally {
      if (probe && this.probe === probe) this.probe = null
      if (committed) this.setBusy(false)
      if (this.warmAgain) this.warmSoon()
    }
  }

  private systemPrompt(): string {
    return composeSystemPrompt(this.deps.settings.activePrompt(), this.deps.settings.get(), this.deps.llm.languageInstruction())
  }

  private push(partial: Omit<ChatMessage, "id" | "timestamp"> & { id?: string }): ChatMessage {
    const message: ChatMessage = { id: partial.id ?? newId(), timestamp: Date.now(), ...partial }
    this.history.push(message)
    if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-150)
    if (message.role === "assistant") this.warmSoon()
    this.emit("message", message)
    return message
  }

  private setBusy(value: boolean): void {
    this.busy = value
    this.emit("busy", value)
  }
}

export interface PromptParts {
  system: string
  history: ChatMessage[]
  transcript: string
}

/** The active prompt plus the user's background notes, the answer layout and length, and the language. */
export function composeSystemPrompt(prompt: Prompt, settings: Pick<Settings, "answerLength">, languageInstruction: string): string {
  const parts = [prompt.content.trim()]
  const notes = prompt.notes?.trim()
  if (notes) parts.push(`Background about the user, use it whenever relevant:\n${notes}`)
  parts.push(ANSWER_FORMAT)
  parts.push(ANSWER_LENGTHS[settings.answerLength]?.instruction ?? ANSWER_LENGTHS.auto.instruction)
  parts.push(languageInstruction)
  return parts.join("\n\n")
}

/** Assemble the LLM message list: system prompt, live-meeting context, recent history. */
export function buildMessages(parts: PromptParts): LlmMessage[] {
  const messages: LlmMessage[] = [{ role: "system", content: parts.system }]

  const transcript = parts.transcript.trim()
  if (transcript) {
    messages.push({
      role: "system",
      content:
        "Live transcript of the meeting the user is in right now, from the start (most recent last). " +
        "\"You\" is the user's microphone and \"Them\" is the other side of the call; when the call is on speakers or in the same room, " +
        "the other person's questions can also appear under \"You\". Keep track of who asked what, what the user already said about " +
        "themselves (names, companies, years, projects, numbers) and what was already answered. Stay consistent with it, build on it, and " +
        "never contradict it:\n" +
        steppedTail(transcript, TRANSCRIPT_IN_PROMPT, TRANSCRIPT_STEP)
    })
  }

  const history = parts.history
  const cut = history.length > HISTORY_IN_PROMPT ? Math.ceil((history.length - HISTORY_IN_PROMPT) / HISTORY_STEP) * HISTORY_STEP : 0
  for (const m of history.slice(cut)) {
    if (m.kind === "error") continue
    let content = m.text
    if (m.kind === "screenshot") content = `[Screenshot analysis]\n${m.text}`
    if (m.kind === "auto" && m.role === "user") content = `[Heard in the meeting] ${m.text}`
    messages.push({ role: m.role, content })
  }
  return messages
}

/**
 * The end of `text`, at most about `max` characters, cut at a point that moves only every `step` characters (at a line
 * break when there is one), so successive prompts share the same start.
 */
export function steppedTail(text: string, max: number, step: number): string {
  if (text.length <= max) return text
  const cut = Math.ceil((text.length - max) / step) * step
  const nl = text.indexOf("\n", cut)
  return text.slice(nl >= 0 && nl - cut < 400 ? nl + 1 : cut)
}

/**
 * What the model replies, alone, when what it heard needs no answer. The model decides in
 * any language; word lists of question openers were English-only and missed most questions.
 */
export const SKIP_TOKEN = "[no-answer]"

const ECHO_WINDOW_MS = 6000

export type QuestionKind = "behavioral" | "hr" | "coding" | "design" | "technical" | "simple"

const HR =
  /\b(salary|salaries|compensation|ctc|pay(scale| range| package)?|package|notice period|relocat\w*|joining|start date|benefits|offer|counter[ -]?offer|visa|sponsorship|remote|hybrid|work from (home|office)|expectations?|current (salary|ctc)|hike|bonus|equity|stock options)\b/i
const BEHAVIORAL =
  /\b(tell me about a time|a time (when|you)|describe a (time|situation|project|challenge)|give me an example|example of a time|conflict|disagree\w*|fail(ed|ure)?|mistake|biggest challenge|difficult (situation|person|stakeholder|decision|colleague|teammate)|strengths?|weakness(es)?|proud(est)?|why (do you want|should we|are you (leaving|looking)|did you leave|this (company|role|job|team)|us)|where do you see yourself|tell me about yourself|introduce yourself|walk me through your (resume|cv|background|career)|leadership|led a team|mentor\w*|feedback you|under pressure|tight deadline|prioriti[sz]e)\b/i
const CODING =
  /\b(write (a |an |the |me )?(function|code|program|query|script|class|method|algorithm)|implement\w*|code (it|this|that) up|algorithm\w*|time complexity|space complexity|big[ -]?o|leetcode|linked list|binary (tree|search)|hash ?map|two pointers?|sliding window|dynamic programming|recursion|recursive|reverse (a|the) |substring|subarray|palindrome|anagram|sort(ing)? (an?|the) |sql query|regex)\b/i
const DESIGN =
  /\b(design (a|an|the|me)|system design|architect\w*|how would you (build|design|scale|architect)|scal(e|ing|able|ability)|high[ -]availability|fault[ -]toleran\w*|millions? of|billions? of|\d+\s?(k|m|million|billion) (users|requests|events|urls|messages)|throughput|distributed (system|cache|lock|queue)|load balanc\w*|sharding|rate limit\w*)\b/i
const TECHNICAL =
  /\b(difference between|how does|how do|how is|what is|what are|what's|why (does|do|is|would)|when (would|should) you|explain|compare|versus|vs\.?|trade-?offs?|pros and cons|internals?|under the hood|database|index\w*|cache|caching|queue|kafka|kubernetes|docker|api|http|tcp|dns|sql|nosql|postgres\w*|mysql|redis|mongo\w*|java|python|golang|go|javascript|typescript|react|node|thread\w*|process(es)?|lock\w*|transaction\w*|consisten\w*|microservices?|memory|garbage|concurren\w*|async\w*|security|oauth|jwt|encryption|cloud|aws|gcp|azure|linux|network\w*|latency)\b/i

/** Which kind of question this is, from its words alone: decides the answer's shape. Order matters (most specific first). */
export function classifyQuestion(text: string): QuestionKind {
  if (HR.test(text)) return "hr"
  if (BEHAVIORAL.test(text)) return "behavioral"
  if (CODING.test(text)) return "coding"
  if (DESIGN.test(text)) return "design"
  if (TECHNICAL.test(text)) return "technical"
  return "simple"
}

/** Kinds that get facts looked up before the answer (webLookup.ts). */
const RESEARCHED = new Set<QuestionKind>(["technical", "design", "simple"])

/** How each kind of answer is laid out. Simple questions keep the default (bold line + catch points). */
export const KIND_INSTRUCTIONS: Record<QuestionKind, string> = {
  behavioral:
    "Shape: behavioural. First person, STAR in keywords, 4 lines at most: **one bold line that sums up the story**, then exactly 3 bullets " +
    "\"S/T: …\", \"A: …\", \"R: …\", each 10 words or fewer. Only facts from the user's background or this meeting; a short [placeholder] otherwise.",
  hr:
    "Shape: HR. 3 lines at most: **one bold line with the answer**, then 2 keyword bullets. Never invent numbers, dates or names: use the user's background " +
    "or a short [placeholder].",
  coding:
    "Shape: coding. **The approach in 10 words or fewer, in bold**, then the shortest correct solution in one fenced code block (the language asked for, " +
    "else Python), then one line: \"O(…) time, O(…) space\". Nothing else.",
  design:
    "Shape: system design. 4 lines at most, keywords only: **one bold line with the core idea**, then exactly 3 bullets \"Scale: …\", \"Core: …\", " +
    "\"Trade-off: …\", each 12 words or fewer, with concrete technologies and numbers.",
  technical:
    "Shape: technical. **One bold line, 15 words or fewer, that answers it precisely**, then 2 or 3 bullets of key words, 6 words or fewer each.",
  simple: ""
}

/** Fixed follow-ups (phone buttons): what chat shows, and what the model is asked. */
export const FOLLOW_UPS = {
  deeper: {
    label: "Go deeper",
    prompt:
      "Go deeper on your last answer: keep its bold line, then up to 6 short keyword bullets (8 words or fewer each) with what an expert would " +
      "probe next: how it works underneath, edge cases, trade-offs, numbers, a concrete example. Same voice (first person when it is about the user)."
  },
  simpler: {
    label: "Simpler",
    prompt: "Say your last answer again, simpler and shorter: one bold sentence and 2 or 3 plain-language bullets the user can say out loud."
  }
} as const

const QUESTION_START =
  /^(?:so|and|but|okay|ok|alright|right|well|now|then|also)?[\s,]*(?:what|what's|whats|why|how|how's|when|where|which|who|whom|whose|is|are|was|were|do|does|did|can|could|would|will|should|shall|have|has|had|may|might|tell me|walk me through|explain|describe|define|give me|talk about|talk me through|share|compare|imagine|suppose|design|implement|write|solve)\b/i

/** A clear question or request from its words alone: answered without asking the model whether to answer. */
export function looksLikeQuestion(text: string): boolean {
  const t = text.trim()
  if (/[?？]\s*$/.test(t)) return true
  // The last sentence decides: "We use Kafka a lot. How would you scale it" still asks something.
  const last = t.split(/(?<=[.!?。！？])\s+/).pop() ?? t
  return QUESTION_START.test(last.trim())
}

/** Most of the words of the shorter text appear in the other (an echo transcribed slightly differently). */
function similar(a: string, b: string): boolean {
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []
  const [x, y] = [words(a), words(b)].sort((p, q) => p.length - q.length)
  if (!x.length) return false
  const set = new Set(y)
  return x.filter((w) => set.has(w)).length / x.length >= 0.6
}

/**
 * Gate on the start of a streamed reply: still undecided, the skip marker, or a real answer.
 * Answers open with a bold sentence, so leading markdown is ignored: "**[no-answer]**" is a skip too.
 */
export function gateDecision(soFar: string): "wait" | "skip" | "answer" {
  const t = soFar.replace(/^[\s*_`]+/, "")
  if (!t) return "wait"
  if (t.startsWith(SKIP_TOKEN)) return "skip"
  if (SKIP_TOKEN.startsWith(t)) return "wait"
  return "answer"
}

function letterCount(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length
}

function errorText(err: unknown): string {
  return describeRelayError(err)
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}
