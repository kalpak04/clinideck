# CliniDeck – Phase 3: Production Readiness Audit Report

**Date:** 2026-11-29  
**Workspace:** `/Users/kalpakpimpale/Documents/clinideck-—-neet-pg-study-workspace`  
**Audit Scope:** Closure of remaining production-readiness gaps identified in `QA_REPORT.md` and `PHASE_2_QA_REPORT.md` across Priorities 1–7, verified with Vitest, Playwright E2E, live Firebase Auth & Firestore Emulators, TypeScript typechecking, production Vite build, and `npm audit --json`.

---

## 1. Executive Summary & Final Build / Test Results

| Check | Command | Result | Exact Observed Output |
| :--- | :--- | :--- | :--- |
| TypeScript check | `npm run lint` (`tsc --noEmit`) | **Passed** | `0` errors |
| Production build | `npm run build` (`vite build`) | **Passed** | Built `dist/` (`1869` modules) in `280ms` |
| Unit & hardening suite | `npm run test:unit` (`vitest run`) | **Passed** | **7 files**, **61 passed**, **3 skipped** (live emulator tests gated by `RUN_FIREBASE_EMULATOR=true`) in `767ms` |
| Live Firebase Emulator suite | `XDG_CONFIG_HOME=/tmp/firebase-xdg .../firebase emulators:exec --only auth,firestore --project clinideck-emulator "RUN_FIREBASE_EMULATOR=true npx vitest run tests/unit/firestoreRules.test.ts"` | **Passed** | **6 / 6 passed** (`3` structural + `3` live Auth/Admin SDK/Firestore Rules/Multi-user sync tests) in `4.51s` |
| E2E browser & API suite | `npm run test:e2e` (`playwright test`) | **Passed** | **33 passed**, **1 skipped** (opt-in `RUN_LIVE_SMOKE=true` Gemini live smoke test) in `57.7s` |
| Dependency audit | `npm audit --json` | **Inspected** | `4` high entries (`1` root transitive package `@grpc/grpc-js@1.9.16`, `2` advisories, `0` runtime reachability) |

### Overall Production Readiness Verdict
- **Single-Instance Deployment (with `FIREBASE_SERVICE_ACCOUNT_JSON` / `GOOGLE_APPLICATION_CREDENTIALS`, `ADMIN_EMAILS`, `GEMINI_API_KEY`, `TRUST_PROXY=1`, and `REQUIRE_ADMIN_REVOCATION_CHECK=true` configured):** **Ready for controlled single-instance production** once environment secrets are provisioned via the host's Secret Manager.
- **Multi-Instance Horizontally Scaled Deployment (`>1` replica):** **Not yet ready without externalizing shared state** — rate-limit maps, concurrency counters, and `MODEL_POOL` cooldowns are in-memory per process (see §7).

---

## 2. Priority 1: Admin Email Exposure Removal & Protected `/api/admin/status`

### Issues Resolved
1. **Removed `adminEmails` from `GET /api/public-config`** (`server.ts`): `/api/public-config` now returns only public Firebase Web SDK configuration (`apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`).
2. **Removed `VITE_ADMIN_EMAILS` client-side exposure**:
   - Replaced `VITE_ADMIN_EMAILS` with server-only `ADMIN_EMAILS` in `.env` and `.env.example`.
   - Removed `runtimeAdminEmails` / `getRuntimeAdminEmails()` from `src/utils/firebase.ts`.
   - Removed `VITE_ADMIN_EMAILS` fallback from `server.ts` (server checks `ADMIN_EMAILS` only).
3. **Implemented Protected `GET /api/admin/status`** (`server.ts`):
   - Rate-limited with `adminRateLimiter`.
   - Verifies `Authorization: Bearer <idToken>` server-side via `verifyFirebaseIdTokenDetailed(..., { checkRevoked: true })`.
   - Returns `401` `{ isAdmin: false, error }` for unauthenticated, malformed, expired, revoked, or disabled callers (`503` if revocation backend is unavailable under strict mode).
   - Evaluates admin authorization server-side via `admin: true` custom claim, verified (`email_verified === true`) `ADMIN_EMAILS` match, or Firestore `admins/{uid}` document lookup, returning `200` `{ isAdmin: true | false }`.
4. **Updated Client Admin Check** (`src/utils/firebase.ts`, `src/utils/cloudSync.ts`): Added `checkAdminStatusServerSide(idToken)` and updated `checkUserIsAdmin` to query `/api/admin/status` rather than matching emails client-side.

