import { test, expect, type Page } from '@playwright/test';
import { loadSampleDeck, resetBrowserStorage } from '../helpers/appHelpers';

interface MockUser {
  localId: string;
  email: string;
  password: string;
  emailVerified: boolean;
  displayName: string;
  idToken: string;
  refreshToken: string;
}

function makeFakeUnsignedJwt(
  uid: string,
  email: string,
  emailVerified = true,
  extraClaims: Record<string, unknown> = {}
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'https://securetoken.google.com/clinideck-e2e-test',
      aud: 'clinideck-e2e-test',
      sub: uid,
      user_id: uid,
      email,
      email_verified: emailVerified,
      iat: now,
      auth_time: now,
      exp: now + 3600,
      ...extraClaims,
    })
  ).toString('base64url');
  return `${header}.${payload}.`;
}

async function setupMockFirebaseAuthRoutes(page: Page) {
  const users = new Map<string, MockUser>();
  let currentTokenValid = true;

  const registerUser = (
    email: string,
    password: string,
    uid?: string,
    extraClaims: Record<string, unknown> = {}
  ): MockUser => {
    const localId = uid || `uid_${email.replace(/[^a-z0-9]/gi, '_')}`;
    const u: MockUser = {
      localId,
      email,
      password,
      emailVerified: true,
      displayName: email.split('@')[0],
      idToken: makeFakeUnsignedJwt(localId, email, true, extraClaims),
      refreshToken: `refresh_${localId}`,
    };
    users.set(email.toLowerCase(), u);
    return u;
  };

  // Pre-seed isolated test user Bob for multi-user isolation checks
  registerUser('bob@clinideck.test', 'Password123!', 'uid_bob_isolated');

  await page.route('**/api/public-config', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        firebase: {
          apiKey: 'fake-e2e-firebase-api-key',
          authDomain: 'clinideck-e2e-test.firebaseapp.com',
          projectId: 'clinideck-e2e-test',
          storageBucket: 'clinideck-e2e-test.appspot.com',
          messagingSenderId: '1234567890',
          appId: '1:1234567890:web:e2etest',
        },
      }),
    });
  });

  await page.route('**/api/admin/status', async (route) => {
    const authHeader = route.request().headers()['authorization'] || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token || !currentTokenValid) {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ isAdmin: false, error: 'Authentication required.' }),
      });
      return;
    }
    const found = Array.from(users.values()).find((u) => u.idToken === token);
    const isAdmin = found?.email === 'admin@clinideck.test';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ isAdmin }),
    });
  });

  await page.route('https://identitytoolkit.googleapis.com/**', async (route) => {
    const url = route.request().url();
    const body = (route.request().postDataJSON() || {}) as Record<string, string>;

    if (url.includes('accounts:signUp')) {
      const email = String(body.email || '').toLowerCase();
      if (users.has(email)) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'EMAIL_EXISTS' } }),
        });
        return;
      }
      const u = registerUser(email, body.password || 'Secret123!');
      currentTokenValid = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          idToken: u.idToken,
          email: u.email,
          refreshToken: u.refreshToken,
          expiresIn: '3600',
          localId: u.localId,
        }),
      });
      return;
    }

    if (url.includes('accounts:signInWithPassword')) {
      const email = String(body.email || '').toLowerCase();
      const u = users.get(email);
      if (!u || u.password !== body.password) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'INVALID_LOGIN_CREDENTIALS' } }),
        });
        return;
      }
      currentTokenValid = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          idToken: u.idToken,
          email: u.email,
          refreshToken: u.refreshToken,
          expiresIn: '3600',
          localId: u.localId,
          displayName: u.displayName,
          registered: true,
        }),
      });
      return;
    }

    if (url.includes('accounts:lookup')) {
      if (!currentTokenValid) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 400, message: 'TOKEN_EXPIRED' } }),
        });
        return;
      }
      const tok = body.idToken || '';
      const found = Array.from(users.values()).find((u) => u.idToken === tok);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          users: found
            ? [
                {
                  localId: found.localId,
                  email: found.email,
                  emailVerified: found.emailVerified,
                  displayName: found.displayName,
                },
              ]
            : [],
        }),
      });
      return;
    }

    if (url.includes('accounts:sendOobCode')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ email: body.email || '' }),
      });
      return;
    }

    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.route('https://securetoken.googleapis.com/**', async (route) => {
    if (!currentTokenValid) {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 400, message: 'TOKEN_EXPIRED' } }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  // Fail Firestore WebChannel fast in offline mock mode so tests remain deterministic & fast
  await page.route('https://firestore.googleapis.com/**', async (route) => {
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 403, message: 'Mocked offline Firestore' } }),
    });
  });

  return {
    expireToken: () => {
      currentTokenValid = false;
    },
    registerUser,
  };
}

