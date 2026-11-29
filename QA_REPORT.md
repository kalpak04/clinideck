# CliniDeck QA & Security Engineering Report

**Date:** 2026-11-29  
**Workspace:** `/Users/kalpakpimpale/Documents/clinideck-—-neet-pg-study-workspace`  
**Stack:** React 19, TypeScript, Vite, Express.js, Google Gemini API (`@google/genai`), Firebase Auth & Firestore, IndexedDB, `pdf-lib`, Tailwind CSS  

---

## 1. Executive Summary & Final Verification

The CliniDeck application underwent full-stack QA testing, Playwright browser automation across five viewports (`1440×900`, `1280×800`, `768×1024`, `390×844`, `360×800`), isolated Vitest unit testing, and an application security audit.

| Check | Command | Result | Details |
| :--- | :--- | :--- | :--- |
| TypeScript check | `npm run lint` (`tsc --noEmit`) | **Passed** | 0 errors |
| Production build | `npm run build` (`vite build`) | **Passed** | Built `dist/` in 289ms |
| Unit test suite | `npm run test:unit` (`vitest run`) | **Passed** | **20 / 20** tests passed across 3 files |
| E2E browser & API suite | `npx playwright test` | **Passed** | **26 passed**, **1 skipped** (opt-in `RUN_LIVE_SMOKE=true` Gemini live test) |

Playwright HTML Report generated at: `playwright-report/index.html` (view with `npm run test:e2e:report`).

---

## 2. Confirmed Bugs & Fixes Applied

### Bug 1 — Unauthenticated Admin API Endpoints (CRITICAL SECURITY)
- **Symptom:** `/api/admin/models` and `/api/admin/reset-models` could be invoked directly by any unauthenticated client without credentials. Frontend-only admin checks (`AdminModal`) did not protect the server endpoints.
- **Root Cause:** `server.ts` registered both admin routes without authentication or authorization middleware.
- **Fix:** Added `requireAdminAuth` middleware in `server.ts` that enforces:
  1. `Authorization: Bearer <token>` (or optional configured `ADMIN_API_SECRET` header fallback), returning `401 Unauthorized` when missing.
  2. Cryptographic RS256 verification of Firebase ID tokens using Google's x509 public signing certificates (`crypto.createVerify('RSA-SHA256')`), audience/issuer validation, expiry verification, and admin authorization check (`admin: true` claim, `ADMIN_EMAILS`, or Firestore `admins/{uid}` check via REST), returning `403 Forbidden` for non-admin users.
  3. Updated `src/components/AdminModal.tsx` to attach the signed-in user's Firebase ID token (`Authorization: Bearer <idToken>`) on admin requests.
- **Regression Test:** `tests/e2e/api-security.spec.ts` (`Admin endpoints reject unauthenticated callers`).

