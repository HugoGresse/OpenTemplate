import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

// Security boundaries and request validation through the real Fastify app.
// Engines are mocked here: what matters is which requests reach them and with
// what input. Real rendering is covered by render-satori / render-chromium.

type EngineOpts = { html: string; timeoutMs?: number };
const engines = vi.hoisted(() => ({
  satori: vi.fn<(opts: EngineOpts) => Promise<Buffer>>(async () => Buffer.from('FAKE-SATORI-PNG')),
  puppeteerPng: vi.fn<(opts: EngineOpts) => Promise<Buffer>>(async () => Buffer.from('FAKE-PUPPETEER-PNG')),
  puppeteerPdf: vi.fn(async (opts: EngineOpts) => {
    if (opts.html.includes('boom')) throw new Error('chromium crashed');
    return Buffer.from('%PDF-FAKE');
  })
}));

vi.mock('../../src/engines/satori.js', () => ({
  warmupSatori: async () => undefined,
  renderSatoriPng: engines.satori
}));
vi.mock('../../src/engines/puppeteer.js', () => ({
  shutdownPuppeteer: async () => undefined,
  warmupPuppeteer: async () => undefined,
  puppeteerStats: () => ({ pagesServed: 0, inFlight: 0, pending: 0 }),
  renderPuppeteerPng: engines.puppeteerPng,
  renderPuppeteerPdf: engines.puppeteerPdf
}));

import { buildApp } from '../../src/server.js';
import { config } from '../../src/config.js';

const KEY = 'testkey-1';
const json = { 'x-api-key': KEY, 'content-type': 'application/json' };

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await fs.rm(process.env.TEMPLATES_DIR!, { recursive: true, force: true });
  await fs.rm(process.env.FILES_DIR!, { recursive: true, force: true });
});

const engineCalls = () =>
  engines.satori.mock.calls.length + engines.puppeteerPng.mock.calls.length + engines.puppeteerPdf.mock.calls.length;

async function createTemplate(body: Record<string, unknown>): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/templates', headers: json, payload: body });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

describe('authentication', () => {
  const PROTECTED: Array<[string, string]> = [
    ['GET', '/templates'],
    ['POST', '/templates'],
    ['GET', '/templates/abc'],
    ['PUT', '/templates/abc'],
    ['DELETE', '/templates/abc'],
    ['POST', '/render/png'],
    ['POST', '/render/pdf'],
    ['POST', '/render/bundle'],
    ['POST', '/render/abc/png'],
    ['POST', '/render/abc/pdf'],
    ['POST', '/render/abc/bundle']
  ];

  it.each(PROTECTED)('%s %s answers 401 without a key, before validation or rendering', async (method, url) => {
    const before = engineCalls();
    const res = await app.inject({
      method: method as 'GET',
      url,
      headers: { 'content-type': 'application/json' },
      payload: method === 'GET' || method === 'DELETE' ? undefined : { html: '<div/>' }
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized', message: 'missing_api_key' });
    expect(engineCalls()).toBe(before);
  });

  it.each([
    ['a prefix of a valid key', { 'x-api-key': 'testkey-' }],
    ['a valid key with a suffix', { 'x-api-key': 'testkey-1x' }],
    ['a different case', { 'x-api-key': 'TESTKEY-1' }],
    ['an empty bearer token', { authorization: 'Bearer ' }]
  ])('rejects %s', async (_label, headers) => {
    const res = await app.inject({ method: 'GET', url: '/templates', headers });
    expect(res.statusCode).toBe(401);
  });

  it('does not take the key from Basic auth or the query string', async () => {
    const basic = Buffer.from(`user:${KEY}`).toString('base64');
    for (const req of [
      { url: '/templates', headers: { authorization: `Basic ${basic}` } },
      { url: `/templates?api_key=${KEY}`, headers: {} },
      { url: `/templates?x-api-key=${KEY}`, headers: {} }
    ]) {
      const res = await app.inject({ method: 'GET', ...req });
      expect(res.statusCode, req.url).toBe(401);
    }
  });

  it('accepts every configured key and a lower-case bearer scheme', async () => {
    for (const headers of [{ 'x-api-key': 'testkey-2' }, { authorization: `bearer ${KEY}` }]) {
      const res = await app.inject({ method: 'GET', url: '/templates', headers });
      expect(res.statusCode).toBe(200);
    }
  });

  it('keeps the public endpoints public', async () => {
    for (const url of ['/health', '/metrics', '/docs/openapi.json', '/editor/']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
    }
    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.body).toContain('opentemplate_puppeteer_in_flight 0');
    const spec = (await app.inject({ method: 'GET', url: '/docs/openapi.json' })).json();
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/render/png', '/templates/{id}']));
  });

  it('does not treat a public path in the query string as public', async () => {
    for (const url of ['/templates?/health', '/templates?next=/files/x.png', '/healthz']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(401);
    }
  });

  // inject() normalises URLs; a real socket keeps the raw request target, so
  // dot segments behind a public prefix are tested over HTTP.
  it('does not reach a protected route through dot segments after a public prefix', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const get = (rawPath: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
      });
    for (const raw of [
      '/editor/../templates',
      '/files/../templates',
      '/docs/../templates',
      '/editor/%2e%2e/templates',
      '/files/..%2ftemplates'
    ]) {
      const res = await get(raw);
      expect(res.status, raw).not.toBe(200);
      expect(res.body, raw).not.toContain('"items"');
    }
  });
});

