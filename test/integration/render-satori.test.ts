import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { promises as fs, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { decodePng, pixelAt, isColor, countPixels, solidPng, PNG_SIGNATURE } from '../helpers/png.js';

// Real Satori + juice + Resvg through the HTTP API. Only Chromium is mocked
// (it is exercised by render-chromium.test.ts) and the network is replaced by
// a fetch stub: the font comes from the @fontsource/inter devDependency and
// "remote" images are generated in-process.

const { env, puppeteerPng } = vi.hoisted(() => {
  const fontUrl = 'https://fonts.example.test/inter-latin-400-normal.woff';
  process.env.FONT_URL = fontUrl;
  process.env.PUPPETEER_ALLOWED_HOSTS = 'assets.example.test';
  process.env.PUPPETEER_ALLOW_PUBLIC = 'false';
  process.env.INLINE_REMOTE_ASSETS = 'true';
  return {
    env: { fontUrl },
    puppeteerPng: vi.fn(async () => Buffer.from('FAKE-PUPPETEER-PNG'))
  };
});

vi.mock('../../src/engines/puppeteer.js', () => ({
  shutdownPuppeteer: async () => undefined,
  warmupPuppeteer: async () => undefined,
  puppeteerStats: () => ({ pagesServed: 0, inFlight: 0, pending: 0 }),
  renderPuppeteerPng: puppeteerPng,
  renderPuppeteerPdf: async () => Buffer.from('%PDF-FAKE')
}));

import { buildApp } from '../../src/server.js';

const KEY = 'testkey-1';
const FONT = readFileSync(
  createRequire(import.meta.url).resolve('@fontsource/inter/files/inter-latin-400-normal.woff')
);
const RED_PNG = solidPng(10, 10, [255, 0, 0]);

let fontStatus = 200;
const fetchStub = vi.fn(async (input: string | URL | Request) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url === env.fontUrl) {
    return fontStatus === 200
      ? new Response(new Uint8Array(FONT), { headers: { 'content-type': 'font/woff' } })
      : new Response('unavailable', { status: fontStatus });
  }
  if (url === 'https://assets.example.test/red.png') {
    return new Response(new Uint8Array(RED_PNG), { headers: { 'content-type': 'image/png' } });
  }
  throw new Error(`unexpected network access in test: ${url}`);
});
const fetchedUrls = () => fetchStub.mock.calls.map(([u]) => String(u));

let app: FastifyInstance;
let tmpDir: string;
const originalTmp = process.env.TMPDIR;

beforeAll(async () => {
  // The Satori font is cached under os.tmpdir(); point it at an empty dir so
  // the fetch path is exercised regardless of what the machine has cached.
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ot-satori-'));
  process.env.TMPDIR = tmpDir;
  vi.stubGlobal('fetch', fetchStub);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  vi.unstubAllGlobals();
  process.env.TMPDIR = originalTmp;
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.rm(process.env.TEMPLATES_DIR!, { recursive: true, force: true });
  await fs.rm(process.env.FILES_DIR!, { recursive: true, force: true });
});

function render(payload: Record<string, unknown>, url = '/render/png') {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
    payload
  });
}

const BLUE: [number, number, number, number] = [30, 136, 229, 255];
const card = (text: string) =>
  `<div style="display:flex;width:300px;height:150px;background:#1e88e5;color:#ffffff;` +
  `align-items:center;justify-content:center;font-size:48px;">${text}</div>`;
const isWhitish = ([r, g, b]: number[]) => r! > 200 && g! > 200 && b! > 200;

// Runs first: the font loader must surface a failed download and retry on
// the next render instead of caching the failure.
describe('Satori font loading', () => {
  it('fails the render when the font cannot be downloaded, then recovers', async () => {
    fontStatus = 503;
    const failed = await render({ html: card('Hi'), width: 300, height: 150, engine: 'satori' });
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toMatchObject({ error: 'render_failed', message: 'font_fetch_failed:503' });

    fontStatus = 200;
    const ok = await render({ html: card('Hi'), width: 300, height: 150, engine: 'satori' });
    expect(ok.statusCode).toBe(200);
  });

  it('caches the downloaded font on disk and does not download it again', async () => {
    const cached = await fs.readFile(path.join(tmpDir, 'opentemplate-font-400.ttf'));
    expect(cached.equals(FONT)).toBe(true);
    const before = fetchedUrls().filter((u) => u === env.fontUrl).length;
    await render({ html: card('Again'), width: 300, height: 150, engine: 'satori' });
    expect(fetchedUrls().filter((u) => u === env.fontUrl).length).toBe(before);
  });
});