### Verification Results
- `tests/unit/phase3SecurityAndHardening.test.ts`: Verified `/api/public-config` omits `adminEmails`, `/api/admin/status` returns `401` for unauthenticated/invalid tokens, `200 { isAdmin: false }` for normal users and unverified emails, and `200 { isAdmin: true }` for claim, verified email, and Firestore `admins/{uid}` admins.
- `tests/e2e/api-security.spec.ts`: Verified live dev server `/api/public-config` omits `adminEmails` and `/api/admin/status` returns `401` unauthenticated.

---

## 3. Priority 2: Gemini API Protection & Abuse Prevention

### Strategy & Controls Implemented
All 5 public AI endpoints (`POST /api/extract-batch`, `POST /api/extract`, `POST /api/generate-more`, `POST /api/anki-cards`, `POST /api/topic-recall`) now pass through a uniform 3-stage protection pipeline:

1. **Authentication & Explicit Guest Mode Policy (`aiAuthOrGuestGuard` in `server.ts`)**:
   - When `Authorization: Bearer <token>` is supplied (automatically attached by `getOptionalAuthHeaders()` in `src/App.tsx`, `src/components/UploadStage.tsx`, and `src/components/AnkiCreatorView.tsx` for signed-in users), the token is verified including revocation/disabled checks. Invalid, expired, forged, or revoked Bearer tokens are **rejected immediately with `401`** (never downgraded to guest).
   - When no `Authorization` header is supplied:
     - If `ALLOW_GUEST_AI=false`, callers are rejected with `401`.
     - If `ALLOW_GUEST_AI=true` (explicitly designed Guest Mode, default), callers are marked `isAuthenticatedAiCaller = false` and routed into tighter guest quotas.
2. **Differentiated Sliding-Window Rate Limiting (`aiRateLimiter`)**:
   - Keys buckets by `uid:<uid>` for authenticated callers (`AI_RATE_LIMIT_PER_MIN`, default `60/min`) and `guest:<ip>` for unauthenticated guests (`AI_GUEST_RATE_LIMIT_PER_MIN`, default `25/min`).
   - Returns HTTP `429` with `Retry-After`, `X-RateLimit-Limit`, `X-RateLimit-Remaining: 0`, and `{ error, retryable: true, retryAfterSeconds, quotaScope: 'minute' }`.
3. **Global & Per-Client Concurrency Limits (`aiConcurrencyLimiter`)**:
   - Enforces a global in-flight cap (`AI_MAX_CONCURRENT`, default `8`) and per-client in-flight caps (`AI_USER_MAX_CONCURRENT`, default `4`; `AI_GUEST_MAX_CONCURRENT`, default `2`).
   - Returns HTTP `429` with `Retry-After: 5` and `{ error, retryable: true, retryAfterSeconds: 5, quotaScope: 'concurrency' }`.
   - Slot release is guarded by an idempotent `released` flag hooked to `res.end`, `res.once('finish')`, and `res.once('close')` to prevent double-decrementing or slot leaks on aborted requests.
4. **Safe 429 Handling & Credential Isolation**:
   - All 5 AI routes now use `sendFormattedAiError(res, err)` so every endpoint consistently emits `Retry-After` headers and structured `{ error, retryable, retryAfterSeconds, quotaScope, splitRecommended }` JSON.
   - `scrubSensitiveStrings()` redacts `?key=...`, `AIza...`, `AQ....`, `gsk_...`, `sk-or-...`, and `Bearer ...` substrings before error messages leave the server.
   - Fixed `src/components/AnkiCreatorView.tsx` so `429` with `quotaScope: 'daily'` is **not** retried 6 times, and added fast concurrency-429 backoff (`3-15s`) in `src/App.tsx`.

### Verification Results
- `tests/unit/phase3SecurityAndHardening.test.ts`: Verified `ALLOW_GUEST_AI=false` (`401` guest / `200` authenticated), forged Bearer rejection (`401`), per-client + global concurrency caps (`429` + `Retry-After: 5` + slot release after completion), and credential redaction.
- `tests/unit/serverGeminiAndPdf.test.ts` & `tests/e2e/api-security.spec.ts`: Verified `429` `quotaScope: 'daily'`, model pool rotation, payload validation (`400`), and zero secret leakage.

---

## 4. Priority 3: Firebase Emulator Integration (Live Execution Results)

