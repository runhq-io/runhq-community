/**
 * ServerAiBanner — the workspace's own AI features have nothing to run on
 * (GET /info `serverAi.provider === null`, roadmap F2): the owner's plan has no
 * RunHQ AI (RunHQ Free) and nobody is signed in to Claude Code or Codex on the
 * computer. Names, summaries, the status screen, project setup and the API
 * audit wait for that sign-in.
 *
 * One sentence and its own fix. The owner gets "Sign in to Claude" (the
 * existing coder sign-in, CoderSignInDialog) and a quiet "Codex"; a member is
 * told the owner signs in, with nothing to press — on such a computer only the
 * owner may (`coderSignInOwnerOnly`). Yields to the workspace-health banner.
 * Signing in re-reads /info, so the banner leaves once the server has a model.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { serverAiBlocker, useAutoHealStore, useConnectionStore, useServerStatusStore } from '@runhq/ui';
import { AppBanner as Banner, APP_BANNER_ACTION as ACTION } from './AppBanner';
import { CoderSignInDialog, type SignInCoder } from './CoderSignInDialog';

export default function ServerAiBanner() {
  const { t } = useTranslation('plan');
  const serverAi = useServerStatusStore((s) => s.serverAi);
  const recheckServerInfo = useServerStatusStore((s) => s.recheckServerInfo);
  const connected = useConnectionStore((s) => s.connected);
  const autoHealIdle = useAutoHealStore((s) => s.state === 'idle');
  // The server's own answer to "is this viewer the owner" — what its sign-in gate checks.
  const isOwner = useConnectionStore((s) => s.isOwner);
  const [signingIn, setSigningIn] = useState<SignInCoder | null>(null);

  if (!connected || !autoHealIdle || serverAiBlocker(serverAi) !== 'sign-in') return null;

  const close = () => {
    setSigningIn(null);
    // The sign-in may have given the server a model: ask it again.
    void recheckServerInfo();
  };

  return (
    <Banner role="status" tone="warn">
      <span data-testid="server-ai-sign-in">{isOwner ? t('aiSignInRequired') : t('aiSignInRequiredMember')}</span>
      {isOwner && (
        <>
          <button type="button" onClick={() => setSigningIn('claude')} className={ACTION}>{t('signInClaude')}</button>
          <button type="button" onClick={() => setSigningIn('codex')} className="text-xs underline-offset-2 opacity-80 hover:underline hover:opacity-100">
            {t('signInCodex')}
          </button>
        </>
      )}
      {signingIn && <CoderSignInDialog coder={signingIn} onClose={close} />}
    </Banner>
  );
}
