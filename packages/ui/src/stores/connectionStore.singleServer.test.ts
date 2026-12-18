import { afterEach, describe, expect, it } from 'vitest';
import { hasCloudRecord, useConnectionStore } from './connectionStore';

afterEach(() => useConnectionStore.getState().reset());

describe('Community’s single server', () => {
  it('has no cloud record, and is not a local-dev server', () => {
    useConnectionStore.getState().setIsSingleServer(true);
    const s = useConnectionStore.getState();
    expect(s.isLocalDev).toBe(false);
    expect(hasCloudRecord(s)).toBe(false);
  });

  it('is cleared with the connection', () => {
    useConnectionStore.getState().setIsSingleServer(true);
    useConnectionStore.getState().reset();
    expect(useConnectionStore.getState().isSingleServer).toBe(false);
    expect(hasCloudRecord(useConnectionStore.getState())).toBe(true);
  });

  it('a local-dev server has no cloud record either', () => {
    expect(hasCloudRecord({ isLocalDev: true, isSingleServer: false })).toBe(false);
  });
});