describe('real Satori render', () => {
  it('produces a valid PNG of the requested size with the background and text drawn', async () => {
    const res = await render({
      html: card('Hello {{name}}'),
      data: { name: 'World' },
      width: 300,
      height: 150,
      engine: 'satori'
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-engine']).toBe('satori');
    expect(res.rawPayload.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);

    const img = decodePng(res.rawPayload);
    expect([img.width, img.height]).toEqual([300, 150]);
    expect(isColor(pixelAt(img, 2, 2), BLUE)).toBe(true);
    expect(isColor(pixelAt(img, 297, 147), BLUE)).toBe(true);
    // Glyphs need the font: white text on blue covers a few hundred pixels.
    expect(countPixels(img, isWhitish)).toBeGreaterThan(300);
    expect(puppeteerPng).not.toHaveBeenCalled();
  });

  it('draws nothing but the background when there is no text', async () => {
    const res = await render({ html: card(''), width: 300, height: 150, engine: 'satori' });
    const img = decodePng(res.rawPayload);
    expect(countPixels(img, isWhitish)).toBe(0);
  });

  it('substitutes Mustache data into the drawn text', async () => {
    const a = await render({ html: card('{{v}}'), data: { v: 'AAAA' }, width: 300, height: 150, engine: 'satori' });
    const b = await render({ html: card('{{v}}'), data: { v: 'iiii' }, width: 300, height: 150, engine: 'satori' });
    const inkA = countPixels(decodePng(a.rawPayload), isWhitish);
    const inkB = countPixels(decodePng(b.rawPayload), isWhitish);
    // "AAAA" is much wider and heavier than "iiii".
    expect(inkA).toBeGreaterThan(inkB * 1.5);
  });

  it('applies the css field through juice inlining', async () => {
    const res = await render({
      html: '<div class="box" style="display:flex;width:100px;height:50px;"></div>',
      css: '.box { background: #00ff00; }',
      width: 100,
      height: 50,
      engine: 'satori'
    });
    expect(res.statusCode).toBe(200);
    expect(isColor(pixelAt(decodePng(res.rawPayload), 50, 25), [0, 255, 0, 255])).toBe(true);
  });

  it('inlines an allowlisted remote image and draws it', async () => {
    const res = await render({
      html:
        '<div style="display:flex;width:200px;height:100px;background:#ffffff;">' +
        '<img src="https://assets.example.test/red.png" width="100" height="100" /></div>',
      width: 200,
      height: 100,
      engine: 'satori'
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-assets-inlined']).toBe('1');
    expect(res.headers['x-assets-skipped']).toBeUndefined();
    const img = decodePng(res.rawPayload);
    expect(isColor(pixelAt(img, 50, 50), [255, 0, 0, 255])).toBe(true);
    expect(isColor(pixelAt(img, 150, 50), [255, 255, 255, 255])).toBe(true);
  });

  it('returns the base64 PNG and a working /files URL with ?store=url+data', async () => {
    const res = await render({ html: card('Stored'), width: 300, height: 150, engine: 'satori' }, '/render/png?store=url+data');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const fromData = Buffer.from(body.data, 'base64');
    expect(decodePng(fromData).width).toBe(300);
    expect(body.size).toBe(fromData.byteLength);
    const file = await app.inject({ method: 'GET', url: body.url });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(fromData)).toBe(true);
  });
});

describe('auto engine', () => {
  it('falls back to Chromium when Satori rejects the markup, and says why', async () => {
    puppeteerPng.mockClear();
    // Satori requires display:flex on a div with several children.
    const res = await render({
      html: '<div style="width:100px;height:50px;"><span>a</span><span>b</span></div>',
      width: 100,
      height: 50,
      engine: 'auto'
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-engine']).toBe('puppeteer');
    expect(decodeURIComponent(String(res.headers['x-fallback-reason']))).toMatch(/display/i);
    expect(puppeteerPng).toHaveBeenCalledTimes(1);
  });

  it('stays on Satori when it can render the markup', async () => {
    puppeteerPng.mockClear();
    const res = await render({ html: card('ok'), width: 300, height: 150, engine: 'auto' });
    expect(res.headers['x-engine']).toBe('satori');
    expect(res.headers['x-fallback-reason']).toBeUndefined();
    expect(puppeteerPng).not.toHaveBeenCalled();
  });
});

describe('SSRF through the Satori path', () => {
  it('the inliner refuses an image from a host outside the allowlist', async () => {
    fetchStub.mockClear();
    const res = await render({
      html: '<div style="display:flex;width:100px;height:100px;background:url(https://evil.example.test/bg.png)"></div>',
      width: 100,
      height: 100,
      engine: 'satori'
    });
    expect(res.headers['x-assets-inlined']).toBe('0');
    expect(decodeURIComponent(String(res.headers['x-assets-skip-detail']))).toBe(
      'blocked_by_policy:https://evil.example.test/bg.png'
    );
  });

  // KNOWN BUG, kept failing on purpose (see PR description): the inliner leaves
  // a blocked URL in place and Satori then downloads it itself with the
  // server's fetch, bypassing PUPPETEER_ALLOWED_HOSTS / the private-IP guard.
  // Remove `.fails` once src/engines/satori.ts stops fetching blocked URLs.
  it.fails('Satori does not fetch an image the policy blocked', async () => {
    fetchStub.mockClear();
    const res = await render({
      html:
        '<div style="display:flex;width:100px;height:100px;">' +
        '<img src="https://evil.example.test/x.png" width="50" height="50" /></div>',
      width: 100,
      height: 100,
      engine: 'satori'
    });
    expect(res.headers['x-assets-skipped']).toBe('1');
    expect(decodeURIComponent(String(res.headers['x-assets-skip-detail']))).toBe(
      'blocked_by_policy:https://evil.example.test/x.png'
    );
    expect(fetchedUrls()).not.toContain('https://evil.example.test/x.png');
  });
});