### Configuration & Production Guard
- **Firebase CLI Compatibility:** Verified `firebase-tools@15.37.0` (`XDG_CONFIG_HOME=/tmp/firebase-xdg` inside restricted sandboxes) with `firebase.json` configuring Auth Emulator (`127.0.0.1:9099`), Firestore Emulator (`127.0.0.1:8080`), `firestore.rules`, and `singleProjectMode: true`. Added `"test:emulator"` script in `package.json`.
- **Strict Production Isolation (`server.ts`):**
  - `isFirebaseEmulatorEnabled()` returns `false` unconditionally whenever `NODE_ENV === 'production'`.
  - Module startup deletes `FIREBASE_AUTH_EMULATOR_HOST`, `FIRESTORE_EMULATOR_HOST`, and `ALLOW_FIREBASE_EMULATOR` if detected under `NODE_ENV=production`.
  - Unsigned `alg: "none"` emulator tokens are accepted **only** when `NODE_ENV !== 'production'`, `ALLOW_FIREBASE_EMULATOR === 'true'`, and `FIREBASE_AUTH_EMULATOR_HOST` is explicitly set; under `NODE_ENV=production`, `verifyFirebaseIdTokenDetailed` returns `errorCode: 'emulator_forbidden'` (`401`).

### Actual Live Emulator Execution Results
Executed directly against running Auth (`127.0.0.1:9099`) and Firestore (`127.0.0.1:8080`) emulators via `firebase emulators:exec --only auth,firestore --project clinideck-emulator`:

- **Auth Emulator & Admin SDK (`tests/unit/firestoreRules.test.ts` — 2253ms / 4121ms):**
  - Created real isolated users via Auth Emulator and Firebase Client SDK (`signInWithEmailAndPassword`), confirmed wrong password rejection.
  - Provisioned custom `{ admin: true }` claim and `admins/{uid}` document via `firebase-admin`.
  - Confirmed `NODE_ENV=production` rejects real emulator ID tokens (`401`).
  - Confirmed local emulator mode returns `401` unauthenticated, `200 { isAdmin: false }` / `403` for normal user, and `200 { isAdmin: true }` / `200` for admin on `/api/admin/status` and `/api/admin/models`.
  - Executed live `getAdminAuth().revokeRefreshTokens(uid)` -> pre-revocation ID token rejected (`401`).
  - Executed live `getAdminAuth().updateUser(uid, { disabled: true })` -> fresh ID token rejected (`401`).
- **Real Firestore Security Rules (`tests/unit/firestoreRules.test.ts` — 101ms):**
  - Unauthenticated read to `/users/{alice}/studyDecks/d1` -> `403`.
  - Owner create of valid study deck -> `200`.
  - Owner mutation of immutable `createdAt` -> `403`.
  - Invalid `extractionDensity` enum -> `403`.
  - Cross-user read & delete by Bob -> `403`.
  - Client privilege-escalation write to `/admins/{bob}` -> `403`.
- **Multi-User Cloud Synchronization (`tests/unit/firestoreRules.test.ts` — 198ms):**
  - Isolated Alice and Bob Firebase Client SDK instances connected to Auth + Firestore emulators wrote per-user `studyDecks` and 2-chunk (`260`-card) `ankiDecks` (`chunk_0`, `chunk_1`).
  - Verified ordered chunk reads, strict per-user read results, and `permission-denied` rejection when Bob queried Alice's `studyDecks` collection.

---

## 5. Priority 4: Admin Token Revocation & Firebase Admin SDK Evaluation

### Evaluation & Chosen Architecture
- **Migrated to `firebase-admin@14.5.1`** (`firebase-admin/app`, `firebase-admin/auth`, `firebase-admin/firestore`) for administrative verification and emulator integration, paired with hardened RS256 verification and Identity Toolkit fallback when service-account credentials are absent:
  1. **When Admin SDK credentials are configured (`FIREBASE_SERVICE_ACCOUNT_JSON`, `GOOGLE_APPLICATION_CREDENTIALS`, or GCP ADC) or Auth Emulator is explicitly enabled:**
     - Emulator mode calls `getAdminAuth().verifyIdToken(token, true)` (enforces emulator Auth state, revocation, and disabled accounts).
     - Production credentialed mode performs RS256 verification + `getAdminAuth().getUser(uid)` to enforce `userRecord.disabled === false` and `payload.auth_time * 1000 >= Date.parse(userRecord.tokensValidAfterTime)`.
  2. **When Admin SDK service-account credentials are not configured (e.g., PaaS deploy with only Firebase Web config):**
     - `checkTokenRevocationViaIdentityToolkit()` calls `accounts:lookup` with `{ idToken }` against `identitytoolkit.googleapis.com/v1`, detecting `USER_DISABLED`, `TOKEN_EXPIRED`, `INVALID_ID_TOKEN`, `USER_NOT_FOUND`, and `validSince`.
  3. **Fail-Closed Policy on Admin Endpoints:**
     - Under `NODE_ENV=production` or `REQUIRE_ADMIN_REVOCATION_CHECK=true`, if revocation status cannot be verified (`unavailable`), `/api/admin/status`, `/api/admin/models`, and `/api/admin/reset-models` fail closed with `503` instead of falling back to stateless JWT acceptance.

