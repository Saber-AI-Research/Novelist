import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { APP_ICON_SET, flattenPng, hasAlpha, pngInfo } from '../../scripts/ios-icons.mjs';

/**
 * [contract] The committed iOS project, as far as App Store Connect would reject
 * or misbuild it. Reads files only; nothing here runs a native toolchain.
 */

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (file) => readFile(path.join(ROOT, file), 'utf8');
/** Text of the value following `<key>name</key>`. */
const plistValue = (plist, key) =>
  new RegExp(`<key>${key}</key>\\s*(<array>[\\s\\S]*?\\n\\t</array>|<[^>]+>[^<]*)`).exec(plist)?.[1].replace(/\s+/g, '');

describe('iOS app icon', () => {
  it('has every size the catalog lists, without an alpha channel', async () => {
    const { images } = JSON.parse(await readFile(path.join(APP_ICON_SET, 'Contents.json'), 'utf8'));
    expect(images.length).toBeGreaterThan(0);
    for (const { filename, size, scale } of images) {
      const png = await readFile(path.join(APP_ICON_SET, filename));
      const pixels = Number.parseFloat(size) * Number.parseInt(scale, 10);
      expect([filename, pngInfo(png).width, pngInfo(png).height, hasAlpha(png)]).toEqual([filename, pixels, pixels, false]);
    }
  });

  it('flattening composites translucent pixels over the background', () => {
    const chunk = (type, data) => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(crc32(body), body.length + 4);
      return out;
    };
    const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
    // One transparent and one half-covered black pixel, filter "none".
    const row = Buffer.from([0, 9, 9, 9, 0, 0, 0, 0, 128]);
    const rgba = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header), chunk('IDAT', deflateSync(row)), chunk('IEND', Buffer.alloc(0)),
    ]);
    const flat = flattenPng(rgba, [200, 100, 50]);
    expect(hasAlpha(flat)).toBe(false);
    expect(pngInfo(flat)).toMatchObject({ width: 2, height: 1, colorType: 2 });
    const at = flat.indexOf('IDAT');
    const samples = inflateSync(flat.subarray(at + 4, at + 4 + flat.readUInt32BE(at - 4)));
    expect([...samples.subarray(1)]).toEqual([200, 100, 50, 100, 50, 25]);
  });
});

describe('iOS project settings', () => {
  it('carries the release bundle id and nobody\'s signing identity', async () => {
    const project = await read('core/gen/apple/novelist.xcodeproj/project.pbxproj');
    const ids = [...project.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;/g)].map((match) => match[1]);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids)).toEqual(new Set(['com.novelist.app']));
    expect(project).not.toMatch(/DEVELOPMENT_TEAM|PROVISIONING_PROFILE(_SPECIFIER)? = "?[^";\s]/);
  });

  it('declares the same documents in the merged and the generated Info.plist', async () => {
    const merged = await read('core/Info.ios.plist');
    const generated = await read('core/gen/apple/novelist_iOS/Info.plist');
    const xcodegen = await read('core/gen/apple/project.yml');
    for (const key of ['CFBundleDocumentTypes', 'UTImportedTypeDeclarations', 'LSSupportsOpeningDocumentsInPlace', 'UIFileSharingEnabled']) {
      expect(plistValue(merged, key), key).toBeTruthy();
      expect(plistValue(generated, key), key).toBe(plistValue(merged, key));
      expect(xcodegen).toContain(`${key}:`);
    }
    for (const type of ['net.daringfireball.markdown', 'public.plain-text', 'org.idpf.epub-container', 'public.zip-archive']) {
      expect(plistValue(merged, 'CFBundleDocumentTypes')).toContain(`<string>${type}</string>`);
      expect(xcodegen).toContain(type);
    }
  });

  it('leaves the export-compliance answer to the publisher', async () => {
    // The app encrypts sync data itself, so a blanket "exempt" would be untrue.
    for (const file of ['core/Info.ios.plist', 'core/gen/apple/novelist_iOS/Info.plist']) {
      expect(await read(file)).not.toContain('<key>ITSAppUsesNonExemptEncryption</key>');
    }
    expect(await read('core/gen/apple/project.yml')).not.toContain('ITSAppUsesNonExemptEncryption');
  });

  it('grants the mobile webview no file panels: their URLs cannot be read by path', async () => {
    const { permissions } = JSON.parse(await read('core/capabilities/mobile.json'));
    expect(permissions).not.toContain('dialog:allow-open');
    expect(permissions).not.toContain('dialog:allow-save');
    expect(permissions).not.toContain('dialog:default');
  });
});
