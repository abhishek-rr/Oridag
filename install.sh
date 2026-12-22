#!/bin/sh
# Run from a checkout with ./install.sh, or pipe this script to sh.
set -eu

main() {
  case "$(uname -s)" in
    Darwin|Linux) ;;
    *) echo "Oridag supports macOS and Linux." >&2; exit 1 ;;
  esac
  if ! command -v npm >/dev/null || ! node -e '
    const [major, minor] = process.versions.node.split(".").map(Number)
    if (major < 22 || major === 22 && minor < 13) process.exit(1)
    require("node:sqlite")
  ' 2>/dev/null; then
    echo "Install Node.js 22.13 or later with npm and SQLite support, then try again." >&2
    exit 1
  fi

  case "${0##*/}" in
    sh|bash|dash|zsh)
      source_dir=$(mktemp -d "${TMPDIR:-/tmp}/oridag.XXXXXXXX")
      trap 'rm -rf "$source_dir"' EXIT
      trap 'exit 1' HUP INT TERM
      echo "Downloading Oridag from GitHub..."
      curl -fsSL https://codeload.github.com/abhishek-rr/Oridag/tar.gz/refs/heads/main -o "$source_dir/source.tar.gz"
      tar -xzf "$source_dir/source.tar.gz" --strip-components=1 -C "$source_dir"
      ;;
    *) source_dir=$(dirname "$0") ;;
  esac
  node "$source_dir/scripts/install.mjs"
}

# Start only after the shell has read the whole function.
main
