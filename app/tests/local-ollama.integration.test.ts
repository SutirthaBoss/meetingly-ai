// Runs only with MEETINGLY_OLLAMA_IT=1 and a local Ollama: the real ChatService and Llm against the local model,
// with an hour-long interview transcript. Checks recall of early details and how fast the first words come.
import { describe, expect, it } from "vitest"
import { ChatService } from "../electron/services/chat"
import { Llm } from "../electron/services/llm"
import { DEFAULT_PROMPT, type ChatChunk } from "../shared/types"

const run = process.env.MEETINGLY_OLLAMA_IT === "1" ? describe : describe.skip

run("local Ollama: memory and speed", () => {
  it("remembers the start of a long interview and answers fast once warmed", async () => {
    const lines: string[] = [
      "Them: Let's start. Tell me about yourself.",
      "You: I'm Priya. I've been a backend engineer for seven years: two at Infosys, four at Flipkart on the payments team, and now one at Razorpay."
    ]
    const topics = ["Kafka", "Postgres", "Kubernetes", "Redis", "gRPC", "Terraform", "Airflow", "Spark"]
    for (let i = 0; i < 50; i++) {
      const t = topics[i % topics.length]
      lines.push(`Them: How have you used ${t} in production?`)
      lines.push(`You: We ran ${t} for a pipeline at ${(i + 1) * 3}k events a second. A bad config once went out on a Friday; after that we added canaries and lag alerts. I wrote the runbook.`)
    }
    const settings = {
      get: () => ({ ownKey: { baseUrl: "http://localhost:11434/v1", model: process.env.MEETINGLY_OLLAMA_MODEL || "gpt-oss:20b", key: "" }, autoAnswer: "questions", answerLength: "short", outputLanguage: "en" }),
      activePrompt: () => DEFAULT_PROMPT,
      deviceId: () => "it",
      appVersion: () => "it"
    }
    const llm = new Llm(settings as never)
    const session = { transcriptText: () => lines.join("\n"), getLastUtterance: () => null }
    const chat = new ChatService({ settings: settings as never, llm, session: session as never, capture: async () => ({}) as never })

    async function ask(text: string): Promise<{ first: number; answer: string }> {
      const t0 = performance.now()
      let first = 0
      const onChunk = (_c: ChatChunk) => {
        if (!first) first = performance.now() - t0
      }
      chat.on("chunk", onChunk)
      let answer = ""
      const onMessage = (m: { role: string; text: string }) => {
        if (m.role === "assistant") answer = m.text
      }
      chat.on("message", onMessage)
      await chat.autoAnswer({ text, speaker: null, channel: "them", timestamp: Date.now() })
      chat.off("chunk", onChunk)
      chat.off("message", onMessage)
      return { first, answer }
    }
    const settle = async () => {
      chat.warmSoon()
      await new Promise((r) => setTimeout(r, 300))
      while ((chat as unknown as { warming: boolean }).warming) await new Promise((r) => setTimeout(r, 50))
    }

    // Something unrelated first, so the next question starts cold.
    await llm.chat([{ role: "user", content: "Say hi." }])
    const cold = await ask("Where did you work before Razorpay?")

    lines.push("Them: Great. What's your notice period?", "You: Sixty days, negotiable.")
    await settle()
    const warm = await ask("Remind me, how many years of experience do you have, and which team were you on at Flipkart?")

    lines.push("Them: And you mentioned an incident earlier.", "You: Yes, the Friday config one.")
    await settle()
    const warm2 = await ask("What did you change after that Friday incident?")

    console.log(`cold first words ${(cold.first / 1000).toFixed(2)}s\n${cold.answer}\n`)
    console.log(`warm first words ${(warm.first / 1000).toFixed(2)}s\n${warm.answer}\n`)
    console.log(`warm first words ${(warm2.first / 1000).toFixed(2)}s\n${warm2.answer}`)
    expect(cold.answer).toMatch(/Flipkart/i)
    expect(warm.answer).toMatch(/seven|7/i)
    expect(warm.answer).toMatch(/payment/i)
    expect(warm2.answer).toMatch(/canar|alert/i)
    expect(warm.first).toBeLessThan(2500)
    expect(warm2.first).toBeLessThan(2500)

    // Hard questions: each answer takes the shape of its kind, and still starts fast.
    const hard: [string, RegExp[]][] = [
      ["Design a URL shortener that handles 100 million new URLs a day.", [/scale/i, /core/i, /trade.?off/i]],
      ["Write a function that returns the length of the longest substring without repeating characters.", [/```/, /O\(n\)/i]],
      ["Tell me about a time you disagreed with your manager on a technical decision.", [/S\/T/, /\bA:/, /\bR:/]],
      ["What's the difference between optimistic and pessimistic locking, and when does each bite you in payments?", [/optimistic/i, /pessimistic/i]]
    ]
    for (const [q, shape] of hard) {
      lines.push(`Them: ${q}`)
      await settle()
      const r = await ask(q)
      console.log(`\n--- ${q}\nfirst words ${(r.first / 1000).toFixed(2)}s\n${r.answer}`)
      for (const re of shape) expect([q, re.test(r.answer)]).toEqual([q, true])
      expect(r.answer.trimStart().startsWith("**")).toBe(true)
      // Short: at most 4 lines outside a code block.
      const prose = r.answer.replace(/```[\s\S]*?```/g, "").split("\n").filter((l) => l.trim())
      expect([q, prose.length <= 4]).toEqual([q, true])
      expect(r.first).toBeLessThan(2500)
      lines.push(`You: ${r.answer.split("\n")[0].replace(/\*/g, "")}`)
    }
  }, 300_000)
})