### Security Test Results
- `tests/unit/phase3SecurityAndHardening.test.ts`: Verified `401` rejection for revoked tokens and disabled accounts across all 3 admin endpoints, `503` fail-closed behavior when revocation backend is unavailable, and `401` rejection of unsigned emulator tokens in production.
- `tests/unit/firestoreRules.test.ts`: Verified live `revokeRefreshTokens` and `updateUser({ disabled: true })` against the Firebase Auth Emulator.

---

## 6. Priority 5: Local Data Preservation

### Findings & Fixes (`src/utils/storage.ts`, `src/utils/cloudSync.ts`, `src/App.tsx`)
Previously, IndexedDB used a single unscoped store (`clinideck_db` v2) and called `clearAllLocalDecksAndAnki()` unconditionally on sign-out and account switching, while cloud sync errors were swallowed silently (`catch(() => {})`) and `handleSignOut` could hang waiting on unreachable Firestore writes.

Implemented fixes:
1. **Owner-Scoped IndexedDB v3 (`src/utils/storage.ts`):**
   - Added `scoped_decks` and `scoped_anki_decks` object stores keyed by `${scope}::${id}` (`guest` vs `user:${uid}`) with automatic one-time migration of legacy v2 / `localStorage` records.
   - Scoped `localStorage` fallback keys (`clinideck_decks_v1__${scope}`, `clinideck_anki_decks_v1__${scope}`) for environments where IndexedDB is blocked.
2. **Non-Destructive Cleanup (`clearSyncedDecksForScope`):**
   - Sign-out and account switching now delete **only** `syncPending: false` records for the leaving account, preserving any `syncPending: true` study and Anki decks safely in that account's isolated scope without exposing them to guests or other users.
   - Added `Promise.race` `750ms` bounded pre-signout flush in `handleSignOut` (fixing a real UI hang observed during Playwright testing when Firestore returned `403` / offline backoff).
3. **Expired Authentication & Failed Sync Isolation (`src/App.tsx`, `src/utils/cloudSync.ts`):**
   - When `onAuthStateChanged(null)` fires unexpectedly (session expired/revoked rather than user-initiated sign-out) while `clinideck_active_uid` was set, the UI isolates to `guest` scope (protecting account privacy), **never deletes** `user:${expiredUid}` local decks, and notifies the user how many unsynced decks remain safely preserved locally.
   - Failed cloud deletions are queued in `clinideck_pending_deletes_v1__${scope}` so deleted decks are not resurrected on reconnect.
   - Updated `mergeStudyDecks` to honor `pendingLocalIds` and `updatedAt` timestamps so offline card ratings/stars/renames are preserved even when card counts match cloud.

### Data Preservation Regression Test Results
- `tests/unit/storage.test.ts`: Verified per-scope isolation (`guest`, `user:alice`, `user:bob`) and verified `clearSyncedDecksForScope` removes synced decks while retaining `syncPending: true` Study & Anki decks.
- `tests/unit/cloudSync.test.ts`: Verified `mergeStudyDecks` retains pending local ratings/stars/renames over stale cloud copies with equal card counts.
- `tests/e2e/auth-cloud-sync.spec.ts`: Verified end-to-end browser workflow where Guest loads a deck, signs up as Alice while Firestore fails (`403`), signs out cleanly (`0` visible in sidebar + preservation toast), signs in as Bob (`0` visible — strict isolation), and signs back in as Alice (`1` deck restored).

---

## 7. Priority 6: Deployment Architecture Review

### Findings
1. **`TRUST_PROXY` Configuration (`server.ts`):**
   - `resolveTrustProxyConfig()` defaults to `1` in `NODE_ENV=production` and `false` in development, accepts numeric hop counts or Express subnet keywords (`loopback`, `linklocal`, `uniquelocal`), and explicitly clamps unsafe `TRUST_PROXY=true` down to `1` hop with a security warning so clients cannot spoof `X-Forwarded-For`.
