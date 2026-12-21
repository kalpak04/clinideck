import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  type Auth,
} from 'firebase/auth';
import {
  connectFirestoreEmulator,
  getFirestore,
  type Firestore,
} from 'firebase/firestore';

export interface FirebaseWebConfig {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
}

let runtimeConfig: FirebaseWebConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined,
  appId: import.meta.env.VITE_FIREBASE_APP_ID as string | undefined,
};

let runtimeLoadPromise: Promise<boolean> | null = null;

export function isFirebaseConfigured(): boolean {
  return Boolean(
    runtimeConfig.apiKey &&
      runtimeConfig.authDomain &&
      runtimeConfig.projectId &&
      runtimeConfig.appId
  );
}

/**
 * In Docker/Render deployments, `npm run build` runs before runtime env vars are injected.
 * Fetching `/api/public-config` hydrates the public Firebase Web App config at runtime.
 */
export async function ensureFirebaseInitialized(): Promise<boolean> {
  if (isFirebaseConfigured()) {
    return true;
  }
  if (!runtimeLoadPromise) {
    runtimeLoadPromise = (async () => {
      try {
        const res = await fetch('/api/public-config', { cache: 'no-store' });
        if (!res.ok) return false;
        const data = (await res.json()) as {
          firebase?: FirebaseWebConfig;
        };
        if (data?.firebase) {
          runtimeConfig = {
            apiKey: data.firebase.apiKey || runtimeConfig.apiKey,
            authDomain: data.firebase.authDomain || runtimeConfig.authDomain,
            projectId: data.firebase.projectId || runtimeConfig.projectId,
            storageBucket: data.firebase.storageBucket || runtimeConfig.storageBucket,
            messagingSenderId:
              data.firebase.messagingSenderId || runtimeConfig.messagingSenderId,
            appId: data.firebase.appId || runtimeConfig.appId,
          };
        }
        return isFirebaseConfigured();
      } catch {
        return false;
      }
    })();
  }
  return runtimeLoadPromise;
}

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedDb: Firestore | null = null;
let emulatorsConnected = false;

interface EmulatorConfig {
  authUrl?: string;
  firestoreHost?: string;
  firestorePort?: number;
}

function getEmulatorConfig(): EmulatorConfig | null {
  const isLocalHost =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  const winOverride =
    typeof window !== 'undefined'
      ? (window as unknown as { __CLINIDECK_FIREBASE_EMULATOR__?: EmulatorConfig }).__CLINIDECK_FIREBASE_EMULATOR__
      : undefined;

  if (winOverride && isLocalHost) {
    return winOverride;
  }

  if (import.meta.env.VITE_FIREBASE_USE_EMULATOR === 'true' && isLocalHost) {
    return {
      authUrl:
        (import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_URL as string | undefined) ||
        'http://127.0.0.1:9099',
      firestoreHost:
        (import.meta.env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST as string | undefined) ||
        '127.0.0.1',
      firestorePort: Number.parseInt(
        String(import.meta.env.VITE_FIREBASE_FIRESTORE_EMULATOR_PORT || '8080'),
        10
      ),
    };
  }
  return null;
}

export function getFirebaseServices(): {
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
  googleProvider: GoogleAuthProvider;
} | null {
  if (!isFirebaseConfigured()) {
    return null;
  }

  if (!cachedApp) {
    cachedApp = getApps().length > 0 ? getApps()[0] : initializeApp(runtimeConfig);
  }
  if (!cachedAuth) {
    cachedAuth = getAuth(cachedApp);
  }
  if (!cachedDb) {
    cachedDb = getFirestore(cachedApp);
  }

  if (!emulatorsConnected) {
    const emu = getEmulatorConfig();
    if (emu) {
      if (emu.authUrl) {
        connectAuthEmulator(cachedAuth, emu.authUrl, { disableWarnings: true });
      }
      if (emu.firestoreHost && emu.firestorePort) {
        connectFirestoreEmulator(cachedDb, emu.firestoreHost, emu.firestorePort);
      }
      emulatorsConnected = true;
    }
  }

  return {
    app: cachedApp,
    auth: cachedAuth,
    db: cachedDb,
    googleProvider: new GoogleAuthProvider(),
  };
}

/**
 * Checks admin status by calling the server-side /api/admin/status endpoint
 * which verifies the Firebase ID token and checks admin privileges server-side.
 * This is the secure replacement for the previous client-side admin email check.
 */
export async function checkAdminStatusServerSide(idToken: string): Promise<boolean> {
  try {
    const res = await fetch('/api/admin/status', {
      headers: { Authorization: `Bearer ${idToken}` },
      cache: 'no-store',
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { isAdmin?: boolean };
    return data?.isAdmin === true;
  } catch {
    return false;
  }
}

/**
 * Returns Authorization header with the signed-in user's Firebase ID token when available,
 * or empty object in Guest Mode.
 */
export async function getOptionalAuthHeaders(
  forceRefresh = false
): Promise<Record<string, string>> {
  const services = getFirebaseServices();
  if (!services?.auth.currentUser) return {};
  try {
    const token = await services.auth.currentUser.getIdToken(forceRefresh);
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
