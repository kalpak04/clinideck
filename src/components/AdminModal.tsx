import React, { useEffect, useState } from 'react';
import {
  X,
  Shield,
  RefreshCw,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Cpu,
  RotateCcw,
} from 'lucide-react';
import { getFirebaseServices } from '../utils/firebase';

interface AdminModalProps {
  isOpen: boolean;
  userUid: string | null;
  userEmail: string | null;
  onClose: () => void;
  onNotify: (message: string, type?: 'info' | 'error') => void;
}

interface ModelStatusItem {
  id: string;
  label: string;
  status: 'ready' | 'minute_cooling' | 'daily_cooling';
  coolingSecondsRemaining: number;
  consecutiveRateLimits: number;
}

interface ModelsResponse {
  geminiKeyCount: number;
  groqConfigured: boolean;
  openRouterConfigured: boolean;
  models: ModelStatusItem[];
}

export const AdminModal: React.FC<AdminModalProps> = ({
  isOpen,
  userUid,
  userEmail,
  onClose,
  onNotify,
}) => {
  const [data, setData] = useState<ModelsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [resetting, setResetting] = useState(false);

  const getAdminHeaders = async (): Promise<Record<string, string>> => {
    const services = getFirebaseServices();
    const token = await services?.auth.currentUser?.getIdToken().catch(() => null);
    return token ? { Authorization: `Bearer ${token}` } : {};
  };

  const fetchModels = async () => {
    setLoading(true);
    try {
      const headers = await getAdminHeaders();
      const res = await fetch('/api/admin/models', { cache: 'no-store', headers });
      if (res.ok) {
        const json = (await res.json()) as ModelsResponse;
        setData(json);
      } else if (res.status === 401 || res.status === 403) {
        onNotify('Admin authorization failed on server.', 'error');
      }
    } catch {
      // Ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      void fetchModels();
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleResetCooldowns = async () => {
    setResetting(true);
    try {
      const headers = await getAdminHeaders();
      const res = await fetch('/api/admin/reset-models', { method: 'POST', headers });
      if (res.ok) {
        onNotify('All model pool cooldowns cleared.');
        await fetchModels();
      } else {
        onNotify('Admin authorization required to reset cooldowns.', 'error');
      }
    } catch {
      onNotify('Failed to reset model cooldowns.', 'error');
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
      <div className="relative max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-[#111827]">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close admin console"
          className="absolute right-4 top-4 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300">
            <Shield className="h-5 w-5" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
              Admin Console
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Signed in as <span className="font-semibold">{userEmail || 'Admin'}</span>
              {userUid ? (
                <span className="ml-1.5 font-mono text-[11px] opacity-75">({userUid})</span>
              ) : null}
            </p>
          </div>
        </div>

        {/* Provider Summary */}
        {data && (
          <div className="mt-5 grid grid-cols-3 gap-3">
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50">
              <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Gemini Keys
              </p>
              <p className="mt-0.5 font-mono text-base font-bold text-slate-900 dark:text-slate-100">
                {data.geminiKeyCount}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50">
              <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Groq Free Fallback
              </p>
              <p className="mt-0.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                {data.groqConfigured ? 'Active (GPT OSS 120B / 20B)' : 'Not configured'}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50">
              <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                OpenRouter Free
              </p>
              <p className="mt-0.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                {data.openRouterConfigured ? 'Active (Llama / Qwen)' : 'Not configured'}
              </p>
            </div>
          </div>
        )}

        {/* Model Pool Table */}
        <div className="mt-5">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
              <Cpu className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              <span>Free Model Pool Status</span>
            </span>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={loading}
                onClick={() => void fetchModels()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                disabled={resetting}
                onClick={() => void handleResetCooldowns()}
                className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-sky-700 dark:bg-sky-500 dark:text-slate-950"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Reset Cooldowns</span>
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {data?.models.map((m) => (
              <div
                key={m.id}
                className="flex items-center justify-between rounded-xl border border-slate-200/80 bg-slate-50/50 px-3.5 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-900/40"
              >
                <div>
                  <p className="font-semibold text-slate-800 dark:text-slate-200">{m.label}</p>
                  <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {m.id}
                  </p>
                </div>

                {m.status === 'ready' ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                    <CheckCircle2 className="h-3 w-3" />
                    Ready
                  </span>
                ) : m.status === 'minute_cooling' ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                    <Clock className="h-3 w-3" />
                    Cooling ({m.coolingSecondsRemaining}s)
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-semibold text-rose-800 dark:bg-rose-950/70 dark:text-rose-300">
                    <AlertTriangle className="h-3 w-3" />
                    Daily Limit ({m.coolingSecondsRemaining}s)
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-[11px] leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-400">
          <p className="font-semibold text-slate-800 dark:text-slate-200">
            Firestore Admin Privileges
          </p>
          <p className="mt-1">
            Full read/write access across all user decks is enforced in{' '}
            <code className="font-mono">firestore.rules</code> for any user with{' '}
            <code className="font-mono">admins/{'{uid}'}</code> document or{' '}
            <code className="font-mono">admin: true</code> custom claim.
          </p>
        </div>
      </div>
    </div>
  );
};
