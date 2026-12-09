import { build } from "esbuild";
import { readFileSync, chmodSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** `?raw` imports (the skill file) become string constants, as vitest does natively. */
const raw = {
  name: "raw",
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (a) => ({ path: resolve(dirname(a.importer), a.path.replace(/\?raw$/, "")), namespace: "raw" }));
    b.onLoad({ filter: /.*/, namespace: "raw" }, (a) => ({ contents: readFileSync(a.path, "utf8"), loader: "text" }));
  },
};

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
await build({
  entryPoints: ["src/bin.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "esm",
  outfile: "dist/stacklens.mjs",
  banner: { js: "#!/usr/bin/env node" },
  define: { __CLI_VERSION__: JSON.stringify(pkg.version) },
  legalComments: "none",
  plugins: [raw],
  logLevel: "warning",
});
chmodSync("dist/stacklens.mjs", 0o755);
console.log(`built dist/stacklens.mjs (${pkg.version})`);
