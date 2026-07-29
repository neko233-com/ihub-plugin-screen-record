import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => readFile(resolve(projectRoot, relativePath), "utf8");
const manifest = JSON.parse(await read("plugin.json"));
const packageMetadata = JSON.parse(await read("package.json"));
const readme = await read("README.md");
const source = await read("src/main.ts");
const html = await read("dist/index.html");
const main = await read("dist/main.js");

if (
  manifest.entry?.frontend !== "dist/index.html"
  || manifest.permissions?.screenCapture !== true
  || manifest.permissions?.microphone !== true
  || Object.keys(manifest.permissions).length !== 2
) {
  throw new Error("Manifest must expose only the local dist frontend and the independent screenCapture and microphone permissions.");
}
if (packageMetadata.version !== manifest.version) {
  throw new Error("package.json and plugin.json versions must match.");
}
for (const requiredExplanation of [
  "`screenCapture` 与 `microphone` 是两个彼此独立",
  "只向当前可见插件 Surface 委派的浏览器权限",
  "`getUserMedia({ audio: true })`",
  "不授权隐藏 Surface、后台任务或原生进程静默采集",
]) {
  if (!readme.includes(requiredExplanation)) {
    throw new Error("README is missing the microphone visibility boundary: " + requiredExplanation);
  }
}
for (const requiredMarkup of ['id="start"', 'id="stop"', 'id="download"', 'id="discard"', 'src="./main.js"']) {
  if (!html.includes(requiredMarkup)) {
    throw new Error("Built HTML is missing required markup: " + requiredMarkup);
  }
}
if (/<(?:script|link)\b[^>]+https?:\/\//i.test(html)) {
  throw new Error("Built HTML must not load remote scripts or styles.");
}
const leaseRequestAt = source.indexOf("const focusLease = acquireCaptureFocusLease().catch(() => null);");
const displayRequestAt = source.indexOf("navigator.mediaDevices.getDisplayMedia");
if (leaseRequestAt < 0 || displayRequestAt < leaseRequestAt || /await\s+acquireCaptureFocusLease/.test(source)) {
  throw new Error("The capture-focus lease must be requested without awaiting before getDisplayMedia.");
}
for (const requiredApi of [
  "getDisplayMedia",
  "getUserMedia",
  "MediaRecorder",
  "downloadRecording",
  "screenCapture.acquireFocusLease",
  "screenCapture.releaseFocusLease",
]) {
  if (!main.includes(requiredApi)) {
    throw new Error("Built browser bundle is missing: " + requiredApi);
  }
}
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
console.log(JSON.stringify({
  plugin: manifest.id + "@" + manifest.version,
  manifestSha256: sha256(JSON.stringify(manifest, null, 2) + "\n"),
  artifacts: {
    "dist/index.html": sha256(html),
    "dist/main.js": sha256(main),
  },
}, null, 2));
