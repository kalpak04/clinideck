import React, { useEffect, useState } from 'react';
import {
  X,
  Mail,
  Lock,
  Loader2,
  AlertCircle,
  CheckCircle2,
  ShieldCheck,
  Cloud,
} from 'lucide-react';
import {
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
} from 'firebase/auth';
import {
  ensureFirebaseInitialized,
  getFirebaseServices,
  isFirebaseConfigured,
} from '../utils/firebase';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'info' | 'error') => void;
}

type AuthView = 'signin' | 'signup' | 'reset';

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  onNotify,
}) => {
  const [view, setView] = useState<AuthView>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [configured, setConfigured] = useState(() => isFirebaseConfigured());

  useEffect(() => {
    if (!isOpen) return;
    setView('signin');
    setError(null);
    setInfo(null);
    void ensureFirebaseInitialized().then((ready) => {
      setConfigured(ready);
    });
  }, [isOpen]);

  if (!isOpen) return null;

  const formatAuthError = (err: unknown): string => {
    const code =
      typeof err === 'object' && err && 'code' in err
        ? String((err as { code: unknown }).code)
        : '';
    switch (code) {
      case 'auth/invalid-credential':
      case 'auth/wrong-password':
      case 'auth/user-not-found':
        return 'Invalid email or password.';
      case 'auth/email-already-in-use':
        return 'An account with this email already exists.';
      case 'auth/weak-password':
        return 'Password should be at least 6 characters.';
      case 'auth/popup-closed-by-user':
        return 'Sign-in popup was closed before completing.';
      case 'auth/unauthorized-domain':
        return 'This domain is not authorized in Firebase Console > Authentication > Settings > Authorized domains.';
      default:
        return err instanceof Error ? err.message : 'Authentication failed.';
    }
  };

  const handleGoogleSignIn = async () => {
    const services = getFirebaseServices();
    if (!services) return;
    setError(null);
    setInfo(null);
    setLoading(true);
    try {
      await signInWithPopup(services.auth, services.googleProvider);
      onNotify('Signed in with Google. Syncing your decks...');
      onClose();
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const services = getFirebaseServices();
    if (!services) return;

    setError(null);
    setInfo(null);
    setLoading(true);

    try {
      if (view === 'reset') {
        await sendPasswordResetEmail(services.auth, email.trim());
        setInfo('Password reset link sent to your email.');
        return;
      }

      if (view === 'signup') {
        const cred = await createUserWithEmailAndPassword(
          services.auth,
          email.trim(),
          password
        );
        await sendEmailVerification(cred.user).catch(() => {});
        onNotify('Account created! Verification email sent. Syncing your decks...');
        onClose();
        return;
      }

      await signInWithEmailAndPassword(services.auth, email.trim(), password);
      onNotify('Signed in. Syncing your decks...');
      onClose();
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
      <div className="relative w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-[#111827]">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close sign in dialog"
          className="absolute right-4 top-4 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-100 text-sky-600 dark:bg-sky-950/70 dark:text-sky-400">
            <Cloud className="h-5 w-5" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
              {view === 'signup'
                ? 'Create CliniDeck Account'
                : view === 'reset'
                  ? 'Reset Password'
                  : 'Sign In & Sync Decks'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Access your Study &amp; Anki decks from any device
            </p>
          </div>
        </div>

        {!configured ? (
          <div className="mt-5 space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
            <p className="font-semibold">Firebase Config Required</p>
            <p className="leading-relaxed">
              Add your Firebase Web App credentials to <code className="font-mono">.env</code> and restart the dev server to enable cloud sign-in &amp; sync:
            </p>
            <pre className="overflow-x-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] text-emerald-300">
{`VITE_FIREBASE_API_KEY=...
VITE_FIREBASE_AUTH_DOMAIN=...
VITE_FIREBASE_PROJECT_ID=...
VITE_FIREBASE_STORAGE_BUCKET=...
VITE_FIREBASE_MESSAGING_SENDER_ID=...
VITE_FIREBASE_APP_ID=...`}
            </pre>
          </div>
        ) : (
          <div className="mt-5">
            {view !== 'reset' && (
              <>
                <button
                  type="button"
                  disabled={loading}
                  onClick={handleGoogleSignIn}
                  className="flex w-full items-center justify-center gap-2.5 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-800 shadow-xs transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 24c3.3 0 6.08-1.09 8.1-2.96l-3.88-3.05c-1.1.74-2.51 1.18-4.22 1.18-3.24 0-5.99-2.19-6.97-5.13H1.03v3.14C3.04 21.17 7.18 24 12 24z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.03 14.04c-.25-.74-.39-1.53-.39-2.34s.14-1.6.39-2.34V6.22H1.03C.37 7.53 0 9.01 0 11.7s.37 4.17 1.03 5.48l4-3.14z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 4.75c1.8 0 3.41.62 4.68 1.84l3.51-3.51C18.07 1.19 15.3 0 12 0 7.18 0 3.04 2.83 1.03 6.22l4 3.14C6.01 6.94 8.76 4.75 12 4.75z"
                    />
                  </svg>
                  <span>Continue with Google</span>
                </button>

                <div className="my-4 flex items-center gap-3">
                  <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                  <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                    or email
                  </span>
                  <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                </div>
              </>
            )}

            <form onSubmit={handleEmailSubmit} className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Email
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50/60 py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-sky-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              {view !== 'reset' && (
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input
                      type="password"
                      required
                      minLength={6}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="At least 6 characters"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50/60 py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-sky-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
              )}

              {error && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {info && (
                <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300">
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{info}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-sky-700 disabled:opacity-50 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
              >
                {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>
                  {view === 'signup'
                    ? 'Create Account'
                    : view === 'reset'
                      ? 'Send Reset Link'
                      : 'Sign In'}
                </span>
              </button>
            </form>

            <div className="mt-4 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              {view === 'signin' ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setView('signup');
                      setError(null);
                      setInfo(null);
                    }}
                    className="font-medium text-sky-600 hover:underline dark:text-sky-400"
                  >
                    Create an account
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setView('reset');
                      setError(null);
                      setInfo(null);
                    }}
                    className="hover:underline"
                  >
                    Forgot password?
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setView('signin');
                    setError(null);
                    setInfo(null);
                  }}
                  className="font-medium text-sky-600 hover:underline dark:text-sky-400"
                >
                  Back to Sign In
                </button>
              )}
            </div>
          </div>
        )}

        <div className="mt-5 flex items-center gap-2 border-t border-slate-100 pt-3 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>Your decks are isolated to your account via Firestore Security Rules.</span>
        </div>
      </div>
    </div>
  );
};
