import * as esbuild from "esbuild";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "dist");
mkdirSync(outdir, { recursive: true });

const inlineCssPlugin = {
  name: "inline-css",
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8"),
      loader: "text",
    }));
  },
};

const options = {
  entryPoints: [join(root, "src/index.ts")],
  bundle: true,
  format: "iife",
  target: "chrome120",
  minify: true,
  outfile: join(outdir, "kfp.js"),
  plugins: [inlineCssPlugin],
  inject: [join(root, "src/buffer-polyfill.ts")],
  alias: {
    stream: join(root, "src/readable-shim.ts"),
    buffer: "buffer/",
  },
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
