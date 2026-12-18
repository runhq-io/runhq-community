/** Requests shaped like the ones codex 0.174.0's app-server sent on the dev box. */
import { describe, expect, it } from 'vitest';
import { CodexUnsupportedRequestError } from './CodexRpcClient.js';
import { approvalResponse, askFromRequest, DISMISSED_QUESTION_RESPONSE, isCodexApprovalDecision, questionResponse, questionResultText, refusalFor } from './codexAsks.js';

const COMMAND = {
  threadId: 't', turnId: 'turn-1', itemId: 'exec-1', approvalId: null, reason: 'needs network access', command: 'curl example.com', cwd: '/w',
  proposedExecpolicyAmendment: ['curl'],
  availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['curl'] } }, 'cancel'],
};

describe('askFromRequest', () => {
  it('a command approval is an ask about the command\'s own card, with the decisions codex offers — and decline', () => {
    const request = askFromRequest('item/commandExecution/requestApproval', COMMAND, 1000)!;
    expect(request.open).toEqual([]);
    expect(request.ask).toEqual({
      toolUseId: 'exec-1', kind: 'command', toolName: 'Bash', turnId: 'turn-1', requestedAt: 1000, reason: 'needs network access',
      decisions: ['accept', 'acceptAlways', 'decline', 'cancel'],
      command: { command: 'curl example.com', cwd: '/w', proposedRule: ['curl'] },
    });
  });

  it('a server that lists no decisions takes the standing set; a rule is offered only when one was proposed', () => {
    const plain = askFromRequest('item/commandExecution/requestApproval', { ...COMMAND, availableDecisions: undefined, proposedExecpolicyAmendment: null }, 0)!;
    expect(plain.ask.decisions).toEqual(['accept', 'acceptForSession', 'decline', 'cancel']);
    const ruled = askFromRequest('item/commandExecution/requestApproval', { ...COMMAND, availableDecisions: null }, 0)!;
    expect(ruled.ask.decisions).toEqual(['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel']);
    // Offered by the list but with no rule to save: not taken.
    const noRule = askFromRequest('item/commandExecution/requestApproval', { ...COMMAND, proposedExecpolicyAmendment: [] }, 0)!;
    expect(noRule.ask.decisions).toEqual(['accept', 'decline', 'cancel']);
  });

  it('a second approval inside one command has its own handle', () => {
    expect(askFromRequest('item/commandExecution/requestApproval', { ...COMMAND, approvalId: 'sub-2' }, 0)!.ask.toolUseId).toBe('exec-1:sub-2');
  });

  it('a patch approval is an ask about the patch\'s card', () => {
    expect(askFromRequest('item/fileChange/requestApproval', { threadId: 't', turnId: 'turn-1', itemId: 'patch-1', reason: null, grantRoot: '/w/out' }, 5)!.ask).toEqual({
      toolUseId: 'patch-1', kind: 'fileChange', toolName: 'file_change', turnId: 'turn-1', requestedAt: 5, reason: null,
      decisions: ['accept', 'acceptForSession', 'decline', 'cancel'], fileChange: { grantRoot: '/w/out' },
    });
  });

  it('a question opens a card in the shape of Claude\'s AskUserQuestion', () => {
    const questions = [{ id: 'q1', header: 'Stack', question: 'Which stack?', isOther: true, isSecret: false, options: [{ label: 'Node', description: 'JS' }, { label: 'Go', description: 'Fast' }] }];
    const request = askFromRequest('item/tool/requestUserInput', { threadId: 't', turnId: 'turn-1', itemId: 'call_9', questions }, 0)!;
    expect(request.ask).toMatchObject({ toolUseId: 'call_9', kind: 'question', toolName: 'AskUserQuestion', decisions: [], questions });
    expect(request.open).toEqual([{
      type: 'assistant',
      message: { role: 'assistant', content: [{
        type: 'tool_use', id: 'call_9', name: 'AskUserQuestion',
        input: { questions: [{ question: 'Which stack?', header: 'Stack', multiSelect: false, options: [{ label: 'Node', description: 'JS' }, { label: 'Go', description: 'Fast' }] }] },
      }] },
    }]);
  });

  it('is not an ask when malformed, or when it is some other request', () => {
    expect(askFromRequest('item/commandExecution/requestApproval', { turnId: 'x' }, 0)).toBeNull();
    expect(askFromRequest('item/tool/requestUserInput', { itemId: 'c', questions: [] }, 0)).toBeNull();
    expect(askFromRequest('item/permissions/requestApproval', { itemId: 'c' }, 0)).toBeNull();
    expect(askFromRequest('item/fileChange/requestApproval', null, 0)).toBeNull();
  });
});

