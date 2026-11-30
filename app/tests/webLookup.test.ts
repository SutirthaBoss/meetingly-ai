import { describe, expect, it } from "vitest"
import { isPersonal, searchQuery, WebLookup } from "../electron/services/webLookup"

describe("web lookup", () => {
  it("searches for the subject, not the question words", () => {
    expect(searchQuery("What is the CAP theorem?")).toBe("CAP theorem")
    expect(searchQuery("So, how does Kafka guarantee ordering?")).toBe("Kafka guarantee ordering")
    expect(searchQuery("Who founded Nvidia?")).toBe("Nvidia")
    expect(searchQuery("How does a motor work?")).toBe("motor")
    expect(searchQuery("How does Kafka consumer rebalancing work?")).toBe("Kafka consumer rebalancing")
  })
  it("never looks up questions about the user", async () => {
    expect(isPersonal("Tell me about yourself")).toBe(true)
    expect(isPersonal("What is your biggest weakness?")).toBe(true)
    expect(isPersonal("Why should we hire you?")).toBe(true)
    expect(isPersonal("How would you design a rate limiter?")).toBe(false)
    expect(await new WebLookup().notes("Tell me about a project you led")).toBeNull()
  })
  it("skips follow-ups that point back at the conversation", async () => {
    const { isLookupWorthy } = await import("../electron/services/webLookup")
    expect(isLookupWorthy(searchQuery("Which country you are talking about?"))).toBe(false)
    expect(isLookupWorthy(searchQuery("Is that true?"))).toBe(false)
    expect(isLookupWorthy(searchQuery("How would you design a rate limiter?"))).toBe(true)
    expect(isLookupWorthy(searchQuery("What is the CAP theorem?"))).toBe(true)
  })
})