describe('auth configuration', () => {
  async function buildWith(env: Record<string, string>) {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      vi.resetModules();
      const mod = await import('../../src/server.js');
      return await mod.buildApp();
    } finally {
      process.env = saved;
      vi.resetModules();
    }
  }

  it('refuses to build the app when auth is required but no key is configured', async () => {
    await expect(buildWith({ AUTH_REQUIRED: 'true', API_KEYS: '' })).rejects.toThrow(/API_KEYS is empty/);
    await expect(buildWith({ AUTH_REQUIRED: 'true', API_KEYS: ' , ' })).rejects.toThrow(/API_KEYS is empty/);
  });

  it('opens every route only when AUTH_REQUIRED=false', async () => {
    const open = await buildWith({ AUTH_REQUIRED: 'false', API_KEYS: '' });
    try {
      const res = await open.inject({ method: 'GET', url: '/templates' });
      expect(res.statusCode).toBe(200);
    } finally {
      await open.close();
    }
  });
});

describe('request validation and error responses', () => {
  const invalidRender: Array<[string, Record<string, unknown>]> = [
    ['width 0', { html: '<div/>', width: 0 }],
    ['width above MAX_DIMENSION', { html: '<div/>', width: config.maxDimension + 1, height: 10 }],
    ['non-numeric height', { html: '<div/>', height: 'tall' }],
    ['html over 200 000 chars', { html: 'x'.repeat(200_001) }],
    ['css over 200 000 chars', { html: '<div/>', css: 'x'.repeat(200_001) }],
    ['data that is not an object', { html: '<div/>', data: 'name=x' }],
    ['timeoutMs below 1000', { html: '<div/>', timeoutMs: 999 }],
    ['timeoutMs above RENDER_TIMEOUT_MAX_MS', { html: '<div/>', timeoutMs: config.renderTimeoutMaxMs + 1 }]
  ];

  it.each(invalidRender)('POST /render/png rejects %s with 400 and no render', async (_label, payload) => {
    const before = engineCalls();
    const res = await app.inject({ method: 'POST', url: '/render/png', headers: json, payload });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.requestId).toMatch(/^req_/);
    expect(body.error).toBe('FST_ERR_VALIDATION');
    expect(body).not.toHaveProperty('stack');
    expect(engineCalls()).toBe(before);
  });

  it.each(['gif', 'png+gif', 'png;pdf'])('rejects ?output=%s', async (output) => {
    const res = await app.inject({
      method: 'POST',
      url: `/render/png?output=${encodeURIComponent(output)}`,
      headers: json,
      payload: { html: '<div/>' }
    });
    expect(res.statusCode).toBe(400);
  });

  it.each(['file', 'true', 'url+disk'])('rejects ?store=%s', async (store) => {
    const res = await app.inject({
      method: 'POST',
      url: `/render/png?store=${encodeURIComponent(store)}`,
      headers: json,
      payload: { html: '<div/>' }
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a non-JSON body without rendering', async () => {
    const before = engineCalls();
    const res = await app.inject({
      method: 'POST',
      url: '/render/png',
      headers: { 'x-api-key': KEY, 'content-type': 'text/plain' },
      payload: '<div/>'
    });
    expect(res.statusCode).toBe(400);
    expect(engineCalls()).toBe(before);
  });

  it('rejects a body larger than BODY_LIMIT_BYTES with 413', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/render/png',
      headers: json,
      payload: JSON.stringify({ html: '<div/>', data: { big: 'x'.repeat(config.bodyLimitBytes) } })
    });
    expect(res.statusCode).toBe(413);
  });

  it('answers 500 render_failed with the engine message when rendering throws', async () => {
    const res = await app.inject({ method: 'POST', url: '/render/pdf', headers: json, payload: { html: 'boom' } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'render_failed', message: 'chromium crashed' });
  });

  it('uses the default size when width and height are omitted', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/render/png?store=data',
      headers: json,
      payload: { html: '<div/>', engine: 'satori' }
    });
    expect(res.json()).toMatchObject({ width: config.defaultWidth, height: config.defaultHeight });
  });

  it('passes the requested timeoutMs through to the engine', async () => {
    engines.satori.mockClear();
    await app.inject({
      method: 'POST',
      url: '/render/png',
      headers: json,
      payload: { html: '<div/>', engine: 'satori', timeoutMs: 5000 }
    });
    expect(engines.satori.mock.calls[0]![0].timeoutMs).toBe(5000);
  });

  it('validates template fields', async () => {
    for (const payload of [
      { name: '', html: '<div/>' },
      { name: 'x'.repeat(config.maxNameLen + 1), html: '<div/>' },
      { name: 'ok', html: '<div/>', engine: 'wkhtmltopdf' },
      { name: 'ok', html: '<div/>', width: config.maxDimension + 1 },
      { name: 'ok', html: '<div/>', sampleData: [1, 2] }
    ]) {
      const res = await app.inject({ method: 'POST', url: '/templates', headers: json, payload });
      expect(res.statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
    }
  });

  it.each(['0', '501', 'ten'])('rejects GET /templates?limit=%s', async (limit) => {
    const res = await app.inject({ method: 'GET', url: `/templates?limit=${limit}`, headers: { 'x-api-key': KEY } });
    expect(res.statusCode).toBe(400);
  });

  it('answers 404 for unknown or malformed template ids on every verb', async () => {
    for (const id of ['doesnotexist', '..%2F..%2Fetc%2Fpasswd', 'a.b']) {
      for (const [method, payload] of [
        ['GET', undefined],
        ['PUT', { name: 'x' }],
        ['DELETE', undefined]
      ] as const) {
        const headers = payload ? json : { 'x-api-key': KEY };
        const res = await app.inject({ method, url: `/templates/${id}`, headers, payload });
        expect(res.statusCode, `${method} ${id}`).toBe(404);
      }
      const render = await app.inject({ method: 'POST', url: `/render/${id}/png`, headers: json, payload: {} });
      expect(render.statusCode, `render ${id}`).toBe(404);
    }
  });

  it('cannot overwrite id or createdAt through PUT', async () => {
    const id = await createTemplate({ name: 'immutable', html: '<div/>' });
    const before = (await app.inject({ method: 'GET', url: `/templates/${id}`, headers: json })).json();
    const res = await app.inject({
      method: 'PUT',
      url: `/templates/${id}`,
      headers: json,
      payload: { id: 'hijacked', createdAt: '2000-01-01T00:00:00.000Z', name: 'renamed' }
    });
    // Unknown keys are dropped by the schema; the store also pins both fields.
    expect([200, 400]).toContain(res.statusCode);
    const after = (await app.inject({ method: 'GET', url: `/templates/${id}`, headers: json })).json();
    expect(after.id).toBe(id);
    expect(after.createdAt).toBe(before.createdAt);
    expect((await app.inject({ method: 'GET', url: '/templates/hijacked', headers: json })).statusCode).toBe(404);
  });
});

