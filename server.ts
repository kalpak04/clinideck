import 'dotenv/config';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  cert,
  deleteApp,
  getApps,
  initializeApp,
  type App as FirebaseAdminApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const MAX_BATCH_PDF_BYTES = 25 * 1024 * 1024; // 25 MB per micro-PDF batch (safe under proxy ceilings)
const MAX_TEXT_CHARS = 180_000;
const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_FALLBACK_MODEL = 'gemini-2.5-flash-lite';

// Security guard: never allow Firebase Emulator env vars to remain active in production
if (process.env.NODE_ENV === 'production') {
  if (
    process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    process.env.FIRESTORE_EMULATOR_HOST ||
    process.env.ALLOW_FIREBASE_EMULATOR === 'true'
  ) {
    console.error(
      '[CliniDeck SECURITY] Firebase Emulator flags detected in production; disabling emulator mode.'
    );
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.ALLOW_FIREBASE_EMULATOR;
  }
}

const app = express();

export function resolveTrustProxyConfig(
  trustProxyRaw = process.env.TRUST_PROXY || '',
  nodeEnv = process.env.NODE_ENV || ''
): boolean | number | string {
  const normalized = trustProxyRaw.trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  if (/^\d+$/.test(normalized)) {
    return Number.parseInt(normalized, 10);
  }
  if (normalized === 'loopback' || normalized === 'linklocal' || normalized === 'uniquelocal') {
    return normalized;
  }
  if (normalized === 'true') {
    console.warn(
      '[CliniDeck SECURITY] TRUST_PROXY=true is unsafe against X-Forwarded-For spoofing; clamping to 1 hop.'
    );
    return 1;
  }
  return nodeEnv === 'production' ? 1 : false;
}

app.set('trust proxy', resolveTrustProxyConfig());

app.use(express.json({ limit: '4mb' }));

// Baseline security headers
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Sliding-window rate limiter factory with bounded memory cleanup & hard cap
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_RATE_LIMIT_ENTRIES = 10_000;
const aiRateLimitMap = new Map<string, number[]>();
const adminRateLimitMap = new Map<string, number[]>();

function sweepRateLimitStore(store: Map<string, number[]>, now: number) {
  for (const [key, list] of store.entries()) {
    const active = list.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (active.length === 0) {
      store.delete(key);
    } else {
      store.set(key, active);
    }
  }
  // Hard cap against high-cardinality IP/key floods within a single 60s window
  while (store.size >= MAX_RATE_LIMIT_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

// Background sweep so idle entries do not linger indefinitely
const rateLimitSweepTimer = setInterval(() => {
  const now = Date.now();
  sweepRateLimitStore(aiRateLimitMap, now);
  sweepRateLimitStore(adminRateLimitMap, now);
}, RATE_LIMIT_WINDOW_MS);
rateLimitSweepTimer.unref();

interface AuthenticatedRequest extends Request {
  authPayload?: Record<string, unknown>;
  isAuthenticatedAiCaller?: boolean;
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function createSlidingWindowRateLimiter(
  store: Map<string, number[]>,
  getLimit: (req: AuthenticatedRequest) => number,
  errorMessage: string,
  getKey: (req: AuthenticatedRequest) => string = (req) => getClientIp(req)
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthenticatedRequest;
    const bucketKey = getKey(authReq);
    const now = Date.now();
    const limit = Math.max(1, getLimit(authReq));

    if (store.size > 500) {
      sweepRateLimitStore(store, now);
    }

    const timestamps = (store.get(bucketKey) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    res.setHeader('X-RateLimit-Limit', String(limit));

    if (timestamps.length >= limit) {
      const oldest = timestamps[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000)
      );
      store.set(bucketKey, timestamps);
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: errorMessage,
        retryable: true,
        retryAfterSeconds,
        quotaScope: 'minute',
      });
      return;
    }

    timestamps.push(now);
    store.set(bucketKey, timestamps);
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - timestamps.length)));
    next();
  };
}

const aiRateLimiter = createSlidingWindowRateLimiter(
  aiRateLimitMap,
  (req) => {
    if (req.isAuthenticatedAiCaller) {
      const parsed = Number.parseInt(process.env.AI_RATE_LIMIT_PER_MIN || '60', 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
    }
    const guestParsed = Number.parseInt(
      process.env.AI_GUEST_RATE_LIMIT_PER_MIN || process.env.AI_RATE_LIMIT_PER_MIN || '25',
      10
    );
    return Number.isFinite(guestParsed) && guestParsed > 0 ? guestParsed : 25;
  },
  'Too many extraction requests from this client — retrying shortly.',
  (req) => {
    const uid = typeof req.authPayload?.sub === 'string' ? req.authPayload.sub : '';
    return uid ? `uid:${uid}` : `guest:${getClientIp(req)}`;
  }
);

const adminRateLimiter = createSlidingWindowRateLimiter(
  adminRateLimitMap,
  () => {
    const parsed = Number.parseInt(process.env.ADMIN_RATE_LIMIT_PER_MIN || '30', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
  },
  'Too many admin requests from this client — please wait shortly.'
);

// Global & per-client concurrent AI request limiter to prevent resource exhaustion.
let aiConcurrentInFlight = 0;
const aiClientInFlightMap = new Map<string, number>();

function getPositiveIntEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] || String(fallback), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function aiConcurrencyLimiter(req: Request, res: Response, next: NextFunction) {
  const authReq = req as AuthenticatedRequest;
  const maxGlobal = getPositiveIntEnv('AI_MAX_CONCURRENT', 8);
  const maxPerClient = authReq.isAuthenticatedAiCaller
    ? getPositiveIntEnv('AI_USER_MAX_CONCURRENT', 4)
    : getPositiveIntEnv('AI_GUEST_MAX_CONCURRENT', 2);
  const uid = typeof authReq.authPayload?.sub === 'string' ? authReq.authPayload.sub : '';
  const clientKey = uid ? `uid:${uid}` : `guest:${getClientIp(req)}`;
  const clientInFlight = aiClientInFlightMap.get(clientKey) ?? 0;

  if (aiConcurrentInFlight >= maxGlobal || clientInFlight >= maxPerClient) {
    res.setHeader('Retry-After', '5');
    res.status(429).json({
      error:
        clientInFlight >= maxPerClient
          ? 'Too many simultaneous AI requests from your session — please wait a moment.'
          : 'Server is at capacity processing AI requests — please retry shortly.',
      retryable: true,
      retryAfterSeconds: 5,
      quotaScope: 'concurrency',
    });
    return;
  }

  aiConcurrentInFlight += 1;
  aiClientInFlightMap.set(clientKey, clientInFlight + 1);

  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    aiConcurrentInFlight = Math.max(0, aiConcurrentInFlight - 1);
    const cur = (aiClientInFlightMap.get(clientKey) ?? 1) - 1;
    if (cur <= 0) {
      aiClientInFlightMap.delete(clientKey);
    } else {
      aiClientInFlightMap.set(clientKey, cur);
    }
  };
  const origEnd = res.end.bind(res);
  res.end = ((...args: Parameters<Response['end']>) => {
    cleanup();
    return origEnd(...args);
  }) as Response['end'];
  res.once('finish', cleanup);
  res.once('close', cleanup);
  next();
}

// Firebase Admin SDK + Emulator Guard + ID Token verification
const CLOCK_SKEW_SEC = 300;
const CERT_REFRESH_COOLDOWN_MS = 60_000;
const ADMIN_APP_NAME = 'clinideck-admin';
let cachedGoogleCerts: { certs: Record<string, string>; expiresAt: number } | null = null;
let lastForcedCertRefreshAt = 0;

export function isFirebaseEmulatorEnabled(): boolean {
  if (process.env.NODE_ENV === 'production') {
    return false;
  }
  return (
    process.env.ALLOW_FIREBASE_EMULATOR === 'true' &&
    Boolean(
      (process.env.FIREBASE_AUTH_EMULATOR_HOST || '').trim() ||
        (process.env.FIRESTORE_EMULATOR_HOST || '').trim()
    )
  );
}

function getFirebaseProjectId(): string {
  return (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.VITE_FIREBASE_PROJECT_ID ||
    ''
  ).trim();
}

function parseServiceAccountFromEnv(): ServiceAccount | null {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;
  try {
    const jsonText = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    return JSON.parse(jsonText) as ServiceAccount;
  } catch {
    console.warn('[CliniDeck] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON.');
    return null;
  }
}

function hasAdminSdkCredentials(): boolean {
  if (parseServiceAccountFromEnv()) return true;
  if ((process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim()) return true;
  if (process.env.K_SERVICE || process.env.GOOGLE_CLOUD_PROJECT) return true;
  return false;
}

function getOrCreateFirebaseAdminApp(projectId: string): FirebaseAdminApp | null {
  if (!projectId) return null;
  const existing = getApps().find((a) => a.name === ADMIN_APP_NAME);
  if (existing) return existing;

  const serviceAccount = parseServiceAccountFromEnv();
  if (serviceAccount) {
    return initializeApp(
      { credential: cert(serviceAccount), projectId },
      ADMIN_APP_NAME
    );
  }
  return initializeApp({ projectId }, ADMIN_APP_NAME);
}

let googleCertsFetcher: () => Promise<{ certs: Record<string, string>; maxAgeSec: number }> =
  async () => {
    const res = await fetch(
      'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
    );
    if (!res.ok) {
      throw new Error('Failed to fetch Google public certificates');
    }
    const cacheControl = res.headers.get('cache-control') || '';
    const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
    const maxAgeSec = maxAgeMatch ? Number.parseInt(maxAgeMatch[1], 10) : 3600;
    const certs = (await res.json()) as Record<string, string>;
    return { certs, maxAgeSec };
  };

export type RevocationStatusResult = {
  ok: boolean;
  reason?: 'revoked' | 'disabled' | 'not_found' | 'unavailable';
};

let tokenRevocationCheckerForTest:
  | ((token: string, payload: Record<string, unknown>) => Promise<RevocationStatusResult>)
  | null = null;

async function fetchGoogleSecureTokenCerts(
  forceRefresh = false
): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && cachedGoogleCerts && cachedGoogleCerts.expiresAt > now) {
    return cachedGoogleCerts.certs;
  }
  if (forceRefresh && now - lastForcedCertRefreshAt < CERT_REFRESH_COOLDOWN_MS) {
    if (cachedGoogleCerts) return cachedGoogleCerts.certs;
  }
  if (forceRefresh) {
    lastForcedCertRefreshAt = now;
  }
  const { certs, maxAgeSec } = await googleCertsFetcher();
  const ttlMs = Math.max(60, Number.isFinite(maxAgeSec) ? maxAgeSec : 3600) * 1000;
  cachedGoogleCerts = { certs, expiresAt: now + ttlMs };
  return certs;
}

function timingSafeSecretEqual(expected: string, provided: string): boolean {
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function validateJwtClaims(
  payload: Record<string, unknown>,
  projectId: string
): boolean {
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    payload.aud !== projectId ||
    payload.iss !== `https://securetoken.google.com/${projectId}` ||
    typeof payload.sub !== 'string' ||
    !payload.sub.trim() ||
    payload.sub.length > 128 ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec ||
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    payload.iat > nowSec + CLOCK_SKEW_SEC ||
    typeof payload.auth_time !== 'number' ||
    !Number.isFinite(payload.auth_time) ||
    payload.auth_time > nowSec + CLOCK_SKEW_SEC
  ) {
    return false;
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== 'number' ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf > nowSec + CLOCK_SKEW_SEC)
  ) {
    return false;
  }
  return true;
}

