# Developing the Stacklens CLI

Not shipped in the npm package (`files` in `package.json`).

```bash
pnpm install
pnpm build          # dist/stacklens.mjs
pnpm test           # vitest
pnpm typecheck
node scripts/snapshot-tools.mjs   # refresh src/generated/tools.json from the live tools/list
bash scripts/build-binaries.sh    # standalone builds into dist-bin/v<version>/ (needs Bun 1.4.5)
bash scripts/tty-smoke.sh <binary>  # the compiled binary in a pseudo-terminal: `login` must survive stdin = /dev/tty and = the own device (CI runs it on macOS)
```

## Releasing

1. Bump `version` in `package.json`.
2. Push a tag `v<version>`. The `Release` workflow tests and builds, publishes to npm with
   [provenance](https://docs.npmjs.com/generating-provenance-statements) through npm trusted publishing
   (no npm token exists anywhere), and attaches the standalone builds, `checksums.txt` and `latest.txt`
   to the GitHub release that `install.sh` and `install.ps1` download from.

A version with a hyphen (`0.2.0-beta.1`) goes to the `beta` dist-tag and a prerelease.
