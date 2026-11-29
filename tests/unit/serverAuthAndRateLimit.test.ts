// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import {
  __resetServerStateForTest,
  __setGoogleCertsFetcherForTest,
  app,
  verifyFirebaseIdToken,
} from '../../server';
import { invokeExpressApp } from '../helpers/inProcessExpress';

function generateSelfSignedCertAndKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey, privateKey };
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: string,
  alg: 'RS256' | 'none' | 'HS256' = 'RS256'
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${h}.${p}`;
  if (alg === 'none') {
    return `${signingInput}.`;
  }
  if (alg === 'HS256') {
    const sig = crypto.createHmac('sha256', 'hs-secret').update(signingInput).digest('base64url');
    return `${signingInput}.${sig}`;
  }
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

async function requestJson(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
) {
  return invokeExpressApp(app, { method, path, headers, body });
}

describe('Priority 1 & 5: Firebase RS256 Auth, Admin Endpoints & Rate Limiting', () => {
  const PROJECT_ID = 'clinideck-test-proj';
  const keyA = generateSelfSignedCertAndKey();
  const keyB = generateSelfSignedCertAndKey();
  const keyRogue = generateSelfSignedCertAndKey();

  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    __resetServerStateForTest();
    process.env = {
      ...originalEnv,
      VITE_FIREBASE_PROJECT_ID: PROJECT_ID,
      ADMIN_EMAILS: 'admin@clinideck.test',
      VITE_ADMIN_EMAILS: '',
      ADMIN_API_SECRET: '',
      AI_RATE_LIMIT_PER_MIN: '60',
      ADMIN_RATE_LIMIT_PER_MIN: '30',
    };
    __setGoogleCertsFetcherForTest(async () => ({
      certs: {
        'kid-a': keyA.publicKey,
      },
      maxAgeSec: 3600,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    __setGoogleCertsFetcherForTest(null);
    app.set('trust proxy', false);
  });

  function validPayload(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return {
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub: 'user_123',
      email: 'student@clinideck.test',
      email_verified: true,
      iat: now - 30,
      auth_time: now - 30,
      exp: now + 3600,
      ...overrides,
    };
  }

  describe('JWT & Firebase ID Token validation', () => {
    it('rejects missing Bearer token on both admin endpoints (401)', async () => {
      const r1 = await requestJson('GET', '/api/admin/models');
      const r2 = await requestJson('POST', '/api/admin/reset-models');
      expect(r1.status).toBe(401);
      expect(r2.status).toBe(401);
    });

    it('rejects malformed tokens (not 3 segments, invalid base64/JSON)', async () => {
      for (const badToken of ['abc', 'a.b', 'a.b.c.d', '!!!.???.###', 'Bearer']) {
        const res = await requestJson('GET', '/api/admin/models', {
          Authorization: `Bearer ${badToken}`,
        });
        expect(res.status).toBe(401);
      }
    });

    it('rejects alg=none, alg=HS256, and missing kid', async () => {
      const noneTok = signJwt({ alg: 'none', kid: 'kid-a' }, validPayload(), keyA.privateKey, 'none');
      const hsTok = signJwt({ alg: 'HS256', kid: 'kid-a' }, validPayload(), keyA.privateKey, 'HS256');
      const noKidTok = signJwt({ alg: 'RS256' }, validPayload(), keyA.privateKey, 'RS256');

      for (const tok of [noneTok, hsTok, noKidTok]) {
        const res = await requestJson('GET', '/api/admin/models', {
          Authorization: `Bearer ${tok}`,
        });
        expect(res.status).toBe(401);
      }
    });

    it('rejects forged signature signed by untrusted private key', async () => {
      const forged = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ admin: true }),
        keyRogue.privateKey
      );
      const res = await requestJson('GET', '/api/admin/models', {
        Authorization: `Bearer ${forged}`,
      });
      expect(res.status).toBe(401);
    });

    it('rejects expired tokens, future iat, and future auth_time', async () => {
      const now = Math.floor(Date.now() / 1000);
      const expired = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ exp: now - 10, admin: true }),
        keyA.privateKey
      );
      const futureIat = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ iat: now + 900, admin: true }),
        keyA.privateKey
      );
      const futureAuthTime = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ auth_time: now + 900, admin: true }),
        keyA.privateKey
      );

      for (const tok of [expired, futureIat, futureAuthTime]) {
        expect(await verifyFirebaseIdToken(tok, PROJECT_ID)).toBeNull();
        const res = await requestJson('GET', '/api/admin/models', {
          Authorization: `Bearer ${tok}`,
        });
        expect(res.status).toBe(401);
      }
    });

    it('rejects tokens from a wrong Firebase project (aud or iss mismatch) and empty sub', async () => {
      const wrongAud = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ aud: 'other-project', admin: true }),
        keyA.privateKey
      );
      const wrongIss = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ iss: 'https://securetoken.google.com/other-project', admin: true }),
        keyA.privateKey
      );
      const emptySub = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ sub: '   ', admin: true }),
        keyA.privateKey
      );

      for (const tok of [wrongAud, wrongIss, emptySub]) {
        const res = await requestJson('GET', '/api/admin/models', {
          Authorization: `Bearer ${tok}`,
        });
        expect(res.status).toBe(401);
      }
    });

    it('supports mid-window Google signing key rotation on unknown kid', async () => {
      let fetchCalls = 0;
      __setGoogleCertsFetcherForTest(async () => {
        fetchCalls += 1;
        const certs: Record<string, string> =
          fetchCalls === 1
            ? { 'kid-a': keyA.publicKey }
            : { 'kid-a': keyA.publicKey, 'kid-b': keyB.publicKey };
        return { certs, maxAgeSec: 3600 };
      });

      const tokA = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ admin: true }),
        keyA.privateKey
      );
      const resA = await requestJson('GET', '/api/admin/models', {
        Authorization: `Bearer ${tokA}`,
      });
      expect(resA.status).toBe(200);
      expect(fetchCalls).toBe(1);

      const tokB = signJwt(
        { alg: 'RS256', kid: 'kid-b' },
        validPayload({ admin: true }),
        keyB.privateKey
      );
      const resB = await requestJson('GET', '/api/admin/models', {
        Authorization: `Bearer ${tokB}`,
      });
      expect(resB.status).toBe(200);
      expect(fetchCalls).toBe(2);
    });
  });

  describe('Admin authorization & endpoint protection', () => {
    it('rejects valid non-admin user with 403 when Firestore admins/{uid} does not exist', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('firestore.googleapis.com')) {
          return new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND' } }), {
            status: 404,
          });
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      const userTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ sub: 'regular_user', email: 'student@clinideck.test' }),
        keyA.privateKey
      );
      const resGet = await requestJson('GET', '/api/admin/models', {
        Authorization: `Bearer ${userTok}`,
      });
      const resPost = await requestJson('POST', '/api/admin/reset-models', {
        Authorization: `Bearer ${userTok}`,
      });
      expect(resGet.status).toBe(403);
      expect(resPost.status).toBe(403);
    });

    it('rejects unverified email even if listed in ADMIN_EMAILS (prevents unverified signup bypass)', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('firestore.googleapis.com')) {
          return new Response(null, { status: 404 });
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      const unverifiedAdminEmailTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({
          sub: 'attacker_uid',
          email: 'admin@clinideck.test',
          email_verified: false,
        }),
        keyA.privateKey
      );
      const res = await requestJson('GET', '/api/admin/models', {
        Authorization: `Bearer ${unverifiedAdminEmailTok}`,
      });
      expect(res.status).toBe(403);
    });

    it('grants access to verified ADMIN_EMAILS, admin:true claim, and Firestore admins/{uid} doc', async () => {
      const verifiedEmailTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({
          sub: 'email_admin',
          email: 'ADMIN@clinideck.test',
          email_verified: true,
        }),
        keyA.privateKey
      );
      const r1 = await requestJson('GET', '/api/admin/models', {
        Authorization: `Bearer ${verifiedEmailTok}`,
      });
      expect(r1.status).toBe(200);
      expect(Array.isArray(r1.body.models)).toBe(true);

      const claimAdminTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ sub: 'claim_admin', admin: true }),
        keyA.privateKey
      );
      const r2 = await requestJson('POST', '/api/admin/reset-models', {
        Authorization: `Bearer ${claimAdminTok}`,
      });
      expect(r2.status).toBe(200);
      expect(r2.body.ok).toBe(true);

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/documents/admins/fs_admin_uid')) {
          return new Response(
            JSON.stringify({
              name: `projects/${PROJECT_ID}/databases/(default)/documents/admins/fs_admin_uid`,
              fields: { role: { stringValue: 'admin' } },
            }),
            { status: 200 }
          );
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      const fsAdminTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        validPayload({ sub: 'fs_admin_uid', email: 'other@clinideck.test' }),
        keyA.privateKey
      );
      const r3 = await requestJson('GET', '/api/admin/models', {
        Authorization: `Bearer ${fsAdminTok}`,
      });
      expect(r3.status).toBe(200);
    });

    it('enforces constant-time ADMIN_API_SECRET fallback and rejects placeholder/wrong secrets', async () => {
      process.env.ADMIN_API_SECRET = 'super-strong-local-test-secret-2026';

      const okRes = await requestJson('GET', '/api/admin/models', {
        'x-admin-secret': 'super-strong-local-test-secret-2026',
      });
      expect(okRes.status).toBe(200);

      const badRes = await requestJson('GET', '/api/admin/models', {
        'x-admin-secret': 'wrong-secret',
      });
      expect(badRes.status).toBe(401);

      process.env.ADMIN_API_SECRET = 'MY_ADMIN_API_SECRET';
      const placeholderRes = await requestJson('GET', '/api/admin/models', {
        'x-admin-secret': 'MY_ADMIN_API_SECRET',
      });
      expect(placeholderRes.status).toBe(401);
    });
  });

  describe('Priority 5: Sliding-window rate limiting & proxy configuration', () => {
    it('returns 429 with Retry-After after exceeding AI_RATE_LIMIT_PER_MIN and isolates distinct IPs', async () => {
      process.env.AI_RATE_LIMIT_PER_MIN = '3';
      for (let i = 0; i < 3; i++) {
        const res = await invokeExpressApp(app, {
          method: 'POST',
          path: '/api/generate-more',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
          remoteAddress: '10.0.0.1',
        });
        expect(res.status).toBe(400);
        expect(res.headers.get('x-ratelimit-limit')).toBe('3');
      }

      const throttled = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/generate-more',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
        remoteAddress: '10.0.0.1',
      });
      expect(throttled.status).toBe(429);
      expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(throttled.body.retryable).toBe(true);

      // Different client IP has its own independent window
      const otherIp = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/generate-more',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
        remoteAddress: '10.0.0.2',
      });
      expect(otherIp.status).toBe(400);
    });

    it('ignores spoofed X-Forwarded-For when trust proxy is false, and isolates IPs when trust proxy is 1', async () => {
      process.env.AI_RATE_LIMIT_PER_MIN = '2';
      app.set('trust proxy', false);

      for (let i = 0; i < 2; i++) {
        const r = await invokeExpressApp(app, {
          method: 'POST',
          path: '/api/topic-recall',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `203.0.113.${i + 1}`,
          },
          body: JSON.stringify({}),
          remoteAddress: '10.10.0.5',
        });
        expect(r.status).toBe(400);
      }
      const blockedWhenFalse = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.99',
        },
        body: JSON.stringify({}),
        remoteAddress: '10.10.0.5',
      });
      expect(blockedWhenFalse.status).toBe(429);

      __resetServerStateForTest();
      app.set('trust proxy', 1);
      for (let i = 0; i < 2; i++) {
        const rA = await invokeExpressApp(app, {
          method: 'POST',
          path: '/api/topic-recall',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.10',
          },
          body: JSON.stringify({}),
          remoteAddress: '10.10.0.5',
        });
        expect(rA.status).toBe(400);
      }
      const rB = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.20',
        },
        body: JSON.stringify({}),
        remoteAddress: '10.10.0.5',
      });
      expect(rB.status).toBe(400);
    });

    it('rate-limits admin endpoints as well to deter secret brute-forcing', async () => {
      process.env.ADMIN_RATE_LIMIT_PER_MIN = '2';
      for (let i = 0; i < 2; i++) {
        const r = await requestJson('GET', '/api/admin/models');
        expect(r.status).toBe(401);
      }
      const throttled = await requestJson('GET', '/api/admin/models');
      expect(throttled.status).toBe(429);
    });
  });
});
