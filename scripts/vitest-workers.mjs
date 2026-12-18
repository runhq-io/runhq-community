import os from 'node:os';

/**
 * How many vitest workers this machine should run.
 *
 * Vitest defaults `maxWorkers` to `availableParallelism() - 1`. On a 16-core
 * development PC that "-1" costs ~6% of the machine and nobody notices. On a
 * small cloud workspace it is not a rounding error: a 2-core machine gets ONE
 * worker and leaves half the CPU permanently idle. The relative penalty grows
 * as the machine shrinks —
 *
 *   16 cores -> 15/16 =  94% of the CPU used
 *    4 cores ->  3/4  =  75%
 *    2 cores ->  1/2  =  50%
 *
 * — which is why the same suite feels roughly twice as slow in a workspace as
 * it does on a laptop, independent of disk or network.
 *
 * Measured on `server/src/services` (211 files, 2907 tests) on a 2 vCPU / 8 GB
 * workspace, identical pass/skip counts every run:
 *
 *   default (1 worker)   219.3s
 *   all cores (2)        134.2s   -> 1.63x faster
 *   oversubscribed (4)   142.4s   -> slower again, and +400 MB RSS
 *
 * So: use every core, but not more than every core.
 *
 * The count is also capped by memory, because each worker in the default
 * `forks` pool is a full Node process. The budget is deliberately simple —
 * one worker per 512 MiB of total RAM — with NO fixed reservation carved off
 * the top. An earlier version reserved 1 GiB before dividing, which on the
 * 4-core/2 GB entry tier produced ONE worker where vitest's own default is
 * three: a 3x regression on the most common machine we run. Keep this
 * conservative-but-not-punitive, and check the whole tier table (below) before
 * changing the constants.
 *
 * Resulting worker counts (using real `MemTotal`, which on Fly is ~97% of the
 * provisioned figure — a 2 GB machine reports ~1985 MB, not 2048):
 *
 *   tier             cores  MemTotal   here   vitest default
 *   shared-4x-1gb        4      985      1      3   (RAM-bound; 3 forks would swap)
 *   shared-4x-2gb        4     1985      3      3   (unchanged)
 *   shared-4x-4gb        4     3985      4      3
 *   shared-8x-8gb        8     7942      8      7
 *   perf-2x-8gb          2     7942      2      1   (the measured 1.63x)
 *   perf-4x-16gb         4    15900      4      3
 *
 * ⚠️ Callers MUST apply this to BOTH the min and max worker settings.
 * Vitest resolves them independently (`resolveConfig`: `minThreads =
 * poolOptions.minForks ?? config.minWorkers ?? threadsCount`, where
 * `threadsCount` is `cores - 1`). Setting only the max means the min silently
 * stays at `cores - 1`, and tinypool then THROWS
 * `RangeError: options.minThreads and options.maxThreads must not conflict`
 * whenever this returns fewer than `cores - 1` — i.e. vitest refuses to run at
 * all on exactly the RAM-bound tiers above. Reproduced on a simulated 4-core
 * machine; a 2-core box cannot hit it, which is why it is easy to miss.
 */

/** Rough resident cost of one vitest fork running a typical suite. */
const MB_PER_WORKER = 512;

/**
 * Resolve the worker count for this machine.
 *
 * An explicit `VITEST_MAX_FORKS` / `VITEST_MAX_THREADS` always wins, so an
 * operator (or the workspace entrypoint) can override the heuristic without
 * editing config. Returns at least 1.
 */
export function vitestMaxWorkers() {
  const override = process.env.VITEST_MAX_FORKS ?? process.env.VITEST_MAX_THREADS;
  if (override !== undefined) {
    const n = Number.parseInt(override, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }

  const cores = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : (os.cpus()?.length || 1);

  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  const byMemory = Math.max(1, Math.floor(totalMb / MB_PER_WORKER));

  return Math.max(1, Math.min(cores, byMemory));
}

export default vitestMaxWorkers;
