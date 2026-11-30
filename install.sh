#!/usr/bin/env bash
# Meetingly Local: download, set up and start, end to end (macOS and Linux).
#
#   curl -fsSL https://raw.githubusercontent.com/SutirthaBoss/meetingly-ai/main/install.sh | bash
#
# Run it again any time to update and start. It:
#   1. checks git and Node.js 22+ (offers to install them with Homebrew on a Mac),
#   2. downloads or updates the code in ~/meetingly-ai,
#   3. installs the app, Electron and the on-device speech engine,
#   4. installs Ollama if needed (asks first), starts it and downloads a model that fits this computer,
#   5. points Meetingly Local at that model (no account, nothing leaves the computer),
#   6. starts the app.
#
# Options (environment variables):
#   MEETINGLY_DIR=~/meetingly-ai   where the code goes
#   MEETINGLY_MODEL=gpt-oss:20b    Ollama model (default: gpt-oss:20b with 24 GB+ memory, else qwen3:4b-instruct)
#   MEETINGLY_LISTEN=1             start listening as soon as the app opens
#   MEETINGLY_NO_START=1           set up only, don't start
#   MEETINGLY_YES=1                answer yes to every question (unattended installs)
#   MEETINGLY_REPO=<git url>       another copy of the code
set -euo pipefail

REPO="${MEETINGLY_REPO:-https://github.com/SutirthaBoss/meetingly-ai.git}"
DIR="${MEETINGLY_DIR:-$HOME/meetingly-ai}"
OS="$(uname -s)"

step() { printf '\n\033[1;35m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
fail() { printf '\n\033[1;31mSetup stopped: %s\033[0m\n' "$*" >&2; exit 1; }
# Questions read from the terminal, so this also works when the script is piped into bash.
ask() {
  [ "${MEETINGLY_YES:-}" = "1" ] && return 0
  local answer=""
  if [ -r /dev/tty ]; then read -r -p "    $1 [y/N] " answer < /dev/tty || true; fi
  [[ "$answer" =~ ^[Yy] ]]
}
have() { command -v "$1" > /dev/null 2>&1; }

case "$OS" in
  Darwin | Linux) ;;
  *) fail "this script is for macOS and Linux. On Windows, run install.bat." ;;
esac

step "Checking the tools"
if [ "$OS" = "Darwin" ] && ! have git && ! xcode-select -p > /dev/null 2>&1; then
  info "git comes with Apple's command line tools."
  xcode-select --install 2> /dev/null || true
  fail "finish the command line tools install that just opened, then run this again."
fi
have git || fail "git is missing. Install it (for example: sudo apt install git) and run this again."

node_ok() { have node && node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)'; }
if ! node_ok; then
  if [ "$OS" = "Darwin" ] && have brew && ask "Node.js 22 or newer is needed. Install it with Homebrew?"; then
    brew install node
  else
    fail "Node.js 22 or newer is needed: https://nodejs.org/en/download (then run this again)."
  fi
fi
node_ok || fail "Node.js 22 or newer is still not found on PATH."
info "git $(git --version | awk '{print $3}'), node $(node -v), npm $(npm -v)"

step "Getting the code into $DIR"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull --ff-only || fail "could not update $DIR (local changes?). Commit or stash them, then run this again."
else
  git clone --depth 1 "$REPO" "$DIR"
fi
cd "$DIR/app"

step "Installing the app (a few minutes the first time)"
npm ci --no-audit --no-fund --loglevel=error
# Electron's own download step (npm no longer runs it on install).
node node_modules/electron/install.js
step "Downloading the on-device speech engine"
npm run --silent fetch:asr -- --this-platform

step "Setting up Ollama (the local AI model)"
if ! have ollama; then
  if [ "$OS" = "Darwin" ]; then
    if have brew && ask "Ollama is not installed. Install it with Homebrew?"; then
      brew install ollama
    else
      info "Download Ollama from https://ollama.com/download, open it once, then run this again."
      open "https://ollama.com/download" 2> /dev/null || true
      fail "Ollama is not installed."
    fi
  else
    if ask "Ollama is not installed. Install it with the official script from ollama.com?"; then
      curl -fsSL https://ollama.com/install.sh | sh
    else
      fail "Ollama is needed: https://ollama.com/download"
    fi
  fi
fi
if ! node scripts/configure-local.mjs --wait-ollama 2; then
  info "Starting Ollama…"
  if [ "$OS" = "Darwin" ] && [ -d /Applications/Ollama.app ]; then
    open -a Ollama
  else
    nohup ollama serve > "${TMPDIR:-/tmp}/ollama-serve.log" 2>&1 &
  fi
  node scripts/configure-local.mjs --wait-ollama 60 || fail "Ollama did not start. Start it yourself, then run this again."
fi
MODEL="${MEETINGLY_MODEL:-$(node scripts/configure-local.mjs --pick-model)}"
info "Model: $MODEL (downloaded once; gpt-oss:20b is about 13 GB)"
ollama pull "$MODEL"
node scripts/configure-local.mjs --check-model "$MODEL"
node scripts/configure-local.mjs --model "$MODEL"

step "Ready"
info "Code:        $DIR"
info "Start later: cd \"$DIR/app\" && npm run dev     (or run this script again to update and start)"
info "In the app:  Cmd/Ctrl+L starts listening. Menu bar icon -> 'Show answers on phone (QR)…' pairs your phone."
if [ "$OS" = "Darwin" ]; then
  info "macOS asks for the microphone the first time. To hear the other side of a call with headphones, allow"
  info "Electron under System Settings -> Privacy & Security -> Screen & System Audio Recording -> System Audio Recording Only."
fi

if [ "${MEETINGLY_NO_START:-}" = "1" ]; then
  info "MEETINGLY_NO_START=1: not starting the app."
  exit 0
fi
step "Starting Meetingly Local (Ctrl+C here quits it)"
if [ "${MEETINGLY_LISTEN:-}" = "1" ]; then export MEETINGLY_AUTOSTART=listen; fi
exec npm run dev