async function checkTokenRevocationViaIdentityToolkit(
  token: string,
  payload: Record<string, unknown>,
  emulatorAuthHost?: string
): Promise<RevocationStatusResult> {
  const apiKey = (
    process.env.FIREBASE_API_KEY ||
    process.env.VITE_FIREBASE_API_KEY ||
    ''
  ).trim();
  if (!emulatorAuthHost && !apiKey) {
    return { ok: false, reason: 'unavailable' };
  }
  const baseUrl = emulatorAuthHost
    ? `http://${emulatorAuthHost}/identitytoolkit.googleapis.com/v1`
    : 'https://identitytoolkit.googleapis.com/v1';
  const keyParam = encodeURIComponent(apiKey || 'fake-api-key');

  try {
    const res = await fetch(`${baseUrl}/accounts:lookup?key=${keyParam}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    });
    const data = (await res.json().catch(() => null)) as {
      error?: { message?: string };
      users?: Array<{
        localId?: string;
        disabled?: boolean;
        validSince?: string;
      }>;
    } | null;

    if (!res.ok) {
      const errMsg = String(data?.error?.message || '').toUpperCase();
      if (errMsg.includes('USER_DISABLED')) return { ok: false, reason: 'disabled' };
      if (
        errMsg.includes('TOKEN_EXPIRED') ||
        errMsg.includes('INVALID_ID_TOKEN') ||
        errMsg.includes('CREDENTIAL_TOO_OLD')
      ) {
        return { ok: false, reason: 'revoked' };
      }
      if (errMsg.includes('USER_NOT_FOUND')) return { ok: false, reason: 'not_found' };
      return { ok: false, reason: 'unavailable' };
    }

    const user = data?.users?.[0];
    if (!user || user.localId !== payload.sub) {
      return { ok: false, reason: 'not_found' };
    }
    if (user.disabled === true) {
      return { ok: false, reason: 'disabled' };
    }
    if (user.validSince && typeof payload.auth_time === 'number') {
      const validSinceSec = Number.parseInt(user.validSince, 10);
      if (Number.isFinite(validSinceSec) && payload.auth_time < validSinceSec) {
        return { ok: false, reason: 'revoked' };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

export interface TokenVerificationResult {
  valid: boolean;
  payload: Record<string, unknown> | null;
  errorCode?:
    | 'invalid_token'
    | 'revoked'
    | 'disabled'
    | 'revocation_unavailable'
    | 'emulator_forbidden';
  viaEmulator?: boolean;
}

async function verifyFirebaseIdTokenDetailed(
  token: string,
  projectId: string,
  options: { checkRevoked?: boolean; requireRevocationCheck?: boolean } = {}
): Promise<TokenVerificationResult> {
  const checkRevoked = options.checkRevoked ?? false;
  const requireRevocationCheck =
    options.requireRevocationCheck ??
    (process.env.NODE_ENV === 'production' ||
      process.env.REQUIRE_ADMIN_REVOCATION_CHECK === 'true');

  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1]) {
      return { valid: false, payload: null, errorCode: 'invalid_token' };
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: string;
      kid?: string;
    };

    const emulatorEnabled = isFirebaseEmulatorEnabled();
    const authEmulatorHost = emulatorEnabled
      ? (process.env.FIREBASE_AUTH_EMULATOR_HOST || '').trim()
      : '';

    // Unsigned emulator tokens (`alg: "none"` and empty signature) are ONLY permitted
    // when non-production emulator mode is explicitly enabled AND FIREBASE_AUTH_EMULATOR_HOST is set.
    if (header.alg === 'none' || !sigB64) {
      if (!authEmulatorHost) {
        return {
          valid: false,
          payload: null,
          errorCode: process.env.NODE_ENV === 'production' ? 'emulator_forbidden' : 'invalid_token',
        };
      }

      // Use Firebase Admin SDK in explicit emulator mode (checks emulator Auth state & revocation)
      const adminApp = getOrCreateFirebaseAdminApp(projectId);
      if (adminApp) {
        try {
          const decoded = await getAdminAuth(adminApp).verifyIdToken(token, checkRevoked);
          return {
            valid: true,
            payload: decoded as unknown as Record<string, unknown>,
            viaEmulator: true,
          };
        } catch (err: unknown) {
          const code = (err as { code?: string })?.code || '';
          if (code === 'auth/id-token-revoked') {
            return { valid: false, payload: null, errorCode: 'revoked' };
          }
          if (code === 'auth/user-disabled') {
            return { valid: false, payload: null, errorCode: 'disabled' };
          }
          return { valid: false, payload: null, errorCode: 'invalid_token' };
        }
      }
      return { valid: false, payload: null, errorCode: 'invalid_token' };
    }

    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
      return { valid: false, payload: null, errorCode: 'invalid_token' };
    }

    let certs = await fetchGoogleSecureTokenCerts(false);
    let pem = certs[header.kid];
    if (!pem) {
      // Handle mid-window Google signing certificate rotation
      certs = await fetchGoogleSecureTokenCerts(true);
      pem = certs[header.kid];
      if (!pem) return { valid: false, payload: null, errorCode: 'invalid_token' };
    }

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const validSig = verifier.verify(pem, Buffer.from(sigB64, 'base64url'));
    if (!validSig) {
      return { valid: false, payload: null, errorCode: 'invalid_token' };
    }

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (!validateJwtClaims(payload, projectId)) {
      return { valid: false, payload: null, errorCode: 'invalid_token' };
    }

    if (checkRevoked) {
      let status: RevocationStatusResult | null = null;
      if (tokenRevocationCheckerForTest) {
        status = await tokenRevocationCheckerForTest(token, payload);
      } else if (hasAdminSdkCredentials()) {
        const adminApp = getOrCreateFirebaseAdminApp(projectId);
        if (adminApp) {
          try {
            const userRecord = await getAdminAuth(adminApp).getUser(String(payload.sub));
            if (userRecord.disabled) {
              status = { ok: false, reason: 'disabled' };
            } else if (
              userRecord.tokensValidAfterTime &&
              typeof payload.auth_time === 'number' &&
              payload.auth_time * 1000 < Date.parse(userRecord.tokensValidAfterTime)
            ) {
              status = { ok: false, reason: 'revoked' };
            } else {
              status = { ok: true };
            }
          } catch (err: unknown) {
            const code = (err as { code?: string })?.code || '';
            if (code === 'auth/user-not-found') {
              status = { ok: false, reason: 'not_found' };
            } else {
              status = { ok: false, reason: 'unavailable' };
            }
          }
        }
      } else {
        status = await checkTokenRevocationViaIdentityToolkit(token, payload);
      }

      if (status && !status.ok) {
        if (status.reason === 'revoked') {
          return { valid: false, payload: null, errorCode: 'revoked' };
        }
        if (status.reason === 'disabled') {
          return { valid: false, payload: null, errorCode: 'disabled' };
        }
        if (status.reason === 'not_found') {
          return { valid: false, payload: null, errorCode: 'invalid_token' };
        }
        if (requireRevocationCheck) {
          return { valid: false, payload: null, errorCode: 'revocation_unavailable' };
        }
      }
    }

    return { valid: true, payload };
  } catch {
    return { valid: false, payload: null, errorCode: 'invalid_token' };
  }
}

async function verifyFirebaseIdToken(
  token: string,
  projectId: string
): Promise<Record<string, unknown> | null> {
  const result = await verifyFirebaseIdTokenDetailed(token, projectId, {
    checkRevoked: false,
  });
  return result.valid ? result.payload : null;
}

async function isAuthorizedAdminPayload(
  payload: Record<string, unknown>,
  token: string,
  projectId: string
): Promise<boolean> {
  const uid = String(payload.sub);
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
  const emailVerified = payload.email_verified === true;
  const adminEmails = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  if (payload.admin === true || (emailVerified && email && adminEmails.includes(email))) {
    return true;
  }

  // Fallback: verify admins/{uid} existence via Admin SDK (if credentials/emulator) or Firestore REST
  try {
    const emulatorHost = isFirebaseEmulatorEnabled()
      ? (process.env.FIRESTORE_EMULATOR_HOST || '').trim()
      : '';
    if (!tokenRevocationCheckerForTest && (emulatorHost || hasAdminSdkCredentials())) {
      const adminApp = getOrCreateFirebaseAdminApp(projectId);
      if (adminApp) {
        const snap = await getAdminFirestore(adminApp).doc(`admins/${uid}`).get();
        if (snap.exists) return true;
      }
    }
    const firestoreBase = emulatorHost
      ? `http://${emulatorHost}/v1`
      : 'https://firestore.googleapis.com/v1';
    const fsRes = await fetch(
      `${firestoreBase}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/admins/${encodeURIComponent(uid)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (fsRes.ok) {
      const docJson = (await fsRes.json().catch(() => null)) as { name?: string } | null;
      if (docJson && typeof docJson.name === 'string') {
        return true;
      }
    }
  } catch {
    // Fall through to false
  }
  return false;
}

function getTokenFailureMessage(errorCode?: TokenVerificationResult['errorCode']): string {
  switch (errorCode) {
    case 'revoked':
      return 'Authentication session has been revoked. Please sign in again.';
    case 'disabled':
      return 'This account has been disabled.';
    case 'revocation_unavailable':
      return 'Unable to verify token revocation status on this server.';
    case 'emulator_forbidden':
      return 'Emulator authentication tokens are forbidden in production.';
    default:
      return 'Invalid or expired authentication token.';
  }
}

async function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
  const adminSecret = (process.env.ADMIN_API_SECRET || '').trim();
  const providedSecret = req.header('x-admin-secret')?.trim();
  const isPlaceholderSecret =
    adminSecret === 'MY_ADMIN_API_SECRET' || adminSecret === 'changeme';
  if (
    adminSecret &&
    !isPlaceholderSecret &&
    providedSecret &&
    timingSafeSecretEqual(adminSecret, providedSecret)
  ) {
    next();
    return;
  }

  const authHeader = req.header('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: 'Authentication required for admin endpoints.' });
    return;
  }

  const projectId = getFirebaseProjectId();
  if (!projectId) {
    res.status(401).json({ error: 'Admin authentication is not configured on this server.' });
    return;
  }

  const token = match[1].trim();
  const verification = await verifyFirebaseIdTokenDetailed(token, projectId, {
    checkRevoked: true,
  });
  if (!verification.valid || !verification.payload) {
    const status = verification.errorCode === 'revocation_unavailable' ? 503 : 401;
    res.status(status).json({ error: getTokenFailureMessage(verification.errorCode) });
    return;
  }

  const authorized = await isAuthorizedAdminPayload(verification.payload, token, projectId);
  if (authorized) {
    next();
    return;
  }

  res.status(403).json({ error: 'Forbidden: admin privileges required.' });
}

/**
 * Protects AI endpoints while preserving explicitly designed guest mode when enabled:
 * - If Authorization: Bearer <token> is provided, verifies the token (incl. revocation) and rejects invalid tokens (401).
 * - If no Authorization header is provided:
 *   - When ALLOW_GUEST_AI === 'false', rejects unauthenticated callers with 401.
 *   - Otherwise marks caller as guest so stricter guest rate & concurrency limits apply.
 */
async function aiAuthOrGuestGuard(req: Request, res: Response, next: NextFunction) {
  const authReq = req as AuthenticatedRequest;
  const authHeader = req.header('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);

  if (match) {
    const projectId = getFirebaseProjectId();
    if (!projectId) {
      res.status(401).json({ error: 'Authentication is not configured on this server.' });
      return;
    }
    const token = match[1].trim();
    const verification = await verifyFirebaseIdTokenDetailed(token, projectId, {
      checkRevoked: true,
      requireRevocationCheck: false,
    });
    if (!verification.valid || !verification.payload) {
      res.status(401).json({ error: getTokenFailureMessage(verification.errorCode) });
      return;
    }
    authReq.authPayload = verification.payload;
    authReq.isAuthenticatedAiCaller = true;
    next();
    return;
  }

  if (process.env.ALLOW_GUEST_AI === 'false') {
    res.status(401).json({ error: 'Sign in required to access AI extraction endpoints.' });
    return;
  }

  authReq.isAuthenticatedAiCaller = false;
  next();
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_BATCH_PDF_BYTES,
    files: 1,
  },
});

function getGeminiApiKeys(): string[] {
  const rawList = [process.env.GEMINI_API_KEY || '', process.env.GEMINI_API_KEYS || '']
    .join(',')
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0 && k !== 'MY_GEMINI_API_KEY');
  return Array.from(new Set(rawList));
}

let geminiKeyCursor = 0;
let geminiClientFactoryForTest: ((keyIndex?: number) => GoogleGenAI) | null = null;

function getGeminiClient(keyIndex?: number): GoogleGenAI {
  if (geminiClientFactoryForTest) {
    return geminiClientFactoryForTest(keyIndex);
  }
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add your Gemini API key in Settings > Secrets.'
    );
  }
  const idx = typeof keyIndex === 'number' ? keyIndex % keys.length : geminiKeyCursor % keys.length;
  geminiKeyCursor = (idx + 1) % keys.length;
  return new GoogleGenAI({
    apiKey: keys[idx],
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function isPdfBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 5) return false;
  const header = buf.subarray(0, 1024).toString('latin1');
  return header.includes('%PDF-');
}

const flashcardItemSchema = {
  type: Type.OBJECT,
  properties: {
    format: {
      type: Type.STRING,
      description: 'Must be strictly "clinical_vignette" or "exam_one_liner".',
    },
    topic: {
      type: Type.STRING,
      description: 'Specific medical sub-topic from these pages (2-5 words).',
    },
    pageNumber: {
      type: Type.STRING,
      description: 'Exact original page reference from the provided page list, e.g. "p. 42".',
    },
    front: {
      type: Type.STRING,
      description:
        'For clinical_vignette: a realistic concise patient presentation or clinical stem asking for diagnosis, mechanism, investigation of choice, or drug of choice. For exam_one_liner: a crisp rapid-recall prompt (pathognomonic finding, triad, enzyme defect, DOC, gold standard test, cutoff value).',
    },
    back: {
      type: Type.STRING,
      description:
        'Direct, unambiguous high-yield answer grounded strictly in the uploaded pages.',
    },
    clinicalPearl: {
      type: Type.STRING,
      description:
        'A memorable high-yield exam pearl, differentiating clue, mnemonic, or classic NEET PG trap from these pages.',
    },
  },
  required: ['format', 'topic', 'pageNumber', 'front', 'back', 'clinicalPearl'],
};

const qaItemSchema = {
  type: Type.OBJECT,
  properties: {
    format: {
      type: Type.STRING,
      description: 'Must be strictly "clinical_vignette" or "exam_one_liner".',
    },
    topic: {
      type: Type.STRING,
      description: 'Specific medical sub-topic from these pages.',
    },
    pageNumber: {
      type: Type.STRING,
      description: 'Exact original page reference, e.g. "p. 42".',
    },
    question: {
      type: Type.STRING,
      description: 'Clear, exam-oriented medical question covering a key concept on these pages.',
    },
    answer: {
      type: Type.STRING,
      description:
        'Thorough yet scannable medical answer with key thresholds, drugs, mechanisms, or diagnostic criteria from the pages.',
    },
    highYieldClue: {
      type: Type.STRING,
      description: 'Short high-yield takeaway, buzzword, or exam differentiator.',
    },
  },
  required: ['format', 'topic', 'pageNumber', 'question', 'answer', 'highYieldClue'],
};

const mcqItemSchema = {
  type: Type.OBJECT,
  properties: {
    format: {
      type: Type.STRING,
      description: 'Must be strictly "clinical_vignette" or "exam_one_liner".',
    },
    topic: {
      type: Type.STRING,
      description: 'Specific medical sub-topic.',
    },
    pageNumber: {
      type: Type.STRING,
      description: 'Exact original page reference, e.g. "p. 42".',
    },
    stem: {
      type: Type.STRING,
      description: 'Complete NEET PG style question stem (clinical vignette or direct high-yield stem).',
    },
    options: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Exactly 4 distinct, plausible medical options without letter prefixes.',
    },
    correctIndex: {
      type: Type.INTEGER,
      description: 'Zero-based index (0, 1, 2, or 3) of the single best answer.',
    },
    explanation: {
      type: Type.STRING,
      description: 'Clear clinical rationale explaining why the correct option is right based on the notes.',
    },
    distractorNotes: {
      type: Type.STRING,
      description: 'Brief explanation ruling out the key distractors to reinforce exam discrimination.',
    },
  },
  required: [
    'format',
    'topic',
    'pageNumber',
    'stem',
    'options',
    'correctIndex',
    'explanation',
    'distractorNotes',
  ],
};

const topicRecallItemSchema = {
  type: Type.OBJECT,
  properties: {
    topic: {
      type: Type.STRING,
      description: 'Core concept, anatomical structure, nerve, drug, or disease name.',
    },
    locationOrContext: {
      type: Type.STRING,
      description: 'Where it is located, anatomical course/site, or primary clinical context.',
    },
    keyFacts: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3-6 concise, high-yield, fact-dense bullet points.',
    },
    mechanismOrFunction: {
      type: Type.STRING,
      description: 'How it works: physiological function, mechanism of action, or pathophysiology.',
    },
    keywords: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3-6 core active-recall trigger keywords or buzzwords.',
    },
    relatedKeywords: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3-6 related or differential concepts, nerves, drugs, or conditions.',
    },
    pageNumber: {
      type: Type.STRING,
      description: 'Optional page reference, e.g. "p. 42".',
    },
  },
  required: [
    'topic',
    'locationOrContext',
    'keyFacts',
    'mechanismOrFunction',
    'keywords',
    'relatedKeywords',
  ],
};

const extractionResponseSchema = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Concise, clear medical title for the study deck based on the document.',
    },
    subject: {
      type: Type.STRING,
      description:
        'Primary NEET PG medical subject (e.g., Internal Medicine, Pharmacology, Pathology, Surgery, OBGYN, Pediatrics, Anatomy, Physiology, Biochemistry, Microbiology, PSM, Ophthalmology, ENT, Psychiatry, Dermatology, Orthopedics, Anesthesia, Radiology, Forensic Medicine).',
    },
    summary: {
      type: Type.STRING,
      description:
        'A crisp 2-3 sentence high-yield overview of the core medical themes covered in the notes.',
    },
    keyTopics: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'List of all distinct medical topics and sub-headings appearing on these pages.',
    },
    flashcards: {
      type: Type.ARRAY,
      items: flashcardItemSchema,
    },
    qaItems: {
      type: Type.ARRAY,
      items: qaItemSchema,
    },
    mcqs: {
      type: Type.ARRAY,
      items: mcqItemSchema,
    },
    topicRecalls: {
      type: Type.ARRAY,
      items: topicRecallItemSchema,
      description: 'Structured active-recall topic sheets (location/context, key facts, mechanism, keywords, related keywords) for the main topics.',
    },
  },
  required: ['title', 'subject', 'summary', 'keyTopics', 'flashcards', 'qaItems', 'mcqs', 'topicRecalls'],
};

const batchResponseSchema = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Concise medical deck title (meaningful on first batch; may repeat on subsequent batches).',
    },
    subject: {
      type: Type.STRING,
      description: 'Primary NEET PG medical subject covered in these pages.',
    },
    summary: {
      type: Type.STRING,
      description: 'Short 1-2 sentence summary of the topics covered in these pages.',
    },
    keyTopics: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Every distinct medical topic/heading covered on these exact pages.',
    },
    flashcards: {
      type: Type.ARRAY,
      items: flashcardItemSchema,
    },
    qaItems: {
      type: Type.ARRAY,
      items: qaItemSchema,
    },
    mcqs: {
      type: Type.ARRAY,
      items: mcqItemSchema,
    },
    topicRecalls: {
      type: Type.ARRAY,
      items: topicRecallItemSchema,
      description: 'Structured active-recall topic sheets for the distinct topics on these pages.',
    },
  },
  required: ['title', 'subject', 'summary', 'keyTopics', 'flashcards', 'qaItems', 'mcqs', 'topicRecalls'],
};

const additionalItemsSchema = {
  type: Type.OBJECT,
  properties: {
    flashcards: { type: Type.ARRAY, items: flashcardItemSchema },
    qaItems: { type: Type.ARRAY, items: qaItemSchema },
    mcqs: { type: Type.ARRAY, items: mcqItemSchema },
  },
  required: ['flashcards', 'qaItems', 'mcqs'],
};

function buildFocusInstruction(focus: string): string {
  switch (focus) {
    case 'clinical_vignettes':
      return 'Prioritize ~70% realistic NEET PG clinical vignettes (age, sex, presenting symptoms, vitals/labs, next best step, investigation or drug of choice) and ~30% sharp exam one-liners.';
    case 'rapid_revision':
      return 'Prioritize ~70% crisp, high-yield exam-style one-liners (buzzwords, triads, pathognomonic signs, drugs of choice, gold-standard investigations, numerical cutoffs) and ~30% short clinical vignettes.';
    default:
      return 'Create a balanced ~50% mix of NEET PG clinical vignettes and ~50% rapid-recall exam-style one-liners.';
  }
}

function buildBatchDensityTargets(density: string, pageCountInBatch: number): string {
  const n = Math.max(1, pageCountInBatch);
  if (density === 'ultra_dense') {
    const fcMin = Math.max(5, Math.min(14, n * 4));
    const fcMax = Math.min(18, n * 5 + 2);
    const qaMin = Math.max(4, Math.min(10, n * 3));
    const qaMax = Math.min(12, n * 3 + 2);
    const mcqMin = Math.max(3, Math.min(8, n * 2));
    const mcqMax = Math.min(10, n * 2 + 2);
    return [
      `ULTRA-DENSE EXTRACTION MODE (${n} page${n > 1 ? 's' : ''} in this batch):`,
      'Extract every key medical fact, drug of choice, side effect, classification, table row, diagnostic cutoff, exception, triad, and clinical scenario on EVERY page in this slice. Keep each answer crisp and high-yield (1-3 sentences) so every page is covered completely without verbosity.',
      `Target: ${fcMin}-${fcMax} flashcards, ${qaMin}-${qaMax} structured Q&As, and ${mcqMin}-${mcqMax} NEET PG 4-option MCQs across these ${n} page(s).`,
    ].join(' ');
  }
  if (density === 'standard') {
    const fcMin = Math.max(4, Math.min(10, Math.round(n * 1.5)));
    const fcMax = Math.min(14, n * 2);
    const qaMin = Math.max(3, Math.min(8, n));
    const qaMax = Math.min(10, Math.round(n * 1.3) + 1);
    const mcqMin = Math.max(2, Math.min(6, Math.round(n * 0.8)));
    const mcqMax = Math.min(8, n + 1);
    return [
      `STANDARD REVISION MODE (${n} page${n > 1 ? 's' : ''} in this batch):`,
      'Ensure EVERY page and every main topic in this slice is covered thoroughly with concise, exam-ready wording.',
      `Target: ${fcMin}-${fcMax} flashcards, ${qaMin}-${qaMax} structured Q&As, and ${mcqMin}-${mcqMax} NEET PG 4-option MCQs across these ${n} page(s).`,
    ].join(' ');
  }
  // Exhaustive (default)
  const fcMin = Math.max(5, Math.min(12, n * 2 + 2));
  const fcMax = Math.min(16, n * 3 + 2);
  const qaMin = Math.max(4, Math.min(9, n * 2));
  const qaMax = Math.min(12, n * 2 + 2);
  const mcqMin = Math.max(3, Math.min(7, Math.round(n * 1.2) + 1));
  const mcqMax = Math.min(9, n * 2);
  return [
    `EXHAUSTIVE COVERAGE MODE (${n} page${n > 1 ? 's' : ''} in this batch):`,
    'Walk systematically through EVERY SINGLE PAGE in this batch from top to bottom. Every heading, table, diagnostic criterion, mechanism, drug of choice, and clinical vignette on every page MUST be represented. Keep each card and explanation concise and high-yield (1-3 sentences).',
    `Target: ${fcMin}-${fcMax} flashcards, ${qaMin}-${qaMax} structured Q&As, and ${mcqMin}-${mcqMax} NEET PG 4-option MCQs across these ${n} page(s).`,
  ].join(' ');
}

function parseRetryDelaySeconds(errMessage: string): number | null {
  const secMatch = errMessage.match(/retry\s*(?:in|after)\s*([\d.]+)\s*s/i);
  if (secMatch) {
    const parsed = Math.ceil(Number.parseFloat(secMatch[1]));
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 120) return parsed;
  }
  const jsonDelayMatch = errMessage.match(/"retryDelay"\s*:\s*"(\d+)s"/i);
  if (jsonDelayMatch) {
    const parsed = Number.parseInt(jsonDelayMatch[1], 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 120) return parsed;
  }
  return null;
}

type QuotaScope = 'minute' | 'daily';

interface PooledModelState {
  id: string;
  label: string;
  useLowThinking: boolean;
  supportsJsonSchema?: boolean;
  cooldownUntil: number;
  dailyExhaustedUntil: number;
  consecutiveRateLimits: number;
}

interface KeyModelCooldownState {
  cooldownUntil: number;
  dailyExhaustedUntil: number;
  unavailableUntil: number;
  consecutiveRateLimits: number;
}

const keyModelStateMap = new Map<string, KeyModelCooldownState>();

function getKeyModelState(keyIdx: number, modelId: string): KeyModelCooldownState {
  const k = `${keyIdx}::${modelId}`;
  let state = keyModelStateMap.get(k);
  if (!state) {
    state = {
      cooldownUntil: 0,
      dailyExhaustedUntil: 0,
      unavailableUntil: 0,
      consecutiveRateLimits: 0,
    };
    keyModelStateMap.set(k, state);
  }
  return state;
}

function syncAggregateModelPoolState(model: PooledModelState, keyCount: number, now: number) {
  const count = Math.max(1, keyCount);
  const states: KeyModelCooldownState[] = [];
  for (let i = 0; i < count; i++) {
    states.push(getKeyModelState(i, model.id));
  }
  const allDaily = states.every((s) => s.dailyExhaustedUntil > now);
  const allBlocked = states.every((s) => s.cooldownUntil > now || s.dailyExhaustedUntil > now);
  model.dailyExhaustedUntil = allDaily ? Math.min(...states.map((s) => s.dailyExhaustedUntil)) : 0;
  model.cooldownUntil =
    allBlocked && !allDaily
      ? Math.min(...states.map((s) => Math.max(s.cooldownUntil, s.dailyExhaustedUntil)))
      : 0;
  model.consecutiveRateLimits = Math.max(...states.map((s) => s.consecutiveRateLimits));
}

const MODEL_POOL: PooledModelState[] = [
  {
    id: GEMINI_MODEL,
    label: 'Gemini 2.5 Flash',
    useLowThinking: false,
    cooldownUntil: 0,
    dailyExhaustedUntil: 0,
    consecutiveRateLimits: 0,
  },
  {
    id: GEMINI_FALLBACK_MODEL,
    label: 'Gemini 2.5 Flash Lite',
    useLowThinking: false,
    cooldownUntil: 0,
    dailyExhaustedUntil: 0,
    consecutiveRateLimits: 0,
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash Lite',
    useLowThinking: false,
    cooldownUntil: 0,
    dailyExhaustedUntil: 0,
    consecutiveRateLimits: 0,
  },
  {
    id: 'gemini-3-flash-preview',
    label: 'Gemini 3 Flash Preview',
    useLowThinking: false,
    cooldownUntil: 0,
    dailyExhaustedUntil: 0,
    consecutiveRateLimits: 0,
  },
  {
    id: 'gemini-3.1-flash-lite-preview',
    label: 'Gemini 3.1 Flash Lite Preview',
    useLowThinking: false,
    cooldownUntil: 0,
    dailyExhaustedUntil: 0,
    consecutiveRateLimits: 0,
  },
  {
    id: 'gemma-3-27b-it',
    label: 'Gemma 3 27B (Free)',
    useLowThinking: false,
    supportsJsonSchema: false,
    cooldownUntil: 0,
    dailyExhaustedUntil: 0,
    consecutiveRateLimits: 0,
  },
];

class AllModelsCoolingError extends Error {
  retryAfterSeconds: number;
  quotaScope: QuotaScope;

  constructor(retryAfterSeconds: number, quotaScope: QuotaScope) {
    super(
      quotaScope === 'daily'
        ? 'Daily Gemini API quota reached across all available models.'
        : `API rate limit active across available models — waiting ${retryAfterSeconds}s for quota window reset.`
    );
    this.retryAfterSeconds = retryAfterSeconds;
    this.quotaScope = quotaScope;
  }
}

function detectQuotaScope(errMessage: string): QuotaScope {
  if (/per\s*day|PerDay|RequestsPerDay|GenerateRequestsPerDay|daily\s+limit|RPD/i.test(errMessage)) {
    return 'daily';
  }
  return 'minute';
}

function isRateLimitError(msg: string): boolean {
  return (
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.toLowerCase().includes('quota') ||
    msg.toLowerCase().includes('rate limit')
  );
}

function isTransientOverloadError(msg: string): boolean {
  return (
    msg.includes('503') ||
    msg.includes('500') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('DEADLINE_EXCEEDED') ||
    msg.toLowerCase().includes('overloaded')
  );
}

/**
 * Dual-model quota pool router:
 * - Immediately skips any model currently in cooldown without wasting a round-trip.
 * - Rotates seamlessly between Gemini 4 Flash (ThinkingLevel.LOW) and Flash Lite
 *   whenever either model hits a 429 rate limit or 503 overload.
 * - Throws AllModelsCoolingError with exact minimum wait seconds + quotaScope ONLY
 *   when every model in the pool is cooling down simultaneously.
 */
async function tryExternalFreeTextProviders(
  systemInstruction: string,
  userText: string
): Promise<{ text: string; modelLabel: string } | null> {
  const providers: Array<{
    url: string;
    apiKey: string;
    model: string;
    label: string;
    useJsonFormat: boolean;
  }> = [];

  if (process.env.GROQ_API_KEY) {
    providers.push({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: process.env.GROQ_API_KEY,
      model: 'openai/gpt-oss-120b',
      label: 'Groq GPT OSS 120B (Free)',
      useJsonFormat: true,
    });
    providers.push({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: process.env.GROQ_API_KEY,
      model: 'openai/gpt-oss-20b',
      label: 'Groq GPT OSS 20B (Free)',
      useJsonFormat: true,
    });
    providers.push({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: process.env.GROQ_API_KEY,
      model: 'llama-3.3-70b-versatile',
      label: 'Groq Llama 3.3 70B (Free)',
      useJsonFormat: true,
    });
  }
  if (process.env.OPENROUTER_API_KEY) {
    providers.push({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: process.env.OPENROUTER_API_KEY,
      model: 'meta-llama/llama-3.3-70b-instruct:free',
      label: 'OpenRouter Llama 3.3 70B (Free)',
      useJsonFormat: false,
    });
    providers.push({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: process.env.OPENROUTER_API_KEY,
      model: 'qwen/qwen-2.5-72b-instruct:free',
      label: 'OpenRouter Qwen 2.5 72B (Free)',
      useJsonFormat: false,
    });
  }

  for (const p of providers) {
    try {
      const body: Record<string, unknown> = {
        model: p.model,
        messages: [
          {
            role: 'system',
            content: `${systemInstruction}\n\nRespond ONLY with valid JSON.`,
          },
          { role: 'user', content: userText },
        ],
        temperature: 0.2,
      };
      if (p.useJsonFormat) {
        body.response_format = { type: 'json_object' };
      }

      const res = await fetch(p.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${p.apiKey}`,
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = json.choices?.[0]?.message?.content?.trim();
      if (content) {
        return { text: content, modelLabel: p.label };
      }
    } catch {
      // Try next external free provider
    }
  }
  return null;
}

function extractTextFromContents(contents: unknown): string | null {
  if (!contents || typeof contents !== 'object') return null;
  const parts = (contents as { parts?: Array<{ text?: string; inlineData?: unknown }> }).parts;
  if (!Array.isArray(parts)) return null;
  if (parts.some((p) => Boolean(p.inlineData))) return null; // Binary PDF present
  return parts
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n\n');
}

function throwCoolingErrorForPool(
  pool: PooledModelState[],
  now: number,
  keyCount = 1
): never {
  const targetPool = pool.length > 0 ? pool : MODEL_POOL;
  const count = Math.max(1, keyCount);
  let allDaily = true;
  let soonest = Infinity;

  for (const m of targetPool) {
    for (let k = 0; k < count; k++) {
      const s = getKeyModelState(k, m.id);
      if (s.unavailableUntil > now && s.dailyExhaustedUntil <= now && s.cooldownUntil <= now) {
        continue;
      }
      if (s.dailyExhaustedUntil <= now) {
        allDaily = false;
      }
      const blockedUntil = Math.max(s.cooldownUntil, s.dailyExhaustedUntil);
      if (blockedUntil > now && blockedUntil < soonest) {
        soonest = blockedUntil;
      }
    }
  }

  if (!Number.isFinite(soonest)) {
    soonest = now + 25_000;
    allDaily = false;
  }
  const waitSec = Math.max(5, Math.min(65, Math.ceil((soonest - now) / 1000)));
  throw new AllModelsCoolingError(waitSec, allDaily ? 'daily' : 'minute');
}

async function generateStructuredWithPool(
  aiOrNull: GoogleGenAI | null,
  params: {
    contents: unknown;
    systemInstruction: string;
    responseSchema: Record<string, unknown>;
    validateJson?: boolean;
  }
): Promise<{
  response: { text?: string };
  parsedJson?: Record<string, unknown>;
  modelUsed: string;
  modelLabel: string;
  switchedFrom?: string;
}> {
  const now = Date.now();
  const textOnlyPrompt = extractTextFromContents(params.contents);
  const eligiblePool = MODEL_POOL.filter(
    (m) => m.supportsJsonSchema !== false || textOnlyPrompt !== null
  );

  const usingTestFactory = Boolean(geminiClientFactoryForTest) || Boolean(aiOrNull);
  const keyCount =
    usingTestFactory && process.env.TEST_MULTI_KEY !== 'true'
      ? 1
      : getGeminiApiKeys().length;
  if (!usingTestFactory && keyCount === 0) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add your Gemini API key in Settings > Secrets.'
    );
  }

  // Build ready (keyIdx, model) candidates, prioritizing models in pool order and rotating keys
  const startKey = keyCount > 0 ? geminiKeyCursor % keyCount : 0;
  if (!usingTestFactory && keyCount > 0) {
    geminiKeyCursor = (startKey + 1) % keyCount;
  }

  const candidates: Array<{ keyIdx: number; model: PooledModelState }> = [];
  for (const model of eligiblePool) {
    for (let offset = 0; offset < keyCount; offset++) {
      const keyIdx = (startKey + offset) % keyCount;
      const state = getKeyModelState(keyIdx, model.id);
      if (
        state.cooldownUntil <= now &&
        state.dailyExhaustedUntil <= now &&
        state.unavailableUntil <= now
      ) {
        candidates.push({ keyIdx, model });
      }
    }
  }

  if (candidates.length === 0) {
    if (textOnlyPrompt) {
      const ext = await tryExternalFreeTextProviders(params.systemInstruction, textOnlyPrompt);
      if (ext) {
        return {
          response: { text: ext.text },
          modelUsed: ext.modelLabel,
          modelLabel: ext.modelLabel,
          switchedFrom: 'Gemini Pool',
        };
      }
    }
    throwCoolingErrorForPool(eligiblePool, now, keyCount);
  }

  let lastNonQuotaError: unknown = null;
  let failedPrimaryLabel: string | undefined;
  let jsonRetries = 0;

  for (const { keyIdx, model } of candidates) {
    const state = getKeyModelState(keyIdx, model.id);
    const client = aiOrNull || getGeminiClient(keyIdx);

    try {
      let response: { text?: string };
      if (model.supportsJsonSchema === false && textOnlyPrompt) {
        response = await client.models.generateContent({
          model: model.id,
          contents: `${params.systemInstruction}\n\nRespond ONLY with valid JSON.\n\n${textOnlyPrompt}`,
        });
      } else {
        const config: Record<string, unknown> = {
          systemInstruction: params.systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: params.responseSchema,
        };
        if (model.useLowThinking) {
          config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
        }

        response = await client.models.generateContent({
          model: model.id,
          contents: params.contents as Parameters<typeof client.models.generateContent>[0]['contents'],
          config,
        });
      }

      let parsedJson: Record<string, unknown> | undefined;
      if (params.validateJson) {
        const raw = (response.text ?? '').trim();
        if (raw) {
          try {
            parsedJson = parseGeminiJsonSafe(raw);
          } catch (jsonErr: unknown) {
            lastNonQuotaError = jsonErr;
            if (!failedPrimaryLabel) failedPrimaryLabel = model.label;
            jsonRetries += 1;
            console.warn(
              `[CliniDeck] ${model.id} (key #${keyIdx}) returned malformed/truncated JSON; ${jsonRetries < 2 ? 'retrying with alternate model/key' : 'stopping JSON retries'}.`
            );
            if (jsonRetries < 2) {
              continue;
            }
            throw jsonErr;
          }
        }
      }

      // Success clears any prior cooldown streak on this (key, model)
      state.cooldownUntil = 0;
      state.dailyExhaustedUntil = 0;
      state.unavailableUntil = 0;
      state.consecutiveRateLimits = 0;
      syncAggregateModelPoolState(model, keyCount, Date.now());

      return {
        response,
        parsedJson,
        modelUsed: model.id,
        modelLabel: model.label,
        switchedFrom: failedPrimaryLabel,
      };
    } catch (err: unknown) {
      if (err instanceof SyntaxError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const errNow = Date.now();
      if (!failedPrimaryLabel) failedPrimaryLabel = model.label;

      if (isRateLimitError(msg)) {
        const scope = detectQuotaScope(msg);
        state.consecutiveRateLimits += 1;

        if (scope === 'daily') {
          state.dailyExhaustedUntil = errNow + 15 * 60 * 1000;
          console.warn(
            `[CliniDeck] ${model.id} (key #${keyIdx}) hit daily quota; rotating to remaining keys/models.`
          );
        } else {
          const parsedDelay = parseRetryDelaySeconds(msg);
          const cooldownSec = parsedDelay
            ? Math.min(65, parsedDelay + 3)
            : state.consecutiveRateLimits >= 2
              ? 64
              : 35;
          state.cooldownUntil = errNow + cooldownSec * 1000;
          console.warn(
            `[CliniDeck] ${model.id} (key #${keyIdx}) hit per-minute 429 (cooling ${cooldownSec}s); rotating to alternate key/model.`
          );
        }
        syncAggregateModelPoolState(model, keyCount, errNow);
        continue;
      }

      if (isTransientOverloadError(msg)) {
        state.cooldownUntil = errNow + 15_000;
        syncAggregateModelPoolState(model, keyCount, errNow);
        lastNonQuotaError = err;
        console.warn(
          `[CliniDeck] ${model.id} (key #${keyIdx}) returned transient 503/overload (cooling 15s); trying alternate key/model.`
        );
        continue;
      }

      if (msg.includes('404') || msg.includes('NOT_FOUND')) {
        state.unavailableUntil = errNow + 60 * 60 * 1000;
        lastNonQuotaError = err;
        console.warn(
          `[CliniDeck] ${model.id} unavailable (404); rotating to remaining pool models.`
        );
        continue;
      }

      // Non-quota, non-overload error (e.g., 400 invalid argument, 403 bad key) — fail immediately
      throw err;
    }
  }

  // Every candidate we tried either hit quota, transient overload, or malformed JSON
  if (textOnlyPrompt) {
    const ext = await tryExternalFreeTextProviders(params.systemInstruction, textOnlyPrompt);
    if (ext) {
      return {
        response: { text: ext.text },
        modelUsed: ext.modelLabel,
        modelLabel: ext.modelLabel,
        switchedFrom: failedPrimaryLabel ?? 'Gemini Pool',
      };
    }
  }

  if (lastNonQuotaError instanceof SyntaxError) {
    throw lastNonQuotaError;
  }

  const checkNow = Date.now();
  let anyQuotaCooling = false;
  for (const m of eligiblePool) {
    for (let k = 0; k < keyCount; k++) {
      const s = getKeyModelState(k, m.id);
      if (s.cooldownUntil > checkNow || s.dailyExhaustedUntil > checkNow) {
        anyQuotaCooling = true;
        break;
      }
    }
    if (anyQuotaCooling) break;
  }

  if (anyQuotaCooling && !(lastNonQuotaError instanceof SyntaxError)) {
    throwCoolingErrorForPool(eligiblePool, checkNow, keyCount);
  }

  throw lastNonQuotaError ?? new AllModelsCoolingError(25, 'minute');
}

