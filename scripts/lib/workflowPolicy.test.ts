import { describe, expect, it } from 'vitest';
import { checkWorkflow } from './workflowPolicy.mjs';

const SHA = 'a'.repeat(40);

describe('workflow policy', () => {
  it('accepts SHA-pinned actions, local actions and top-level permissions', () => {
    const wf = [
      'on: [push]',
      'permissions: read-all',
      'jobs:',
      '  a:',
      '    steps:',
      `      - uses: actions/checkout@${SHA} # v7`,
      '      - uses: ./.github/actions/local',
      `    uses: org/repo/.github/workflows/x.yml@${SHA}`,
    ].join('\n');
    expect(checkWorkflow('ci.yml', wf)).toEqual([]);
  });

  it('flags tags, branches, missing permissions and pull_request_target', () => {
    const wf = ['on:', '  pull_request_target:', 'jobs:', '  a:', '    steps:', '      - uses: actions/checkout@v4', "      - uses: 'org/x@main'"].join('\n');
    const rules = checkWorkflow('ci.yml', wf).map((f) => f.rule).sort();
    expect(rules).toEqual(['workflow-permissions', 'workflow-pull-request-target', 'workflow-unpinned', 'workflow-unpinned']);
  });

  it('flags docker actions without a digest and unparseable uses lines', () => {
    const wf = ['permissions: {}', '      - uses: docker://alpine:3', '      - uses: >-'].join('\n');
    expect(checkWorkflow('ci.yml', wf).map((f) => f.rule)).toEqual(['workflow-unpinned', 'workflow-unparsed']);
  });
});
