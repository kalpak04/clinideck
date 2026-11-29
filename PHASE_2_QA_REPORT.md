# CliniDeck – Phase 2 QA, Security & Integration Audit Report

**Date:** 2026-11-29  
**Workspace:** `/Users/kalpakpimpale/Documents/clinideck-—-neet-pg-study-workspace`  
**Audit Scope:** Independent Phase 2 verification of Phase 1 QA changes (`QA_REPORT.md`, `git diff`, `server.ts`, `firestore.rules`, `src/**`), security hardening, dependency audit, Firebase emulator compatibility & auth/sync testing, deterministic Gemini/PDF integration, rate-limiting architecture, and feature coverage expansion.

---

## 1. Executive Summary & Final Verification

| Check | Command | Result | Details |
| :--- | :--- | :--- | :--- |
| TypeScript check | `npm run lint` (`tsc --noEmit`) | **Passed** | 0 errors |
| Production build | `npm run build` (`vite build`) | **Passed** | Built `dist/` in 252ms |
| Unit & server integration suite | `npm run test:unit` (`vitest run`) | **Passed** | **46 passed**, **1 skipped** (opt-in `RUN_FIREBASE_EMULATOR=true` live emulator test) across 6 files in 488ms |
| E2E browser & API suite | `npm run test:e2e` (`playwright test`) | **Passed** | **32 passed**, **1 skipped** (opt-in `RUN_LIVE_SMOKE=true` live Gemini smoke test) in 49.9s |

---

## 2. Independently Verified Security Findings (Priority 1 & Priority 5)

### 2.1 Firebase Authentication & Admin Authorization (`server.ts`)

| Verification Area | Initial Phase 1 State | Phase 2 Verification & Hardening |
| :--- | :--- | :--- |
| JWT signature validation | Verified via Node `crypto.createVerify('RSA-SHA256')` against Google x509 PEMs. | Confirmed strong RS256 verification; added non-empty 3-segment validation and real RSA-2048 integration tests. |
| Algorithm validation | Checked `header.alg !== 'RS256' \|\| !header.kid`. | Confirmed `alg: "none"`, `HS256`, and missing `kid` are rejected with `401`. |
| Key ID selection & cert rotation | Cached `securetoken@system` x509 certs for `max-age` (default 3600s); **failed to refresh on unknown `kid` mid-window**. | Fixed: unknown `kid` now triggers a debounced (`60s` cooldown) forced refresh of Google certs before failing (`tests/unit/serverAuthAndRateLimit.test.ts`). |
| Issuer & audience validation | Checked `aud === projectId` and `iss === https://securetoken.google.com/${projectId}`. | Confirmed wrong-project tokens return `401`. |
| Expiration & issued-at handling | Checked `exp > nowSec` only; **`iat`, `auth_time`, `nbf`, and `Number.isFinite` were unchecked**. | Fixed: now enforces finite `exp > nowSec`, `iat <= nowSec + 300`, `auth_time <= nowSec + 300`, and `nbf <= nowSec + 300` (if present). |
| Token subject validation | Checked `typeof payload.sub === 'string' && payload.sub`. | Hardened to reject whitespace-only `sub` and subjects `> 128` chars. |
| Admin claim validation | Checked `payload.admin === true`. | Verified strict boolean check; non-boolean or missing claim falls through safely. |
| `ADMIN_EMAILS` & email verification | **CRITICAL GAP:** Trusted `payload.email` against `ADMIN_EMAILS` / `VITE_ADMIN_EMAILS` **without checking `payload.email_verified === true`**. An unverified signup with an admin email could bypass admin authorization. | Fixed: `requireAdminAuth` now requires `payload.email_verified === true` for email-based authorization (`tests/unit/serverAuthAndRateLimit.test.ts`). |
| Firestore `admins/{uid}` validation | Queried `firestore.googleapis.com/v1/.../admins/${uid}` with caller Bearer token. | Verified; hardened to parse JSON document payload and optionally honor `FIRESTORE_EMULATOR_HOST` when set. |
| `ADMIN_API_SECRET` fallback | Used non-constant-time `adminSecret === providedSecret` and did not filter placeholder values. | Fixed: replaced with SHA-256 + `crypto.timingSafeEqual`, rejects placeholders (`MY_ADMIN_API_SECRET`, `changeme`), and added `adminRateLimiter` (`30 req/min`) to `/api/admin/*`. |
| Endpoints tested | `GET /api/admin/models`, `POST /api/admin/reset-models` | Tested all negative & positive cases locally against `app` without touching production data. |
| Revoked token handling | Not supported by stateless JWT verification. | Documented as remaining architectural limitation (see §3 & §2.2). |

