import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// src/config.ts parses process.env once, at import time, and calls
// process.exit(1) on invalid input. Each case below sets the environment,
// re-imports a fresh copy of the module and inspects the result, so a
// dependency bump that changes parsing (zod coercion, dotenv precedence…)
// shows up here instead of in production.

// The real .env of a developer checkout must not leak into these cases.
vi.mock('dotenv/config', () => ({}));

const ENV_KEYS = [
  'PORT',
  'HOST',
  'LOG_LEVEL',
  'NODE_ENV',
  'TEMPLATES_DIR',
  'FILES_DIR',
  'FILES_TTL_SECONDS',
  'FILES_PUBLIC_BASE_URL',
  'DEFAULT_WIDTH',
  'DEFAULT_HEIGHT',
  'MAX_DIMENSION',
  'MAX_PIXEL_AREA',
  'MAX_NAME_LEN',
  'RL_GLOBAL_MAX',
  'RL_RENDER_MAX',
  'BODY_LIMIT_BYTES',
  'RENDER_TIMEOUT_MS',
  'RENDER_TIMEOUT_MAX_MS',
  'PUPPETEER_CONCURRENCY',
  'PUPPETEER_SANDBOX',
  'PUPPETEER_ALLOWED_HOSTS',
  'PUPPETEER_ALLOW_JS',
  'PUPPETEER_ALLOW_PUBLIC',
  'PUPPETEER_RECYCLE_PAGES',
  'INLINE_REMOTE_ASSETS',
  'FONT_URL',
  'API_KEYS',
  'AUTH_REQUIRED',
  'CORS_ORIGINS'
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

async function loadConfig(env: Partial<Record<EnvKey, string>> = {}) {
  Object.assign(process.env, env);
  vi.resetModules();
  const mod = await import('../../src/config.js');
  return mod.config;
}

/** Import config expecting it to reject the environment and exit(1). */
async function expectRejected(env: Partial<Record<EnvKey, string>>) {
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await expect(loadConfig(env)).rejects.toThrow('process.exit(1)');
  expect(exit).toHaveBeenCalledWith(1);
  expect(stderr).toHaveBeenCalled();
}

describe('config defaults (empty environment)', () => {
  it('keeps every security-relevant flag in its safe position', async () => {
    const config = await loadConfig();
    expect(config.puppeteer.allowJs).toBe(false);
    expect(config.puppeteer.allowPublic).toBe(false);
    expect(config.puppeteer.allowedHosts).toEqual([]);
    expect(config.puppeteer.sandbox).toBe(true);
    expect(config.auth.required).toBe(true);
    expect(config.auth.keys).toEqual([]);
    expect(config.corsOrigins).toEqual([]);
  });

  it('uses the documented defaults for every other setting', async () => {
    const config = await loadConfig();
    expect(config).toMatchObject({
      port: 3000,
      host: '0.0.0.0',
      logLevel: 'info',
      isProduction: false,
      templatesDir: './templates',
      filesDir: './files',
      filesTtlSeconds: 86_400,
      filesPublicBaseUrl: undefined,
      defaultWidth: 1200,
      defaultHeight: 630,
      maxDimension: 4000,
      maxPixelArea: 4_000_000,
      maxNameLen: 200,
      rateLimit: {
        global: { max: 120, timeWindow: '1 minute' },
        render: { max: 60, timeWindow: '1 minute' }
      },
      bodyLimitBytes: 1_048_576,
      renderTimeoutMs: 30_000,
      renderTimeoutMaxMs: 120_000,
      inlineRemoteAssets: true,
      fontUrl: 'https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-400-normal.ttf'
    });
    expect(config.puppeteer.concurrency).toBe(4);
    expect(config.puppeteer.recyclePages).toBe(200);
  });
});

describe('boolean env vars', () => {
  // [env var, path into config, default]
  const BOOLS: Array<[EnvKey, (c: Awaited<ReturnType<typeof loadConfig>>) => boolean, boolean]> = [
    ['PUPPETEER_ALLOW_JS', (c) => c.puppeteer.allowJs, false],
    ['PUPPETEER_ALLOW_PUBLIC', (c) => c.puppeteer.allowPublic, false],
    ['PUPPETEER_SANDBOX', (c) => c.puppeteer.sandbox, true],
    ['INLINE_REMOTE_ASSETS', (c) => c.inlineRemoteAssets, true],
    ['AUTH_REQUIRED', (c) => c.auth.required, true]
  ];

  for (const [key, pick, def] of BOOLS) {
    describe(key, () => {
      it(`defaults to ${def} when unset`, async () => {
        expect(pick(await loadConfig())).toBe(def);
      });

      it('parses "true" as true', async () => {
        expect(pick(await loadConfig({ [key]: 'true' }))).toBe(true);
      });

      // z.coerce.boolean() would turn the non-empty string "false" into true.
      it('parses "false" as false', async () => {
        expect(pick(await loadConfig({ [key]: 'false' }))).toBe(false);
      });

      for (const garbage of ['TRUE', '1', 'yes', 'on', '0', '']) {
        it(`refuses to start on ${JSON.stringify(garbage)} rather than guessing`, async () => {
          await expectRejected({ [key]: garbage });
        });
      }
    });
  }
});

describe('numeric env vars', () => {
  it('coerces numeric strings', async () => {
    const config = await loadConfig({
      PORT: '8080',
      MAX_DIMENSION: '2000',
      MAX_PIXEL_AREA: '1000000',
      RENDER_TIMEOUT_MS: '5000',
      RENDER_TIMEOUT_MAX_MS: '10000',
      PUPPETEER_CONCURRENCY: '2',
      FILES_TTL_SECONDS: '60'
    });
    expect(config.port).toBe(8080);
    expect(config.maxDimension).toBe(2000);
    expect(config.maxPixelArea).toBe(1_000_000);
    expect(config.renderTimeoutMs).toBe(5000);
    expect(config.renderTimeoutMaxMs).toBe(10_000);
    expect(config.puppeteer.concurrency).toBe(2);
    expect(config.filesTtlSeconds).toBe(60);
  });

  const INVALID: Array<[EnvKey, string]> = [
    ['PORT', '0'],
    ['PORT', '70000'],
    ['PORT', 'abc'],
    ['PORT', '80.5'],
    ['MAX_DIMENSION', '16001'],
    ['DEFAULT_WIDTH', '0'],
    ['FILES_TTL_SECONDS', '59'],
    ['BODY_LIMIT_BYTES', '1023'],
    ['RENDER_TIMEOUT_MS', '499'],
    ['RENDER_TIMEOUT_MAX_MS', '999'],
    ['PUPPETEER_CONCURRENCY', '0']
  ];
  for (const [key, value] of INVALID) {
    it(`rejects ${key}=${value}`, async () => {
      await expectRejected({ [key]: value });
    });
  }
});

describe('other env vars', () => {
  it('rejects an unknown LOG_LEVEL', async () => {
    await expectRejected({ LOG_LEVEL: 'verbose' });
  });

  it('rejects a FONT_URL that is not a URL', async () => {
    await expectRejected({ FONT_URL: 'not a url' });
  });

  it('treats only NODE_ENV=production as production', async () => {
    expect((await loadConfig({ NODE_ENV: 'production' })).isProduction).toBe(true);
    expect((await loadConfig({ NODE_ENV: 'prod' })).isProduction).toBe(false);
  });

  it('splits comma lists, trimming blanks and empty entries', async () => {
    const config = await loadConfig({
      API_KEYS: ' key-a , key-b,,',
      PUPPETEER_ALLOWED_HOSTS: 'cdn.example.com, images.example.com ',
      CORS_ORIGINS: 'https://a.example.com,https://b.example.com'
    });
    expect(config.auth.keys).toEqual(['key-a', 'key-b']);
    expect(config.puppeteer.allowedHosts).toEqual(['cdn.example.com', 'images.example.com']);
    expect(config.corsOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
  });

  it('yields no API key at all for a blank API_KEYS', async () => {
    expect((await loadConfig({ API_KEYS: ' , ' })).auth.keys).toEqual([]);
  });
});
