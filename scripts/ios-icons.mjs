#!/usr/bin/env node
/**
 * Install the iOS app icons as opaque RGB PNGs.
 *
 *   node scripts/ios-icons.mjs [source-dir]
 *
 * `tauri icon` writes RGBA files even for full-bleed artwork, and App Store
 * Connect rejects an app icon that has an alpha channel at all (ITMS-90717).
 * Each PNG of the AppIcon set is composited over the brand background from
 * `core/icons/mobile-source/icon-manifest.json` and re-encoded without alpha.
 * With `source-dir` (the `ios/` folder `tauri icon` produced) the files come
 * from there; without it the committed set is normalized in place.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const APP_ICON_SET = path.join(ROOT, 'core/gen/apple/Assets.xcassets/AppIcon.appiconset');
const MANIFEST = path.join(ROOT, 'core/icons/mobile-source/icon-manifest.json');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RGB = 2;
const RGBA = 6;

/** Chunks of a PNG file, in order. */
function readChunks(png) {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG file');
  const chunks = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    chunks.push({ type: png.toString('latin1', at + 4, at + 8), data: png.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
  }
  return chunks;
}

export function pngInfo(png) {
  const { data } = readChunks(png)[0];
  return { width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8], colorType: data[9], interlace: data[12] };
}

/** An opaque icon has no alpha channel and no transparent palette/colour key. */
export function hasAlpha(png) {
  const { colorType } = pngInfo(png);
  return colorType === 4 || colorType === RGBA || readChunks(png).some((chunk) => chunk.type === 'tRNS');
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Undo the per-row filters of an 8-bit image; returns raw samples. */
function unfilter(raw, width, height, channels) {
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= channels ? out[y * stride + x - channels] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? out[(y - 1) * stride + x - channels] : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter];
      if (predicted === undefined) throw new Error(`unknown PNG filter ${filter}`);
      out[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return out;
}

/** Filter each row with "up", which suits flat artwork and stays deterministic. */
function filterUp(samples, stride, height) {
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 2;
    for (let x = 0; x < stride; x++) {
      const up = y > 0 ? samples[(y - 1) * stride + x] : 0;
      raw[y * (stride + 1) + 1 + x] = (samples[y * stride + x] - up) & 0xff;
    }
  }
  return raw;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
  return out;
}

/** Composite an 8-bit RGBA PNG over `background` ([r, g, b]) as an RGB PNG. */
export function flattenPng(png, background) {
  if (!hasAlpha(png)) return png;
  const { width, height, bitDepth, colorType, interlace } = pngInfo(png);
  if (bitDepth !== 8 || colorType !== RGBA || interlace !== 0) {
    throw new Error(`expected an 8-bit non-interlaced RGBA PNG (bit depth ${bitDepth}, colour type ${colorType}, interlace ${interlace})`);
  }
  const chunks = readChunks(png);
  const data = Buffer.concat(chunks.filter((entry) => entry.type === 'IDAT').map((entry) => entry.data));
  const rgba = unfilter(inflateSync(data), width, height, 4);
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const alpha = rgba[i * 4 + 3];
    for (let c = 0; c < 3; c++) {
      rgb[i * 3 + c] = Math.round((rgba[i * 4 + c] * alpha + background[c] * (255 - alpha)) / 255);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = RGB;
  // Keep the colour-space chunks so the artwork renders unchanged.
  const colour = chunks.filter((entry) => ['sRGB', 'gAMA', 'cHRM', 'iCCP'].includes(entry.type));
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    ...colour.map((entry) => chunk(entry.type, entry.data)),
    chunk('IDAT', deflateSync(filterUp(rgb, width * 3, height), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function main([sourceDir]) {
  const hex = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).bg_color;
  const background = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const { images } = JSON.parse(fs.readFileSync(path.join(APP_ICON_SET, 'Contents.json'), 'utf8'));
  for (const name of [...new Set(images.map((image) => image.filename))]) {
    const png = fs.readFileSync(path.join(sourceDir ?? APP_ICON_SET, name));
    fs.writeFileSync(path.join(APP_ICON_SET, name), flattenPng(png, background));
    console.log(`${name}  ${pngInfo(png).width}px  opaque`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