### 2.2 Evaluation: Firebase Admin SDK (`verifyIdToken`) vs. Custom RS256 Implementation

- **What `firebase-admin` (`getAuth().verifyIdToken(token, checkRevoked)`) adds:**
  - Built-in validation of signature, `RS256`, `kid` rotation, `iss`, `aud`, `exp`, `iat`, `auth_time`, `sub`, and Firebase Auth Emulator tokens (`FIREBASE_AUTH_EMULATOR_HOST`).
  - Support for `checkRevoked: true`, which validates `auth_time >= tokensValidAfterTime` against Firebase Auth so revoked sessions are rejected immediately instead of remaining valid until `exp` (up to 1 hour).
- **Trade-offs in CliniDeck's current architecture:**
  - `checkRevoked: true` requires GCP Service Account credentials (`GOOGLE_APPLICATION_CREDENTIALS` / ADC), which CliniDeck's current `.env` and Docker setup do not provision.
  - Adding `firebase-admin` pulls a large server dependency tree (including `@google-cloud/firestore` and `@grpc/grpc-js`).
  - **Recommendation:** With the Phase 2 fixes (`email_verified === true`, `iat`/`auth_time` bounds, `kid`-rotation refresh, timing-safe secret comparison, admin rate limiting), the custom verifier is safe for single-instance deployments without service account keys. If immediate admin token revocation (`checkRevoked: true`) or native Firebase Auth Emulator server verification is required in production, migrate `requireAdminAuth` to `firebase-admin` with a provisioned service account.

### 2.3 Rate Limiting & Proxy Architecture (`server.ts`, Priority 5)