describe('answers', () => {
  const command = askFromRequest('item/commandExecution/requestApproval', COMMAND, 0)!.ask;

  it('an approval answers with codex\'s decision; "always" saves the rule it proposed', () => {
    expect(approvalResponse(command, 'accept')).toEqual({ decision: 'accept' });
    expect(approvalResponse(command, 'decline')).toEqual({ decision: 'decline' });
    expect(approvalResponse(command, 'cancel')).toEqual({ decision: 'cancel' });
    expect(approvalResponse(command, 'acceptAlways')).toEqual({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['curl'] } } });
  });

  it('a decision the ask does not take is no answer', () => {
    expect(approvalResponse(command, 'acceptForSession')).toBeNull();
    const patch = askFromRequest('item/fileChange/requestApproval', { turnId: 't', itemId: 'p' }, 0)!.ask;
    expect(approvalResponse(patch, 'acceptAlways')).toBeNull();
    expect(approvalResponse(patch, 'acceptForSession')).toEqual({ decision: 'acceptForSession' });
    expect(isCodexApprovalDecision('accept')).toBe(true);
    expect(isCodexApprovalDecision('approve')).toBe(false);
  });

  it('a question\'s answer is re-keyed from the question\'s text to its id; typed text answers what nothing was picked for', () => {
    const questions = [
      { id: 'q1', header: 'Stack', question: 'Which stack?', options: [{ label: 'Node', description: '' }] },
      { id: 'q2', header: 'Tests', question: 'Which tests?', options: [{ label: 'Unit', description: '' }, { label: 'E2E', description: '' }] },
      { id: 'q3', header: 'Name', question: 'What name?', options: null },
    ];
    const ask = askFromRequest('item/tool/requestUserInput', { turnId: 't', itemId: 'c', questions }, 0)!.ask;
    const response = questionResponse(ask, { answers: { 'Which stack?': 'Node', 'Which tests?': ['Unit', 'E2E'] }, response: ' zeta ' });
    expect(response).toEqual({ answers: { q1: { answers: ['Node'] }, q2: { answers: ['Unit', 'E2E'] }, q3: { answers: ['zeta'] } } });
    expect(questionResultText(ask, response)).toBe('Which stack? → Node\nWhich tests? → Unit, E2E\nWhat name? → zeta');
    expect(questionResponse(ask, { answers: {} })).toEqual({ answers: {} });
    expect(questionResultText(ask, DISMISSED_QUESTION_RESPONSE)).toContain('Which stack? → (no answer)');
    // A question is not approved or declined.
    expect(approvalResponse(ask, 'accept')).toBeNull();
  });

  it('never writes a secret answer into the recorded result, only into the answer codex gets', () => {
    const questions = [
      { id: 'q1', header: 'Token', question: 'Your API token?', isOther: true, isSecret: true, options: null },
      { id: 'q2', header: 'Env', question: 'Which env?', isOther: false, isSecret: false, options: [{ label: 'prod', description: '' }] },
    ];
    const ask = askFromRequest('item/tool/requestUserInput', { turnId: 't', itemId: 'c', questions }, 0)!.ask;
    const response = questionResponse(ask, { answers: { 'Which env?': 'prod' }, response: 'sk-live-123' });
    expect(JSON.stringify(response)).toContain('sk-live-123');
    const text = questionResultText(ask, response);
    expect(text).not.toContain('sk-live-123');
    expect(text).toContain('Your API token? → (secret answer given)');
    expect(questionResultText(ask, DISMISSED_QUESTION_RESPONSE)).toContain('Your API token? → (no answer)');
  });
});

describe('refusalFor — requests no person is asked', () => {
  it('refuses each in its own terms, and anything unknown as unsupported', () => {
    expect(refusalFor('item/permissions/requestApproval')).toEqual({ permissions: {}, scope: 'turn' });
    expect(refusalFor('mcpServer/elicitation/request')).toEqual({ action: 'decline', content: null, _meta: null });
    expect(refusalFor('item/commandExecution/requestApproval')).toEqual({ decision: 'decline' });
    expect(refusalFor('item/tool/requestUserInput')).toEqual({ answers: {} });
    expect(() => refusalFor('account/chatgptAuthTokens/refresh')).toThrow(CodexUnsupportedRequestError);
  });
});
