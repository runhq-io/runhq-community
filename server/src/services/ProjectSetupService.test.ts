import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RecordingModel } from './modelProvider/testing.js';
import { ModelCallError, NoModelProviderError } from './modelProvider/ModelProvider.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectSetupService, ProjectSetupError } from './ProjectSetupService.js';

let tmp: string;

function makeService(over: Record<string, unknown> = {}, folder: string | null = tmp) {
  const projectService = {
    get: vi.fn((id: string) => (id === 'p1' ? { id: 'p1', startingFolder: folder } : null)),
  };
  // Every answer is scripted by the test (`model.answerNext`); a call it did not expect fails loudly.
  const model = new RecordingModel();
  const svc = new ProjectSetupService({
    projectService: projectService as any,
    model,
    ...over,
  } as any);
  return { svc, projectService, model };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-svc-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ProjectSetupService.analyzePreview', () => {
  it('gathers signal files into the prompt and returns the suggestion', async () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    fs.writeFileSync(path.join(tmp, 'pnpm-lock.yaml'), 'lockfileVersion: 9');
    fs.writeFileSync(path.join(tmp, 'vite.config.ts'), 'export default {}');

    const { svc, model } = makeService();
    model.answerNext({
      terminalCommands: [{ name: 'Dev', command: 'pnpm install && pnpm dev' }],
      browserUrl: 'http://localhost:5173',
      rationale: 'Vite app',
    });

    const result = await svc.analyzePreview('p1');
    expect(result.terminalCommands).toEqual([{ name: 'Dev', command: 'pnpm install && pnpm dev' }]);
    expect(result.browserUrl).toBe('http://localhost:5173');
    expect(result.rationale).toBe('Vite app');

    // The model received the actual repo signal: file contents + package-manager hint.
    const [sent] = model.structuredCalls();
    expect(sent).toMatchObject({ role: 'analysis', caller: 'Preview Setup', maxTokens: 2048 });
    expect(sent!.user).toContain('package.json');
    expect(sent!.user).toContain('vite.config.ts');
    expect(sent!.user).toContain('pnpm (found pnpm-lock.yaml)');
    expect(sent!.tool.name).toBe('submit_preview_setup');
  });

  it('sanitizes a sloppy payload — drops empty commands, trims, nulls blank URL', async () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const { svc, model } = makeService();
    model.answerNext({
      terminalCommands: [
        { command: '  npm start  ' },
        { command: '' },          // dropped
        'garbage',                // dropped (not an object)
        { name: '', command: 'x' },
      ],
      browserUrl: '   ',          // → null
      rationale: 'x',
    });
    const result = await svc.analyzePreview('p1');
    expect(result.terminalCommands).toEqual([
      { name: undefined, command: 'npm start' },
      { name: undefined, command: 'x' },
    ]);
    expect(result.browserUrl).toBeNull();
  });
});