function normalizeFormat(val: unknown): 'clinical_vignette' | 'exam_one_liner' {
  return val === 'clinical_vignette' ? 'clinical_vignette' : 'exam_one_liner';
}

function sanitizeExtractedPayload(
  raw: Record<string, unknown>,
  fallbackTitle: string,
  options?: { sourceFile?: string; fallbackPageLabel?: string; idSuffix?: string }
) {
  const flashcardsRaw = Array.isArray(raw.flashcards) ? raw.flashcards : [];
  const qaRaw = Array.isArray(raw.qaItems) ? raw.qaItems : [];
  const mcqsRaw = Array.isArray(raw.mcqs) ? raw.mcqs : [];
  const suffix = options?.idSuffix || `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const sourceFile = options?.sourceFile;
  const fallbackPage = options?.fallbackPageLabel;

  const flashcards = flashcardsRaw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => ({
      id: `fc_${suffix}_${idx}`,
      format: normalizeFormat(item.format),
      topic: String(item.topic || 'General Concept').trim(),
      front: String(item.front || '').trim(),
      back: String(item.back || '').trim(),
      clinicalPearl: String(item.clinicalPearl || '').trim(),
      confidence: 'unseen' as const,
      starred: false,
      sourceFile,
      pageNumber: String(item.pageNumber || fallbackPage || '').trim() || undefined,
    }))
    .filter((c) => c.front.length > 0 && c.back.length > 0);

  const qaItems = qaRaw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => ({
      id: `qa_${suffix}_${idx}`,
      format: normalizeFormat(item.format),
      topic: String(item.topic || 'General Concept').trim(),
      question: String(item.question || '').trim(),
      answer: String(item.answer || '').trim(),
      highYieldClue: String(item.highYieldClue || '').trim(),
      revised: false,
      sourceFile,
      pageNumber: String(item.pageNumber || fallbackPage || '').trim() || undefined,
    }))
    .filter((q) => q.question.length > 0 && q.answer.length > 0);

  const mcqs = mcqsRaw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => {
      const opts = Array.isArray(item.options)
        ? item.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 4)
        : [];
      const correctIdx =
        typeof item.correctIndex === 'number' &&
        Number.isInteger(item.correctIndex) &&
        item.correctIndex >= 0 &&
        item.correctIndex < opts.length
          ? item.correctIndex
          : 0;
      return {
        id: `mcq_${suffix}_${idx}`,
        format: normalizeFormat(item.format),
        topic: String(item.topic || 'General Concept').trim(),
        stem: String(item.stem || '').trim(),
        options: opts,
        correctIndex: correctIdx,
        explanation: String(item.explanation || '').trim(),
        distractorNotes: String(item.distractorNotes || '').trim(),
        sourceFile,
        pageNumber: String(item.pageNumber || fallbackPage || '').trim() || undefined,
      };
    })
    .filter((m) => m.stem.length > 0 && m.options.length === 4);

  const keyTopics = Array.isArray(raw.keyTopics)
    ? raw.keyTopics.map((t) => String(t).trim()).filter(Boolean)
    : [];

  const topicRecalls = sanitizeTopicRecalls(raw.topicRecalls, suffix, fallbackPage);

  return {
    title: String(raw.title || fallbackTitle || 'Medical Study Deck').trim(),
    subject: String(raw.subject || 'Medical Sciences').trim(),
    summary: String(raw.summary || '').trim(),
    keyTopics,
    flashcards,
    qaItems,
    mcqs,
    topicRecalls,
  };
}

function sanitizeTopicRecalls(
  rawList: unknown,
  suffix: string,
  fallbackPage?: string
) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => ({
      id: `tr_${suffix}_${idx}`,
      topic: String(item.topic || '').trim(),
      locationOrContext: String(item.locationOrContext || '').trim(),
      keyFacts: Array.isArray(item.keyFacts)
        ? item.keyFacts.map((f) => String(f).trim()).filter(Boolean)
        : [],
      mechanismOrFunction: String(item.mechanismOrFunction || '').trim(),
      keywords: Array.isArray(item.keywords)
        ? item.keywords.map((k) => String(k).trim()).filter(Boolean)
        : [],
      relatedKeywords: Array.isArray(item.relatedKeywords)
        ? item.relatedKeywords.map((k) => String(k).trim()).filter(Boolean)
        : [],
      pageNumber: String(item.pageNumber || fallbackPage || '').trim() || undefined,
    }))
    .filter((t) => t.topic.length > 0 && (t.keyFacts.length > 0 || t.mechanismOrFunction.length > 0));
}

function parseGeminiJsonSafe(rawText: string): Record<string, unknown> {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    // Strip trailing commas and isolate outermost JSON object
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      const sliced = cleaned
        .slice(start, end + 1)
        .replace(/,\s*([}\]])/g, '$1');
      try {
        return JSON.parse(sliced) as Record<string, unknown>;
      } catch {
        // Fall through to partial card salvage
      }
    }

    // Salvage complete study / Anki objects if response was truncated mid-stream
    const parseSalvagedList = (regex: RegExp) => {
      const matches = cleaned.match(regex) || [];
      const out: Record<string, unknown>[] = [];
      for (const m of matches) {
        try {
          out.push(JSON.parse(m.replace(/,\s*([}\]])/g, '$1')) as Record<string, unknown>);
        } catch {
          // Skip malformed item
        }
      }
      return out;
    };

    const salvagedCards = parseSalvagedList(
      /\{[^{}]*"front"\s*:\s*"[^"]*"[^{}]*"back"\s*:\s*"[^"]*"[^{}]*\}/g
    );
    const salvagedQAs = parseSalvagedList(
      /\{[^{}]*"question"\s*:\s*"[^"]*"[^{}]*"answer"\s*:\s*"[^"]*"[^{}]*\}/g
    );
    const salvagedMcqs = parseSalvagedList(
      /\{[^{}]*"stem"\s*:\s*"[^"]*"[^{}]*"options"\s*:\s*\[[^\]]*\][^{}]*\}/g
    );

    if (salvagedCards.length > 0 || salvagedQAs.length > 0 || salvagedMcqs.length > 0) {
      return {
        cards: salvagedCards,
        flashcards: salvagedCards,
        qaItems: salvagedQAs,
        mcqs: salvagedMcqs,
        topicRecalls: [],
      };
    }

    return JSON.parse(cleaned) as Record<string, unknown>;
  }
}

function scrubSensitiveStrings(input: string): string {
  return input
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAQ\.[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bgsk_[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bsk-or-[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
}

function formatApiError(err: unknown): {
  status: number;
  message: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
  quotaScope?: QuotaScope;
  splitRecommended?: boolean;
} {
  if (err instanceof AllModelsCoolingError) {
    return {
      status: 429,
      message: err.message,
      retryable: err.quotaScope !== 'daily',
      retryAfterSeconds: err.retryAfterSeconds,
      quotaScope: err.quotaScope,
    };
  }
  const msg = scrubSensitiveStrings(
    err instanceof Error ? err.message : 'Unexpected server error'
  );
  if (err instanceof SyntaxError || msg.includes('JSON')) {
    return {
      status: 502,
      message: 'Page slice was too dense for one response — splitting into smaller pages.',
      retryable: true,
      splitRecommended: true,
    };
  }
  if (msg.includes('GEMINI_API_KEY')) {
    return { status: 500, message: msg, retryable: false };
  }
  if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || msg.includes('403')) {
    return {
      status: 403,
      message:
        'Gemini API key was rejected. Please verify your API key in Settings > Secrets and retry.',
      retryable: false,
    };
  }
  if (isRateLimitError(msg)) {
    const scope = detectQuotaScope(msg);
    const retrySec = parseRetryDelaySeconds(msg) ?? 35;
    return {
      status: 429,
      message:
        scope === 'daily'
          ? 'Daily Gemini API quota limit reached.'
          : `API rate limit reached — waiting ${retrySec}s for quota reset.`,
      retryable: scope !== 'daily',
      retryAfterSeconds: retrySec,
      quotaScope: scope,
    };
  }
  if (
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('DEADLINE_EXCEEDED') ||
    msg.includes('timeout')
  ) {
    return {
      status: 503,
      message: 'Temporary AI service slowdown — retrying automatically.',
      retryable: true,
      retryAfterSeconds: 12,
      splitRecommended: msg.includes('DEADLINE_EXCEEDED') || msg.includes('timeout'),
    };
  }
  if (msg.includes('INVALID_ARGUMENT') || msg.includes('too large') || msg.includes('413')) {
    return {
      status: 413,
      message: 'PDF page slice exceeded model payload size — splitting into fewer pages.',
      retryable: true,
      splitRecommended: true,
    };
  }
  if (msg.includes('NOT_FOUND') || msg.includes('404')) {
    return {
      status: 502,
      message: 'The configured AI model was unavailable. Please retry shortly.',
      retryable: false,
    };
  }
  return {
    status: 500,
    message: `Could not process medical notes: ${msg.slice(0, 220)}`,
    retryable: true,
    retryAfterSeconds: 10,
  };
}

function sendFormattedAiError(res: Response, err: unknown) {
  const formatted = formatApiError(err);
  res.setHeader('Cache-Control', 'no-store');
  if (typeof formatted.retryAfterSeconds === 'number' && formatted.retryAfterSeconds > 0) {
    res.setHeader('Retry-After', String(formatted.retryAfterSeconds));
  }
  res.status(formatted.status).json({
    error: formatted.message,
    retryable: formatted.retryable ?? false,
    retryAfterSeconds: formatted.retryAfterSeconds,
    quotaScope: formatted.quotaScope,
    splitRecommended: formatted.splitRecommended ?? false,
  });
}

app.get('/api/health', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true });
});

app.get('/api/public-config', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  // SECURITY: Only return public Firebase Web SDK config. Never expose admin emails,
  // API keys, or any server-side secrets through this unauthenticated endpoint.
  res.json({
    firebase: {
      apiKey: process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY || '',
      authDomain: process.env.VITE_FIREBASE_AUTH_DOMAIN || process.env.FIREBASE_AUTH_DOMAIN || '',
      projectId: process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '',
      storageBucket:
        process.env.VITE_FIREBASE_STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET || '',
      messagingSenderId:
        process.env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
        process.env.FIREBASE_MESSAGING_SENDER_ID ||
        '',
      appId: process.env.VITE_FIREBASE_APP_ID || process.env.FIREBASE_APP_ID || '',
    },
  });
});

/**
 * Protected admin status endpoint: requires a valid, non-revoked Firebase ID token,
 * verifies the caller server-side, and returns { isAdmin: boolean }.
 * Rejects unauthenticated, invalid, expired, revoked, or disabled callers with 401.
 */
app.get('/api/admin/status', adminRateLimiter, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');

  const authHeader = req.header('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ isAdmin: false, error: 'Authentication required.' });
    return;
  }

  const projectId = getFirebaseProjectId();
  if (!projectId) {
    res.status(401).json({ isAdmin: false, error: 'Authentication is not configured on this server.' });
    return;
  }

  const token = match[1].trim();
  const verification = await verifyFirebaseIdTokenDetailed(token, projectId, {
    checkRevoked: true,
  });
  if (!verification.valid || !verification.payload) {
    const status = verification.errorCode === 'revocation_unavailable' ? 503 : 401;
    res.status(status).json({
      isAdmin: false,
      error: getTokenFailureMessage(verification.errorCode),
    });
    return;
  }

  const isAdmin = await isAuthorizedAdminPayload(verification.payload, token, projectId);
  res.json({ isAdmin });
});

app.get('/api/admin/models', adminRateLimiter, requireAdminAuth, (_req: Request, res: Response) => {
  const now = Date.now();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    geminiKeyCount: getGeminiApiKeys().length,
    groqConfigured: Boolean(process.env.GROQ_API_KEY),
    openRouterConfigured: Boolean(process.env.OPENROUTER_API_KEY),
    models: MODEL_POOL.map((m) => ({
      id: m.id,
      label: m.label,
      status:
        m.dailyExhaustedUntil > now
          ? 'daily_cooling'
          : m.cooldownUntil > now
            ? 'minute_cooling'
            : 'ready',
      coolingSecondsRemaining: Math.max(
        0,
        Math.ceil((Math.max(m.cooldownUntil, m.dailyExhaustedUntil) - now) / 1000)
      ),
      consecutiveRateLimits: m.consecutiveRateLimits,
    })),
  });
});

app.post('/api/admin/reset-models', adminRateLimiter, requireAdminAuth, (_req: Request, res: Response) => {
  keyModelStateMap.clear();
  for (const m of MODEL_POOL) {
    m.cooldownUntil = 0;
    m.dailyExhaustedUntil = 0;
    m.consecutiveRateLimits = 0;
  }
  res.json({ ok: true, message: 'All model cooldowns reset.' });
});

/**
 * Exhaustive page-batch extraction endpoint used by the client-side PDF slicer.
 * Handles micro-PDF slices (typically 1-8 pages, <= 25 MB) and returns dense
 * flashcards, Q&A items, and MCQs tagged with exact source file & page numbers.
 */
app.post(
  '/api/extract-batch',
  aiAuthOrGuestGuard,
  aiRateLimiter,
  aiConcurrencyLimiter,
  upload.single('file'),
  async (req: Request, res: Response) => {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Missing PDF batch payload.' });
        return;
      }

      const isPdfMime =
        file.mimetype === 'application/pdf' ||
        file.originalname.toLowerCase().endsWith('.pdf');
      if (!isPdfMime || !isPdfBuffer(file.buffer)) {
        res.status(400).json({
          error: 'Invalid PDF batch signature. Please upload a valid PDF file.',
        });
        return;
      }

      const focus = typeof req.body?.focus === 'string' ? req.body.focus : 'balanced';
      const density = typeof req.body?.density === 'string' ? req.body.density : 'exhaustive';
      const sourceFile =
        typeof req.body?.sourceFile === 'string' && req.body.sourceFile.trim()
          ? req.body.sourceFile.trim()
          : file.originalname;
      const customTitle =
        typeof req.body?.customTitle === 'string' ? req.body.customTitle.trim() : '';

      const pageListRaw = typeof req.body?.pageList === 'string' ? req.body.pageList : '';
      const parsedPages = pageListRaw
        .split(',')
        .map((s: string) => Number.parseInt(s.trim(), 10))
        .filter((n: number) => Number.isFinite(n) && n > 0);

      const pageCountInBatch = Math.max(1, parsedPages.length);
      const fallbackPageLabel =
        parsedPages.length === 1
          ? `p. ${parsedPages[0]}`
          : parsedPages.length > 1
            ? `pp. ${parsedPages[0]}-${parsedPages[parsedPages.length - 1]}`
            : 'p. 1';

      const pageMappingLine =
        parsedPages.length > 0
          ? `This uploaded micro-PDF contains ${parsedPages.length} page(s) from "${sourceFile}" corresponding strictly to original document page numbers: ${parsedPages.map((p: number, i: number) => `Slide/Page ${i + 1} = p. ${p}`).join(', ')}. Tag every flashcard, Q&A item, and MCQ with its exact original pageNumber (e.g., "p. ${parsedPages[0]}").`
          : `Source document: "${sourceFile}".`;

      const focusGuidance = buildFocusInstruction(focus);
      const densityGuidance = buildBatchDensityTargets(density, pageCountInBatch);

      const systemInstruction = [
        'You are an expert NEET PG, INI-CET, and USMLE medical educator performing exhaustive page-by-page extraction from medical notes.',
        'Never skip any page in the provided PDF slice. Cover every topic, heading, clinical table, drug of choice, mechanism, triad, diagnostic criterion, and numerical value appearing on these pages.',
        'Strictly stay faithful to the medical content in the attached PDF pages.',
        'Classify every flashcard, Q&A item, and MCQ accurately as either "clinical_vignette" or "exam_one_liner".',
        focusGuidance,
        'Use clean plain medical prose inside JSON strings with zero markdown syntax clutter.',
      ].join(' ');

      const userPrompt = [
        pageMappingLine,
        densityGuidance,
        'If a page is purely a cover page, blank divider, or table of contents with no clinical facts, you may skip that page, otherwise extract ALL medical concepts on every content page.',
        customTitle ? `Preferred overall deck title: "${customTitle}".` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const { response, parsedJson, modelUsed, modelLabel } = await generateStructuredWithPool(
        null,
        {
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: 'application/pdf',
                  data: file.buffer.toString('base64'),
                },
              },
              { text: userPrompt },
            ],
          },
          systemInstruction,
          responseSchema: batchResponseSchema,
          validateJson: true,
        }
      );

      res.setHeader('Cache-Control', 'no-store');
      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        res.json({
          title: customTitle || sourceFile.replace(/\.pdf$/i, ''),
          subject: 'Medical Sciences',
          summary: '',
          keyTopics: [],
          flashcards: [],
          qaItems: [],
          mcqs: [],
          modelUsed,
          modelLabel,
        });
        return;
      }

      const parsed = parsedJson ?? parseGeminiJsonSafe(rawText);
      const fallbackTitle =
        customTitle || sourceFile.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ');
      const sanitized = sanitizeExtractedPayload(parsed, fallbackTitle, {
        sourceFile,
        fallbackPageLabel,
      });

      res.json({
        ...sanitized,
        modelUsed,
        modelLabel,
      });
    } catch (err: unknown) {
      console.error('[CliniDeck extract-batch error]:', err);
      sendFormattedAiError(res, err);
    }
  }
);

/**
 * Direct extraction endpoint for pasted plain-text medical notes (or legacy single PDF uploads).
 */
app.post(
  '/api/extract',
  aiAuthOrGuestGuard,
  aiRateLimiter,
  aiConcurrencyLimiter,
  upload.single('file'),
  async (req: Request, res: Response) => {
    try {
      const focus = typeof req.body?.focus === 'string' ? req.body.focus : 'balanced';
      const density = typeof req.body?.density === 'string' ? req.body.density : 'exhaustive';
      const customTitle =
        typeof req.body?.customTitle === 'string' ? req.body.customTitle.trim() : '';
      const notesText =
        typeof req.body?.notesText === 'string' ? req.body.notesText.trim() : '';

      const file = req.file;
      if (!file && !notesText) {
        res.status(400).json({
          error: 'Please upload a PDF file or paste medical notes text to generate a study deck.',
        });
        return;
      }

      if (file) {
        const isPdfMime =
          file.mimetype === 'application/pdf' ||
          file.originalname.toLowerCase().endsWith('.pdf');
        if (!isPdfMime || !isPdfBuffer(file.buffer)) {
          res.status(400).json({
            error: 'Invalid file format. Please upload a valid PDF (.pdf) document.',
          });
          return;
        }
      }

      if (notesText && notesText.length > MAX_TEXT_CHARS) {
        res.status(400).json({
          error: `Pasted notes exceed the ${MAX_TEXT_CHARS.toLocaleString()} character limit. Please upload as a PDF or split into sections.`,
        });
        return;
      }

      const focusGuidance = buildFocusInstruction(focus);
      const countTarget =
        density === 'ultra_dense'
          ? 'Generate 24-35 flashcards, 18-26 structured Q&As, and 14-20 practice MCQs covering every fact thoroughly.'
          : density === 'standard'
            ? 'Generate 14-20 flashcards, 10-15 structured Q&As, and 8-12 practice MCQs.'
            : 'Generate 20-30 flashcards, 14-22 structured Q&As, and 12-16 practice MCQs covering all key concepts.';

      const systemInstruction = [
        'You are an expert NEET PG, INI-CET, and USMLE medical educator specializing in rapid-revision active recall.',
        'Thoroughly analyze the provided medical/NEET PG notes and extract EVERY important medical concept into structured flashcards, a comprehensive Q&A bank, and exam-pattern 4-option MCQs.',
        'Strictly stay faithful to the medical facts, values, classifications, drugs of choice, investigations of choice, and clinical presentations in the notes.',
        'Classify every flashcard, Q&A item, and MCQ accurately as either "clinical_vignette" or "exam_one_liner".',
        focusGuidance,
        'Ensure zero markdown clutter inside JSON fields—use clean plain medical prose.',
      ].join(' ');

      const userPrompt = [
        'Analyze these medical / NEET PG notes thoroughly and generate a complete study deck.',
        countTarget,
        customTitle ? `Use "${customTitle}" as the preferred deck title if appropriate.` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> =
        [];

      if (file) {
        parts.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: file.buffer.toString('base64'),
          },
        });
        parts.push({ text: userPrompt });
      } else {
        parts.push({
          text: `${userPrompt}\n\n--- MEDICAL NOTES ---\n${notesText}`,
        });
      }

      const { response, parsedJson } = await generateStructuredWithPool(null, {
        contents: { parts },
        systemInstruction,
        responseSchema: extractionResponseSchema,
        validateJson: true,
      });

      res.setHeader('Cache-Control', 'no-store');
      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        res.status(502).json({
          error: 'No structured study content could be extracted from these notes.',
        });
        return;
      }

      const parsed = parsedJson ?? parseGeminiJsonSafe(rawText);
      const sourceName = file ? file.originalname : 'Pasted Medical Notes';
      const fallbackTitle =
        customTitle ||
        (file ? file.originalname.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ') : 'Medical Notes');

      const sanitized = sanitizeExtractedPayload(parsed, fallbackTitle, {
        sourceFile: sourceName,
      });

      if (
        sanitized.flashcards.length === 0 &&
        sanitized.qaItems.length === 0 &&
        sanitized.mcqs.length === 0
      ) {
        res.status(422).json({
          error:
            'Could not find enough medical content to generate study cards. Please provide readable NEET PG or medical notes.',
        });
        return;
      }

      res.json({
        ...sanitized,
        fileName: sourceName,
      });
    } catch (err: unknown) {
      console.error('[CliniDeck extract error]:', err);
      sendFormattedAiError(res, err);
    }
  }
);

app.post(
  '/api/generate-more',
  aiAuthOrGuestGuard,
  aiRateLimiter,
  aiConcurrencyLimiter,
  async (req: Request, res: Response) => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
    const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
    const focusFormat =
      req.body?.focusFormat === 'clinical_vignette' || req.body?.focusFormat === 'exam_one_liner'
        ? req.body.focusFormat
        : 'balanced';
    const topics = Array.isArray(req.body?.topics)
      ? req.body.topics.map((t: unknown) => String(t).trim()).filter(Boolean).slice(0, 16)
      : [];
    const existingPrompts = Array.isArray(req.body?.existingPrompts)
      ? req.body.existingPrompts.map((p: unknown) => String(p).trim()).filter(Boolean).slice(0, 35)
      : [];

    if (!title || topics.length === 0) {
      res.status(400).json({ error: 'Deck title and topics are required to expand this deck.' });
      return;
    }

    const formatRule =
      focusFormat === 'clinical_vignette'
        ? 'Generate strictly "clinical_vignette" format items.'
        : focusFormat === 'exam_one_liner'
          ? 'Generate strictly "exam_one_liner" format items.'
          : 'Mix both "clinical_vignette" and "exam_one_liner" items evenly.';

    const prompt = [
      `Expand the NEET PG study deck "${title}" (${subject}).`,
      summary ? `Deck Context: ${summary}` : '',
      `Core Topics: ${topics.join(', ')}`,
      formatRule,
      'Create 8 brand-new high-yield Flashcards, 6 new Q&A Bank entries, and 6 new NEET PG-style 4-option MCQs that test distinct high-yield angles, differentials, or clinical traps NOT already duplicated below.',
      existingPrompts.length > 0
        ? `Avoid duplicating these existing concepts:\n- ${existingPrompts.join('\n- ')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const { response, parsedJson } = await generateStructuredWithPool(null, {
      contents: prompt,
      systemInstruction:
        'You are a senior NEET PG faculty educator. Return strictly valid JSON matching the schema with accurate, exam-tested clinical medicine and zero markdown formatting inside fields.',
      responseSchema: additionalItemsSchema,
      validateJson: true,
    });

    res.setHeader('Cache-Control', 'no-store');
    const rawText = (response.text ?? '').trim();
    const parsed = parsedJson ?? (rawText ? parseGeminiJsonSafe(rawText) : {});
    const sanitized = sanitizeExtractedPayload(parsed, title, {
      fallbackPageLabel: 'Supplemental',
    });

    res.json({
      flashcards: sanitized.flashcards,
      qaItems: sanitized.qaItems,
      mcqs: sanitized.mcqs,
    });
  } catch (err: unknown) {
    console.error('[CliniDeck generate-more error]:', err);
    sendFormattedAiError(res, err);
  }
});

