import { describe, it, expect } from 'vitest';
import { parseToolAsk, type ClaudeToolAsk } from './questionAsk.js';
import {
  APPROVAL_DENIED_MESSAGE,
  alwaysAllowSuggestions,
  approvalAnnouncement,
  approvalPrompt,
  boundApprovalInput,
  buildApprovalResponse,
  isApprovalAsk,
  isClaudeApprovalDecision,
} from './toolApproval.js';

/** `can_use_tool` requests exactly as claude 2.1.337 sent them (default mode, --permission-prompt-tool stdio). */
const EDIT_REQUEST = {
  type: 'control_request',
  request_id: '0e000026-0000-4000-8000-000000000000',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'Edit',
    display_name: 'Edit',
    input: { file_path: '/w/a.txt', old_string: 'original', new_string: 'CHANGED', replace_all: false },
    description: 'a.txt',
    permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    tool_use_id: 'toolu_example01',
  },
};

const BASH_REQUEST = {
  type: 'control_request',
  request_id: '0e00001f-0000-4000-8000-000000000000',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'Bash',
    display_name: 'Bash',
    input: { command: 'echo hi > b.txt', description: 'Write hi into b.txt' },
    description: 'Write hi into b.txt',
    permission_suggestions: [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo hi *' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'addDirectories', directories: ['/w'], destination: 'session' },
    ],
    blocked_path: '/w/b.txt',
    tool_use_id: 'toolu_example02',
  },
};

const PLAN_REQUEST = {
  type: 'control_request',
  request_id: '0e00001e-0000-4000-8000-000000000000',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'ExitPlanMode',
    display_name: 'ExitPlanMode',
    input: { plan: 'Write hello.txt containing "hi".\n', planFilePath: '/root/.claude/plans/p.md' },
    tool_use_id: 'toolu_example03',
    requires_user_interaction: true,
  },
};

function ask(wire: object): ClaudeToolAsk {
  const parsed = parseToolAsk(wire as Record<string, unknown>);
  if (!parsed) throw new Error('not an ask');
  return parsed;
}

describe('parseToolAsk — the context an approval card shows', () => {
  it('keeps the suggestions, the blocked path and the CLI label', () => {
    const bash = ask(BASH_REQUEST);
    expect(bash.details).toMatchObject({
      blockedPath: '/w/b.txt',
      description: 'Write hi into b.txt',
      displayName: 'Bash',
      permissionSuggestions: BASH_REQUEST.request.permission_suggestions,
    });
    expect(isApprovalAsk(bash)).toBe(true);
  });

  it('strips terminal escapes from the reason, which the CLI says may carry them', () => {
    const wire = { ...BASH_REQUEST, request: { ...BASH_REQUEST.request, decision_reason: '\u001b[1mrm -rf\u001b[0m touches / ', decision_reason_type: 'safetyCheck' } };
    expect(ask(wire).details).toMatchObject({ decisionReason: 'rm -rf touches /', decisionReasonType: 'safetyCheck' });
  });

  it('drops suggestions that are not PermissionUpdates', () => {
    const wire = { ...BASH_REQUEST, request: { ...BASH_REQUEST.request, permission_suggestions: ['x', null, { rules: [] }] } };
    expect(ask(wire).details.permissionSuggestions).toBeUndefined();
  });
});

describe('approvalAnnouncement', () => {
  it('offers "always" with exactly the CLI suggestions, one tap allowed', () => {
    const a = approvalAnnouncement(ask(EDIT_REQUEST));
    expect(a).toMatchObject({
      toolName: 'Edit',
      input: EDIT_REQUEST.request.input,
      inputTruncated: false,
      description: 'a.txt',
      alwaysAllow: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      oneTap: true,
      defaultToNo: false,
      agentId: null,
    });
  });

  it('honours requires_user_interaction: no one-tap, no always, approve not pre-selected', () => {
    const a = approvalAnnouncement(ask(PLAN_REQUEST));
    expect(a).toMatchObject({ oneTap: false, alwaysAllow: null, defaultToNo: true });
  });

  it('honours suppress_always_allow_rule and default_to_no', () => {
    const wire = { ...BASH_REQUEST, request: { ...BASH_REQUEST.request, suppress_always_allow_rule: true, default_to_no: true, agent_id: 'agent-7' } };
    expect(approvalAnnouncement(ask(wire))).toMatchObject({ alwaysAllow: null, defaultToNo: true, oneTap: true, agentId: 'agent-7' });
  });

  it('says so when a long input is cut, never passing a part for the whole', () => {
    const big = 'x'.repeat(40_000);
    const bounded = boundApprovalInput({ file_path: '/w/big.txt', content: big });
    expect(bounded.truncated).toBe(true);
    expect((bounded.input.content as string).length).toBeLessThan(big.length);
    expect(bounded.input.file_path).toBe('/w/big.txt');
  });
});

describe('buildApprovalResponse', () => {
  it('allows with the original input', () => {
    expect(buildApprovalResponse(ask(BASH_REQUEST), 'allow')).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: BASH_REQUEST.request_id,
        response: { behavior: 'allow', updatedInput: BASH_REQUEST.request.input },
      },
    });
  });

  it('always-allows by sending back the CLI suggestions as updatedPermissions', () => {
    const response = buildApprovalResponse(ask(BASH_REQUEST), 'allowAlways') as { response: { response: Record<string, unknown> } };
    expect(response.response.response).toEqual({
      behavior: 'allow',
      updatedInput: BASH_REQUEST.request.input,
      updatedPermissions: BASH_REQUEST.request.permission_suggestions,
    });
  });

  it('refuses to "always allow" what offered no rule', () => {
    expect(() => buildApprovalResponse(ask(PLAN_REQUEST), 'allowAlways')).toThrow(/always/);
    expect(alwaysAllowSuggestions(ask(PLAN_REQUEST))).toBeNull();
  });

  it('a plain deny stops the turn, as the terminal No does', () => {
    const response = buildApprovalResponse(ask(EDIT_REQUEST), 'deny') as { response: { response: Record<string, unknown> } };
    expect(response.response.response).toEqual({ behavior: 'deny', message: APPROVAL_DENIED_MESSAGE, interrupt: true });
  });

  it('a deny with what to do instead lets the turn carry on with it', () => {
    const response = buildApprovalResponse(ask(EDIT_REQUEST), 'deny', '  use b.txt instead ') as { response: { response: Record<string, unknown> } };
    expect(response.response.response.behavior).toBe('deny');
    expect(response.response.response.interrupt).toBeUndefined();
    expect(response.response.response.message).toMatch(/The user said:\nuse b\.txt instead$/);
  });
});

describe('approvalPrompt', () => {
  it('puts the call as a question, naming what it touches', () => {
    expect(approvalPrompt(ask(BASH_REQUEST))).toBe('Allow Bash: echo hi > b.txt?');
    expect(approvalPrompt(ask(EDIT_REQUEST))).toBe('Allow Edit: /w/a.txt?');
    expect(approvalPrompt(ask(PLAN_REQUEST))).toBe('Allow ExitPlanMode: Write hello.txt containing "hi".?');
  });
});

describe('isClaudeApprovalDecision', () => {
  it('accepts only the three decisions', () => {
    expect(['allow', 'allowAlways', 'deny'].every(isClaudeApprovalDecision)).toBe(true);
    expect(isClaudeApprovalDecision('yes')).toBe(false);
  });
});
