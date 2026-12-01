#!/usr/bin/env bash
# hf-elevenagent installer: an ElevenLabs agent as a HyperFrames custom agent.
#
#   curl -fsSL https://raw.githubusercontent.com/jakeat11labs/hf-elevenagent/main/install.sh | bash
#
# It checks this Mac, then runs `hf-elevenagent setup` from GitHub, which asks
# for your ElevenLabs API key, connects or creates the agent, installs it in
# ~/.local and adds it to HyperFrames. Run it again any time to update.
# It installs nothing else unless you say yes.
#
# Options (environment variables):
#   HF_ELEVENAGENT_REF=v0.5.0   install a tag, branch or commit instead of main
# Arguments after `bash -s --` go to setup, e.g. `| bash -s -- --yes`.
set -euo pipefail

REPO="jakeat11labs/hf-elevenagent"
REF="${HF_ELEVENAGENT_REF:-main}"

say()  { printf '%s\n' "$*"; }
fail() { printf '\n%s\n' "$*" >&2; exit 1; }

# Questions come from the keyboard even when this script arrives through a pipe.
tty_ok() { { : </dev/tty; } 2>/dev/null; }
ask() { # ask "Question?" -> 0 for yes
  tty_ok || return 1
  local reply
  printf '%s [y/N] ' "$1" >/dev/tty
  read -r reply </dev/tty || return 1
  [[ "$reply" =~ ^[Yy] ]]
}

say "hf-elevenagent installer"
say ""

# 1. macOS
[[ "$(uname -s)" == "Darwin" ]] || fail "This needs a Mac: HyperFrames and hf-elevenagent run on macOS only."
say "✓ macOS"

# 2. HyperFrames (setup still works without it; you'd add it later)
if [[ -d /Applications/HyperFrames.app || -d "$HOME/Applications/HyperFrames.app" ]]; then
  say "✓ HyperFrames app"
else
  say "! HyperFrames app not found. Get it from https://hyperframes.dev, then run this again."
fi

# 3. Node 22 or newer
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
node_major() { command -v node >/dev/null 2>&1 && node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if (( $(node_major) < 22 )); then
  if command -v node >/dev/null 2>&1; then say "! Node $(node -v) is too old: hf-elevenagent needs Node 22 or newer."
  else say "! Node isn't installed: hf-elevenagent needs Node 22 or newer."; fi
  if command -v brew >/dev/null 2>&1 && ask "Install the latest Node with Homebrew now (brew install node)?"; then
    brew install node
    (( $(node_major) >= 22 )) || fail "Node is still older than 22. Run: brew upgrade node, then run this again."
  else
    fail "Install Node 22 or newer, then run this again:
  - with Homebrew: brew install node
  - or download it from https://nodejs.org"
  fi
fi
say "✓ Node $(node -v)"

# 4. Setup. From a copy of the repository, use that copy; otherwise fetch it from GitHub.
here=""
src="${BASH_SOURCE[0]:-}"   # empty when piped into bash
[[ -n "$src" && -f "$src" ]] && here="$(cd "$(dirname "$src")" && pwd)"
if [[ -n "$here" && -f "$here/bin/hf-elevenagent.mjs" && -f "$here/src/setup.mjs" ]]; then
  say "✓ using this copy: $here"
  cmd=(node "$here/bin/hf-elevenagent.mjs" setup "$@")
else
  # npx fetches github: packages with git, which comes with Apple's command line tools.
  xcode-select -p >/dev/null 2>&1 || fail "Downloading from GitHub needs git. Run: xcode-select --install, then run this again."
  say "✓ getting hf-elevenagent from GitHub ($REPO, $REF)"
  cmd=(npx --yes --package "github:$REPO#$REF" hf-elevenagent setup "$@")
fi
say ""

if tty_ok; then
  "${cmd[@]}" </dev/tty || fail "Setup didn't finish. If the download from GitHub ($REPO) failed, check your internet connection and run this again."
else
  # No keyboard (for example in CI): setup runs without questions.
  "${cmd[@]}" --yes </dev/null || fail "Setup didn't finish."
fi
