import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import puppeteer from 'puppeteer';
import { decodePng, pixelAt, isColor } from '../helpers/png.js';

// Real Chromium through src/engines/render.ts: layout, PDF output, the
// request-interception SSRF guard and the JavaScript toggle. Every URL the
// templates reference points at a loopback server owned by this file, so
// nothing leaves the machine and any request Chromium lets through is counted.
//
// CI installs Chromium for this file (quality workflow). Locally, without a
// downloaded Chromium, the file is skipped; in CI a missing browser fails.

const chromePath = await puppeteer.executablePath();
const hasChrome = existsSync(chromePath);
if (!hasChrome && process.env.CI) {
  throw new Error(`Chromium not found at ${chromePath}; run \`bunx puppeteer browsers install chrome\``);
}

type EngineEnv = Partial<
  Record<'PUPPETEER_ALLOW_JS' | 'PUPPETEER_ALLOW_PUBLIC' | 'PUPPETEER_ALLOWED_HOSTS' | 'INLINE_REMOTE_ASSETS', string>
>;
type RenderModule = typeof import('../../src/engines/render.js');
type PuppeteerModule = typeof import('../../src/engines/puppeteer.js');

const loaded: PuppeteerModule[] = [];

/** A fresh copy of the engines, reading `env` through src/config.ts. */
async function loadEngine(env: EngineEnv): Promise<RenderModule> {
  const saved = { ...process.env };
  Object.assign(process.env, {
    // GitHub's Ubuntu runners block the user-namespace sandbox (AppArmor);
    // the production image runs with the same setting.
    PUPPETEER_SANDBOX: 'false',
    PUPPETEER_ALLOW_JS: 'false',
    PUPPETEER_ALLOW_PUBLIC: 'false',
    PUPPETEER_ALLOWED_HOSTS: '',
    INLINE_REMOTE_ASSETS: 'true',
    ...env
  });
  try {
    vi.resetModules();
    loaded.push(await import('../../src/engines/puppeteer.js'));
    return await import('../../src/engines/render.js');
  } finally {
    process.env = saved;
  }
}

const hits: string[] = [];
let probe: http.Server;
let origin: string;
let port: number;

beforeAll(async () => {
  probe = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('internal');
  });
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  port = (probe.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const mod of loaded) await mod.shutdownPuppeteer();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const RED: [number, number, number, number] = [255, 0, 0, 255];
const GREEN: [number, number, number, number] = [0, 128, 0, 255];

// The body starts white; the script would turn it red.
const scriptPaintsRed = {
  html: '<script>document.body.style.background = "rgb(255, 0, 0)";</script>',
  css: 'body { background: #ffffff; }',
  width: 50,
  height: 50,
  engine: 'puppeteer' as const
};

