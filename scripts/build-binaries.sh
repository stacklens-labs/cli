#!/usr/bin/env bash
# Builds the standalone `stacklens` binaries (no Node.js needed) that install.sh / install.ps1 download.
#
#   bash scripts/build-binaries.sh            # after `pnpm build`; writes dist-bin/v<version>/
#
# One archive per target plus checksums.txt (sha256, "<hash>  <file>"), the format install.sh reads.
# Bun is pinned: `BUN=/path/to/bun` overrides, otherwise `npx bun@$BUN_VERSION`.
set -euo pipefail
cd "$(dirname "$0")/.."

BUN_VERSION=1.4.5
BUN_CMD=(${BUN:-npx -y "bun@$BUN_VERSION"})
VERSION="$(node -p 'require("./package.json").version')"
[ -f dist/stacklens.mjs ] || { echo "dist/stacklens.mjs is missing: run pnpm build first" >&2; exit 1; }
[ "$(node dist/stacklens.mjs --version)" = "$VERSION" ] || { echo "dist/ is not version $VERSION: rebuild" >&2; exit 1; }

OUT="dist-bin/v$VERSION"
rm -rf "$OUT" && mkdir -p "$OUT"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

TARGETS=(linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl darwin-x64 darwin-arm64 windows-x64)
for t in "${TARGETS[@]}"; do
  d="$work/$t" && mkdir -p "$d"
  if [ "$t" = windows-x64 ]; then exe=stacklens.exe; else exe=stacklens; fi
  "${BUN_CMD[@]}" build --compile --minify --target="bun-$t" dist/stacklens.mjs --outfile "$d/$exe" >/dev/null
  if [ "$t" = windows-x64 ]; then
    (cd "$d" && python3 -c 'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED); z.write("stacklens.exe"); z.close()' "$OLDPWD/$OUT/stacklens-$t.zip")
  else
    chmod +x "$d/$exe"
    tar -czf "$OUT/stacklens-$t.tar.gz" -C "$d" "$exe"
  fi
  echo "built $t"
done

(cd "$OUT" && sha256sum stacklens-* > checksums.txt)
echo "$VERSION" > "$OUT/latest.txt"
ls -la "$OUT"