describe('ProjectSetupService.analyzeDeploy', () => {
  it('reads CI workflows and platform configs, returns environments', async () => {
    fs.writeFileSync(path.join(tmp, 'fly.toml'), 'app = "myapp"');
    fs.mkdirSync(path.join(tmp, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.github', 'workflows', 'deploy.yml'), 'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    steps:\n      - run: fly deploy');

    const { svc, model } = makeService();
    model.answerNext({
      environments: [{ name: 'production', branch: 'main', command: 'fly deploy' }],
      confidence: 'high',
      rationale: 'fly.toml + CI on push to main',
    });

    const result = await svc.analyzeDeploy('p1');
    expect(result.environments).toEqual([{ name: 'production', branch: 'main', command: 'fly deploy' }]);
    expect(result.confidence).toBe('high');

    const [sent] = model.structuredCalls();
    expect(sent!.tool.name).toBe('submit_deploy_setup');
    const userMsg = sent!.user;
    expect(userMsg).toContain('fly.toml');
    expect(userMsg).toContain('.github/workflows/deploy.yml');
    expect(userMsg).toContain('fly deploy');
  });

  it('drops environments missing a name or command and defaults confidence', async () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const { svc, model } = makeService();
    model.answerNext({
      environments: [
        { name: 'prod', branch: 'main', command: 'deploy.sh' },
        { name: '', command: 'x' },        // dropped — no name
        { name: 'staging', command: '' },  // dropped — no command
      ],
      confidence: 'bogus',                 // → 'medium'
      rationale: 'r',
    });
    const result = await svc.analyzeDeploy('p1');
    expect(result.environments).toEqual([{ name: 'prod', branch: 'main', command: 'deploy.sh' }]);
    expect(result.confidence).toBe('medium');
  });
});

describe('ProjectSetupService errors', () => {
  it('throws 404 when the project does not exist', async () => {
    const { svc } = makeService();
    await expect(svc.analyzePreview('nope')).rejects.toThrow(ProjectSetupError);
    await expect(svc.analyzePreview('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('throws 409 when the project has no folder', async () => {
    const { svc } = makeService({}, null);
    await expect(svc.analyzeDeploy('p1')).rejects.toMatchObject({ status: 409 });
  });

  it('reports a workspace with nothing to answer on as a 409 the client can key on, not a 402', async () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const { svc, model } = makeService();
    model.answerNext(new NoModelProviderError());
    await expect(svc.analyzePreview('p1')).rejects.toMatchObject({ status: 409, code: 'ai_sign_in_required', message: /Sign in to Claude Code or Codex/ });
  });

  it('throws 503 when no AI endpoint is configured', async () => {
    const { svc } = makeService({ model: null });
    await expect(svc.analyzePreview('p1')).rejects.toMatchObject({ status: 503 });
  });

  it('maps an upstream model failure to a 502', async () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const { svc, model } = makeService();
    model.answerNext(new ModelCallError('HTTP 500 overloaded', 'failed', 'runhq-hosted', { status: 500 }));
    await expect(svc.analyzePreview('p1')).rejects.toMatchObject({ status: 502, message: 'Setup analysis failed: HTTP 500 overloaded' });
  });

  it('surfaces RunHQ\'s credit refusal as a 402 carrying its own message and code, not a bare status', async () => {
    // The refusal's own sentence is what the user needs to read; the editor
    // once showed "Setup analysis failed: 402" and nothing else. (Reading that
    // sentence out of the proxy's long JSON body is the hosted provider's job,
    // tested in its own suite.)
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const { svc, model } = makeService();
    model.answerNext(new ModelCallError('Insufficient credits - please add more credits to continue', 'billing', 'runhq-hosted', { status: 402, code: 'INSUFFICIENT_CREDITS' }));
    await expect(svc.analyzePreview('p1')).rejects.toMatchObject({
      status: 402,
      code: 'INSUFFICIENT_CREDITS',
      message: 'Insufficient credits - please add more credits to continue',
    });
  });

  it('keeps any other upstream failure a 502 that still carries the provider\'s words (here: the status it got)', async () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const { svc, model } = makeService();
    model.answerNext(new ModelCallError('HTTP 503 <html>upstream down</html>', 'failed', 'runhq-hosted', { status: 503 }));
    await expect(svc.analyzePreview('p1')).rejects.toMatchObject({ status: 502, message: 'Setup analysis failed: HTTP 503 <html>upstream down</html>' });
  });

  it('throws when the model returns no tool call', async () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    const { svc, model } = makeService();
    model.answerNext(new ModelCallError('Preview Setup: the model returned no result', 'failed', 'claude-code'));
    await expect(svc.analyzePreview('p1')).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/no result/) });
  });
});

describe('ProjectSetupService.gatherRepoContext', () => {
  it('lists framework files where they really are, even below a workspace-stub root', () => {
    // The root package.json is a workspace stub — nothing in it says Next.js.
    // Only the marker walk reaches apps/web; a wand naming a file the repo
    // does not have is worse than no answer.
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ workspaces: ['apps/*'] }));
    fs.mkdirSync(path.join(tmp, 'apps', 'web', 'app'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'apps', 'web', 'app', 'layout.tsx'), 'export default function RootLayout() {}');
    fs.writeFileSync(path.join(tmp, 'apps', 'web', 'next.config.js'), 'module.exports = {}');

    const context = makeService().svc.gatherRepoContext('p1');
    expect(context).toContain('apps/web/app/layout.tsx');
    expect(context).toContain('apps/web/next.config.js');
  });

  it('never walks into dependencies or build output', () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    fs.mkdirSync(path.join(tmp, 'node_modules', 'react'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'react', 'package.json'), '{}');
    fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<html></html>');
    fs.mkdirSync(path.join(tmp, '.next'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.next', 'index.html'), '<html></html>');

    const context = makeService().svc.gatherRepoContext('p1');
    expect(context).not.toContain('node_modules/react/package.json');
    expect(context).not.toContain('dist/index.html');
    expect(context).not.toContain('.next/index.html');
  });
});
