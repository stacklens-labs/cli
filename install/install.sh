#!/bin/sh
# Stacklens CLI installer: no Node.js needed.
#
#   curl -fsSL https://stacklens.ai/install.sh | sh
#   curl -fsSL https://stacklens.ai/install.sh | sh -s -- --agent claude-code --yes   # arguments go to `stacklens init`
#
# Picks the build for this OS and CPU, checks its SHA-256 against checksums.txt, installs it into
# ~/.local/bin and runs `stacklens init`. Nothing needs sudo.
#
# Environment:
#   STACKLENS_VERSION         a version to install (default: the latest)
#   STACKLENS_INSTALL_DIR     where the binary goes (default: ~/.local/bin)
#   STACKLENS_NO_MODIFY_PATH  1 = do not add the install directory to your shell profile
#   STACKLENS_NO_INIT         1 = install only, do not run `stacklens init`
#   STACKLENS_DOWNLOAD_URL    a mirror with <url>/latest.txt and <url>/v<version>/<file>
#                             (default: the GitHub releases of stacklens-labs/stacklens-cli)
set -eu

# Builds come from the GitHub releases of the open-source repo, where CI built them from the tagged source.
# A release carries latest.txt, so releases/latest/download/latest.txt is the newest version.
RELEASES="https://github.com/stacklens-labs/stacklens-cli/releases"
if [ -n "${STACKLENS_DOWNLOAD_URL:-}" ]; then BASE="${STACKLENS_DOWNLOAD_URL%/}"; LATEST="$BASE/latest.txt"
else BASE="$RELEASES/download"; LATEST="$RELEASES/latest/download/latest.txt"; fi
INSTALL_DIR="${STACKLENS_INSTALL_DIR:-$HOME/.local/bin}"

if [ -t 2 ]; then B="$(printf '\033[1m')"; R="$(printf '\033[31m')"; G="$(printf '\033[32m')"; X="$(printf '\033[0m')"; else B=""; R=""; G=""; X=""; fi
say() { printf '%s\n' "$*" >&2; }
die() { say "${R}${B}error${X} $*"; exit 1; }

fetch() { # fetch <url> <file>
  if command -v curl >/dev/null 2>&1; then curl -fsSL --proto '=https' --tlsv1.2 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -q --https-only -O "$2" "$1"
  else die "curl or wget is needed."; fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | sed 's/.*= //'
  else die "sha256sum, shasum or openssl is needed to check the download."; fi
}

npm_fallback() { # no build for this machine: use npm when Node.js 18+ is here
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
     [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; then
    say "No ready-made build for $1. Installing with npm instead."
    npm install -g @stacklens/cli
    exit 0
  fi
  case "$1" in *musl*) say "On Alpine the build needs: apk add libstdc++ libgcc" ;; esac
  die "No ready-made build for $1. Install Node.js 18 or newer, then run: npm i -g @stacklens/cli"
}

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  MINGW*|MSYS*|CYGWIN*) die "On Windows, run in PowerShell: irm https://stacklens.ai/install.ps1 | iex" ;;
  *) npm_fallback "$(uname -s)" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) npm_fallback "$os $(uname -m)" ;;
esac
# An Intel shell on Apple Silicon (Rosetta) still gets the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi
# Alpine and other musl systems need the musl build.
# glibc answers `getconf GNU_LIBC_VERSION`; a stray ld-musl next to glibc (musl-tools) is not a musl system.
if [ "$os" = linux ] && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1 &&
   { ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; }; then arch="$arch-musl"; fi
target="$os-$arch"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

version="${STACKLENS_VERSION:-}"
if [ -z "$version" ]; then
  fetch "$LATEST" "$tmp/latest" || die "Could not reach $LATEST. Check your connection, or install with: npm i -g @stacklens/cli"
  version="$(tr -d ' \r\n' < "$tmp/latest")"
fi
version="${version#v}"
case "$version" in ''|*[!0-9A-Za-z.-]*) die "Unexpected version: $version" ;; esac

file="stacklens-$target.tar.gz"
say "Downloading stacklens $version for $target..."
fetch "$BASE/v$version/$file" "$tmp/$file" || die "Could not download stacklens $version for $target from $BASE."
fetch "$BASE/v$version/checksums.txt" "$tmp/checksums.txt" || die "Could not download checksums.txt for $version."

want="$(awk -v f="$file" '$2 == f { print $1 }' "$tmp/checksums.txt")"
[ -n "$want" ] || die "checksums.txt has no line for $file."
got="$(sha256 "$tmp/$file")"
[ "$want" = "$got" ] || die "Checksum mismatch for $file (expected $want, got $got). Nothing was installed."

tar -xzf "$tmp/$file" -C "$tmp"
[ -f "$tmp/stacklens" ] || die "The archive has no stacklens binary."
chmod +x "$tmp/stacklens"
# Run it before it replaces anything: a build that cannot start here must not land on PATH.
"$tmp/stacklens" --version >/dev/null 2>&1 || npm_fallback "$target (the build does not start on this machine)"
mkdir -p "$INSTALL_DIR"
mv -f "$tmp/stacklens" "$INSTALL_DIR/stacklens"
bin="$INSTALL_DIR/stacklens"
say "${G}${B}Installed${X} stacklens $version to $bin"

on_path=0
case ":${PATH:-}:" in *":$INSTALL_DIR:"*) on_path=1 ;; esac
if [ "$on_path" = 0 ]; then
  if [ "${STACKLENS_NO_MODIFY_PATH:-0}" = 1 ]; then
    say "Add $INSTALL_DIR to your PATH to run stacklens by name."
  else
    line="export PATH=\"$INSTALL_DIR:\$PATH\""
    case "$(basename "${SHELL:-sh}")" in
      zsh) rc="$HOME/.zshrc" ;;
      bash) if [ "$os" = darwin ]; then rc="$HOME/.bash_profile"; else rc="$HOME/.bashrc"; fi ;;
      fish) rc="$HOME/.config/fish/config.fish"; line="fish_add_path \"$INSTALL_DIR\"" ;;
      *) rc="$HOME/.profile" ;;
    esac
    if [ -f "$rc" ] && grep -qF "$INSTALL_DIR" "$rc"; then :; else
      mkdir -p "$(dirname "$rc")"
      printf '\n# Added by the Stacklens CLI installer\n%s\n' "$line" >> "$rc"
      say "Added $INSTALL_DIR to PATH in $rc. Open a new terminal, or run: $line"
    fi
  fi
fi

if [ "${STACKLENS_NO_INIT:-0}" = 1 ]; then exit 0; fi
if [ "$#" -gt 0 ]; then
  exec "$bin" init "$@"
elif [ -t 2 ] && (: < /dev/tty) 2>/dev/null; then
  say ""
  # The terminal's own device (/dev/ttys003), not the /dev/tty alias: the Bun-built binary on macOS cannot read the
  # alias, and sign-in died at "Press Enter" (TASK-4058). /dev/tty stays the fallback where ps names no device.
  tty_dev="/dev/$(ps -o tty= -p $$ 2>/dev/null | tr -d ' ')"
  case "$tty_dev" in /dev/|/dev/\?|/dev/-) tty_dev=/dev/tty ;; esac
  { [ -c "$tty_dev" ] && (: < "$tty_dev") 2>/dev/null; } || tty_dev=/dev/tty
  exec "$bin" init < "$tty_dev"
else
  say "Next: stacklens init"
fi