function sanitizeAnkiFieldServer(value: string): string {
  return value
    .replace(/\r?\n+/g, ' ')
    .replace(/\s*(?:->|=>|[→←↔])\s*/g, '; ')
    .replace(/:/g, ';')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normalizeAnkiKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function buildAnkiDensityTargets(density: string, pageCountInBatch: number, isPdf: boolean): string {
  const n = Math.max(1, pageCountInBatch);
  if (density === 'ultra_dense') {
    if (isPdf) {
      const min = Math.max(12, Math.min(45, n * 12));
      const max = Math.min(60, n * 16 + 4);
      return [
        `ULTRA-DENSE ANKI MODE (${n} page${n > 1 ? 's' : ''} in this slice):`,
        'Distill EVERY single atomic fact, drug of choice, side effect, receptor, cutoff, exception, triad, diagnostic sign, enzyme, syndrome association, and table cell into its own card.',
        `Target ${min}-${max} unique atomic Anki cards across these ${n} page(s). Keep every card concise and strictly non-overlapping.`,
      ].join(' ');
    }
    return [
      'ULTRA-DENSE ANKI MODE:',
      'Distill EVERY single atomic fact, number, association, mechanism, exception, diagnostic clue, and management step in the text into its own card.',
      'Target 18-30 unique atomic Anki cards (more if the text is very long).',
    ].join(' ');
  }
  if (density === 'standard') {
    if (isPdf) {
      const min = Math.max(5, Math.min(20, n * 4));
      const max = Math.min(30, n * 6 + 2);
      return [
        `STANDARD ANKI MODE (${n} page${n > 1 ? 's' : ''} in this slice):`,
        'Cover the core high-yield concepts, diagnoses, drugs of choice, mechanisms, and key facts on every page without over-splitting minor details.',
        `Target ${min}-${max} unique atomic Anki cards across these ${n} page(s).`,
      ].join(' ');
    }
    return [
      'STANDARD ANKI MODE:',
      'Cover the core high-yield facts and clinical concepts cleanly with concise atomic cards.',
      'Target 6-12 unique atomic Anki cards.',
    ].join(' ');
  }
  // Exhaustive (default)
  if (isPdf) {
    const min = Math.max(8, Math.min(30, n * 7));
    const max = Math.min(45, n * 10 + 4);
    return [
      `EXHAUSTIVE ANKI MODE (${n} page${n > 1 ? 's' : ''} in this slice):`,
      'Walk thoroughly through every page covering all topics, headings, tables, drugs, investigations, mechanisms, numerical cutoffs, and clinical vignettes.',
      `Target ${min}-${max} unique atomic Anki cards across these ${n} page(s).`,
    ].join(' ');
  }
  return [
    'EXHAUSTIVE ANKI MODE:',
    'Cover every topic, fact, relationship, diagnostic clue, and clinical implication present in the text.',
    'Target 12-20 unique atomic Anki cards.',
  ].join(' ');
}

function buildAnkiGenerateMoreTarget(density: string): { label: string; min: number; max: number } {
  if (density === 'ultra_dense') {
    return { label: 'ULTRA-DENSE', min: 22, max: 30 };
  }
  if (density === 'standard') {
    return { label: 'STANDARD', min: 8, max: 12 };
  }
  return { label: 'EXHAUSTIVE', min: 14, max: 20 };
}

const ANKI_VARIATION_ANGLES = [
  'differential diagnoses, look-alike traps, and distinguishing bedside findings',
  'mechanisms of action, pathophysiology steps, and receptor/enzyme pathways',
  'first-line vs second-line investigations, gold standards, and numerical cutoffs',
  'drug of choice, contraindications, adverse effects, and antidotes',
  'clinical vignettes, atypical presentations, and next-best-step management',
  'high-yield exceptions, eponymous signs, triads, and classic exam one-liners',
];

const ankiCardsResponseSchema = {
  type: Type.OBJECT,
  properties: {
    cards: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          cardStyle: {
            type: Type.STRING,
            description:
              'Must be strictly "one_word", "fill_blank", or "descriptive".',
          },
          front: {
            type: Type.STRING,
            description:
              'Context-intact recall prompt (one-word cue with full context, fill-in-the-blank using ______, or descriptive clinical/conceptual question). Never use colons (:) or arrows.',
          },
          back: {
            type: Type.STRING,
            description:
              'Fact-dense clinical-approach answer (missing term + clinical context for fill_blank, concise term + clinical relevance for one_word, or structured clinical approach/mechanism for descriptive). Semicolons for multiple points; never use colons (:) or arrows.',
          },
          tags: {
            type: Type.STRING,
            description:
              'Optional single concise tag (underscore-separated, no colons or spaces) if relevant, else empty string.',
          },
        },
        required: ['cardStyle', 'front', 'back'],
      },
    },
    topicRecalls: {
      type: Type.ARRAY,
      items: topicRecallItemSchema,
      description: 'Active-recall topic summaries (location/context, key facts, mechanism, keywords, related keywords) for each major topic in the source.',
    },
  },
  required: ['cards', 'topicRecalls'],
};

