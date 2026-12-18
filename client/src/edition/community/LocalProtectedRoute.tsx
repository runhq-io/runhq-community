/**
 * A Community route that needs someone signed in to this server: first run
 * goes to setup, signed out goes to sign-in (and comes back here after).
 */
import type React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '@runhq/ui';
import { useLocalAuthStore } from '@runhq/ui/edition/localAuth';
import { ConnectionErrorScreen } from '@/components/ConnectionErrorScreen';
import { PageLoading } from '@/pages/lazyPages';

export function LocalProtectedRoute({ children }: { children: React.ReactNode }) {
  const isLoading = useAuthStore((s) => s.isLoading);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const connectionError = useAuthStore((s) => s.connectionError);
  const state = useLocalAuthStore((s) => s.state);
  const location = useLocation();

  if (connectionError && !state) return <ConnectionErrorScreen />;
  if (isLoading || !state) return <PageLoading />;
  if (state.setupRequired) return <Navigate to="/setup" replace />;
  if (!isAuthenticated) {
    const here = location.pathname + location.search + location.hash;
    return <Navigate to={here === '/' ? '/login' : `/login?returnTo=${encodeURIComponent(here)}`} replace />;
  }
  return <>{children}</>;
}
