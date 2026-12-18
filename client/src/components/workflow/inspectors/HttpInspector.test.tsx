// @vitest-environment jsdom
/**
 * HttpInspector — core field rendering.
 *
 * The structured credential auth dropdown was removed with the secret-variables
 * migration: HTTP auth is now expressed by writing an `Authorization` header
 * with a `{{secret.NAME}}` placeholder via the headers editor. These tests pin
 * the surviving inspector surface (method/url/headers/body) and assert the old
 * auth UI is gone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { WorkflowNode, WorkflowDefinition } from '@runhq/server-protocol';
import { HttpInspector } from './HttpInspector.js';

afterEach(() => cleanup());

type HttpNode = Extract<WorkflowNode, { type: 'http' }>;

const emptyDef = (node: HttpNode): WorkflowDefinition => ({ nodes: [node], edges: [] });

function makeNode(overrides: Partial<HttpNode> = {}): HttpNode {
  return {
    id: 'h1',
    type: 'http',
    position: { x: 0, y: 0 },
    data: {
      method: 'GET',
      url: 'https://example.com/',
    },
    ...overrides,
  } as HttpNode;
}

function renderInspector(node: HttpNode) {
  const onChange = vi.fn();
  render(<HttpInspector node={node} def={emptyDef(node)} onChange={onChange} />);
  return { onChange };
}

describe('HttpInspector', () => {
  it('renders the method, url, headers, and body fields', () => {
    renderInspector(makeNode());
    expect(screen.getByRole('combobox', { name: /method/i })).toBeTruthy();
    expect(screen.getByLabelText(/url/i)).toBeTruthy();
    expect(screen.getByLabelText(/headers/i)).toBeTruthy();
    expect(screen.getByLabelText(/body/i)).toBeTruthy();
  });

  it('writes url edits via onChange', () => {
    const { onChange } = renderInspector(makeNode());
    fireEvent.change(screen.getByLabelText(/url/i), { target: { value: 'https://api.example.com/v1' } });
    expect(onChange).toHaveBeenCalledOnce();
    const updated = onChange.mock.calls[0][0] as HttpNode;
    expect(updated.data.url).toBe('https://api.example.com/v1');
  });

  it('parses the headers JSON editor into the node data', () => {
    const { onChange } = renderInspector(makeNode());
    fireEvent.change(screen.getByLabelText(/headers/i), {
      target: { value: '{"Authorization": "Bearer {{secret.TOKEN}}"}' },
    });
    expect(onChange).toHaveBeenCalledOnce();
    const updated = onChange.mock.calls[0][0] as HttpNode;
    expect(updated.data.headers).toEqual({ Authorization: 'Bearer {{secret.TOKEN}}' });
  });

  it('does NOT render a structured auth dropdown or credential picker', () => {
    renderInspector(makeNode());
    expect(screen.queryByRole('combobox', { name: /auth/i })).toBeNull();
    expect(screen.queryByLabelText(/username/i)).toBeNull();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    const pwInputs = document.querySelectorAll('input[type="password"]');
    expect(pwInputs.length).toBe(0);
  });
});