app.post(
  '/api/anki-cards',
  aiAuthOrGuestGuard,
  aiRateLimiter,
  aiConcurrencyLimiter,
  upload.single('file'),
  async (req: Request, res: Response) => {
  try {
    const file = req.file;
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const sourceFile =
      typeof req.body?.sourceFile === 'string' && req.body.sourceFile.trim()
        ? req.body.sourceFile.trim()
        : file?.originalname || '';
    const fallbackDeckFromFile = sourceFile
      ? sanitizeAnkiFieldServer(sourceFile.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim())
      : '';
    const deckName =
      typeof req.body?.deckName === 'string' && req.body.deckName.trim()
        ? sanitizeAnkiFieldServer(req.body.deckName.trim())
        : fallbackDeckFromFile || 'CliniDeck';
    const defaultTags =
      typeof req.body?.tags === 'string' ? sanitizeAnkiFieldServer(req.body.tags.trim()) : '';
    const density =
      req.body?.density === 'standard' || req.body?.density === 'ultra_dense'
        ? req.body.density
        : 'exhaustive';

    if (!file && !text) {
      res.status(400).json({ error: 'Please upload a PDF or provide source text to generate Anki cards.' });
      return;
    }

    if (file) {
      const isPdfMime =
        file.mimetype === 'application/pdf' ||
        file.originalname.toLowerCase().endsWith('.pdf');
      if (!isPdfMime || !isPdfBuffer(file.buffer)) {
        res.status(400).json({
          error: 'Invalid file format. Please upload a valid PDF (.pdf) document.',
        });
        return;
      }
    }

    if (text && text.length > MAX_TEXT_CHARS) {
      res.status(400).json({
        error: `Input text exceeds the ${MAX_TEXT_CHARS.toLocaleString()} character limit.`,
      });
      return;
    }

    const systemInstruction = [
      'You are a professional medical Anki card creator.',
      'Walk LINE BY LINE through the provided PDF pages or text so no clinical fact, mechanism, drug, investigation, or value is skipped.',
      'Stick strictly to two principles:',
      '1) Minimum information principle: keep each card focused, clear, and uncluttered without losing clinical depth.',
      '2) Optimize wording: keep FULL CONTEXT intact in every question so a single-word or short prompt is never ambiguous on its own.',
      'Generate a balanced mix of three card styles (set cardStyle accurately):',
      '- "one_word": Rapid-recall questions with explicit context on the front (e.g., "Nerve affected in acute post-viral vertigo without hearing loss (condition)") and a crisp 1-word/short-term answer + clinical approach on the back.',
      '- "fill_blank": Fill-in-the-blank questions using ______ on the front with full clinical context (e.g., "In acute vestibular neuritis, ______ nerve is inflamed with sparing of ______ function"), and the missing term(s) + clinical approach on the back.',
      '- "descriptive": Clinical-approach questions asking why/how/management/differentiation, with a structured clinical-approach answer on the back (pathophysiology, diagnostic clue, investigation/drug of choice, or key differentiator).',
      'Rules:',
      '- Clinical approach: Answers should reflect clinical reasoning grounded strictly in the source (mechanism, localization, diagnostic clue, management step).',
      '- Strict boundaries: Never answer or interpret beyond the given text. No speculation or filler.',
      '- CRITICAL FORMATTING: Never use colons (:) or arrows (->, =>, →, ←, ↔) anywhere inside front, back, or tags. Use semicolons (;) to separate points.',
      '',
      'Model Examples:',
      '- one_word -> front: "Condition with acute vertigo, nausea, no hearing loss after viral infection" | back: "Acute vestibular neuritis; post-viral vestibular nerve inflammation; auditory sparing differentiates from labyrinthitis"',
      '- fill_blank -> front: "Acute vestibular neuritis spares ______ function, distinguishing it from ______" | back: "Auditory (cochlear); labyrinthitis; localize to vestibular division of CN VIII"',
      '- descriptive -> front: "Clinical approach to acute post-viral vertigo without hearing loss" | back: "Suspect acute vestibular neuritis; confirm intact hearing (normal Rinne/Weber); exclude central stroke via HINTS exam"',
    ].join('\n');

    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

    if (file) {
      const pageListRaw = typeof req.body?.pageList === 'string' ? req.body.pageList : '';
      const parsedPages = pageListRaw
        .split(',')
        .map((s: string) => Number.parseInt(s.trim(), 10))
        .filter((n: number) => Number.isFinite(n) && n > 0);
      const densityGuidance = buildAnkiDensityTargets(density, Math.max(1, parsedPages.length), true);
      const pageContext =
        parsedPages.length > 0
          ? `These PDF pages correspond to "${sourceFile || 'document'}" pages ${parsedPages.join(', ')}.`
          : sourceFile
            ? `Source PDF: "${sourceFile}".`
            : '';
      parts.push({
        inlineData: {
          mimeType: 'application/pdf',
          data: file.buffer.toString('base64'),
        },
      });
      parts.push({
        text: [
          'Go LINE BY LINE through every page in this PDF slice and create Anki cards covering all facts, clinical concepts, tables, and mechanisms.',
          densityGuidance,
          'Include a balanced mix of one_word (with full context), fill_blank (with ______), and descriptive (clinical-approach) cards.',
          pageContext,
          'Skip purely blank dividers or cover pages with no factual content.',
        ]
          .filter(Boolean)
          .join('\n'),
      });
    } else {
      const densityGuidance = buildAnkiDensityTargets(density, 1, false);
      parts.push({
        text: [
          densityGuidance,
          'Go LINE BY LINE through the following text and create Anki cards with a balanced mix of one_word (with full context), fill_blank (using ______), and descriptive (clinical-approach) cards:',
          '',
          text,
        ].join('\n'),
      });
    }

    const { response, parsedJson, modelLabel, switchedFrom } = await generateStructuredWithPool(
      null,
      {
        contents: { parts },
        systemInstruction,
        responseSchema: ankiCardsResponseSchema,
        validateJson: true,
      }
    );

    res.setHeader('Cache-Control', 'no-store');
    const rawText = (response.text ?? '').trim();
    if (!rawText) {
      res.status(502).json({ error: 'No Anki cards could be generated from this source.' });
      return;
    }

    const parsed = parsedJson ?? parseGeminiJsonSafe(rawText);
    const rawCards = Array.isArray(parsed.cards) ? parsed.cards : [];
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const cards = rawCards
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item, idx) => {
        const rawStyle = String(item.cardStyle || '').trim();
        const cardStyle =
          rawStyle === 'one_word' || rawStyle === 'fill_blank' || rawStyle === 'descriptive'
            ? rawStyle
            : 'descriptive';
        return {
          id: `anki_${suffix}_${idx}`,
          noteType: 'Basic',
          deckName,
          front: sanitizeAnkiFieldServer(String(item.front || '')),
          back: sanitizeAnkiFieldServer(String(item.back || '')),
          tags: defaultTags || sanitizeAnkiFieldServer(String(item.tags || '')).replace(/\s+/g, '_'),
          cardStyle,
        };
      })
      .filter((c) => c.front.length > 0 && c.back.length > 0);

    if (cards.length === 0 && !file) {
      res.status(422).json({
        error: 'Could not extract atomic Anki cards from the provided text.',
      });
      return;
    }

    res.json({
      cards,
      topicRecalls: sanitizeTopicRecalls(parsed.topicRecalls, suffix),
      deckName,
      density,
      modelLabel,
      switchedFrom,
    });
  } catch (err: unknown) {
    console.error('[CliniDeck anki-cards error]:', err);
    sendFormattedAiError(res, err);
  }
});

