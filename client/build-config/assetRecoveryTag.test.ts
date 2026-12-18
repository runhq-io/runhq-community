// The inline script index.html runs before the entry module: compiled from
// src/boot/assetCacheRepair.ts, and it must actually install the recovery.
import { describe, it, expect, vi } from 'vitest';
import { assetRecoveryScript } from './assetRecoveryTag';

describe('assetRecoveryScript', () => {
  it('compiles to a classic script that installs the entry-failure recovery', async () => {
    const code = await assetRecoveryScript();
    expect(code).not.toMatch(/^\s*(import|export)\s/m);
    expect(code).not.toContain('</script');

    const addEventListener = vi.fn();
    const window = { addEventListener, removeEventListener: vi.fn() };
    new Function('window', 'location', 'sessionStorage', code)(window, { origin: 'https://app.example.com' }, null);
    expect(addEventListener).toHaveBeenCalledWith('error', expect.any(Function), true);
  });
});
