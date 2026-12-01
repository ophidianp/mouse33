// Rasterises the website favicon (blue tile, white M33) into app/icons/icon.png + icon.ico.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const svg = fs.readFileSync(path.resolve(root, "..", "site", "favicon.svg"));
const out = path.join(root, "app", "icons");
fs.mkdirSync(out, { recursive: true });
const png = (n) => sharp(svg, { density: Math.ceil((72 * n) / 32) }).resize(n, n).png().toBuffer();

fs.writeFileSync(path.join(out, "icon.png"), await png(512));
fs.writeFileSync(path.join(root, "ui", "favicon.svg"), svg);
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const imgs = await Promise.all(sizes.map(png));
const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
let off = head.length;
sizes.forEach((n, i) => {
  const e = 6 + 16 * i;
  head.writeUInt8(n >= 256 ? 0 : n, e); head.writeUInt8(n >= 256 ? 0 : n, e + 1);
  head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(imgs[i].length, e + 8); head.writeUInt32LE(off, e + 12);
  off += imgs[i].length;
});
fs.writeFileSync(path.join(out, "icon.ico"), Buffer.concat([head, ...imgs]));
console.log("icons written");
