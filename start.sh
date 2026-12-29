#!/usr/bin/env bash
# AR Strike: one command to install, build and run.   ./start.sh
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

say() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mError: %s\033[0m\n' "$*" >&2; exit 1; }

node_ok() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit((a===20&&b>=19)||(a===22&&b>=12)||a>=23?0:1)'
}

# If Node.js is missing or too old, fetch a private copy into ./.node (no sudo, nothing system-wide).
install_node() {
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die "Unsupported CPU $(uname -m). Install Node.js 22 yourself, then run ./start.sh again." ;;
  esac
  [ "$(uname -s)" = Linux ] || die "Please install Node.js 22 from https://nodejs.org, then run ./start.sh again."
  command -v curl >/dev/null 2>&1 || die "curl is required: sudo apt install curl"
  say "Downloading Node.js 22 into ./.node (one time only)"
  base=https://nodejs.org/dist/latest-v22.x
  sums=$(curl -fsSL "$base/SHASUMS256.txt") || die "Could not reach nodejs.org. Check your internet connection."
  line=$(printf '%s\n' "$sums" | grep "linux-$arch.tar.gz$")
  file=${line##* }
  tmp=$(mktemp -d)
  curl -fL --progress-bar -o "$tmp/$file" "$base/$file"
  (cd "$tmp" && printf '%s\n' "$line" | sha256sum -c --quiet) || die "Download was corrupted, run ./start.sh again."
  rm -rf .node && mkdir .node
  tar -xzf "$tmp/$file" -C .node --strip-components=1
  rm -rf "$tmp"
}

[ -x .node/bin/node ] && export PATH="$PWD/.node/bin:$PATH"
if ! node_ok; then
  install_node
  export PATH="$PWD/.node/bin:$PATH"
  node_ok || die "The downloaded Node.js does not run on this system."
fi

# Reinstall when dependencies change, or if node_modules was copied from another machine.
stamp="node_modules/.ar-strike-installed"
want="$(node -p 'process.platform+process.arch') $(cat package.json package-lock.json 2>/dev/null | sha256sum | cut -c1-16)"
if [ "$(cat "$stamp" 2>/dev/null || true)" != "$want" ]; then
  say "Installing dependencies"
  npm install --no-audit --no-fund
  echo "$want" >"$stamp"
fi

say "Checking game assets"
node scripts/fetch-assets.mjs

if [ "${1:-}" = "--rebuild" ] || [ ! -f dist/index.html ] ||
  [ -n "$(find src public index.html vite.config.ts -newer dist/index.html -print -quit)" ]; then
  say "Building the game"
  npm run build
fi

say "Starting"
exec node --import tsx server/index.ts
