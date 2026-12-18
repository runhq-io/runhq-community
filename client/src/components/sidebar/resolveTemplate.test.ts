import { describe, it, expect } from 'vitest';
import { deriveAgentName } from './SidebarModals';

// The Create-Agent modal now exposes a single, flat 5-template picker (run mode
// folded into the "(auto-PR)" template variants). deriveAgentName maps the
// chosen template id to a default persona name.
describe('deriveAgentName (persona name from template)', () => {
  it('uses a coder persona for the interactive coders (not the product name)', () => {
    expect(deriveAgentName('claude-code')).toBe('Claude Coder');
    expect(deriveAgentName('codex')).toBe('Codex Coder');
  });

  it('tags the auto-PR coders so they do not collide with the interactive ones', () => {
    expect(deriveAgentName('claude-code-widget')).toBe('Claude Coder (auto-PR)');
    expect(deriveAgentName('codex-widget')).toBe('Codex Coder (auto-PR)');
  });

  // The built-in support agent is "Support", as new accounts seed it (80b3207da).
  it('names a support agent Support', () => {
    expect(deriveAgentName('support')).toBe('Support');
  });

  it('falls back to a generic persona for General', () => {
    expect(deriveAgentName('general')).toBe('Assistant');
  });
});
