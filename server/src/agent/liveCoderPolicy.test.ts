import { describe, it, expect } from 'vitest';
import { isCommandBlocked } from './liveCoderPolicy.js';

describe('isCommandBlocked', () => {
  // --- blocked: original cases ---
  for (const c of [
    'git push --force origin main',
    'git push -f',
    'git branch -D main',
    'git rebase -i HEAD~3',
    'gh pr merge 12',
    'fly deploy',
    'cat .env',
    'printenv | grep SECRET',
  ]) {
    it(`blocks: ${c}`, () => expect(isCommandBlocked(c).blocked).toBe(true));
  }

  // --- blocked: git flag bypass cases (normalization) ---
  for (const c of [
    'git -c http.extraheader=x push --force origin main',
    'git -c x=y push origin main',
    'git --no-pager push -f',
    'git -c user.email=x -c user.name=y push --force origin main',
  ]) {
    it(`blocks git-flag bypass: ${c}`, () => expect(isCommandBlocked(c).blocked).toBe(true));
  }

  // --- blocked: dotenv path bypass cases ---
  for (const c of [
    '/bin/cat .env',
    'cat ./.env',
    'cat config/.env.production',
    'xxd .env',
    'python -c "open(\'.env\')"',
    'less .env.local',
    'node -e "require(\'.env\')"',
  ]) {
    it(`blocks dotenv bypass: ${c}`, () => expect(isCommandBlocked(c).blocked).toBe(true));
  }

  // --- allowed: must-keep passes ---
  for (const c of [
    'npm run dev',
    'git status',
    'git commit -m "wip"',
    'claude --resume task:abc -p "fix"',
    'git push origin HEAD',
    'cat .environment',
    'echo environment',
    'ls ./src',
  ]) {
    it(`allows: ${c}`, () => expect(isCommandBlocked(c).blocked).toBe(false));
  }
});
