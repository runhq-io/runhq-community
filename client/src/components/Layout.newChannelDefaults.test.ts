import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Guards the DEFAULT PRIVACY of a newly created channel.
 *
 * History: the new-channel dialog used to render a dead privacy switch while
 * creation hard-coded `isPrivate: true`, so every channel ever made here was
 * private. Wiring the switch up for real made its initial value load-bearing
 * for the first time — and defaulting it off would silently open every future
 * channel to the whole server, since a private channel is hidden from anyone
 * without the channel-management permission.
 *
 * Nothing guarded that, which is exactly why it regressed once. This asserts
 * the two places the default is set, so widening it has to be a deliberate
 * edit to this test rather than a side effect of some other change.
 */
const LAYOUT = fs.readFileSync(
  path.join(__dirname, 'Layout.tsx'),
  'utf8',
);

describe('new channel privacy default', () => {
  it('initialises the privacy state to private', () => {
    expect(LAYOUT).toMatch(/const \[newChannelPrivate, setNewChannelPrivate\] = useState\(true\)/);
    expect(LAYOUT).not.toMatch(/const \[newChannelPrivate, setNewChannelPrivate\] = useState\(false\)/);
  });

  it('re-arms the dialog to private each time "+ Add channel" opens it', () => {
    // The handler resets every field so a previous cancelled draft cannot leak
    // into the next channel — privacy included.
    const handler = LAYOUT.slice(
      LAYOUT.indexOf('const handleAddChannel'),
      LAYOUT.indexOf('const handleAddChannel') + 900,
    );
    expect(handler).toContain('setNewChannelPrivate(true)');
    expect(handler).not.toContain('setNewChannelPrivate(false)');
  });

  it('passes the real state through to creation, not a literal', () => {
    // The bug this replaced was a hard-coded literal; assert we never go back.
    expect(LAYOUT).toContain('isPrivate: newChannelPrivate');
    expect(LAYOUT).not.toMatch(/isPrivate: true,\s*\n\s*projectId/);
  });
});
