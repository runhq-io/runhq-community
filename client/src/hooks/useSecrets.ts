import { useEffect, useState, useCallback } from 'react';
import { workspaceConnection } from '@runhq/ui';
import type { SecretVar } from '../components/secrets/SecretVariablesEditor';

/** Result shape returned by both hooks. */
export interface SecretsHookResult {
  secrets: SecretVar[];
  loading: boolean;
  /** Set when the server returns 409 (no project folder) or on a general fetch error. */
  warning: string | null;
  save: (next: SecretVar[]) => Promise<void>;
  refresh: () => void;
}

// ── useProjectSecrets ─────────────────────────────────────────────────────────

export function useProjectSecrets(projectId: string): SecretsHookResult {
  const [secrets, setSecrets] = useState<SecretVar[]>([]);
  const [loading, setLoading] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);

  const load = useCallback(async () => {
    const conn = workspaceConnection();
    if (!conn) return;
    setLoading(true);
    try {
      const res = await fetch(conn.buildUrl(`/api/projects/${projectId}/secrets`), {
        headers: conn.getHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        setSecrets(data.data ?? []);
        setWarning(null);
      } else if (res.status === 409) {
        // Project has no folder configured — surface the server's message as a
        // warning banner in the editor instead of treating it as a hard error.
        const data = await res.json().catch(() => ({}));
        setWarning(data.error ?? 'Set a project folder before adding secrets.');
        setSecrets([]);
      } else {
        console.error('useProjectSecrets: load failed', res.status, await res.text().catch(() => ''));
      }
    } catch (err) {
      console.error('useProjectSecrets: load failed', err);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Persist the updated secret list via PUT.
   *
   * Error-handling strategy (consistent for all non-OK responses):
   *   - 409 (no project folder): set `warning` so the editor's warning banner
   *     shows it — do NOT throw, because the user can't fix this inside the
   *     editor itself and an unhandled rejection would be swallowed silently.
   *   - 400 (name validation): also set `warning` for the same reason. The
   *     editor does client-side validation first so this is an edge-case
   *     (e.g. a race between two tabs), not the primary error path.
   *   - Other errors: log to console.
   */
  const save = useCallback(async (next: SecretVar[]): Promise<void> => {
    const conn = workspaceConnection();
    if (!conn) return;
    const res = await fetch(conn.buildUrl(`/api/projects/${projectId}/secrets`), {
      method: 'PUT',
      headers: conn.getHeaders('application/json'),
      body: JSON.stringify({ secrets: next }),
    });
    if (res.ok) {
      void load();
    } else if (res.status === 409 || res.status === 400) {
      const data = await res.json().catch(() => ({}));
      setWarning(data.error ?? 'Failed to save secrets.');
    } else {
      console.error('useProjectSecrets: save failed', res.status, await res.text().catch(() => ''));
    }
  }, [projectId, load]);

  return { secrets, loading, warning, save, refresh: load };
}

// ── useServerSecrets ──────────────────────────────────────────────────────────

export function useServerSecrets(): SecretsHookResult {
  const [secrets, setSecrets] = useState<SecretVar[]>([]);
  const [loading, setLoading] = useState(false);
  // warning stays null for server secrets — no 409 / no-folder case exists;
  // any fetch error is console-logged.
  const [warning, setWarning] = useState<string | null>(null);

  const load = useCallback(async () => {
    const conn = workspaceConnection();
    if (!conn) return;
    setLoading(true);
    try {
      const res = await fetch(conn.buildUrl('/api/server-secrets'), {
        headers: conn.getHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        setSecrets(data.data ?? []);
      } else {
        console.error('useServerSecrets: load failed', res.status, await res.text().catch(() => ''));
      }
    } catch (err) {
      console.error('useServerSecrets: load failed', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Persist updated server secrets via PUT.
   * On 400, set warning (server-side name validation failure).
   * On other errors, console.error.
   * warning stays null on success.
   */
  const save = useCallback(async (next: SecretVar[]): Promise<void> => {
    const conn = workspaceConnection();
    if (!conn) return;
    const res = await fetch(conn.buildUrl('/api/server-secrets'), {
      method: 'PUT',
      headers: conn.getHeaders('application/json'),
      body: JSON.stringify({ secrets: next }),
    });
    if (res.ok) {
      setWarning(null);
      void load();
    } else if (res.status === 400) {
      const data = await res.json().catch(() => ({}));
      setWarning(data.error ?? 'Failed to save secrets.');
    } else {
      console.error('useServerSecrets: save failed', res.status, await res.text().catch(() => ''));
    }
  }, [load]);

  return { secrets, loading, warning, save, refresh: load };
}
