import { describe, expect, it, vi } from 'vitest';
import type { ServerApi } from '@runhq/ui';
import { installServerApi } from './installServerApi';

const fakeApi = () => ({ cloud: {} }) as unknown as ServerApi;

describe('installServerApi', () => {
  it('creates the bridge for an edition that adds nothing to it (Community)', () => {
    const init = vi.fn(fakeApi);
    const api = installServerApi({}, init);
    expect(init).toHaveBeenCalledTimes(1);
    expect(api).toBe(init.mock.results[0]!.value);
  });

  it("hands the bridge to the edition's hook before anything connects (cloud)", () => {
    const init = vi.fn(fakeApi);
    const extendServerApi = vi.fn();
    const api = installServerApi({ extendServerApi }, init);
    expect(init).toHaveBeenCalledTimes(1);
    expect(extendServerApi).toHaveBeenCalledWith(api);
  });
});
