// Bundles TangWorker into one self-contained ESM file: `dist/tangworker.mjs`.
// The IDE embeds that file and runs it with its own managed Node.js, so the bundle must
// carry every dependency and never reach for `node_modules` at run time.

import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = resolve(root, "dist", "tangworker.mjs");

const version = process.env.TANGWORKER_VERSION ?? "0.1.0";

await build({
  entryPoints: [resolve(root, "src", "index.ts")],
  outfile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  legalComments: "none",
  sourcemap: false,
  // The bundle is ESM, so CommonJS dependencies need a `require` they can reach.
  banner: {
    js: [
      "import { createRequire as __tangworkerCreateRequire } from 'node:module';",
      "const require = __tangworkerCreateRequire(import.meta.url);",
      `const __TANGWORKER_VERSION__ = ${JSON.stringify(version)};`,
    ].join("\n"),
  },
  define: {
    __TANGWORKER_VERSION__: JSON.stringify(version),
  },
  logLevel: "warning",
});

mkdirSync(dirname(outfile), { recursive: true });
const { size } = statSync(outfile);
process.stdout.write(`tangworker: ${outfile} (${(size / 1024).toFixed(0)} kB)\n`);
