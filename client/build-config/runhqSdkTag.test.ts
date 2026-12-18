import { describe, expect, it } from 'vitest';
import { resolveRunhqSdkConfig, runhqSdkScriptTag } from './runhqSdkTag';

describe('the console\'s RunHQ SDK tag', () => {
  it('production: the project\'s board + tracking tag, from the API origin, named production', () => {
    const config = resolveRunhqSdkConfig(
      { VITE_RUNHQ_PROJECT: 'runhq', VITE_RUNHQ_ENV: 'production', VITE_API_URL: 'https://console.example.com/' },
      'build',
    );
    expect(runhqSdkScriptTag(config)).toEqual({
      tag: 'script',
      attrs: {
        src: 'https://console.example.com/widget.js',
        defer: true,
        'data-project': 'runhq',
        'data-environment': 'production',
        'data-cookie-auth': 'true',
        'data-runhq-widget': true,
      },
      injectTo: 'head',
    });
  });

  it('never a track-only tag: the same tag mounts the board', () => {
    const tag = runhqSdkScriptTag(resolveRunhqSdkConfig({ VITE_RUNHQ_PROJECT: 'runhq', VITE_API_URL: 'https://a.test' }, 'build'));
    expect(tag!.attrs).not.toHaveProperty('data-track-only');
  });

  it('no project, no tag — the environment is still resolved for the injected SDK', () => {
    const config = resolveRunhqSdkConfig({ VITE_RUNHQ_ENV: 'staging', VITE_API_URL: 'https://s.test' }, 'build');
    expect(runhqSdkScriptTag(config)).toBeNull();
    expect(config.environment).toBe('staging');
  });

  it('an unnamed environment is development on the dev server and auto in a build', () => {
    expect(resolveRunhqSdkConfig({}, 'serve')).toEqual({ project: null, environment: 'development', apiOrigin: '' });
    expect(resolveRunhqSdkConfig({}, 'build').environment).toBe('auto');
  });

  it('the dev server loads it origin-relative, through its proxy', () => {
    const config = resolveRunhqSdkConfig({ VITE_RUNHQ_PROJECT: 'runhq', VITE_API_URL: 'http://localhost:8080' }, 'serve');
    expect(runhqSdkScriptTag(config)!.attrs.src).toBe('/widget.js');
  });

  it('refuses config the tag could not carry, or a build with nowhere to load it from', () => {
    expect(() => resolveRunhqSdkConfig({ VITE_RUNHQ_PROJECT: 'Run HQ"' }, 'serve')).toThrow(/slug/);
    expect(() => resolveRunhqSdkConfig({ VITE_RUNHQ_ENV: 'prod"><script>' }, 'serve')).toThrow(/environment/);
    expect(() => resolveRunhqSdkConfig({ VITE_RUNHQ_PROJECT: 'runhq' }, 'build')).toThrow(/VITE_API_URL/);
  });
});
