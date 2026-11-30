/**
 * Facts from Wikipedia's public API for a factual question, fetched just before the answer is written so a small
 * local model gets names, dates and definitions right. No account or key. Time-boxed: when Wikipedia is slow or
 * unreachable the answer goes ahead without it. Questions about the user themself are never looked up.
 */
const USER_AGENT = "MeetinglyLocal/1.3 (desktop meeting assistant)"
const TIMEOUT_MS = 900
const CACHE_SIZE = 200

/** Questions about the user (answered from their CV and the conversation, not the web). */
const PERSONAL =
  /\b(yourself|your(\s+[\w-]+){0,2}\s+(experience|background|strengths?|weakness(es)?|career|role|team|projects?|salary|goals?|motivation|resume|cv|education|job|manager|achievements?|hobbies)|about you\b|you (have|had|did|worked|handled|faced|led|built|learned|like|prefer|want)|why (do|did|should) (you|we)|where do you see|are you (comfortable|familiar|willing|available)|do you have (any )?questions)\b/i

/** The question's subject: question words and filler removed, so the search matches article titles. */
export function searchQuery(question: string): string {
  return question
    .replace(/[?？.!]+\s*$/, "")
    .replace(/^(so|and|okay|ok|now|well|right|alright)[\s,]+/i, "")
    .replace(
      /^(can you |could you |would you |please )?(tell me (about|what)|tell me|explain( to me)?|describe|define|what('s| is| are| was| were| does)|who (is|was|are|were|founded|invented|created)|when (is|was|did)|where (is|was)|how (does|do|did|is|are|would you|can you|could you)|why (does|do|is|are)|walk me through|give me|talk about)\s+/i,
      ""
    )
    // "How does a motor work" is about the motor, not "motor works".
    .replace(/\s+(work|works|working|function|functions|mean|means)\s*$/i, "")
    .replace(/\b(the|a|an)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)
}

export function isPersonal(question: string): boolean {
  return PERSONAL.test(question)
}

/** Words that point back into the conversation ("which one do you mean", "is that true"): nothing to search for. */
const REFERS_BACK = /\b(you|your|yours|we|our|us|i|me|my|it|its|this|that|these|those|they|them|their|he|him|his|she|her)\b/i

const STOP = new Set("about after also and any are been but can could did does doing done for from had has have how into its just like more most much not now off one only other out over same some such than that then there these they this those through too under very was were what when where which while who why will with would".split(" "))

/** The words that make a subject: letters or digits, not filler. */
export function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#.-]*/gu) ?? []).filter((w) => w.length >= 3 && !STOP.has(w))
}

/** Something worth looking up: a subject of its own, not a follow-up about what was just said. */
export function isLookupWorthy(query: string): boolean {
  return contentWords(query).length > 0 && !REFERS_BACK.test(query)
}

export class WebLookup {
  private readonly cache = new Map<string, string | null>()

  constructor(
    private readonly language: () => string = () => "en",
    private readonly log: (msg: string) => void = () => {}
  ) {}

  /** Reference notes for `question`, or null (personal, nothing found, too slow, offline). */
  async notes(question: string): Promise<string | null> {
    if (isPersonal(question)) return null
    const query = searchQuery(question)
    if (query.length < 3 || !isLookupWorthy(query)) return null
    const lang = /^[a-z]{2,3}$/.test(this.language()) ? this.language() : "en"
    const key = `${lang}:${query.toLowerCase()}`
    if (this.cache.has(key)) return this.cache.get(key) ?? null
    const t0 = Date.now()
    try {
      const url =
        `https://${lang}.wikipedia.org/w/api.php?` +
        new URLSearchParams({
          action: "query",
          generator: "search",
          gsrsearch: query,
          gsrlimit: "3",
          prop: "extracts",
          exintro: "1",
          explaintext: "1",
          exsentences: "4",
          exlimit: "3",
          format: "json",
          formatversion: "2"
        })
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as { query?: { pages?: { title: string; index: number; extract?: string }[] } }
      // Only articles about the question's subject: an off-topic page misleads a small model more than no page.
      const wanted = new Set(contentWords(query).map(stem))
      const pages = (body.query?.pages ?? [])
        .filter((p) => p.extract?.trim() && contentWords(p.title).some((w) => wanted.has(stem(w))))
        .sort((a, b) => a.index - b.index)
      const notes = pages.length ? pages.map((p) => `${p.title}: ${p.extract!.trim()}`).join("\n\n") : null
      this.remember(key, notes)
      this.log(`wikipedia "${query}" -> ${pages.map((p) => p.title).join(" | ") || "nothing"} (${Date.now() - t0} ms)`)
      return notes
    } catch (err) {
      this.log(`wikipedia "${query}" skipped: ${(err as Error).name === "TimeoutError" ? "slower than " + TIMEOUT_MS + " ms" : (err as Error).message}`)
      return null
    }
  }

  private remember(key: string, notes: string | null): void {
    if (this.cache.size >= CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!)
    this.cache.set(key, notes)
  }
}

/** Plural and simple suffixes off, so "threads" matches "Thread (computing)". */
function stem(word: string): string {
  return word.replace(/(ies|es|s|ing|ed)$/, "")
}

export const NOTES_INSTRUCTION =
  "Reference notes from Wikipedia, fetched just now for this question. Use the facts that are relevant to it and ignore unrelated ones. Never mention the notes or Wikipedia:"
