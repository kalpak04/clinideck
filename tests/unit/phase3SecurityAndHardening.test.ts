// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import type { GoogleGenAI } from '@google/genai';
import {
  __resetServerStateForTest,
  __setGeminiClientFactoryForTest,
  __setGoogleCertsFetcherForTest,
  __setTokenRevocationCheckerForTest,
  aiRateLimitMap,
  app,
  MAX_RATE_LIMIT_ENTRIES,
  resolveTrustProxyConfig,
  scrubSensitiveStrings,
  verifyFirebaseIdTokenDetailed,
} from '../../server';
import { invokeExpressApp } from '../helpers/inProcessExpress';

function generateRsaPair() {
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
  unsigned = false
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  if (unsigned) return `${h}.${p}.`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

describe('Phase 3 Security & Production Readiness Suite', () => {
  const PROJECT_ID = 'clinideck-phase3-test';
  const keyA = generateRsaPair();
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  function makePayload(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return {
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub: 'uid_standard',
      email: 'student@clinideck.test',
      email_verified: true,
      iat: now - 30,
      auth_time: now - 30,
      exp: now + 3600,
      ...overrides,
    };
  }

  beforeEach(() => {
    __resetServerStateForTest();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      VITE_FIREBASE_PROJECT_ID: PROJECT_ID,
      FIREBASE_PROJECT_ID: PROJECT_ID,
      ADMIN_EMAILS: 'admin@clinideck.test',
      ADMIN_API_SECRET: '',
      ALLOW_GUEST_AI: 'true',
      AI_RATE_LIMIT_PER_MIN: '60',
      AI_GUEST_RATE_LIMIT_PER_MIN: '25',
      AI_MAX_CONCURRENT: '8',
      AI_USER_MAX_CONCURRENT: '4',
      AI_GUEST_MAX_CONCURRENT: '2',
      ADMIN_RATE_LIMIT_PER_MIN: '30',
      ALLOW_FIREBASE_EMULATOR: 'false',
      FIREBASE_AUTH_EMULATOR_HOST: '',
      FIRESTORE_EMULATOR_HOST: '',
    };
    __setGoogleCertsFetcherForTest(async () => ({
      certs: { 'kid-a': keyA.publicKey },
      maxAgeSec: 3600,
    }));
  });

  afterEach(() => {
    __setGoogleCertsFetcherForTest(null);
    __setGeminiClientFactoryForTest(null);
    __setTokenRevocationCheckerForTest(null);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    app.set('trust proxy', false);
  });

  afterAll(() => {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
  });

  describe('Priority 1: Admin Email Removal & Protected /api/admin/status', () => {
    it('GET /api/public-config never returns adminEmails or VITE_ADMIN_EMAILS', async () => {
      const res = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/public-config',
      });
      expect(res.status).toBe(200);
      expect(res.body.firebase).toBeDefined();
      expect('adminEmails' in res.body).toBe(false);
      expect(res.text).not.toContain('admin@clinideck.test');
      expect(res.text).not.toContain('kalpak2404');
    });

    it('GET /api/admin/status rejects unauthenticated, invalid, and unverified callers cleanly', async () => {
      const unauth = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
      });
      expect(unauth.status).toBe(401);
      expect(unauth.body.isAdmin).toBe(false);

      const badTok = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: 'Bearer invalid.jwt.token' },
      });
      expect(badTok.status).toBe(401);
      expect(badTok.body.isAdmin).toBe(false);
    });

    it('GET /api/admin/status returns isAdmin=false for normal users and isAdmin=true for verified admins', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/documents/admins/uid_fs_admin')) {
          return new Response(
            JSON.stringify({
              name: `projects/${PROJECT_ID}/databases/(default)/documents/admins/uid_fs_admin`,
            }),
            { status: 200 }
          );
        }
        if (url.includes('firestore.googleapis.com')) {
          return new Response(null, { status: 404 });
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      const normalTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_normal', email: 'student@clinideck.test' }),
        keyA.privateKey
      );
      const normalRes = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${normalTok}` },
      });
      expect(normalRes.status).toBe(200);
      expect(normalRes.body.isAdmin).toBe(false);

      const unverifiedAdminEmailTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_unverified', email: 'admin@clinideck.test', email_verified: false }),
        keyA.privateKey
      );
      const unverifiedRes = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${unverifiedAdminEmailTok}` },
      });
      expect(unverifiedRes.status).toBe(200);
      expect(unverifiedRes.body.isAdmin).toBe(false);

      const emailAdminTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_email_admin', email: 'ADMIN@clinideck.test', email_verified: true }),
        keyA.privateKey
      );
      const emailAdminRes = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${emailAdminTok}` },
      });
      expect(emailAdminRes.status).toBe(200);
      expect(emailAdminRes.body.isAdmin).toBe(true);

      const claimAdminTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_claim_admin', admin: true }),
        keyA.privateKey
      );
      const claimAdminRes = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${claimAdminTok}` },
      });
      expect(claimAdminRes.status).toBe(200);
      expect(claimAdminRes.body.isAdmin).toBe(true);

      const fsAdminTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_fs_admin', email: 'other@clinideck.test' }),
        keyA.privateKey
      );
      const fsAdminRes = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${fsAdminTok}` },
      });
      expect(fsAdminRes.status).toBe(200);
      expect(fsAdminRes.body.isAdmin).toBe(true);
    });
  });

  describe('Priority 4: Token Revocation, Disabled Accounts & Production Emulator Guard', () => {
    it('rejects revoked tokens and disabled accounts with 401 on all admin endpoints', async () => {
      const adminTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_admin_revoked', admin: true }),
        keyA.privateKey
      );

      __setTokenRevocationCheckerForTest(async () => ({ ok: false, reason: 'revoked' }));
      for (const [method, path] of [
        ['GET', '/api/admin/status'],
        ['GET', '/api/admin/models'],
        ['POST', '/api/admin/reset-models'],
      ] as const) {
        const res = await invokeExpressApp(app, {
          method,
          path,
          headers: { Authorization: `Bearer ${adminTok}` },
        });
        expect(res.status).toBe(401);
        expect(String(res.body.error)).toMatch(/revoked/i);
      }

      __setTokenRevocationCheckerForTest(async () => ({ ok: false, reason: 'disabled' }));
      for (const [method, path] of [
        ['GET', '/api/admin/status'],
        ['GET', '/api/admin/models'],
        ['POST', '/api/admin/reset-models'],
      ] as const) {
        const res = await invokeExpressApp(app, {
          method,
          path,
          headers: { Authorization: `Bearer ${adminTok}` },
        });
        expect(res.status).toBe(401);
        expect(String(res.body.error)).toMatch(/disabled/i);
      }
    });

    it('fails closed (503) in production/strict mode when revocation backend is unavailable', async () => {
      process.env.REQUIRE_ADMIN_REVOCATION_CHECK = 'true';
      const adminTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_admin', admin: true }),
        keyA.privateKey
      );
      __setTokenRevocationCheckerForTest(async () => ({ ok: false, reason: 'unavailable' }));

      const res = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/models',
        headers: { Authorization: `Bearer ${adminTok}` },
      });
      expect(res.status).toBe(503);
    });

    it('strictly rejects unsigned emulator tokens whenever NODE_ENV=production even if emulator flags are set', async () => {
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_FIREBASE_EMULATOR = 'true';
      process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';

      const unsignedEmulatorTok = signJwt(
        { alg: 'none', typ: 'JWT' },
        makePayload({ sub: 'uid_emu_admin', admin: true }),
        '',
        true
      );

      const detailed = await verifyFirebaseIdTokenDetailed(unsignedEmulatorTok, PROJECT_ID, {
        checkRevoked: true,
      });
      expect(detailed.valid).toBe(false);
      expect(detailed.errorCode).toBe('emulator_forbidden');

      const res = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/models',
        headers: { Authorization: `Bearer ${unsignedEmulatorTok}` },
      });
      expect(res.status).toBe(401);
    });
  });

  describe('Priority 2: AI Auth/Guest Policy, Concurrency Limits, 429 & Credential Scrubbing', () => {
    it('blocks unauthenticated guests with 401 when ALLOW_GUEST_AI=false while permitting verified tokens', async () => {
      process.env.ALLOW_GUEST_AI = 'false';
      __setGeminiClientFactoryForTest(
        () =>
          ({
            models: {
              generateContent: vi.fn(async () => ({
                text: JSON.stringify({
                  topicRecalls: [
                    {
                      topic: 'PSVT',
                      locationOrContext: 'AV node',
                      keyFacts: ['IV Adenosine DOC'],
                      mechanismOrFunction: 'AV nodal block',
                      keywords: ['Adenosine'],
                      relatedKeywords: ['WPW'],
                    },
                  ],
                }),
              })),
            },
          }) as unknown as GoogleGenAI
      );

      const guestRes = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Cardio', keyTopics: ['PSVT'] }),
      });
      expect(guestRes.status).toBe(401);

      const userTok = signJwt(
        { alg: 'RS256', kid: 'kid-a' },
        makePayload({ sub: 'uid_student_ok' }),
        keyA.privateKey
      );
      const authRes = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${userTok}`,
        },
        body: JSON.stringify({ title: 'Cardio', keyTopics: ['PSVT'] }),
      });
      expect(authRes.status).toBe(200);
    });

    it('rejects forged Bearer tokens on AI endpoints even when guest mode is enabled', async () => {
      const res = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/generate-more',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer forged.invalid.jwt',
        },
        body: JSON.stringify({ title: 'Deck', topics: ['Cardio'] }),
      });
      expect(res.status).toBe(401);
    });

    it('enforces per-client and global concurrency limits with 429 + Retry-After and releases slots cleanly', async () => {
      process.env.AI_GUEST_MAX_CONCURRENT = '1';
      process.env.AI_MAX_CONCURRENT = '2';

      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let calls = 0;

      __setGeminiClientFactoryForTest(
        () =>
          ({
            models: {
              generateContent: vi.fn(async () => {
                calls += 1;
                if (calls === 1) {
                  await firstGate;
                }
                return {
                  text: JSON.stringify({ topicRecalls: [] }),
                };
              }),
            },
          }) as unknown as GoogleGenAI
      );

      // Start request 1 and hold it open inside Gemini call
      const req1Promise = invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Cardio', keyTopics: ['PSVT'] }),
        remoteAddress: '10.20.30.1',
      });

      await new Promise((r) => setTimeout(r, 20));

      // Second concurrent request from same guest IP must hit per-client concurrency 429
      const req2 = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Cardio', keyTopics: ['PSVT'] }),
        remoteAddress: '10.20.30.1',
      });
      expect(req2.status).toBe(429);
      expect(req2.body.quotaScope).toBe('concurrency');
      expect(req2.headers.get('retry-after')).toBe('5');

      // Different IP is still allowed up to global cap (2)
      const req3Promise = invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Cardio', keyTopics: ['PSVT'] }),
        remoteAddress: '10.20.30.2',
      });

      releaseFirst();
      const [req1, req3] = await Promise.all([req1Promise, req3Promise]);
      expect(req1.status).toBe(200);
      expect(req3.status).toBe(200);

      // After completion, slot must be released so new requests succeed
      const req4 = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/topic-recall',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Cardio', keyTopics: ['PSVT'] }),
        remoteAddress: '10.20.30.1',
      });
      expect(req4.status).toBe(200);
    });

    it('scrubs Gemini/Groq/OpenRouter keys and Bearer tokens from error outputs', async () => {
      const dirty =
        'Request to https://generativelanguage.googleapis.com?key=AIzaSySecretKey123456789012345 failed with AQ.Ab8SecretToken1234567890 gsk_abcdef12345678901234 sk-or-v1-secret1234567890 Bearer eyJhbGciOiJSUzI1NiJ9.abc.def';
      const clean = scrubSensitiveStrings(dirty);
      expect(clean).not.toContain('AIzaSySecretKey');
      expect(clean).not.toContain('AQ.Ab8SecretToken');
      expect(clean).not.toContain('gsk_abcdef');
      expect(clean).not.toContain('sk-or-v1-secret');
      expect(clean).not.toContain('eyJhbGciOiJSUzI1NiJ9');
    });
  });

  describe('Priority 6: TRUST_PROXY resolution & Bounded Rate-Limit Store', () => {
    it('resolves TRUST_PROXY safely across production, numeric, CIDR keywords, and unsafe "true"', () => {
      expect(resolveTrustProxyConfig('', 'production')).toBe(1);
      expect(resolveTrustProxyConfig('', 'development')).toBe(false);
      expect(resolveTrustProxyConfig('0', 'production')).toBe(false);
      expect(resolveTrustProxyConfig('false', 'production')).toBe(false);
      expect(resolveTrustProxyConfig('2', 'production')).toBe(2);
      expect(resolveTrustProxyConfig('loopback', 'production')).toBe('loopback');
      // Unsafe TRUST_PROXY=true is clamped to 1 hop rather than trusting arbitrary X-Forwarded-For
      expect(resolveTrustProxyConfig('true', 'production')).toBe(1);
    });

    it('bounds rate-limit map growth under high-cardinality IP floods', async () => {
      process.env.AI_GUEST_RATE_LIMIT_PER_MIN = '100';
      const now = Date.now();
      for (let i = 0; i < MAX_RATE_LIMIT_ENTRIES + 50; i++) {
        aiRateLimitMap.set(`guest:192.0.${Math.floor(i / 256)}.${i % 256}`, [now]);
      }
      const res = await invokeExpressApp(app, {
        method: 'POST',
        path: '/api/generate-more',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
        remoteAddress: '198.51.100.77',
      });
      expect(res.status).toBe(400);
      expect(aiRateLimitMap.size).toBeLessThanOrEqual(MAX_RATE_LIMIT_ENTRIES);
    });
  });
});