app.post(
  '/api/anki-cards/generate-more',
  aiAuthOrGuestGuard,
  aiRateLimiter,
  aiConcurrencyLimiter,
  async (req: Request, res: Response) => {
    try {
      const deckNameRaw = typeof req.body?.deckName === 'string' ? req.body.deckName.trim() : '';
      const deckName = deckNameRaw ? sanitizeAnkiFieldServer(deckNameRaw) : 'CliniDeck';
      const defaultTags =
        typeof req.body?.tags === 'string' ? sanitizeAnkiFieldServer(req.body.tags.trim()) : '';
      const density =
        req.body?.density === 'standard' || req.body?.density === 'ultra_dense'
          ? req.body.density
          : 'exhaustive';
      const sourceText =
        typeof req.body?.sourceText === 'string' ? req.body.sourceText.trim() : '';
      const topics = Array.isArray(req.body?.topics)
        ? req.body.topics.map((t: unknown) => String(t).trim()).filter(Boolean).slice(0, 24)
        : [];
      const existingPrompts: string[] = Array.isArray(req.body?.existingPrompts)
        ? req.body.existingPrompts
            .map((p: unknown) => String(p).trim())
            .filter(Boolean)
            .slice(0, 120)
        : [];
      const generationNonce: string =
        typeof req.body?.generationNonce === 'string' && req.body.generationNonce.trim()
          ? req.body.generationNonce.trim().slice(0, 64)
          : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      if (!deckNameRaw && !sourceText && topics.length === 0 && existingPrompts.length === 0) {
        res.status(400).json({
          error: 'Provide a deck name, existing cards, topics, or source text to generate more Anki cards.',
        });
        return;
      }

      if (sourceText && sourceText.length > MAX_TEXT_CHARS) {
        res.status(400).json({
          error: `Input text exceeds the ${MAX_TEXT_CHARS.toLocaleString()} character limit.`,
        });
        return;
      }

      const target = buildAnkiGenerateMoreTarget(density);
      const angleSeed =
        Math.abs(
          Array.from<string>(generationNonce).reduce(
            (acc: number, ch: string) => acc * 31 + ch.charCodeAt(0),
            7
          )
        ) % ANKI_VARIATION_ANGLES.length;
      const focusAngle = ANKI_VARIATION_ANGLES[angleSeed];

      const systemInstruction = [
        'You are a professional medical Anki card creator generating BRAND-NEW, STRICTLY UNIQUE expansion cards for an existing deck.',
        'Stick strictly to two principles:',
        '1) Minimum information principle: keep each card atomic, focused, and uncluttered without losing clinical depth.',
        '2) Optimize wording: keep FULL CONTEXT intact in every question so it is never ambiguous on its own.',
        'Generate a balanced mix of three card styles (set cardStyle accurately):',
        '- "one_word": Rapid-recall cue with full context on front, crisp term + clinical approach on back.',
        '- "fill_blank": Fill-in-the-blank using ______ with full clinical context on front, missing term(s) + clinical approach on back.',
        '- "descriptive": Clinical-approach question asking why/how/management/differentiation on front, structured clinical answer on back.',
        'STRICT UNIQUENESS RULE: Every single card you generate must test a NEW fact, angle, mechanism, exception, differential, or sub-detail that is NOT already covered by or paraphrased from the existing cards list.',
        'CRITICAL FORMATTING: Never use colons (:) or arrows (->, =>, →, ←, ↔) anywhere inside front, back, or tags. Use semicolons (;) to separate points.',
      ].join('\n');

      const promptParts = [
        `${target.label} EXPANSION MODE (Batch ID ${generationNonce}):`,
        `Deck: "${deckName}".`,
        topics.length > 0 ? `Core topics: ${topics.join(', ')}.` : '',
        `Create ${target.min}-${target.max} BRAND-NEW, STRICTLY UNIQUE atomic Anki cards.`,
        `Prioritize fresh angles emphasizing: ${focusAngle}.`,
        sourceText
          ? `Ground all new cards strictly in this source text while avoiding facts already tested in existing cards:\n${sourceText}`
          : 'Base the new cards on the same medical subject, deck title, topics, and clinical concepts reflected in the existing cards below.',
        existingPrompts.length > 0
          ? `DO NOT DUPLICATE, REPHRASE, OR REPEAT any of these existing card prompts (all ${existingPrompts.length} listed):\n- ${existingPrompts.join('\n- ')}`
          : '',
      ].filter(Boolean);

      const { response, parsedJson, modelLabel, switchedFrom } = await generateStructuredWithPool(
        null,
        {
          contents: { parts: [{ text: promptParts.join('\n\n') }] },
          systemInstruction,
          responseSchema: ankiCardsResponseSchema,
          validateJson: true,
        }
      );

      res.setHeader('Cache-Control', 'no-store');
      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        res.status(502).json({ error: 'No additional Anki cards could be generated.' });
        return;
      }

      const parsed = parsedJson ?? parseGeminiJsonSafe(rawText);
      const rawCards = Array.isArray(parsed.cards) ? parsed.cards : [];
      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      const seenKeys = new Set(existingPrompts.map((p) => normalizeAnkiKey(p)).filter(Boolean));
      const cards = rawCards
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => {
          const rawStyle = String(item.cardStyle || '').trim();
          const cardStyle =
            rawStyle === 'one_word' || rawStyle === 'fill_blank' || rawStyle === 'descriptive'
              ? rawStyle
              : 'descriptive';
          return {
            id: `anki_${suffix}_${idx}`,
            noteType: 'Basic',
            deckName,
            front: sanitizeAnkiFieldServer(String(item.front || '')),
            back: sanitizeAnkiFieldServer(String(item.back || '')),
            tags: defaultTags || sanitizeAnkiFieldServer(String(item.tags || '')).replace(/\s+/g, '_'),
            cardStyle,
          };
        })
        .filter((c) => {
          if (!c.front.length || !c.back.length) return false;
          const key = normalizeAnkiKey(c.front);
          if (!key || seenKeys.has(key)) return false;
          seenKeys.add(key);
          return true;
        });

      res.json({
        cards,
        topicRecalls: sanitizeTopicRecalls(parsed.topicRecalls, suffix),
        deckName,
        density,
        modelLabel,
        switchedFrom,
      });
    } catch (err: unknown) {
      console.error('[CliniDeck anki-cards/generate-more error]:', err);
      sendFormattedAiError(res, err);
    }
  }
);

