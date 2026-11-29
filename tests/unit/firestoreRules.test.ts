// @vitest-environment node
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const rulesText = fs.readFileSync(rulesPath, 'utf8');

describe('Priority 3: Firestore Security Rules Verification', () => {
  it('enforces default-deny at root and blocks client writes to admins/{adminUid}', () => {
    expect(rulesText).toMatch(/match \/\{document=\*\*\}[\s\S]*?allow read, write: if false;/);
    expect(rulesText).toMatch(
      /match \/admins\/\{adminUid\}[\s\S]*?allow create, update, delete: if false;/
    );
  });

  it('enforces strict per-user ownership and admin override across users, studyDecks, ankiDecks & chunks', () => {
    expect(rulesText).toContain('return isAuthenticated() && request.auth.uid == userId;');
    expect(rulesText).toContain('match /users/{userId}');
    expect(rulesText).toContain('match /studyDecks/{deckId}');
    expect(rulesText).toContain('match /ankiDecks/{ankiDeckId}');
    expect(rulesText).toContain('match /chunks/{chunkId}');
    expect(rulesText).toContain("areImmutableFieldsUnchanged(['id', 'createdAt'])");
  });

  it('validates schema bounds, allowed fields, email format, and collection size limits', () => {
    expect(rulesText).toContain("isValidOptionalList('flashcards', 2000)");
    expect(rulesText).toContain("isValidOptionalList('qaItems', 2000)");
    expect(rulesText).toContain("isValidOptionalList('mcqs', 2000)");
    expect(rulesText).toContain('data.cards.size() <= 300');
    expect(rulesText).toContain("data.extractionDensity in ['standard', 'exhaustive', 'ultra_dense']");
    expect(rulesText).toContain('hasOnlyAllowedFields(');
  });

  const runLiveEmulator = process.env.RUN_FIREBASE_EMULATOR === 'true';

  describe.runIf(runLiveEmulator)('Live Firebase Auth + Firestore Emulator Integration', () => {
    const projectId = process.env.GCLOUD_PROJECT || 'clinideck-emulator';
    const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
    const fsHost = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
    const authBase = `http://${authHost}/identitytoolkit.googleapis.com/v1`;
    const fsBase = `http://${fsHost}/v1/projects/${projectId}/databases/(default)/documents`;

    async function signUpEmulatorUser(email: string, password: string) {
      const res = await fetch(`${authBase}/accounts:signUp?key=fake-api-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      });
      const json = (await res.json()) as { localId: string; idToken: string; email: string };
      if (!res.ok || !json.localId || !json.idToken) {
        throw new Error(`Emulator signUp failed: ${JSON.stringify(json)}`);
      }
      return json;
    }

    it('executes real Auth Emulator login, Admin SDK claims, token revocation, disabled accounts & backend guard', async () => {
      const { initializeApp: initClientApp, deleteApp: deleteClientApp } = await import(
        'firebase/app'
      );
      const {
        connectAuthEmulator,
        getAuth: getClientAuth,
        signInWithEmailAndPassword,
      } = await import('firebase/auth');
      const { initializeApp: initAdminApp, deleteApp: deleteAdminApp } = await import(
        'firebase-admin/app'
      );
      const { getAuth: getAdminAuth } = await import('firebase-admin/auth');
      const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');

      process.env.NODE_ENV = 'test';
      process.env.FIREBASE_PROJECT_ID = projectId;
      process.env.VITE_FIREBASE_PROJECT_ID = projectId;
      process.env.ALLOW_FIREBASE_EMULATOR = 'true';
      process.env.FIREBASE_AUTH_EMULATOR_HOST = authHost;
      process.env.FIRESTORE_EMULATOR_HOST = fsHost;
      process.env.ADMIN_EMAILS = '';

      const { __resetAdminAppForTest, __resetServerStateForTest, app } = await import('../../server');
      const { invokeExpressApp } = await import('../helpers/inProcessExpress');
      __resetServerStateForTest();
      await __resetAdminAppForTest();

      const adminTestApp = initAdminApp({ projectId }, `emu-admin-${Date.now()}`);
      const clientApp = initClientApp(
        { apiKey: 'fake-api-key', authDomain: 'localhost', projectId },
        `emu-client-${Date.now()}`
      );
      const clientAuth = getClientAuth(clientApp);
      connectAuthEmulator(clientAuth, `http://${authHost}`, { disableWarnings: true });

      const suffix = Date.now();
      const normalCreds = await signUpEmulatorUser(`bob_emu_${suffix}@test.local`, 'Pass1234!');
      const adminUserRecord = await getAdminAuth(adminTestApp).createUser({
        email: `admin_emu_${suffix}@test.local`,
        password: 'AdminPass123!',
        emailVerified: true,
      });
      await getAdminAuth(adminTestApp).setCustomUserClaims(adminUserRecord.uid, { admin: true });

      // 1. Real Firebase Client SDK sign-in (and invalid password rejection)
      await expect(
        signInWithEmailAndPassword(clientAuth, `bob_emu_${suffix}@test.local`, 'WrongPass!')
      ).rejects.toThrow();

      const normalUserCred = await signInWithEmailAndPassword(
        clientAuth,
        `bob_emu_${suffix}@test.local`,
        'Pass1234!'
      );
      const normalIdToken = await normalUserCred.user.getIdToken();

      const adminCred = await signInWithEmailAndPassword(
        clientAuth,
        `admin_emu_${suffix}@test.local`,
        'AdminPass123!'
      );
      const adminIdToken = await adminCred.user.getIdToken(true);

      // 2. Production mode MUST refuse unsigned emulator tokens even if emulator host is present
      process.env.NODE_ENV = 'production';
      const prodRejected = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${adminIdToken}` },
      });
      expect(prodRejected.status).toBe(401);

      // 3. Local emulator mode verifies real emulator tokens via Admin SDK
      process.env.NODE_ENV = 'test';
      const unauthStatus = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
      });
      expect(unauthStatus.status).toBe(401);

      const normalStatus = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${normalIdToken}` },
      });
      expect(normalStatus.status).toBe(200);
      expect(normalStatus.body.isAdmin).toBe(false);

      const normalModels = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/models',
        headers: { Authorization: `Bearer ${normalIdToken}` },
      });
      expect(normalModels.status).toBe(403);

      const adminStatus = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${adminIdToken}` },
      });
      expect(adminStatus.status).toBe(200);
      expect(adminStatus.body.isAdmin).toBe(true);

      const adminModels = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/models',
        headers: { Authorization: `Bearer ${adminIdToken}` },
      });
      expect(adminModels.status).toBe(200);

      // 4. Token revocation via Admin SDK -> existing token MUST be rejected (401)
      await getAdminAuth(adminTestApp).revokeRefreshTokens(adminUserRecord.uid);
      const revokedRes = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/models',
        headers: { Authorization: `Bearer ${adminIdToken}` },
      });
      expect(revokedRes.status).toBe(401);

      // 5. Re-authenticate to get fresh post-revocation token, then disable account -> MUST be rejected (401)
      const freshAdminCred = await signInWithEmailAndPassword(
        clientAuth,
        `admin_emu_${suffix}@test.local`,
        'AdminPass123!'
      );
      const freshAdminToken = await freshAdminCred.user.getIdToken(true);
      await getAdminAuth(adminTestApp).updateUser(adminUserRecord.uid, { disabled: true });
      const disabledRes = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${freshAdminToken}` },
      });
      expect(disabledRes.status).toBe(401);

      // Verify Firestore admins/{uid} doc-based admin check via Admin SDK
      await getAdminFirestore(adminTestApp).doc(`admins/${normalCreds.localId}`).set({ role: 'admin' });
      const promotedStatus = await invokeExpressApp(app, {
        method: 'GET',
        path: '/api/admin/status',
        headers: { Authorization: `Bearer ${normalIdToken}` },
      });
      expect(promotedStatus.status).toBe(200);
      expect(promotedStatus.body.isAdmin).toBe(true);

      await __resetAdminAppForTest();
      await deleteClientApp(clientApp);
      await deleteAdminApp(adminTestApp);
    });

    it('enforces real Firestore security rules (ownership, immutable fields, schema bounds, admin denial)', async () => {
      const suffix = Date.now();
      const alice = await signUpEmulatorUser(`alice_rules_${suffix}@test.local`, 'Pass1234!');
      const bob = await signUpEmulatorUser(`bob_rules_${suffix}@test.local`, 'Pass1234!');

      // Unauthenticated read denied
      const unauthRes = await fetch(`${fsBase}/users/${alice.localId}/studyDecks/d1`);
      expect(unauthRes.status).toBe(403);

      // Owner creates valid study deck
      const createRes = await fetch(`${fsBase}/users/${alice.localId}/studyDecks?documentId=d1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${alice.idToken}`,
        },
        body: JSON.stringify({
          fields: {
            id: { stringValue: 'd1' },
            title: { stringValue: 'Cardiology' },
            subject: { stringValue: 'Medicine' },
            createdAt: { stringValue: '2026-11-29T00:00:00.000Z' },
          },
        }),
      });
      expect(createRes.status).toBe(200);

      // Owner cannot mutate immutable createdAt
      const immutableUpdate = await fetch(`${fsBase}/users/${alice.localId}/studyDecks/d1`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${alice.idToken}`,
        },
        body: JSON.stringify({
          fields: {
            id: { stringValue: 'd1' },
            title: { stringValue: 'Cardiology Updated' },
            subject: { stringValue: 'Medicine' },
            createdAt: { stringValue: '2099-01-01T00:00:00.000Z' },
          },
        }),
      });
      expect(immutableUpdate.status).toBe(403);

      // Invalid extractionDensity enum rejected by schema rule
      const badSchema = await fetch(`${fsBase}/users/${alice.localId}/studyDecks?documentId=d_bad`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${alice.idToken}`,
        },
        body: JSON.stringify({
          fields: {
            id: { stringValue: 'd_bad' },
            title: { stringValue: 'Bad' },
            subject: { stringValue: 'Med' },
            createdAt: { stringValue: '2026-11-29T00:00:00.000Z' },
            extractionDensity: { stringValue: 'hacker_mode' },
          },
        }),
      });
      expect(badSchema.status).toBe(403);

      // Cross-user read & write denied
      const bobRead = await fetch(`${fsBase}/users/${alice.localId}/studyDecks/d1`, {
        headers: { Authorization: `Bearer ${bob.idToken}` },
      });
      expect(bobRead.status).toBe(403);

      const bobDelete = await fetch(`${fsBase}/users/${alice.localId}/studyDecks/d1`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${bob.idToken}` },
      });
      expect(bobDelete.status).toBe(403);

      // Client write to admins/{uid} denied
      const adminWrite = await fetch(`${fsBase}/admins/${bob.localId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bob.idToken}`,
        },
        body: JSON.stringify({ fields: { role: { stringValue: 'admin' } } }),
      });
      expect(adminWrite.status).toBe(403);
    });

    it('verifies cloud synchronization & Anki chunking between multiple isolated test users on live Firestore Emulator', async () => {
      const { initializeApp: initClientApp, deleteApp: deleteClientApp } = await import(
        'firebase/app'
      );
      const {
        connectAuthEmulator,
        getAuth: getClientAuth,
        signInWithEmailAndPassword,
      } = await import('firebase/auth');
      const {
        collection,
        connectFirestoreEmulator,
        doc,
        getDocs,
        getFirestore,
        orderBy,
        query,
        setDoc,
        writeBatch,
      } = await import('firebase/firestore');

      const suffix = Date.now();
      await signUpEmulatorUser(`alice_sync_${suffix}@test.local`, 'Pass1234!');
      await signUpEmulatorUser(`bob_sync_${suffix}@test.local`, 'Pass1234!');

      const appAlice = initClientApp(
        { apiKey: 'fake-api-key', authDomain: 'localhost', projectId },
        `sync-alice-${suffix}`
      );
      const appBob = initClientApp(
        { apiKey: 'fake-api-key', authDomain: 'localhost', projectId },
        `sync-bob-${suffix}`
      );

      const authAlice = getClientAuth(appAlice);
      const dbAlice = getFirestore(appAlice);
      connectAuthEmulator(authAlice, `http://${authHost}`, { disableWarnings: true });
      connectFirestoreEmulator(dbAlice, fsHost.split(':')[0], Number(fsHost.split(':')[1]));

      const authBob = getClientAuth(appBob);
      const dbBob = getFirestore(appBob);
      connectAuthEmulator(authBob, `http://${authHost}`, { disableWarnings: true });
      connectFirestoreEmulator(dbBob, fsHost.split(':')[0], Number(fsHost.split(':')[1]));

      const credAlice = await signInWithEmailAndPassword(
        authAlice,
        `alice_sync_${suffix}@test.local`,
        'Pass1234!'
      );
      const credBob = await signInWithEmailAndPassword(
        authBob,
        `bob_sync_${suffix}@test.local`,
        'Pass1234!'
      );

      // Alice writes her studyDeck + 2-chunk Anki deck
      await setDoc(doc(dbAlice, 'users', credAlice.user.uid, 'studyDecks', 'alice_d1'), {
        id: 'alice_d1',
        title: 'Alice Pharmacology',
        subject: 'Pharmacology',
        createdAt: '2026-11-29T10:00:00.000Z',
        updatedAt: '2026-11-29T10:00:00.000Z',
        flashcards: [],
        qaItems: [],
        mcqs: [],
        quizHistory: [],
      });

      const ankiBatch = writeBatch(dbAlice);
      ankiBatch.set(doc(dbAlice, 'users', credAlice.user.uid, 'ankiDecks', 'alice_a1'), {
        id: 'alice_a1',
        deckName: 'Alice Anki',
        defaultTags: 'pharma',
        cardCount: 260,
        chunkCount: 2,
        createdAt: '2026-11-29T10:00:00.000Z',
        updatedAt: '2026-11-29T10:00:00.000Z',
      });
      ankiBatch.set(
        doc(dbAlice, 'users', credAlice.user.uid, 'ankiDecks', 'alice_a1', 'chunks', 'chunk_0'),
        { chunkIndex: 0, cards: Array.from({ length: 250 }, (_, i) => ({ id: `c_${i}`, front: `F${i}`, back: `B${i}` })) }
      );
      ankiBatch.set(
        doc(dbAlice, 'users', credAlice.user.uid, 'ankiDecks', 'alice_a1', 'chunks', 'chunk_1'),
        { chunkIndex: 1, cards: Array.from({ length: 10 }, (_, i) => ({ id: `c_${250 + i}`, front: `F${250 + i}`, back: `B${250 + i}` })) }
      );
      await ankiBatch.commit();

      // Bob writes his isolated studyDeck
      await setDoc(doc(dbBob, 'users', credBob.user.uid, 'studyDecks', 'bob_d1'), {
        id: 'bob_d1',
        title: 'Bob Anatomy',
        subject: 'Anatomy',
        createdAt: '2026-11-29T10:05:00.000Z',
        updatedAt: '2026-11-29T10:05:00.000Z',
        flashcards: [],
        qaItems: [],
        mcqs: [],
        quizHistory: [],
      });

      // Verify strict multi-user isolation & chunk ordering
      const aliceDecksSnap = await getDocs(collection(dbAlice, 'users', credAlice.user.uid, 'studyDecks'));
      const bobDecksSnap = await getDocs(collection(dbBob, 'users', credBob.user.uid, 'studyDecks'));
      expect(aliceDecksSnap.docs.map((d) => d.id)).toEqual(['alice_d1']);
      expect(bobDecksSnap.docs.map((d) => d.id)).toEqual(['bob_d1']);

      const aliceChunksSnap = await getDocs(
        query(
          collection(dbAlice, 'users', credAlice.user.uid, 'ankiDecks', 'alice_a1', 'chunks'),
          orderBy('chunkIndex', 'asc')
        )
      );
      expect(aliceChunksSnap.docs.map((d) => d.id)).toEqual(['chunk_0', 'chunk_1']);

      // Bob attempting to read Alice's studyDecks via SDK MUST throw permission-denied
      await expect(
        getDocs(collection(dbBob, 'users', credAlice.user.uid, 'studyDecks'))
      ).rejects.toThrow();

      await deleteClientApp(appAlice);
      await deleteClientApp(appBob);
    });
  });
});