- **Sliding-window behavior:** `aiRateLimiter` (`AI_RATE_LIMIT_PER_MIN`, default `60 req/min`) and newly added `adminRateLimiter` (`ADMIN_RATE_LIMIT_PER_MIN`, default `30 req/min`) accurately track per-IP timestamps over a 60-second window and emit `429` with `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `Retry-After`, and dynamic `retryAfterSeconds`.
- **Proxy & client IP extraction bug fixed:** `server.ts` previously left Express `trust proxy` at its default (`false`). Behind a reverse proxy (Render, Cloud Run, Nginx), `req.ip` resolved to the proxy's internal IP for every user, causing all users to share a single global `60 req/min` bucket. `server.ts` now configures `trust proxy` to `1` in `NODE_ENV=production` (or configurable via `TRUST_PROXY=<hops|loopback|false>`) while avoiding `trust proxy: true` so clients cannot spoof `X-Forwarded-For` headers to bypass limits.
- **Unbounded Map growth fixed:** Added periodic stale-entry pruning when store size exceeds `500` IPs.
- **Multi-instance suitability:** Because CliniDeck already stores `MODEL_POOL` cooldowns and `geminiKeyCursor` in process memory, it targets a **single-instance deployment** (one Render/Docker container). For single-instance deployments, the in-memory sliding-window limiter is appropriate and does **not** warrant Redis. If scaled horizontally to multiple replicas, both rate limiting and `MODEL_POOL` state would need a shared store (e.g., Redis).

---

## 3. Remaining Vulnerabilities & Architectural Notes

1. **Stateless Token Revocation (`checkRevoked`):** Revoked Firebase ID tokens remain accepted by `/api/admin/*` until JWT `exp` (max 1 hour) unless migrated to `firebase-admin` `verifyIdToken(token, true)` with service-account credentials.
2. **Admin Email Exposure in `/api/public-config` & Client Bundle:** `GET /api/public-config` returns `adminEmails` (`VITE_ADMIN_EMAILS` / `ADMIN_EMAILS`) so the UI knows whether to render the Admin Console button. This discloses admin email addresses to unauthenticated callers. *Mitigation:* Prefer Firebase custom claims (`admin: true`) or `admins/{uid}` Firestore documents and stop exposing `ADMIN_EMAILS` in `/api/public-config`.
3. **Unauthenticated Public AI Endpoints:** `/api/extract-batch`, `/api/extract`, `/api/generate-more`, `/api/anki-cards`, and `/api/topic-recall` are rate-limited per IP (`60 req/min`) but do not require Firebase authentication, allowing anonymous callers within the IP rate limit to consume server Gemini quota.
4. **Upstream Transitive Dependency Advisories:** See §4 below (`@grpc/grpc-js <=1.13.5` pinned by `@firebase/firestore@4.20.0`).

---

## 4. Dependency Security Audit (Priority 2)

Executed `npm audit --json`, `npm audit --omit=dev`, `npm ls firebase @firebase/firestore @grpc/grpc-js`, and `npm explain @grpc/grpc-js`:

- **`npm audit` & `npm audit --omit=dev`:** Both report **4 high-severity vulnerabilities** (all in production dependency `firebase@13.4.0`, which is currently the `latest` release on npm).

| Advisory / Package | Installed Version | Patched Version | Dependency Path | Prod / Dev | Reachability & Bundle Impact |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **GHSA-m9gg-hp2v-232j** (`@grpc/grpc-js`, High, CVSS 7.4, CWE-295: `getAuthContext` unauthorized certs on gRPC server) | `1.9.16` | `>=1.13.6` (`1.13.7` / `1.14.7`) | `firebase@13.4.0` → `@firebase/firestore@4.20.0` (and `@firebase/firestore-compat@0.4.18`) → `@grpc/grpc-js@~1.9.0` | Production (`dependencies`) | **Not reachable.** `dist/` browser bundle uses WebChannel/Fetch (`rg -l "grpc-js" dist/` = 0 matches). `server.ts` does not import `firebase` or `@firebase/firestore` (uses native `fetch` + `crypto`). Even in Node, Firestore is a gRPC client, whereas the flaw affects gRPC servers. |
| **GHSA-f596-whhp-79r4** (`@grpc/grpc-js`, Low, CVSS 3.7, CWE-550: gRPC server error message leak) | `1.9.16` | `>=1.13.6` | Same as above | Production (`dependencies`) | **Not reachable** in browser bundle or `server.ts`. |
| `@firebase/firestore` | `4.20.0` | Upstream patch pending (`~1.9.0` pin) | `firebase@13.4.0` → `@firebase/firestore@4.20.0` | Production | Transitive rollup of `@grpc/grpc-js`. |
| `@firebase/firestore-compat` | `0.4.18` | Upstream patch pending | `firebase@13.4.0` → `@firebase/firestore-compat@0.4.18` | Production | Not imported by CliniDeck. |
| `firebase` | `13.4.0` | Upstream patch pending | Root `dependencies` | Production | `npm audit fix --force` proposes a breaking 4-major-version downgrade to `firebase@9.14.0`; **rejected** as unsafe/incompatible. |

**Conclusion:** No safe non-breaking upgrade exists on npm (`firebase@13.4.0` is already `latest`, and `@firebase/firestore@4.20.0` pins `@grpc/grpc-js` to `~1.9.0`). Forcing a cross-minor override (`>=1.13.6`) violates `@firebase/firestore`'s semver pin, while the vulnerable gRPC server code is completely absent from the browser bundle and unused by `server.ts`. Requires an upstream `@firebase/firestore` / `firebase` release updating `@grpc/grpc-js`.

---

## 5. Firebase Emulator & Auth/Sync Results (Priority 3)

- **Environment Compatibility Check:**
  - `java -version`: **Not installed** (`Unable to locate a Java Runtime`). The Firebase Firestore Emulator JAR requires a Java runtime, and `firebase` CLI (`firebase-tools`) is not installed globally.
  - **Custom Server Emulator Gap Noted:** `server.ts` `verifyFirebaseIdToken` rejects Firebase Auth Emulator ID tokens because the Auth Emulator mints unsigned `"alg": "none"` JWTs without `kid`. `server.ts` `admins/{uid}` REST fallback was updated to respect `FIRESTORE_EMULATOR_HOST` when set.
- **Emulator Setup Added:**
  - Created `firebase.json` pointing to `firestore.rules` (`auth` port `9099`, `firestore` port `8080`).
  - Updated `src/utils/firebase.ts` to connect `connectAuthEmulator` / `connectFirestoreEmulator` automatically on `localhost`/`127.0.0.1` when `VITE_FIREBASE_USE_EMULATOR=true` (or `window.__CLINIDECK_FIREBASE_EMULATOR__`), with zero impact on production.
  - Added opt-in live emulator rules test in `tests/unit/firestoreRules.test.ts` (`RUN_FIREBASE_EMULATOR=true`) and static rule invariant checks.
- **Executed Coverage (Mocked / In-Memory Harness + Real Browser `firebase/auth` SDK):**
  - `tests/e2e/auth-cloud-sync.spec.ts`: Tested invalid credentials (`INVALID_LOGIN_CREDENTIALS`), new user registration (`alice@clinideck.test`), sign-out wiping IndexedDB + `clinideck_active_uid`, switching users (`uid_alice` → `uid_bob`) wiping stale local decks, admin vs non-admin `Admin Console` visibility (`admin: true` claim), server `401` rejection on unsigned tokens, and expired token (`TOKEN_EXPIRED`) session sign-out on reload.
  - `tests/unit/cloudSync.test.ts`: Tested `syncStudyDeckToCloud`, `fetchStudyDecksFromCloud`, `deleteStudyDeckFromCloud`, `syncAnkiDeckToCloud` (including 520-card chunking into 3 chunks and stale chunk deletion when shrinking to 120 cards), `fetchAnkiDecksFromCloud`, `deleteAnkiDeckFromCloud`, `mergeStudyDecks`, `mergeAnkiDecks` (local-to-cloud merge, cloud-to-local restoration, duplicate handling), `checkUserIsAdmin`, `upsertUserProfileInCloud`, and per-UID path isolation.
  - `tests/unit/firestoreRules.test.ts`: Verified `firestore.rules` static invariants (root default-deny, `admins/{adminUid}` client write lock, `isOwner(userId)`, immutable `['id', 'createdAt']`, list caps `2000`/`300`, `extractionDensity` enum, email regex); live emulator block skipped because Java runtime is absent.

---

## 6. Gemini & PDF Integration Results (Priority 4)

- **Backend Integration (`tests/unit/serverGeminiAndPdf.test.ts`):** Deterministic mocked `GoogleGenAI` + real `pdf-lib` PDF bytes verified:
  - `POST /api/extract-batch` structured extraction with `sourceFile`, `pageNumber`, `mcqs`, `topicRecalls`.
  - Model pool rotation on `429 RESOURCE_EXHAUSTED` and `503 UNAVAILABLE` (`gemini-2.5-flash` → `gemini-2.5-flash-lite` → `gemini-3.1-flash-lite`).
  - Daily quota `429` (`quotaScope: 'daily'`, `retryable: false`).
  - Malformed AI responses: markdown-fenced JSON, trailing commas, truncated Anki JSON salvage, and unparseable responses returning `502` with `splitRecommended: true`.
  - Non-retryable `500` error formatting.
- **Browser PDF & Recovery Integration (`tests/e2e/pdf-upload.spec.ts` & `tests/e2e/coverage-gaps.spec.ts`):**
  - Verified multi-batch extraction, `429` daily-quota pause/resume, `500` partial failure & `Retry Failed`, user Pause/Resume/Stop & Keep, uncovered-page append pre-selection, AND **partial split recovery** (`502 splitRecommended` → left half `[1,2]` preserved when right half `[3,4]` fails → `Retry Failed` retries only `[3,4]` with zero duplicates).
- **Opt-In Live Smoke Test:** `tests/e2e/live-smoke.spec.ts` remains gated on `RUN_LIVE_SMOKE=true` (skipped during routine runs so zero live quota is consumed).

---

## 7. Feature Coverage Matrix (Priority 6)

| Feature | Existing Phase 1 Tests | Added in Phase 2 | Remaining Gaps | Priority | Test Mode |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **PDF upload** | `pdf-upload.spec.ts` (non-PDF, corrupted PDF, multi-PDF queue, page ranges) | `coverage-gaps.spec.ts` (Anki 250 MB copy) | Live 250 MB binary file upload performance | High | Browser E2E (real `pdf-lib`) |
| **PDF extraction** | `pdf-upload.spec.ts`, `pdfSlicer.test.ts` | `serverGeminiAndPdf.test.ts` (backend batch, 429/503/500/502), `coverage-gaps.spec.ts` (`splitRecommended` partial split recovery) | Live Gemini quota run (opt-in `live-smoke.spec.ts`) | Critical | Mocked AI + real PDF bytes |
| **Flashcards** | `study-modes.spec.ts` (flip, rate, shuffle, edit, add, expand, persist) | `coverage-gaps.spec.ts` (format filters, `Space` keyboard flip, mobile drill reset) | Keyboard `1`/`2`/`3` and `ArrowLeft`/`ArrowRight` assertions | High | Browser E2E |
| **Q&A Bank** | `study-modes.spec.ts` (expand, mark revised, star, Marked filter, search, reset) | Verified | Format filter pills (`Vignettes`/`One-Liners`) | Medium | Browser E2E |
| **MCQ Quiz** | `study-modes.spec.ts` (practice, timed exam `+4/-1`, submit, retry missed) | Verified | Quiz history clear/multi-attempt stats edge cases | Medium | Browser E2E |
| **Topics** | `study-modes.spec.ts` (generate recall sheets, active recall reveal) | `serverGeminiAndPdf.test.ts` (schema sanitization) | Topic search/keyword cross-navigation click | Medium | Mocked API + Browser E2E |
| **Marked Vault** | `study-modes.spec.ts` (drill flashcards & MCQs) | `coverage-gaps.spec.ts` (in-place flip, mark revised, search filter, 360px overflow fix) | Unstar inside Marked Vault + MCQ option click inside vault | High | Browser E2E |
| **Deck management** | `deck-import-export.spec.ts` (rename, cancel delete, delete) | `auth-cloud-sync.spec.ts` (user-switch wipe) | Multi-deck switching order | Medium | Browser E2E |
| **IndexedDB** | `storage.test.ts`, `anki-auth-responsive.spec.ts` (blocked fallback) | `auth-cloud-sync.spec.ts` (IDB clear on sign-out/user switch) | QuotaExceededError simulation | High | Unit + Browser E2E |
| **Firebase synchronization** | `cloudSync.test.ts` (2 merge helpers) | `cloudSync.test.ts` (full CRUD, 520-card chunking/cleanup, admin checks), `firestoreRules.test.ts` | Live Java Firestore Emulator execution (blocked by missing JRE) | Critical | Mocked Firestore + static rules + opt-in emulator |
| **Authentication** | `anki-auth-responsive.spec.ts` (modal open/close) | `serverAuthAndRateLimit.test.ts` (14 JWT/admin/rate tests), `auth-cloud-sync.spec.ts` (signup, invalid creds, expired token, isolation, admin UI) | Google OAuth popup flow | Critical | Real RS256 crypto + mocked Identity Toolkit |
| **Anki Creator** | `anki-auth-responsive.spec.ts`, `storage.test.ts` | `coverage-gaps.spec.ts` (`250 MB` copy), `serverGeminiAndPdf.test.ts` (`/api/anki-cards` rotation) | Multi-batch Anki PDF generation in browser | High | Mocked AI + Browser E2E |
| **Import/export** | `deck-import-export.spec.ts`, `storage.test.ts` (CSV formula guard) | `coverage-gaps.spec.ts` (`PrintSheet` + `window.print` trigger) | Legacy v1 JSON import compatibility | High | Unit + Browser E2E |
| **Responsive layouts** | `anki-auth-responsive.spec.ts` (5 viewports on Upload/Flashcards) | `coverage-gaps.spec.ts` (Mobile-360 across Q&A, MCQs, Marked tabs) | Landscape phone viewports | High | Browser E2E |
| **Dark/light themes** | `deck-import-export.spec.ts`, `anki-auth-responsive.spec.ts` | Verified | Print view color-contrast check | Low | Browser E2E |

---

## 8. Newly Identified Bugs & Fixes Applied

1. **Unverified Admin Email Bypass in `server.ts` (CRITICAL SECURITY — Fixed):**
   `requireAdminAuth` granted admin access to any Firebase user whose `payload.email` appeared in `ADMIN_EMAILS` / `VITE_ADMIN_EMAILS` without verifying `payload.email_verified === true`. Fixed to require `payload.email_verified === true`.
2. **Missing `iat`/`auth_time` Checks & Signing Key Rotation Gap in `server.ts` (SECURITY — Fixed):**
   `verifyFirebaseIdToken` did not check `iat`, `auth_time`, or `nbf`, did not validate `sub` length/whitespace, used `===` instead of `crypto.timingSafeEqual` for `ADMIN_API_SECRET`, and did not refresh Google x509 certs on unknown `kid` mid-cache window. All fixed and regression-tested.
3. **Daily Quota Misclassification on Binary PDFs in `server.ts` (FUNCTIONAL — Fixed):**
   `generateStructuredWithPool` computed `allDaily` and `soonest` across all 6 `MODEL_POOL` entries, including `gemma-3-27b-it` (`supportsJsonSchema: false`), which is skipped for binary PDFs. When all 5 PDF-capable models hit daily quota, `allDaily` evaluated `false` and returned `quotaScope: 'minute', retryAfterSeconds: 5`, causing an infinite retry loop. Fixed by computing cooling/daily status over `eligiblePool`.
4. **Reverse Proxy IP Collapsing & Unbounded Rate-Limiter Map in `server.ts` (SECURITY/RELIABILITY — Fixed):**
   `trust proxy` was unset (`false`), collapsing all users behind a proxy into one IP bucket; `aiRateLimitMap` never pruned stale IPs; `/api/admin/*` lacked rate limiting. Fixed with configurable `TRUST_PROXY` (`1` in prod), bounded map pruning, `Retry-After` headers, and `adminRateLimiter`.
5. **Partial Split Data Loss on `splitRecommended` in `src/App.tsx` (FUNCTIONAL — Fixed):**
   When `extractSliceResilient` halved a dense batch (`[1,2,3,4]` → `[1,2]` + `[3,4]`), if `[1,2]` succeeded and `[3,4]` failed, `[1,2]` was discarded and all 4 pages were queued for retry. Added `flushSliceResultToDeck` + `PartialSliceError` so completed left-half pages are saved immediately and only remaining pages are retried.
6. **Duplicate `500 MB` Copy Left Behind in `src/components/AnkiCreatorView.tsx` (CONSISTENCY — Fixed):**
   Phase 1's edit added `250 MB` strings without deleting the `500 MB` lines (lines 168 and 751), causing both limits to render simultaneously. Removed the stale `500 MB` lines.
7. **Mobile-360 Horizontal Overflow in `MarkedReviewView.tsx` & Stale Drill Filter in `App.tsx` / `AuthModal.tsx` (UI/UX — Fixed):**
   - `MarkedReviewView.tsx` category segmented control (`inline-flex` without `flex-wrap max-w-full`) overflowed `360px` mobile screens; fixed with `max-w-full flex-wrap gap-1` and `flex-wrap gap-2` on card footers.
   - Mobile mode switcher in `src/App.tsx` did not reset `drillMarkedFlashcards` / `drillMarkedMcqs` on tab change; fixed to match desktop navigation.
   - `AuthModal.tsx` retained `'signup'`/`'reset'` view and stale error banners after closing and reopening; fixed by resetting view/error/info on open.
8. **Truncated JSON Salvage Key Mismatch (Documented — Low):**
   `parseGeminiJsonSafe` in `server.ts` salvages truncated `{ "front": ..., "back": ... }` objects under `{ cards: salvagedCards }`, which fits `/api/anki-cards` but not `/api/extract-batch` (`flashcards`). Harmless in practice because `extract-batch` treats 0 flashcards with `502 splitRecommended` / empty payload, triggering smaller page slices.

---

## 9. Modified & Created Files

### Application & Config Files Modified/Created
- `server.ts` (auth hardening, key rotation, timing-safe secret check, `email_verified`, `eligiblePool` daily-quota fix, `TRUST_PROXY`, `adminRateLimiter`, bounded rate-limit cleanup, test hooks/exports)
- `src/App.tsx` (`PartialSliceError` partial-split preservation, mobile mode switcher drill-flag reset)
- `src/components/AnkiCreatorView.tsx` (removed duplicate `500 MB` error & dropzone strings)
- `src/components/MarkedReviewView.tsx` (Mobile-360 `flex-wrap max-w-full` overflow fixes)
- `src/components/AuthModal.tsx` (reset view & alerts on modal open)
- `src/utils/firebase.ts` (added opt-in `connectAuthEmulator` / `connectFirestoreEmulator` for local emulator testing)
- `firebase.json` (added Firebase Auth & Firestore emulator configuration referencing `firestore.rules`)

### Test Files Created/Expanded
- `tests/helpers/inProcessExpress.ts` (in-memory Express HTTP dispatcher for sandbox-safe server integration testing)
- `tests/unit/serverAuthAndRateLimit.test.ts` (14 tests covering Priority 1 JWT/admin security & Priority 5 rate limiting)
- `tests/unit/serverGeminiAndPdf.test.ts` (5 tests covering Priority 4 mocked Gemini & PDF endpoints)
- `tests/unit/cloudSync.test.ts` (expanded from 2 to 6 tests covering full cloud sync, Anki chunking/cleanup, admin resolution)
- `tests/unit/firestoreRules.test.ts` (3 structural rule tests + 1 opt-in live emulator test)
- `tests/e2e/auth-cloud-sync.spec.ts` (2 browser E2E tests covering registration, invalid creds, expired token, sign-out wipe, multi-user isolation, admin UI)
- `tests/e2e/coverage-gaps.spec.ts` (4 browser E2E tests covering partial split recovery, Marked Vault & PrintSheet, Anki 250 MB copy, Mobile-360 tabs & drill reset)
- `PHASE_2_QA_REPORT.md` (this report)

---

## 10. Final Test Execution Statistics

- **`npm run lint` (`tsc --noEmit`):** **0 errors**
- **`npm run build` (`vite build`):** **Passed** (`dist/` built in 252ms)
- **`npm run test:unit` (`vitest run`):** **6 files passed**, **46 tests passed**, **1 skipped** (`RUN_FIREBASE_EMULATOR=true` live emulator integration)
- **`npm run test:e2e` (`playwright test`):** **32 tests passed**, **1 skipped** (`RUN_LIVE_SMOKE=true` live Gemini smoke test) across 7 spec files