test.describe('Priority 3: Authentication Lifecycle, Invalid Credentials & User Isolation', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserStorage(page);
  });

  test('supports user registration, invalid credentials error, sign-out wipe, and multi-user local isolation', async ({
    page,
  }) => {
    await setupMockFirebaseAuthRoutes(page);
    await page.reload();
    await loadSampleDeck(page);

    // 1. Attempt invalid login credentials first
    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await page.getByPlaceholder('you@example.com').fill('bob@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('WrongPass!');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.getByText(/Invalid email or password/i)).toBeVisible({ timeout: 10_000 });

    // 2. Register a brand-new isolated user Alice
    await page.getByRole('button', { name: /Create an account/i }).click();
    await page.getByPlaceholder('you@example.com').fill('alice@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('AlicePass123!');
    await page.getByRole('button', { name: 'Create Account', exact: true }).click();

    // Sidebar should now show Alice signed in
    await expect(page.locator('aside').getByText('alice@clinideck.test')).toBeVisible({
      timeout: 10_000,
    });
    // Local sample deck created before sign-in stays owned by Alice
    await expect(page.locator('aside ul li')).toHaveCount(1);

    // 3. Sign out -> must wipe local IndexedDB decks and clear active uid
    await page.getByRole('button', { name: /Sign Out/i }).click();
    await expect(page.getByRole('button', { name: /Sign In & Sync Decks/i })).toBeVisible();
    await expect(page.locator('aside ul li')).toHaveCount(0);
    const storedUidAfterSignOut = await page.evaluate(() =>
      localStorage.getItem('clinideck_active_uid')
    );
    expect(storedUidAfterSignOut).toBeNull();

    // 4. Simulate leftover stale deck in localStorage/IDB belonging to Alice, then sign in as Bob
    await loadSampleDeck(page);
    await expect(page.locator('aside ul li')).toHaveCount(1);
    await page.evaluate(() => localStorage.setItem('clinideck_active_uid', 'uid_alice_clinideck_test'));

    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await page.getByPlaceholder('you@example.com').fill('bob@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('Password123!');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();

    await expect(page.locator('aside').getByText('bob@clinideck.test')).toBeVisible({
      timeout: 10_000,
    });
    // Switching from Alice's cached UID to Bob MUST wipe Alice's leftover local deck!
    await expect(page.locator('aside ul li')).toHaveCount(0);
    const activeUidNow = await page.evaluate(() => localStorage.getItem('clinideck_active_uid'));
    expect(activeUidNow).toBe('uid_bob_isolated');
  });

  test('non-admin user does not see Admin Console while admin email user sees Admin Console and server enforces 401/403 + expired token handling', async ({
    page,
  }) => {
    const authMock = await setupMockFirebaseAuthRoutes(page);
    authMock.registerUser('admin@clinideck.test', 'AdminPass123!', 'uid_admin_user', {
      admin: true,
    });
    await page.reload();

    // Sign in as Bob (non-admin)
    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await page.getByPlaceholder('you@example.com').fill('bob@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('Password123!');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.locator('aside').getByText('bob@clinideck.test')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('button', { name: /Admin Console/i })).not.toBeVisible();

    // Sign out, then sign in as admin@clinideck.test
    await page.getByRole('button', { name: /Sign Out/i }).click();
    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await page.getByPlaceholder('you@example.com').fill('admin@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('AdminPass123!');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();

    await expect(page.getByRole('button', { name: /Admin Console/i })).toBeVisible({
      timeout: 10_000,
    });

    // Opening Admin Console with unsigned mock token must fail server RS256 check cleanly (401 -> toast)
    await page.getByRole('button', { name: /Admin Console/i }).click();
    await expect(page.getByRole('heading', { name: 'Admin Console' })).toBeVisible();
    await expect(page.getByRole('status')).toContainText(/Admin authorization failed/i);
    await page.getByRole('button', { name: /Close admin console/i }).click();

    // Simulate expired token on reload -> accounts:lookup returns TOKEN_EXPIRED, user is signed out
    authMock.expireToken();
    await page.reload();
    await expect(page.getByRole('button', { name: /Sign In & Sync Decks/i })).toBeVisible({
      timeout: 10_000,
    });
  });

  test('preserves unsynced study materials across failed sync, sign-out, account switch, and expired auth without leaking across users', async ({
    page,
  }) => {
    await setupMockFirebaseAuthRoutes(page);
    await page.reload();

    // 1. Guest loads a deck before signing in
    await loadSampleDeck(page);
    await expect(page.locator('aside ul li')).toHaveCount(1);

    // 2. Register as Alice while Firestore cloud sync fails (403)
    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await page.getByRole('button', { name: /Create an account/i }).click();
    await page.getByPlaceholder('you@example.com').fill('alice_preserve@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('AlicePass123!');
    await page.getByRole('button', { name: 'Create Account', exact: true }).click();
    await expect(page.locator('aside').getByText('alice_preserve@clinideck.test')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('aside ul li')).toHaveCount(1);

    // 3. Sign out even though cloud sync failed -> UI isolates (0 visible), unsynced deck preserved
    await page.getByRole('button', { name: /Sign Out/i }).click();
    await expect(page.locator('aside ul li')).toHaveCount(0);
    await expect(page.getByRole('status')).toContainText(/unsynced deck\(s\) remain safely preserved/i);

    // 4. Sign in as Bob -> Bob MUST NOT see Alice's preserved unsynced deck
    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await page.getByPlaceholder('you@example.com').fill('bob@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('Password123!');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.locator('aside').getByText('bob@clinideck.test')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('aside ul li')).toHaveCount(0);

    // 5. Sign out Bob and sign back in as Alice -> Alice's unsynced deck is restored!
    await page.getByRole('button', { name: /Sign Out/i }).click();
    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await page.getByPlaceholder('you@example.com').fill('alice_preserve@clinideck.test');
    await page.getByPlaceholder('At least 6 characters').fill('AlicePass123!');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.locator('aside').getByText('alice_preserve@clinideck.test')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('aside ul li')).toHaveCount(1);
  });
});
