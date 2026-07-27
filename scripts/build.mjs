import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceHtmlPath = resolve(projectRoot, "src", "index.html");
const sourceMainPath = resolve(projectRoot, "src", "main.ts");
const distributionDir = resolve(projectRoot, "dist");

const sourceHtml = await readFile(sourceHtmlPath, "utf8");
for (const requiredMarkup of ['id="start"', 'id="stop"', 'id="download"', 'id="discard"', 'src="./main.js"']) {
  if (!sourceHtml.includes(requiredMarkup)) {
    throw new Error("Screen Recorder HTML is missing required markup: " + requiredMarkup);
  }
}

await mkdir(distributionDir, { recursive: true });
await writeFile(resolve(distributionDir, "index.html"), sourceHtml, "utf8");
await build({
  entryPoints: [sourceMainPath],
  outfile: resolve(distributionDir, "main.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  charset: "utf8",
  legalComments: "none",
  sourcemap: false,
  minify: false,
});