### Bug 2 — Missing HTTP Security Headers & AI Endpoint Rate Limiting (SECURITY)
- **Symptom:** Server responses omitted baseline hardening headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`), and expensive AI generation routes lacked per-IP throttling.
- **Root Cause:** No security-header middleware or rate limiter was mounted in `server.ts`.
- **Fix:** Added security-header middleware and an in-memory per-IP sliding-window `aiRateLimiter` (`AI_RATE_LIMIT_PER_MIN`, default `60` requests/min) on `/api/extract-batch`, `/api/extract`, `/api/generate-more`, `/api/anki-cards`, and `/api/topic-recall`.
- **Regression Test:** `tests/e2e/api-security.spec.ts` (`GET /api/health returns ok: true and security headers`).

### Bug 3 — Q&A Bank "Marked" Filter Failed to Update List (FUNCTIONAL)
- **Symptom:** Toggling **Marked** in `QABankView` left previously unfiltered cards visible or failed to recompute filtered articles reliably.
- **Root Cause:** In `src/components/QABankView.tsx`, `onlyStarred` was omitted from the `filteredItems` `useMemo` dependency array, and clicking **Reset Filters** did not reset `onlyStarred` to `false`.
- **Fix:** Added `onlyStarred` to the `useMemo` dependency array and added `setOnlyStarred(false)` in **Reset Filters** (`src/components/QABankView.tsx`).
- **Regression Test:** `tests/e2e/study-modes.spec.ts` (`Q&A Bank: search, expand/collapse, mark revised, star & filter by Marked`).

### Bug 4 — Marked Vault Drill-Through Buttons Did Not Activate Marked Filter (FUNCTIONAL)
- **Symptom:** Clicking **Drill Flashcards** or **Test Marked MCQs** from `MarkedReviewView` switched tabs without consistently applying the `starred` filter to `FlashcardsView` or syncing `initialMarkedOnly` in `MCQQuizView`.
- **Root Cause:** `FlashcardsView` lacked an `initialFilter` prop/effect, `MCQQuizView` only read `initialMarkedOnly` on mount rather than syncing changes via `useEffect` (and did not reset `onlyStarred` across all clear-filter actions), and `src/App.tsx` did not pass the drill-through flags.
- **Fix:** Added `initialFilter?: FormatFilter` support to `src/components/FlashcardsView.tsx`, added `useEffect` synchronization and `setOnlyStarred(false)` resets in `src/components/MCQQuizView.tsx`, and wired `drillMarkedFlashcards` / `drillMarkedMcqs` in `src/App.tsx`.
- **Regression Test:** `tests/e2e/study-modes.spec.ts` (`Topics & Marked Vault: generate topic recall sheets, reveal/hide, and drill marked items`).

### Bug 5 — CSV Formula Injection With Leading Whitespace (SECURITY)
- **Symptom:** Cell values starting with whitespace before formula characters (e.g., `"  =CMD(...)"`) bypassed CSV formula sanitization.
- **Root Cause:** `sanitizeCsvCell` in `src/utils/storage.ts` only checked `/^[=+\-@\t]/` at index `0`.
- **Fix:** Updated the guard regex to `/^[\s]*[=+\-@\t]/` so formula prefixes preceded by whitespace are neutralized.
- **Regression Test:** `tests/unit/storage.test.ts` (`formatAnkiStandardCsv` formula-injection checks).

### Bug 6 — Tablet (`768×1024`) Header Navigation Horizontal Overflow (RESPONSIVE UI)
- **Symptom:** At `768px` width, `<header>` horizontal nav items plus deck title and buttons exceeded viewport width (`scrollWidth > clientWidth`).
- **Root Cause:** Desktop header nav used `hidden md:flex` (`768px+`), rendering both full desktop tabs and sidebar controls at Tablet width, plus duplicate `★ ` prefix inside the Marked Vault label.
- **Fix:** Raised desktop header nav breakpoint to `lg` (`hidden lg:flex` / `lg:hidden`) in `src/App.tsx` and removed duplicate literal `★ ` from `'Marked Vault'`.
- **Regression Test:** `tests/e2e/anki-auth-responsive.spec.ts` (`Responsive & dark/light layout check at Tablet (768x1024)`).

### Bug 7 — Mobile (`360×800`) Upload Tablist & Flashcard Confidence Bar Overflow (RESPONSIVE UI)
- **Symptom:**
  1. On `UploadStage`, the PDF/Notes mode switcher (`role="tablist"`) overflowed `360px` viewports.
  2. On `FlashcardsView`, the confidence buttons row (`Again (1)`, `Review (2)`, `Mastered (3)`) clipped past the right viewport edge at `360px` (`Mastered (3)` overflowed right boundary).
- **Root Cause:** Missing `flex-wrap` and `max-w-full` classes on the upload tablist (`src/components/UploadStage.tsx`) and confidence button bar (`src/components/FlashcardsView.tsx`).
- **Fix:** Added `max-w-full flex-wrap` + `sm:whitespace-nowrap` on the upload `tablist` in `src/components/UploadStage.tsx` and `flex-wrap` on the confidence rating container in `src/components/FlashcardsView.tsx`.
- **Regression Test:** `tests/e2e/anki-auth-responsive.spec.ts` (`Responsive & dark/light layout check at Mobile-360 (360x800)`).

### Bug 8 — Anki Creator UI & Validation Copy Claimed "500 MB" vs. 250 MB Cap (CONSISTENCY)
- **Symptom:** `AnkiCreatorView` error message and dropzone helper text referenced `500 MB` while `MAX_SINGLE_PDF_BYTES` enforces `250 MB` (`250 * 1024 * 1024`).
- **Root Cause:** Hardcoded `"500 MB"` strings in `src/components/AnkiCreatorView.tsx` (at file-size validation and dropzone hint).
- **Fix:** Updated both occurrences in `src/components/AnkiCreatorView.tsx` to `250 MB`.
- **Regression Test:** `tests/e2e/anki-auth-responsive.spec.ts` (`Anki Creator: PDF & text extraction...`).

---

## 3. Application Security Audit Findings

- **Admin Authorization:** Secured `/api/admin/models` and `/api/admin/reset-models` with fail-closed `requireAdminAuth` (Firebase RS256 ID token verification + admin claim / `ADMIN_EMAILS` / Firestore `admins/{uid}` check).
- **Secrets Handling (`/api/public-config` & `.env`):** Verified via E2E API test that `GET /api/public-config` returns only public Firebase Web SDK configuration (`VITE_FIREBASE_*` keys) and never exposes `GEMINI_API_KEY`, `GROQ_API_KEY`, or `ADMIN_API_SECRET`.
- **Firestore Rules (`firestore.rules`):** Inspected owner isolation (`request.auth.uid == userId`), client write lock on `admins/{adminUid}` (`allow write: if false`), and strict schema/size checks.
- **Upload & Payload Limits:** Verified malformed JSON, oversized plain-text notes (`400`), missing PDF payloads (`400`), and browser-side 250 MB PDF limit checks.
- **Dependency Audit (`npm audit --json`):** Reported 4 high-severity advisories, all transitive through `firebase` -> `@firebase/firestore` -> `@grpc/grpc-js` (not invoked by `server.ts`, which uses browser Firebase client SDK + REST/Node `crypto`).

---

## 4. Modified & Created Files

### Application Files Modified
- `package.json` (added `test`, `test:unit`, `test:e2e`, `test:e2e:report` scripts; added `vitest`, `@playwright/test`, `jsdom` devDependencies)
- `server.ts` (added `requireAdminAuth`, `aiRateLimiter`, security headers)
- `src/App.tsx` (wired Marked Vault drill-through props; adjusted header breakpoint to `lg`; moved `mergeSourceCoverage` export to `src/utils/pdfSlicer.ts`)
- `src/utils/pdfSlicer.ts` (exported `mergeSourceCoverage`)
- `src/utils/storage.ts` (hardened CSV formula injection guard against leading whitespace)
- `src/components/AdminModal.tsx` (sent `Authorization: Bearer <idToken>` on admin requests)
- `src/components/AnkiCreatorView.tsx` (aligned `250 MB` limit copy in error & dropzone UI)
- `src/components/FlashcardsView.tsx` (`initialFilter` prop sync; `flex-wrap` on confidence bar for 360px mobile)
- `src/components/MCQQuizView.tsx` (`initialMarkedOnly` `useEffect` sync & `onlyStarred` filter resets)
- `src/components/QABankView.tsx` (added `onlyStarred` to `filteredItems` deps & `Reset Filters`)
- `src/components/UploadStage.tsx` (added `flex-wrap max-w-full` on upload tablist for 360px mobile)

### Test Infrastructure & Documentation Created
- `vitest.config.ts`
- `playwright.config.ts`
- `tests/fixtures/mockData.ts`
- `tests/helpers/appHelpers.ts`
- `tests/unit/pdfSlicer.test.ts` (9 tests)
- `tests/unit/storage.test.ts` (9 tests)
- `tests/unit/cloudSync.test.ts` (2 tests)
- `tests/e2e/api-security.spec.ts` (6 tests)
- `tests/e2e/pdf-upload.spec.ts` (6 tests)
- `tests/e2e/study-modes.spec.ts` (4 tests)
- `tests/e2e/deck-import-export.spec.ts` (2 tests)
- `tests/e2e/anki-auth-responsive.spec.ts` (8 tests across Desktop, Laptop, Tablet, Mobile-390, Mobile-360, Anki Creator, Auth Modal, IndexedDB-blocked fallback)
- `tests/e2e/live-smoke.spec.ts` (1 optional `RUN_LIVE_SMOKE=true` test, skipped by default)
- `QA_REPORT.md`

---

## 5. Unresolved / Environmental Items

1. **Optional Live Gemini API Smoke Test:** `tests/e2e/live-smoke.spec.ts` is intentionally skipped unless `RUN_LIVE_SMOKE=true` is passed to avoid consuming live API quota during routine CI runs.
2. **Firebase Auth & Cloud Sync E2E Scope:** No local Firebase Auth/Firestore emulator was configured in the workspace; therefore browser E2E verifies `AuthModal` rendering, missing-config messaging, and client-side cloud-merge logic (`tests/unit/cloudSync.test.ts`) without hitting production Firebase accounts. Running Firebase Local Emulator Suite is recommended if full live sign-in/sign-out sync tests are desired in CI.
3. **Transitive `npm audit` Advisories:** Upgrading `firebase` when `@grpc/grpc-js` upstream patches land is recommended, though the vulnerable gRPC server dependency is not used by `server.ts`.

---

## 6. How to Run Tests & View Reports

```bash
# 1. TypeScript & Production Build
npm run lint
npm run build

# 2. Isolated Unit Tests (Vitest)
npm run test:unit

# 3. End-to-End Browser & API Security Suite (Playwright)
npm run test:e2e

# 4. View Interactive Playwright HTML Report
npm run test:e2e:report

# 5. Optional Live Gemini Smoke Test (uses local .env API keys)
RUN_LIVE_SMOKE=true npx playwright test tests/e2e/live-smoke.spec.ts
```
