import { describe, it, expect } from 'vitest';
import { deployEnvironmentsInstructionsText, joinJobNotes } from './instructions.js';

// The sentence every coder launch of a project's job carries about its deploy
// environments: it names them and `runhq deploy envs`, and keeps the job
// note's rules (one line, no `'`), whatever the team named its environments.

describe('deployEnvironmentsInstructionsText', () => {
  it('names the environments and the commands, and says jobs never deploy', () => {
    const text = deployEnvironmentsInstructionsText(['staging', 'production - web'])!;
    expect(text).toContain('This project has 2 deploy environments in Settings › Deploy (staging, production - web)');
    expect(text).toContain('`runhq deploy envs` prints them');
    expect(text).toContain('`runhq deploy env update` changes one and `runhq deploy env add` adds one, only when the person who started this job may manage the project');
    expect(text).toMatch(/Jobs never deploy\.$/);
    expect(deployEnvironmentsInstructionsText(['prod'])).toContain('This project has one deploy environment in Settings › Deploy (prod)');
  });

  it('is one line with no quote however the environments are named', () => {
    const text = deployEnvironmentsInstructionsText(["it's\nprod", ...Array.from({ length: 9 }, (_, i) => `env${i}`)])!;
    expect(text).not.toMatch(/['\n\r]/);
    expect(text).toContain('(it s prod, env0, env1, env2, env3, env4, env5, env6, and 2 more)');
  });

  it('tells a project with none that a job can add the first, under the same rules', () => {
    const text = deployEnvironmentsInstructionsText([]);
    expect(text).toMatch(/^This project has no deploy environments in Settings › Deploy yet/);
    expect(text).toContain('`runhq deploy env add` adds one, only when the person who started this job may manage the project');
    expect(text).toMatch(/Jobs never deploy\.$/);
    expect(text).not.toMatch(/['\n\r]/);
    expect(deployEnvironmentsInstructionsText(['  '])).toBe(text);
  });
});

describe('joinJobNotes', () => {
  it('joins the notes there are into one line, or null', () => {
    expect(joinJobNotes('Browser.', null, 'Deploy.')).toBe('Browser. Deploy.');
    expect(joinJobNotes(undefined, null)).toBeNull();
  });
});
