/**
 * Community sign-in: the server's own local accounts (@runhq/ui
 * edition/localAuth.ts). First run is the one-time owner token the server
 * printed, then the owner account; after that, email and password (and a
 * code when the account has two-step sign-in); invited people set theirs from
 * their link.
 */
import React, { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuthStore } from '@runhq/ui';
import {
  acceptLocalInvite,
  exchangeOwnerToken,
  localLogin,
  setupOwner,
  useLocalAuthStore,
} from '@runhq/ui/edition/localAuth';
import { INPUT } from '@/components/settings/settingsForm';
import { ButtonSpinner, DialogError, Field, PRIMARY_BUTTON } from '@/components/dialog/Dialog';
import { PageLoading } from '@/pages/lazyPages';

/** Where a sign-in returns to: a relative path from `?returnTo=`, else the app. */
export function returnPathOf(search: string): string {
  const to = new URLSearchParams(search).get('returnTo');
  return to && to.startsWith('/') && !to.startsWith('//') ? to : '/';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The centred card every sign-in page is. */
const AuthCard: React.FC<{
  title: string;
  onSubmit: (e: FormEvent<HTMLFormElement>) => void;
  error: string | null;
  submitLabel: string;
  busy: boolean;
  testId: string;
  children: React.ReactNode;
}> = ({ title, onSubmit, error, submitLabel, busy, testId, children }) => (
  <div className="flex h-full items-center justify-center bg-slate-900 px-4">
    <form
      onSubmit={onSubmit}
      data-testid={testId}
      className="w-full max-w-sm space-y-4 rounded-xl border border-slate-700/70 bg-slate-800/50 p-6"
    >
      <h1 className="text-[17px] font-semibold text-slate-100">{title}</h1>
      {children}
      {error && <DialogError>{error}</DialogError>}
      <button type="submit" disabled={busy} className={`${PRIMARY_BUTTON} w-full`}>
        {busy && <ButtonSpinner />}
        {submitLabel}
      </button>
    </form>
  </div>
);

function useSubmit(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    action().catch((err: unknown) => setError(errorText(err))).finally(() => setBusy(false));
  };
  return { busy, error, submit };
}

/** First run: the owner token (unless the `/?token=` link already brought it), then the owner account. */
export function OwnerSetupPage() {
  const { t } = useTranslation('community');
  const navigate = useNavigate();
  const state = useLocalAuthStore((s) => s.state);
  const ownerTokenAccepted = useLocalAuthStore((s) => s.ownerTokenAccepted);
  const ownerTokenError = useLocalAuthStore((s) => s.ownerTokenError);
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const exchange = useSubmit(() => exchangeOwnerToken(token.trim()));
  const create = useSubmit(async () => {
    await setupOwner({ name: name.trim(), email: email.trim(), password });
    navigate('/', { replace: true });
  });

  if (!state) return <PageLoading />;
  if (!state.setupRequired) return <Navigate to="/" replace />;

  if (!ownerTokenAccepted) {
    return (
      <AuthCard
        title={t('ownerTokenTitle')}
        onSubmit={exchange.submit}
        error={exchange.error ?? ownerTokenError}
        submitLabel={t('continue')}
        busy={exchange.busy}
        testId="owner-token"
      >
        <Field label={t('ownerToken')} htmlFor="owner-token" note={t('ownerTokenNote')}>
          <input id="owner-token" className={`${INPUT} w-full font-mono`} value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" required autoFocus />
        </Field>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title={t('ownerSetupTitle')}
      onSubmit={create.submit}
      error={create.error}
      submitLabel={t('createOwner')}
      busy={create.busy}
      testId="owner-setup"
    >
      <Field label={t('name')} htmlFor="setup-name">
        <input id="setup-name" className={`${INPUT} w-full`} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required autoFocus />
      </Field>
      <Field label={t('email')} htmlFor="setup-email">
        <input id="setup-email" type="email" className={`${INPUT} w-full`} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required />
      </Field>
      <Field label={t('password')} htmlFor="setup-password">
        <input id="setup-password" type="password" className={`${INPUT} w-full`} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
      </Field>
    </AuthCard>
  );
}

/** Sign in; a second step asks for the authenticator code when the account has one. */
export function LocalLoginPage() {
  const { t } = useTranslation('community');
  const navigate = useNavigate();
  const location = useLocation();
  const state = useLocalAuthStore((s) => s.state);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [needsTotp, setNeedsTotp] = useState(false);
  const returnTo = returnPathOf(location.search);
  const login = useSubmit(async () => {
    const result = await localLogin({ email: email.trim(), password, ...(needsTotp ? { totp: totp.trim() } : {}) });
    if (!result.ok) {
      setNeedsTotp(true);
      return;
    }
    navigate(returnTo, { replace: true });
  });

  if (!state) return <PageLoading />;
  if (state.setupRequired) return <Navigate to="/setup" replace />;
  if (isAuthenticated) return <Navigate to={returnTo} replace />;

  return (
    <AuthCard
      title={t('signInTitle')}
      onSubmit={login.submit}
      error={login.error}
      submitLabel={t('signIn')}
      busy={login.busy}
      testId="local-login"
    >
      {needsTotp ? (
        <Field label={t('totpCode')} htmlFor="login-totp">
          <input id="login-totp" className={`${INPUT} w-full font-mono tabular-nums`} value={totp} onChange={(e) => setTotp(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required autoFocus />
        </Field>
      ) : (
        <>
          <Field label={t('email')} htmlFor="login-email">
            <input id="login-email" type="email" className={`${INPUT} w-full`} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
          </Field>
          <Field label={t('password')} htmlFor="login-password">
            <input id="login-password" type="password" className={`${INPUT} w-full`} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </Field>
        </>
      )}
    </AuthCard>
  );
}

/** An invited person's link: their name and password, and they are in. */
export function LocalInviteAcceptPage() {
  const { t } = useTranslation('community');
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const accept = useSubmit(async () => {
    await acceptLocalInvite({ token, name: name.trim(), password });
    navigate('/', { replace: true });
  });

  if (!token) return <Navigate to="/login" replace />;

  return (
    <AuthCard
      title={t('inviteAcceptTitle')}
      onSubmit={accept.submit}
      error={accept.error}
      submitLabel={t('joinServer')}
      busy={accept.busy}
      testId="invite-accept"
    >
      <Field label={t('name')} htmlFor="invite-name">
        <input id="invite-name" className={`${INPUT} w-full`} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required autoFocus />
      </Field>
      <Field label={t('password')} htmlFor="invite-password">
        <input id="invite-password" type="password" className={`${INPUT} w-full`} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
      </Field>
    </AuthCard>
  );
}