describe.skipIf(!hasChrome)('real Chromium', () => {
  describe('default (strict) configuration', () => {
    let engine: RenderModule;
    beforeAll(async () => {
      engine = await loadEngine({});
    });

    it('renders a PNG of the requested size with CSS that Satori cannot do', async () => {
      const result = await engine.renderPng({
        html: '<div class="grid"><div class="a"></div><div class="b"></div></div>',
        css:
          '.grid { display: grid; grid-template-columns: 1fr 1fr; width: 320px; height: 160px; }' +
          '.a { background: #ff0000; } .b { background: #008000; }',
        width: 320,
        height: 160,
        engine: 'puppeteer'
      });
      expect(result.engineUsed).toBe('puppeteer');
      const img = decodePng(result.buffer);
      expect([img.width, img.height]).toEqual([320, 160]);
      expect(isColor(pixelAt(img, 80, 80), RED)).toBe(true);
      expect(isColor(pixelAt(img, 240, 80), GREEN)).toBe(true);
    });

    it('renders a one-page PDF sized to the template, with the web font embedded', async () => {
      const woff = readFileSync(
        createRequire(import.meta.url).resolve('@fontsource/inter/files/inter-latin-400-normal.woff')
      ).toString('base64');
      const result = await engine.renderPdf({
        html: '<h1>Hello {{who}}</h1>',
        css:
          `@font-face { font-family: "Inter"; src: url(data:font/woff;base64,${woff}) format("woff"); }` +
          'h1 { font-family: "Inter"; font-size: 40px; margin: 0; }',
        data: { who: 'PDF' },
        width: 400,
        height: 200
      });
      const pdf = result.buffer.toString('latin1');
      expect(pdf.startsWith('%PDF-')).toBe(true);
      expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
      // 400×200 CSS px = 300×150 pt.
      expect(pdf).toMatch(/\/MediaBox \[0 0 300 150\]/);
      expect(pdf.match(/\/Type \/Page\b/g)).toHaveLength(1);
      expect(pdf).toMatch(/\/FontName \/[A-Z]{6}\+Inter/);
    });

    it('never lets Chromium reach a loopback address', async () => {
      hits.length = 0;
      const result = await engine.renderPng({
        html:
          `<img src="${origin}/img" width="10" height="10">` +
          `<link rel="stylesheet" href="${origin}/stylesheet">` +
          `<iframe src="${origin}/iframe"></iframe>` +
          `<div style="width:10px;height:10px;background:url(${origin}/css-inline)"></div>`,
        css: `body { background-image: url(${origin}/css-field); }`,
        width: 100,
        height: 100,
        engine: 'puppeteer'
      });
      expect(decodePng(result.buffer).width).toBe(100);
      expect(hits).toEqual([]);
      // The inliner refused them too (loopback is never allowed).
      expect(result.assetsInlined).toBe(0);
      expect(new Set(result.assetsSkipDetails.map((d) => d.reason))).toEqual(new Set(['blocked_by_policy']));
    });

    it('does not run template JavaScript', async () => {
      const result = await engine.renderPng(scriptPaintsRed);
      expect(isColor(pixelAt(decodePng(result.buffer), 25, 25), WHITE)).toBe(true);
    });
  });

  describe('PUPPETEER_ALLOW_JS=true', () => {
    let engine: RenderModule;
    beforeAll(async () => {
      engine = await loadEngine({ PUPPETEER_ALLOW_JS: 'true' });
    });

    it('runs template JavaScript', async () => {
      const result = await engine.renderPng(scriptPaintsRed);
      expect(isColor(pixelAt(decodePng(result.buffer), 25, 25), RED)).toBe(true);
    });

    it('still blocks requests made from scripts', async () => {
      hits.length = 0;
      await engine.renderPng({
        html:
          '<script>' +
          `fetch("${origin}/js-fetch").catch(() => {});` +
          `new Image().src = "${origin}/js-image";` +
          '</script>',
        width: 50,
        height: 50,
        engine: 'puppeteer'
      });
      expect(hits).toEqual([]);
    });
  });

  describe('PUPPETEER_ALLOW_PUBLIC=true', () => {
    let engine: RenderModule;
    beforeAll(async () => {
      // Inliner off so only Chromium's own requests are observed.
      engine = await loadEngine({ PUPPETEER_ALLOW_PUBLIC: 'true', INLINE_REMOTE_ASSETS: 'false' });
    });

    it('still blocks loopback IP literals', async () => {
      hits.length = 0;
      await engine.renderPng({
        html: `<img src="${origin}/ip-literal" width="10" height="10">`,
        width: 50,
        height: 50,
        engine: 'puppeteer'
      });
      expect(hits).toEqual([]);
    });

    // KNOWN BUG, kept failing on purpose (see PR description): isSafeUrl only
    // rejects the exact hostname "localhost", but Chromium resolves every
    // *.localhost name to loopback. Remove `.fails` once src/utils/network.ts
    // blocks them.
    it.fails('blocks *.localhost names, which resolve to loopback', async () => {
      hits.length = 0;
      await engine.renderPng({
        html: `<img src="http://probe.localhost:${port}/dot-localhost" width="10" height="10">`,
        width: 50,
        height: 50,
        engine: 'puppeteer'
      });
      expect(hits).toEqual([]);
    });
  });
});
