import { describe, it, expect } from 'vitest';
import {
  codexAccountLabel,
  codexLoginMethodFor,
  codexSignInActionLabel,
  codexSignInExplanation,
  codexSignInHeadline,
  codexSignOutPrompt,
  isPlausibleApiKey,
  type CodexAuthStatus,
} from './codexLogin';
import { signInReason } from './login';

const SIGNED_OUT: CodexAuthStatus = { loggedIn: false, authMode: null, email: null, planType: null, apiKeyHint: null };
const CHATGPT: CodexAuthStatus = { loggedIn: true, authMode: 'chatgpt', email: 'me@example.com', planType: 'pro', apiKeyHint: null };
const API_KEY: CodexAuthStatus = { loggedIn: true, authMode: 'api_key', email: null, planType: null, apiKeyHint: 'sk-proj-***abcde' };

describe('Codex sign-in wording', () => {
  it('names the account the workspace is on, for the bill it lands on', () => {
    expect(codexAccountLabel(CHATGPT)).toBe('ChatGPT (Pro) · me@example.com');
    expect(codexAccountLabel({ ...CHATGPT, planType: null, email: null })).toBe('ChatGPT');
    expect(codexAccountLabel(API_KEY)).toBe('OpenAI API key sk-proj-***abcde');
    expect(codexAccountLabel(SIGNED_OUT)).toBeNull();
    expect(codexAccountLabel(null)).toBeNull();
  });

  it('signs in again the way the workspace was signed in', () => {
    expect(codexLoginMethodFor(API_KEY)).toBe('api-key');
    expect(codexLoginMethodFor(CHATGPT)).toBe('chatgpt');
    expect(codexLoginMethodFor(SIGNED_OUT)).toBe('chatgpt');
  });

  it('shares the four situations with Claude, each worded for Codex', () => {
    expect(codexSignInHeadline(signInReason(SIGNED_OUT, false))).toBe('Sign in to Codex to start');
    expect(codexSignInHeadline(signInReason(CHATGPT, false))).toBe('Codex no longer accepts this sign-in');
    expect(codexSignInHeadline(signInReason(CHATGPT, false, true))).toBe('Switch the workspace to another Codex account');
    expect(codexSignInHeadline(signInReason(null, true))).toBe('Codex chat is not available for this job');
    expect(codexSignInExplanation('never', SIGNED_OUT)).toBeNull();
    expect(codexSignInExplanation('switch', CHATGPT)).toMatch(/replaces the one this workspace uses \(ChatGPT \(Pro\) · me@example\.com\)/);
    expect(codexSignInExplanation('expired', API_KEY)).toMatch(/conversation is kept/);
  });

  it('labels the button with what is about to happen', () => {
    expect(codexSignInActionLabel('never', 'chatgpt')).toBe('Sign in with ChatGPT');
    expect(codexSignInActionLabel('never', 'api-key')).toBe('Use this API key');
    expect(codexSignInActionLabel('expired', 'chatgpt')).toBe('Sign in again');
    expect(codexSignInActionLabel('switch', 'api-key')).toBe('Switch account');
  });

  it('asks before signing the workspace out, naming the account', () => {
    expect(codexSignOutPrompt(CHATGPT)).toEqual({ headline: 'Sign the workspace out of Codex?', account: 'ChatGPT (Pro) · me@example.com', confirmLabel: 'Sign out' });
    expect(codexSignOutPrompt(SIGNED_OUT).account).toBeNull();
  });

  it('accepts one token as an API key, nothing with spaces or too short', () => {
    expect(isPlausibleApiKey('  sk-proj-abcdefgh  ')).toBe(true);
    expect(isPlausibleApiKey('sk-a b')).toBe(false);
    expect(isPlausibleApiKey('sk-1')).toBe(false);
    expect(isPlausibleApiKey('')).toBe(false);
  });
});