2. **Deployment Proxy Topology (`Dockerfile`):**
   - `Dockerfile` exposes port `3000` (`ENV NODE_ENV=production`, `CMD ["npm", "start"]`), assuming a single-hop TLS-terminating reverse proxy (e.g., Cloud Run, Render, Fly.io, Nginx) in front of the container. Note: `Dockerfile` runs `npm install` rather than `npm ci`; switching to `npm ci` is recommended for reproducible builds.
3. **Bounded Rate-Limit Stores (`server.ts`):**
   - Added `MAX_RATE_LIMIT_ENTRIES = 10_000` FIFO eviction cap after expired-entry sweeping, plus a `60_000ms` unreferenced background cleanup timer (`setInterval(...).unref()`), preventing unbounded map memory growth under high-cardinality IP floods.
4. **Multi-Instance Behavior (`aiRateLimitMap`, `adminRateLimitMap`, `aiClientInFlightMap`, `MODEL_POOL`):**
   - All rate-limit maps, concurrency counters, and `MODEL_POOL` cooldown timestamps (`cooldownUntil`, `dailyExhaustedUntil`, `consecutiveRateLimits`) are **process-local in-memory state**.
   - **Impact:** In single-instance deployments, limits and pool cooldowns are exact. In multi-instance horizontal scaling (`N` replicas), effective limits scale by `N` and model cooldowns are learned independently per replica. Shared Redis/Upstash backing is recommended prior to enabling multi-instance autoscaling.
5. **Production Environment Variables (`.env.example`):**
   - Documented `ADMIN_EMAILS`, `ADMIN_API_SECRET`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `REQUIRE_ADMIN_REVOCATION_CHECK="true"`, `ALLOW_GUEST_AI`, `AI_RATE_LIMIT_PER_MIN`, `AI_GUEST_RATE_LIMIT_PER_MIN`, `AI_MAX_CONCURRENT`, `AI_USER_MAX_CONCURRENT`, `AI_GUEST_MAX_CONCURRENT`, and `TRUST_PROXY="1"`.
   - Verified `npm run build` produces a runtime-agnostic static bundle (`dist/`) that hydrates public Firebase Web config dynamically from `/api/public-config`.

---

## 8. Priority 7: Dependency Audit (`npm audit --json`)

Re-ran `npm audit --json` after installing `firebase-admin@14.5.1` (`420` total packages audited; `503` graph metadata entries: `298` prod, `77` dev, `149` optional):

- **Total reported vulnerabilities:** `4` high entries (`0` critical, `0` moderate, `0` low in summary; `1` underlying low advisory nested inside `@grpc/grpc-js`).
- **Root vulnerable package & advisories:**
  - Package: `@grpc/grpc-js@1.9.16` (vulnerable range `<=1.13.5`, patched in `>=1.13.6`).
  - Advisory 1: **GHSA-m9gg-hp2v-232j** (High, CVSS `7.4`, CWE-295) — *"In certain configurations, getAuthContext can return unauthorized certificates as though they were authorized"* (gRPC server TLS `getAuthContext`).
  - Advisory 2: **GHSA-f596-whhp-79r4** (Low, CVSS `3.7`, CWE-550) — *"The server transmits some error messages thrown by method handlers to the client in status messages"* (gRPC server handler error leakage).
- **Affected dependency path (inflates `1` package to `4` audit entries):**
  - `firebase@13.4.0` (direct) → `@firebase/firestore@4.20.0` (pins `"@grpc/grpc-js": "~1.9.0"`) → `@grpc/grpc-js@1.9.16` (plus `@firebase/firestore-compat`).
  - Note: `firebase-admin@14.5.1` resolves **`@grpc/grpc-js@1.14.7`** (already patched `>=1.13.6`).
- **Actual runtime reachability:** **Not reachable.**
  - Frontend browser bundle (`src/**`) uses `@firebase/firestore`'s browser WebChannel/HTTP transport (`@grpc/grpc-js` is Node-only and excluded from browser builds).
  - Backend (`server.ts`) does not import `firebase` or `@firebase/firestore`; it uses `firebase-admin@14.5.1` (`@grpc/grpc-js@1.14.7`) and HTTPS `fetch`.
  - Both advisories apply to gRPC **server** setups rather than client-only Firestore usage.
