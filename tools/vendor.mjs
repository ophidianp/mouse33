// Copies everything the UI needs into ui/ so the app runs fully offline
// (CSP default-src 'self', no CDN). Run after `npm install`:  npm run vendor
//
//   ui/vendor/   three.js core + the 4 addons we use ('three' imports rewritten to relative paths)
//   ui/fonts/    Inter, Inter Tight, JetBrains Mono (variable, latin) - same faces as the website
//   ui/model/    the real Mouse 33 model, Draco-decoded to plain glTF with external .bin/.webp
//                (Draco needs a WASM decoder and blob: URLs, which the strict CSP doesn't allow)

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nm = path.join(root, "node_modules");
const ui = path.join(root, "ui");
const mk = (d) => fs.mkdirSync(d, { recursive: true });

// ---- three.js
const three = path.join(nm, "three");
const vend = path.join(ui, "vendor");
mk(vend);
for (const f of ["three.module.min.js", "three.core.min.js"]) fs.copyFileSync(path.join(three, "build", f), path.join(vend, f));
for (const rel of ["loaders/GLTFLoader.js", "utils/BufferGeometryUtils.js", "controls/OrbitControls.js", "environments/RoomEnvironment.js"]) {
  const src = fs.readFileSync(path.join(three, "examples/jsm", rel), "utf8");
  const out = path.join(vend, "addons", rel);
  mk(path.dirname(out));
  const up = path.relative(path.dirname(out), vend).replaceAll("\\", "/");
  fs.writeFileSync(out, src.replace(/from 'three';/g, `from '${up}/three.module.min.js';`));
}
fs.copyFileSync(path.join(three, "LICENSE"), path.join(vend, "THREE-LICENSE.txt"));

// ---- fonts
const fonts = path.join(ui, "fonts");
mk(fonts);
for (const [pkg, file] of [
  ["inter", "inter-latin-wght-normal.woff2"],
  ["inter-tight", "inter-tight-latin-wght-normal.woff2"],
  ["jetbrains-mono", "jetbrains-mono-latin-wght-normal.woff2"],
]) fs.copyFileSync(path.join(nm, "@fontsource-variable", pkg, "files", file), path.join(fonts, file));

// ---- model
// models/ next to this folder on the app branch, or ../models in the full project
const srcGlb = [path.join(root, "models", "mouse33.glb"), path.resolve(root, "..", "models", "mouse33.glb")].find((p) => fs.existsSync(p));
if (!srcGlb) throw new Error("mouse33.glb not found in models/ or ../models/");
const tmp = path.join(root, ".vendor-tmp");
mk(tmp);
const b = fs.readFileSync(srcGlb);
const jl = b.readUInt32LE(12);
const j = JSON.parse(b.subarray(20, 20 + jl).toString("utf8"));
const rest = b.subarray(20 + jl);
// The exported PCB material points at textures with no image and texCoord -1, which
// glTF tools reject. The board reads fine as a plain satin black, so drop those refs.
for (const m of j.materials) {
  if (m.name === "pcb_black") {
    delete m.normalTexture;
    delete m.pbrMetallicRoughness.baseColorTexture;
    delete m.pbrMetallicRoughness.metallicRoughnessTexture;
    m.pbrMetallicRoughness.roughnessFactor = 0.55;
    // The colour came from the dropped texture; without it the board defaults to white.
    m.pbrMetallicRoughness.baseColorFactor = [0.03, 0.032, 0.036, 1];
  }
}
const keep = j.textures.findIndex((t) => t.extensions?.EXT_texture_webp?.source === 1);
for (const m of j.materials) if (m.name === "battery_label") m.pbrMetallicRoughness.baseColorTexture.index = 0;
j.textures = [j.textures[keep]];
let js = Buffer.from(JSON.stringify(j));
js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
const head = Buffer.alloc(20);
b.copy(head, 0, 0, 8);
head.writeUInt32LE(20 + js.length + rest.length, 8);
head.writeUInt32LE(js.length, 12);
head.write("JSON", 16, "ascii");
fs.writeFileSync(path.join(tmp, "fixed.glb"), Buffer.concat([head, js, rest]));

const gt = path.join(nm, "@gltf-transform", "cli", "bin", "cli.js");
const run = (...a) => execFileSync(process.execPath, [gt, ...a], { stdio: "inherit" });
run("copy", path.join(tmp, "fixed.glb"), path.join(tmp, "decoded.glb")); // decodes Draco
run("prune", path.join(tmp, "decoded.glb"), path.join(tmp, "pruned.glb"));
const model = path.join(ui, "model");
fs.rmSync(model, { recursive: true, force: true });
mk(model);
run("copy", path.join(tmp, "pruned.glb"), path.join(model, "mouse33.gltf"));
fs.rmSync(tmp, { recursive: true, force: true });

// WebP -> PNG. three's GLTFLoader probes WebP support with a data: image, which the
// app's CSP (default-src 'self') blocks, so EXT_texture_webp makes the whole load fail.
const sharp = (await import("sharp")).default;
const gltfPath = path.join(model, "mouse33.gltf");
const g = JSON.parse(fs.readFileSync(gltfPath, "utf8"));
for (const img of g.images ?? []) {
  if (img.mimeType !== "image/webp" && !img.uri?.endsWith(".webp")) continue;
  const src = path.join(model, img.uri);
  const uri = img.uri.replace(/\.webp$/, ".png");
  await sharp(fs.readFileSync(src)).png().toFile(path.join(model, uri)); // buffer: no file lock on Windows
  fs.rmSync(src);
  img.uri = uri;
  img.mimeType = "image/png";
}
for (const t of g.textures ?? []) {
  const w = t.extensions?.EXT_texture_webp;
  if (!w) continue;
  t.source = w.source;
  delete t.extensions.EXT_texture_webp;
  if (!Object.keys(t.extensions).length) delete t.extensions;
}
for (const k of ["extensionsUsed", "extensionsRequired"]) {
  if (g[k]) g[k] = g[k].filter((e) => e !== "EXT_texture_webp");
  if (g[k] && !g[k].length) delete g[k];
}
fs.writeFileSync(gltfPath, JSON.stringify(g));

console.log("vendored three.js, fonts and model into ui/");
