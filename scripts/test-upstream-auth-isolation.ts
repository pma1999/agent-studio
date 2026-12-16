/**
 * Offline regression suite proving upstream third-party provider HTTP errors
 * (especially 401 invalid API key and 502/503/504 upstream outages) can NEVER:
 *   1. Emit HTTP 401 from Express routes and trigger client.ts `onUnauthorized`
 *      (which would log the user out of AgentsLab in a post-login loop).
 *   2. Emit HTTP 502/503/504 from Express routes and trigger client.ts's
 *      `fetchWithGatewayRetry` 15-second replay loop.
 *   3. Break genuine AgentsLab session 401 handling when the JWT is missing or
 *      invalid.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

// Configure isolated temp DB + secrets BEFORE importing server modules.
const testDbPath = path.join(os.tmpdir(), `upstream-auth-isolation-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = testDbPath;
const JWT_SECRET = `upstream-auth-isolation-jwt-${process.pid}`;
process.env.JWT_SECRET = JWT_SECRET;
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789ab';

// Minimal sessionStorage shim so src/api/client.ts runs headlessly under tsx.
const storageMap = new Map<string, string>();
(globalThis as unknown as { sessionStorage: Storage }).sessionStorage = {
  get length() { return storageMap.size; },
  clear() { storageMap.clear(); },
  getItem(key: string) { return storageMap.get(key) ?? null; },
  key(index: number) { return [...storageMap.keys()][index] ?? null; },
  removeItem(key: string) { storageMap.delete(key); },
  setItem(key: string, value: string) { storageMap.set(key, String(value)); },
};

const { default: db, migrate } = await import('../server/db.js');
const { encrypt } = await import('../server/crypto.js');
const { authMiddleware } = await import('../server/middleware/auth.js');
const creditsRouter = (await import('../server/routes/credits.js')).default;
const modelsRouter = (await import('../server/routes/models.js')).default;
const {
  creditsApi,
  modelsApi,
  deepseekApi,
  abliterationApi,
  arnictApi,
  opencodeGoApi,
  setAuthToken,
  clearAuthToken,
  setOnUnauthorized,
} = await import('../src/api/client.ts');

await migrate();

const userId = 'upstream-auth-user-1';
db.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, 'iso@test.local', 'hash')").run(userId);
const keyRows: Array<[string, string]> = [
  ['openrouter_api_key', 'sk-or-v1-test-key'],
  ['deepseek_api_key', 'sk-deepseek-test-key'],
  ['abliteration_api_key', 'ak-abliteration-test-key'],
  ['arnict_api_key', 'arn_live-test-key'],
  ['opencode_go_api_key', 'ocg-test-key'],
];
for (const [k, v] of keyRows) {
  db.prepare('INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?)').run(userId, k, encrypt(v));
}

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/credits', authMiddleware, creditsRouter);
app.use('/api/models', authMiddleware, modelsRouter);

const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const { port } = server.address() as { port: number };
const base = `http://127.0.0.1:${port}`;
const validToken = jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: '1h' });

// Intercept global fetch: forward loopback / relative /api calls to our real
// Express server (counting hits), and stub third-party provider hosts only.
const realFetch = globalThis.fetch.bind(globalThis);
let expressHits = 0;
let upstreamResponder: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
  new Response(JSON.stringify({ error: 'unexpected upstream fetch' }), { status: 500 });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('/api/')) {
    expressHits++;
    return realFetch(`${base}${url}`, init);
  }
  if (url.startsWith(base)) {
    expressHits++;
    return realFetch(input, init);
  }
  return upstreamResponder(url, init);
}) as typeof globalThis.fetch;

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`ok ${passed + failed} - ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${passed + failed} - ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

try {
  // 1. Genuine AgentsLab session auth failures MUST still return 401 and log out.
  await test('anonymous requests to protected provider routes return 401', async () => {
    const paths = [
      '/api/credits',
      '/api/models/openrouter/endpoints?model=openai/gpt-4o',
      '/api/models/deepseek/validate',
      '/api/models/abliteration/validate',
      '/api/models/arnict/validate',
      '/api/models/opencodego/validate',
    ];
    for (const p of paths) {
      const res = await realFetch(`${base}${p}`);
      assert.equal(res.status, 401, `${p} should return 401 without JWT`);
    }
  });

  await test('invalid JWT triggers client.ts onUnauthorized callback', async () => {
    let unauthorizedCalls = 0;
    setOnUnauthorized(() => { unauthorizedCalls++; });
    setAuthToken('not-a-valid-jwt');
    await assert.rejects(() => creditsApi.get(), /Invalid or expired token/i);
    assert.equal(unauthorizedCalls, 1, 'real session 401 must invoke onUnauthorized');
    clearAuthToken();
    setOnUnauthorized(null);
  });

  // 2. Upstream 401 from every provider route MUST NOT return HTTP 401 or trigger logout.
  await test('GET /api/credits maps upstream OpenRouter 401 to 422 and never logs user out', async () => {
    upstreamResponder = () =>
      new Response(JSON.stringify({ error: { message: 'Missing Authentication header', code: 401 } }), { status: 401 });

    const rawRes = await realFetch(`${base}/api/credits`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(rawRes.status, 422);
    const body = (await rawRes.json()) as { error?: string };
    assert.match(body.error ?? '', /Invalid OpenRouter API key/i);

    let unauthorizedCalls = 0;
    setOnUnauthorized(() => { unauthorizedCalls++; });
    setAuthToken(validToken);
    await assert.rejects(() => creditsApi.get(), /Invalid OpenRouter API key/i);
    assert.equal(unauthorizedCalls, 0, 'upstream OpenRouter 401 must NOT trigger onUnauthorized');
    setOnUnauthorized(null);
  });

  await test('GET /api/models/openrouter/endpoints maps upstream 401 to 422 without logout', async () => {
    upstreamResponder = () =>
      new Response(JSON.stringify({ error: { message: 'Invalid key' } }), { status: 401 });

    const rawRes = await realFetch(`${base}/api/models/openrouter/endpoints?model=openai/gpt-4o`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(rawRes.status, 422);

    let unauthorizedCalls = 0;
    setOnUnauthorized(() => { unauthorizedCalls++; });
    setAuthToken(validToken);
    await assert.rejects(() => modelsApi.openrouterEndpoints('openai/gpt-4o'), /Invalid OpenRouter API key/i);
    assert.equal(unauthorizedCalls, 0);
    setOnUnauthorized(null);
  });

  await test('GET /api/models/deepseek/validate maps upstream 401 to 422 and preserves 403 without logout', async () => {
    upstreamResponder = () => new Response('Authentication Fails', { status: 401 });
    const res401 = await realFetch(`${base}/api/models/deepseek/validate`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(res401.status, 422, 'DeepSeek upstream 401 -> 422');
    const body401 = (await res401.json()) as { ok?: boolean; error?: string };
    assert.equal(body401.ok, false);
    assert.equal(body401.error, 'Invalid DeepSeek API key');

    let unauthorizedCalls = 0;
    setOnUnauthorized(() => { unauthorizedCalls++; });
    setAuthToken(validToken);
    await assert.rejects(() => deepseekApi.validate(), /Invalid DeepSeek API key/);
    assert.equal(unauthorizedCalls, 0);

    upstreamResponder = () => new Response('Forbidden by policy', { status: 403 });
    const res403 = await realFetch(`${base}/api/models/deepseek/validate`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(res403.status, 403, 'DeepSeek upstream 403 should be preserved');
    const body403 = (await res403.json()) as { ok?: boolean; error?: string };
    assert.equal(body403.ok, false);
    assert.equal(body403.error, 'Forbidden by policy');
    await assert.rejects(() => deepseekApi.validate(), /Forbidden by policy/);
    assert.equal(unauthorizedCalls, 0);
    setOnUnauthorized(null);
  });

  await test('GET /api/models/abliteration/validate maps upstream 401 (with or without code) to 422 without logout', async () => {
    for (const payload of [
      { error: { code: 'invalid_api_key', message: 'bad key' } },
      { error: { message: 'unauthorized without code' } },
    ]) {
      upstreamResponder = () => new Response(JSON.stringify(payload), { status: 401 });

      const rawRes = await realFetch(`${base}/api/models/abliteration/validate`, {
        headers: { Authorization: `Bearer ${validToken}` },
      });
      assert.equal(rawRes.status, 422);
      const body = (await rawRes.json()) as { ok?: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid Abliteration API key');
    }

    let unauthorizedCalls = 0;
    setOnUnauthorized(() => { unauthorizedCalls++; });
    setAuthToken(validToken);
    await assert.rejects(() => abliterationApi.validate(), /Invalid Abliteration API key/);
    assert.equal(unauthorizedCalls, 0);
    setOnUnauthorized(null);
  });

  await test('GET /api/models/arnict/validate maps upstream 401 to 422 without logout', async () => {
    upstreamResponder = () =>
      new Response(JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key' } }), { status: 401 });

    const rawRes = await realFetch(`${base}/api/models/arnict/validate`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(rawRes.status, 422);
    const body = (await rawRes.json()) as { ok?: boolean; error?: string };
    assert.equal(body.ok, false);
    assert.equal(body.error, 'Invalid Arnict API key');

    let unauthorizedCalls = 0;
    setOnUnauthorized(() => { unauthorizedCalls++; });
    setAuthToken(validToken);
    await assert.rejects(() => arnictApi.validate(), /Invalid Arnict API key/);
    assert.equal(unauthorizedCalls, 0);
    setOnUnauthorized(null);
  });

  await test('GET /api/models/opencodego/validate maps upstream 401 / AuthError to 422 without logout', async () => {
    upstreamResponder = () =>
      new Response(JSON.stringify({ error: { type: 'AuthError', message: 'Invalid API key' } }), { status: 401 });

    const rawRes = await realFetch(`${base}/api/models/opencodego/validate`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(rawRes.status, 422);
    const body = (await rawRes.json()) as { ok?: boolean; error?: string };
    assert.equal(body.ok, false);
    assert.match(body.error ?? '', /Invalid OpenCode Go API key/);

    let unauthorizedCalls = 0;
    setOnUnauthorized(() => { unauthorizedCalls++; });
    setAuthToken(validToken);
    await assert.rejects(() => opencodeGoApi.validate(), /Invalid OpenCode Go API key/);
    assert.equal(unauthorizedCalls, 0);
    setOnUnauthorized(null);
  });

  // 3. Upstream 502/503/504 MUST map to 500 so fetchWithGatewayRetry does NOT replay 4 times.
  await test('upstream 502/503/504 on /api/credits maps to 500 and client makes exactly 1 request', async () => {
    for (const status of [502, 503, 504]) {
      upstreamResponder = () => new Response('upstream bad gateway', { status });
      const rawRes = await realFetch(`${base}/api/credits`, {
        headers: { Authorization: `Bearer ${validToken}` },
      });
      assert.equal(rawRes.status, 500, `upstream ${status} should map to 500`);
    }

    upstreamResponder = () => new Response('upstream 502', { status: 502 });
    expressHits = 0;
    setAuthToken(validToken);
    await assert.rejects(() => creditsApi.get(), /OpenRouter API error/);
    assert.equal(expressHits, 1, 'client must not trigger gateway-retry loop on upstream 502');
  });

  await test('upstream 502 on model endpoint/validate routes maps to 500 (never 502)', async () => {
    upstreamResponder = () => new Response('upstream down', { status: 502 });
    const paths = [
      '/api/models/openrouter/endpoints?model=openai/gpt-4o-mini',
      '/api/models/deepseek/validate',
      '/api/models/abliteration/validate',
      '/api/models/arnict/validate',
      '/api/models/opencodego/validate',
    ];
    for (const p of paths) {
      const res = await realFetch(`${base}${p}`, {
        headers: { Authorization: `Bearer ${validToken}` },
      });
      assert.equal(res.status, 500, `${p} upstream 502 should map to 500`);
    }
  });

  // 4. Non-401 upstream statuses and happy paths remain preserved.
  await test('happy paths and non-401 provider statuses remain intact', async () => {
    upstreamResponder = () =>
      new Response(JSON.stringify({ data: { limit_remaining: 12.5, is_free_tier: false } }), { status: 200 });
    setAuthToken(validToken);
    const credits = await creditsApi.get();
    assert.equal(credits.data.limit_remaining, 12.5);

    upstreamResponder = () =>
      new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '5.00' }] }), { status: 200 });
    const ds = await deepseekApi.validate();
    assert.equal(ds.ok, true);
    assert.equal(ds.balance, '5.00');

    upstreamResponder = () =>
      new Response(JSON.stringify({ error: { code: 'billing_error', message: 'no credits' } }), { status: 402 });
    const abRes = await realFetch(`${base}/api/models/abliteration/validate`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(abRes.status, 402);

    upstreamResponder = () =>
      new Response(JSON.stringify({ error: { code: 'key_expired', message: 'expired' } }), { status: 403 });
    const arRes = await realFetch(`${base}/api/models/arnict/validate`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(arRes.status, 403);

    upstreamResponder = () =>
      new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
    const goRes = await realFetch(`${base}/api/models/opencodego/validate`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(goRes.status, 429);
  });

  // 5. Source guardrail: credits.ts and models.ts never forward raw upstream response.status.
  await test('credits.ts and models.ts never forward raw res.status(response.status)', () => {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    for (const rel of ['server/routes/credits.ts', 'server/routes/models.ts']) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.doesNotMatch(src, /res\.status\(\s*response\.status\s*\)/, `${rel} must map upstream status via mapUpstreamErrorStatus`);
    }
  });
} finally {
  globalThis.fetch = realFetch;
  setOnUnauthorized(null);
  clearAuthToken();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(`${testDbPath}${suffix}`); } catch { /* ignore */ }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
