// Setup helper for install.sh / install.bat (Meetingly Local). No dependencies: plain Node 22+.
//   node scripts/configure-local.mjs --pick-model        prints the Ollama model that fits this computer's memory
//   node scripts/configure-local.mjs --wait-ollama 60    waits up to 60 s for Ollama's API; exit 1 if it never answers
//   node scripts/configure-local.mjs --model <name>      points Meetingly Local at Ollama with that model
//   node scripts/configure-local.mjs --check-model <name> asks the model one word through Ollama; exit 1 on failure
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const OLLAMA = process.env.OLLAMA_HOST ? `http://${process.env.OLLAMA_HOST.replace(/^https?:\/\//, "")}` : "http://127.0.0.1:11434"
const args = process.argv.slice(2)
const arg = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

/** Electron's userData folder for an app name, as the app itself resolves it. */
function dataDir(name) {
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", name)
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), name)
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), name)
}

/** gpt-oss:20b (about 13 GB in memory) needs a computer with 24 GB or more; smaller ones get the 4B model. */
function pickModel() {
  const gb = os.totalmem() / 1024 ** 3
  return gb >= 24 ? "gpt-oss:20b" : "qwen3:4b-instruct"
}

async function ollamaUp() {
  try {
    const res = await fetch(`${OLLAMA}/api/version`, { signal: AbortSignal.timeout(2000) })
    return res.ok
  } catch {
    return false
  }
}

async function waitOllama(seconds) {
  const until = Date.now() + seconds * 1000
  while (Date.now() < until) {
    if (await ollamaUp()) return true
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

async function checkModel(model) {
  const t0 = Date.now()
  const res = await fetch(`${OLLAMA}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with the word OK." }], max_tokens: 200 }),
    signal: AbortSignal.timeout(300_000)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = await res.json()
  const text = body.choices?.[0]?.message?.content ?? ""
  console.log(`${model} answered "${text.trim().slice(0, 40)}" in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
}

/** Writes the Ollama setup into Meetingly Local's settings, keeping everything else (and carrying over old settings). */
function configure(model) {
  const dir = dataDir("Meetingly Local")
  const file = path.join(dir, "settings.json")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // First setup on a computer that ran Meetingly before: start from its settings and phone pairing.
  const legacy = dataDir("Meetingly")
  if (!fs.existsSync(file) && fs.existsSync(path.join(legacy, "settings.json"))) {
    for (const name of ["settings.json", "phone-token"]) {
      if (fs.existsSync(path.join(legacy, name))) fs.copyFileSync(path.join(legacy, name), path.join(dir, name))
    }
    console.log(`Carried over settings from ${legacy}`)
  }
  let settings = {}
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    settings = {}
  }
  settings.ownKey = { baseUrl: "http://localhost:11434/v1", model, key: "" }
  settings.autoAnswer ??= "questions"
  settings.answerLength ??= "short"
  fs.writeFileSync(file, JSON.stringify(settings, null, 2), { mode: 0o600 })
  console.log(`Meetingly Local will answer with ${model} through Ollama (${file})`)
}

try {
  if (args.includes("--pick-model")) console.log(pickModel())
  else if (args.includes("--wait-ollama")) process.exit((await waitOllama(Number(arg("--wait-ollama")) || 30)) ? 0 : 1)
  else if (arg("--check-model")) await checkModel(arg("--check-model"))
  else if (arg("--model")) configure(arg("--model"))
  else {
    console.error("usage: configure-local.mjs --pick-model | --wait-ollama <s> | --model <name> | --check-model <name>")
    process.exit(2)
  }
} catch (err) {
  console.error(`configure-local: ${err.message}`)
  process.exit(1)
}
