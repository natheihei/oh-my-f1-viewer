/**
 * Auth / Pairing Screen shown when the companion token is missing, invalid, or rotated.
 *
 * Lets the user paste or type the token from Desktop OMFV's `/tv` panel (or re-scan the QR code)
 * without leaking or storing any F1 TV or AI provider credentials.
 */
import { useState, type FormEvent } from 'react';
import { submitPairingToken, useCompanionStore } from './wsClient';

export function AuthScreen() {
  const authError = useCompanionStore((s) => s.authError);
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    setSubmitting(true);
    try {
      const res = await submitPairingToken(token);
      if (!res.ok) setLocalError(res.error ?? 'Token rejected.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="c-auth" data-testid="companion-auth-error">
      <div className="c-auth-card">
        <div className="c-auth-head">OMFV · PHONE COMPANION</div>
        <h1 className="c-auth-title">Pairing Required</h1>
        <p className="c-auth-msg">
          {localError ?? authError ?? 'Open /tv in desktop OMFV and scan the QR code, or paste the pairing token below.'}
        </p>
        <form className="c-auth-form" onSubmit={(e) => void onSubmit(e)}>
          <label className="c-auth-label" htmlFor="companion-token">
            PAIRING TOKEN
          </label>
          <input
            id="companion-token"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Paste token from /tv…"
            className="c-auth-input"
            data-testid="companion-token-input"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            disabled={submitting}
          />
          <button
            type="submit"
            className="c-auth-submit"
            data-testid="companion-token-submit"
            disabled={submitting || !token.trim()}
          >
            {submitting ? 'VERIFYING…' : 'CONNECT'}
          </button>
        </form>
      </div>
    </main>
  );
}