app.post(
  '/api/topic-recall',
  aiAuthOrGuestGuard,
  aiRateLimiter,
  aiConcurrencyLimiter,
  async (req: Request, res: Response) => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
    const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
    const keyTopics = Array.isArray(req.body?.keyTopics)
      ? req.body.keyTopics.map((t: unknown) => String(t).trim()).filter(Boolean).slice(0, 30)
      : [];
    const snippets = Array.isArray(req.body?.snippets)
      ? req.body.snippets.map((s: unknown) => String(s).trim()).filter(Boolean).slice(0, 60)
      : [];

    if (!title && keyTopics.length === 0 && snippets.length === 0) {
      res.status(400).json({ error: 'Deck topics or study items are required to generate topic recall sheets.' });
      return;
    }

    const systemInstruction = [
      'You are an expert medical & rapid-recall educator.',
      'For each important topic in the study deck, create a structured active-recall sheet containing:',
      '- locationOrContext: where it is (anatomical location, course, or clinical context)',
      '- keyFacts: 3-6 ultra-concise, fact-dense bullets',
      '- mechanismOrFunction: how it works (physiology, mechanism of action, or pathophysiology)',
      '- keywords: 3-6 core recall trigger words/buzzwords',
      '- relatedKeywords: 3-6 related or differential concepts',
      'Stay strictly grounded in the provided deck content.',
    ].join(' ');

    const userPrompt = [
      title ? `Deck Title: ${title}` : '',
      subject ? `Subject: ${subject}` : '',
      summary ? `Summary: ${summary}` : '',
      keyTopics.length > 0 ? `Key Topics: ${keyTopics.join(', ')}` : '',
      snippets.length > 0 ? `Study Content Snippets:\n${snippets.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const { response, parsedJson, modelLabel } = await generateStructuredWithPool(null, {
      contents: { parts: [{ text: userPrompt }] },
      systemInstruction,
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          topicRecalls: {
            type: Type.ARRAY,
            items: topicRecallItemSchema,
          },
        },
        required: ['topicRecalls'],
      },
      validateJson: true,
    });

    res.setHeader('Cache-Control', 'no-store');
    const rawText = (response.text ?? '').trim();
    const parsed = parsedJson ?? (rawText ? parseGeminiJsonSafe(rawText) : {});
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const topicRecalls = sanitizeTopicRecalls(parsed.topicRecalls, suffix);

    res.json({ topicRecalls, modelLabel });
  } catch (err: unknown) {
    console.error('[CliniDeck topic-recall error]:', err);
    sendFormattedAiError(res, err);
  }
});

// Multer error handler
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: 'A single PDF page slice exceeded the 25 MB per-batch transfer cap.',
      });
      return;
    }
    res.status(400).json({ error: `File upload error: ${err.message}` });
    return;
  }
  next(err);
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    // When HMR/WebSocket is disabled in dev middleware mode, Vite still injects
    // `/@vite/client` into index.html and imports style helpers from it in CSS modules.
    // Serving a WebSocket-free ES module shim preserves dev CSS injection while
    // eliminating browser WebSocket connection errors.
    const noWsViteClientShim = `
const sheetsMap = new Map();

export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  }
  style.textContent = content;
}

