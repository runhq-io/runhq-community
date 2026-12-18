/**
 * Which sandbox backend confines agents on THIS host.
 *
 *   bubblewrap  Linux. Mount, PID, IPC, UTS, cgroup (+ user, + network)
 *               namespaces; only what a run needs is bound in.
 *   seatbelt    macOS. `sandbox-exec` with a generated SBPL profile.
 *   container   The server runs inside a confirmed RunHQ Community container
 *               (containerDetection.ts); the container is the boundary.
 *   (none)      Windows, or a host where none of the above works. Runs that
 *               must be confined are REFUSED, never run unconfined. Windows
 *               users run RunHQ Community under WSL2 (bubblewrap) or in its
 *               container.
 *
 * The edition's policy lists the backends it accepts, strongest first
 * (SandboxPolicy.backends); the first one that works here wins. Probed once.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import type { SandboxBackendId } from '../../edition/agentSafety.js';
import { detectCommunityContainerBoundary, type ContainerDetection } from './containerDetection.js';
import { SANDBOX_EXEC } from './seatbeltProfile.js';

/** bubblewrap's strongest working mode (see SandboxSpawnService.probeBwrapMode). */
export type BwrapMode = 'userns' | 'root-nouserns' | 'none';

export interface SandboxHostProbes {
  platform: NodeJS.Platform;
  bwrapMode: () => BwrapMode;
  seatbeltWorks: () => boolean;
  container: () => ContainerDetection;
}

export type SelectedSandboxBackend =
  | { backend: 'bubblewrap'; bwrapMode: Exclude<BwrapMode, 'none'> }
  | { backend: 'seatbelt' }
  | { backend: 'container'; runtime: string }
  | { backend: null; reasons: string[] };

/** Whether `sandbox-exec` can apply a trivial profile here. */
export function probeSeatbelt(): boolean {
  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC)) return false;
  try {
    const res = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], { timeout: 5000, stdio: 'ignore' });
    return res.status === 0;
  } catch {
    return false;
  }
}

/** Pick the first backend from `preference` that works on this host. */
export function selectSandboxBackend(preference: readonly SandboxBackendId[], probes: SandboxHostProbes): SelectedSandboxBackend {
  const reasons: string[] = [];
  for (const id of preference) {
    switch (id) {
      case 'bubblewrap': {
        if (probes.platform !== 'linux') {
          reasons.push('bubblewrap: Linux only');
          break;
        }
        const mode = probes.bwrapMode();
        if (mode !== 'none') return { backend: 'bubblewrap', bwrapMode: mode };
        reasons.push('bubblewrap: not installed, or it cannot create namespaces here');
        break;
      }
      case 'seatbelt':
        if (probes.platform !== 'darwin') {
          reasons.push('seatbelt: macOS only');
          break;
        }
        if (probes.seatbeltWorks()) return { backend: 'seatbelt' };
        reasons.push('seatbelt: sandbox-exec is unavailable');
        break;
      case 'container': {
        const c = probes.container();
        if (c.boundary) return { backend: 'container', runtime: c.runtime };
        reasons.push(`container: ${c.reason}`);
        break;
      }
    }
  }
  if (probes.platform === 'win32') reasons.push('Windows has no supported sandbox: run RunHQ Community under WSL2 or in its container');
  return { backend: null, reasons };
}

/** Real probes for this host, bubblewrap's taken from the given function. */
export function hostProbes(bwrapMode: () => BwrapMode): SandboxHostProbes {
  return {
    platform: process.platform,
    bwrapMode,
    seatbeltWorks: probeSeatbelt,
    container: () => detectCommunityContainerBoundary(),
  };
}