- **Patched versions & override policy:**
  - `firebase@13.4.0` is already the `latest` release; `npm audit fix --force` recommends an unsafe breaking downgrade to `firebase@9.14.0` (`isSemVerMajor: true`).
  - No `package.json` `overrides` were added to force `@grpc/grpc-js` across minor boundaries inside `@firebase/firestore` (`~1.9.0`), avoiding unsafe dependency overrides.

---

## 9. Updated Test Coverage & Modified Files

### Modified Application & Configuration Files
- `server.ts` — Protected `/api/admin/status`, removed `adminEmails` from `/api/public-config`, removed `VITE_ADMIN_EMAILS` lookup, integrated `firebase-admin` token revocation & disabled account verification, production emulator guard, `aiAuthOrGuestGuard`, `aiConcurrencyLimiter` (global + per-client), differentiated guest/user rate limits, bounded rate-limit store + periodic sweep, `resolveTrustProxyConfig`, `scrubSensitiveStrings`, `sendFormattedAiError`.
- `src/utils/firebase.ts` — Removed `runtimeAdminEmails` / `getRuntimeAdminEmails()`, added `checkAdminStatusServerSide()` and `getOptionalAuthHeaders()`.
- `src/utils/cloudSync.ts` — Updated `checkUserIsAdmin()` to call `/api/admin/status`; enhanced `mergeStudyDecks()` with `pendingLocalIds` and `updatedAt` timestamp conflict resolution.
- `src/utils/storage.ts` — Upgraded IndexedDB to v3 owner-scoped stores (`scoped_decks`, `scoped_anki_decks`), added legacy v2 migration, `clearSyncedDecksForScope()`, `markDeckSyncStatusInDb()`, `getUnsyncedDecksForScope()`, and scoped `localStorage` fallbacks.
- `src/types/study.ts` — Added optional `updatedAt?: string` to `StudyDeck`.
- `src/App.tsx` — Integrated owner-scoped storage, expired-auth isolation + preservation alerts, offline deletion queue, `750ms`-bounded pre-signout cloud flush, `getOptionalAuthHeaders()` on AI calls, and concurrency `429` backoff.
- `src/components/UploadStage.tsx` & `src/components/AnkiCreatorView.tsx` — Attached `getOptionalAuthHeaders()`; fixed `AnkiCreatorView.tsx` so daily-quota `429` is not retried endlessly.
- `.env` & `.env.example` — Replaced `VITE_ADMIN_EMAILS` with server-only `ADMIN_EMAILS` and documented security/concurrency/proxy environment variables.
- `package.json` — Added `firebase-admin` dependency and `test:emulator` script.

### Created & Expanded Test Suites
- `tests/unit/phase3SecurityAndHardening.test.ts` (**12 new tests**) — Covers Priority 1 (`/api/public-config`, `/api/admin/status`), Priority 2 (`ALLOW_GUEST_AI`, forged Bearer rejection, per-client & global concurrency `429`, credential scrubbing), Priority 4 (revoked tokens, disabled accounts, fail-closed `503`, production emulator token rejection), and Priority 6 (`TRUST_PROXY` resolution, bounded rate-limit map).
- `tests/unit/firestoreRules.test.ts` (**6 tests: 3 structural + 3 live emulator tests**) — Covers live Auth Emulator, Admin SDK claims/revocation/disabled accounts, backend emulator guard, real `firestore.rules` enforcement, and multi-user cloud synchronization & chunking.
- `tests/unit/storage.test.ts` (**expanded from 9 to 11 tests**) — Added owner-scoped isolation and `clearSyncedDecksForScope` unsynced data preservation tests.
- `tests/unit/cloudSync.test.ts` (**expanded from 6 to 7 tests**) — Updated admin test for server-side `/api/admin/status` delegation and added offline edit preservation test in `mergeStudyDecks`.
- `tests/e2e/api-security.spec.ts` (**6 tests**) — Added `/api/public-config` `adminEmails` absence assertion and `/api/admin/status` `401` check.
- `tests/e2e/auth-cloud-sync.spec.ts` (**expanded from 2 to 3 tests**) — Updated mocks to remove `adminEmails` from `/api/public-config` and added full browser E2E regression test for failed-sync preservation across sign-out, Bob isolation, and Alice restoration.

---

## 10. How to Re-Run Verification

```bash
# Typecheck & Production Build
npm run lint
npm run build

# Unit & Server Security/Hardening Tests
npm run test:unit

# Live Firebase Auth + Firestore Emulator Suite
npm run test:emulator

# End-to-End Browser & API Security Suite
npm run test:e2e
```