describe('stored template rendering', () => {
  it('renders with sampleData by default and with the request data when given', async () => {
    const id = await createTemplate({
      name: 'greeting',
      html: '<div data-otid="cta">Hello {{name}}</div>',
      engine: 'satori',
      width: 300,
      height: 100,
      sampleData: { name: 'Sample', _links: { cta: 'https://example.com/sample' } }
    });

    engines.satori.mockClear();
    await app.inject({ method: 'POST', url: `/render/${id}/png`, headers: json, payload: {} });
    const sampleHtml = engines.satori.mock.calls[0]![0].html;
    expect(sampleHtml).toContain('Hello Sample');
    expect(sampleHtml).toContain('href="https://example.com/sample"');
    expect(sampleHtml).not.toContain('_links');

    engines.satori.mockClear();
    await app.inject({
      method: 'POST',
      url: `/render/${id}/png`,
      headers: json,
      payload: { data: { name: '<b>Request</b>' } }
    });
    const requestHtml = engines.satori.mock.calls[0]![0].html;
    // {{name}} is HTML-escaped; the sample link is gone with the sample data.
    expect(requestHtml).toContain('Hello &lt;b&gt;Request');
    expect(requestHtml).not.toContain('<b>');
    expect(requestHtml).not.toContain('example.com/sample');
  });

  it('applies the pixel-area cap to a stored template', async () => {
    const id = await createTemplate({ name: 'huge', html: '<div/>', width: 4000, height: 4000 });
    const before = engineCalls();
    const res = await app.inject({ method: 'POST', url: `/render/${id}/png`, headers: json, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_dimensions');
    expect(engineCalls()).toBe(before);
  });

  it('never wraps elements in javascript: links', async () => {
    engines.satori.mockClear();
    await app.inject({
      method: 'POST',
      url: '/render/png',
      headers: json,
      payload: {
        html: '<div data-otid="cta">click</div>',
        engine: 'satori',
        data: { _links: { cta: 'javascript:alert(1)' } }
      }
    });
    expect(engines.satori.mock.calls[0]![0].html).not.toMatch(/javascript:/i);
  });
});

describe('stored files', () => {
  it('serves a file until FILES_TTL_SECONDS, then answers 410', async () => {
    const stored = await app.inject({
      method: 'POST',
      url: '/render/pdf?store=url',
      headers: json,
      payload: { html: '<div/>' }
    });
    const { url, id } = stored.json();
    expect(url).toBe(`/files/${id}.pdf`);
    const fresh = await app.inject({ method: 'GET', url });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.headers['content-type']).toBe('application/pdf');

    const old = new Date(Date.now() - (config.filesTtlSeconds + 60) * 1000);
    await fs.utimes(path.join(config.filesDir, `${id}.pdf`), old, old);
    const expired = await app.inject({ method: 'GET', url });
    expect(expired.statusCode).toBe(410);
  });

  it('does not serve files of other types from the files directory', async () => {
    await fs.writeFile(path.join(config.filesDir, 'secret.json'), '{"k":1}');
    const res = await app.inject({ method: 'GET', url: '/files/secret.json' });
    expect(res.statusCode).toBe(400);
  });
});