export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}

export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}

export function injectQuery(url, queryToInject) {
  if (!url || (!url.startsWith('.') && !url.startsWith('/'))) return url;
  const [pathname, search] = url.split('?');
  const [cleanSearch, hash] = (search || '').split('#');
  const nextSearch = cleanSearch ? queryToInject + '&' + cleanSearch : queryToInject;
  return pathname + '?' + nextSearch + (hash ? '#' + hash : '');
}

export class ErrorOverlay {}
`.trim();

    app.get('/@vite/client', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(noWsViteClientShim);
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CliniDeck server listening on http://0.0.0.0:${PORT}`);
  });
}

export function __setGoogleCertsFetcherForTest(
  fetcher: (() => Promise<{ certs: Record<string, string>; maxAgeSec: number }>) | null
) {
  cachedGoogleCerts = null;
  lastForcedCertRefreshAt = 0;
  if (fetcher) {
    googleCertsFetcher = fetcher;
  } else {
    googleCertsFetcher = async () => {
      const res = await fetch(
        'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
      );
      if (!res.ok) {
        throw new Error('Failed to fetch Google public certificates');
      }
      const cacheControl = res.headers.get('cache-control') || '';
      const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
      const maxAgeSec = maxAgeMatch ? Number.parseInt(maxAgeMatch[1], 10) : 3600;
      const certs = (await res.json()) as Record<string, string>;
      return { certs, maxAgeSec };
    };
  }
}

export function __setGeminiClientFactoryForTest(
  factory: ((keyIndex?: number) => GoogleGenAI) | null
) {
  geminiClientFactoryForTest = factory;
}

export function __setTokenRevocationCheckerForTest(
  checker:
    | ((token: string, payload: Record<string, unknown>) => Promise<RevocationStatusResult>)
    | null
) {
  tokenRevocationCheckerForTest = checker;
}

export async function __resetAdminAppForTest() {
  const existing = getApps().find((a) => a.name === ADMIN_APP_NAME);
  if (existing) {
    await deleteApp(existing).catch(() => {});
  }
}

export function __resetServerStateForTest() {
  aiRateLimitMap.clear();
  adminRateLimitMap.clear();
  aiClientInFlightMap.clear();
  keyModelStateMap.clear();
  aiConcurrentInFlight = 0;
  cachedGoogleCerts = null;
  lastForcedCertRefreshAt = 0;
  tokenRevocationCheckerForTest = null;
  for (const m of MODEL_POOL) {
    m.cooldownUntil = 0;
    m.dailyExhaustedUntil = 0;
    m.consecutiveRateLimits = 0;
  }
}

export {
  app,
  aiAuthOrGuestGuard,
  aiRateLimiter,
  aiConcurrencyLimiter,
  adminRateLimiter,
  createSlidingWindowRateLimiter,
  verifyFirebaseIdToken,
  verifyFirebaseIdTokenDetailed,
  requireAdminAuth,
  parseGeminiJsonSafe,
  sanitizeExtractedPayload,
  formatApiError,
  scrubSensitiveStrings,
  aiRateLimitMap,
  MAX_RATE_LIMIT_ENTRIES,
  MODEL_POOL,
};

if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
