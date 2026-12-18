import { useEffect, useRef } from 'react';
import type { WorkflowNode, HttpMethod, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_INPUT, FIELD_MONO, FieldSelect, FIELD_TEXTAREA, FIELD_TEXTAREA_MONO, tag } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';

type HttpNode = Extract<WorkflowNode, { type: 'http' }>;
const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];


interface Props {
  node: HttpNode;
  def: WorkflowDefinition;
  onChange: (n: HttpNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
  /**
   * Dot-paths (relative to the node, e.g. `url`) the surrounding editor wants
   * spotlighted — surfaced when the editor focuses this node. Matching fields
   * get a highlight ring and scroll into view on mount.
   */
  highlightFields?: string[];
}

/**
 * Wraps a field so it can be visually spotlighted and scrolled to when its
 * dot-path is requested via `highlightFields` (credential-request flow). The
 * scroll fires once on mount; the jsdom guard keeps unit tests green.
 */
function HighlightWrap({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView?.({ block: 'center' });
  }, [active]);
  return (
    <div
      ref={ref}
      data-highlighted={active ? 'true' : undefined}
      className={active ? 'rounded-lg ring-2 ring-amber-300/70 ring-offset-4 ring-offset-slate-900' : undefined}
    >
      {children}
    </div>
  );
}

export function HttpInspector({ node, def, onChange, onEdgesChange, readOnly, onSelectNode, highlightFields }: Props) {
  const highlighted = (path: string) => !!highlightFields?.includes(path);
  const hasInstructions = !!(node.data.instructions ?? '').trim();

  const update = (data: Partial<HttpNode['data']>) => {
    onChange({ ...node, data: { ...node.data, ...data } });
  };

  // Templated strings the request will run through. URL and header values
  // are scalar; body may be a string or an object — flatten the object via
  // JSON.stringify so nested `{{...}}` placeholders are picked up by the
  // reference walker. Object body shape mirrors how `resolveBodyDeep` walks
  // it server-side, so anything the runtime would resolve also gets warned.
  const headerStrings = Object.values(node.data.headers ?? {});
  const bodyAsString = node.data.body === undefined
    ? ''
    : typeof node.data.body === 'string'
      ? node.data.body
      : JSON.stringify(node.data.body);
  const scaffolding = useInspectorScaffolding({
    node, def,
    templatedStrings: [node.data.instructions ?? '', node.data.url, ...headerStrings, bodyAsString],
    onSelectNode,
    onEdgesChange,
    readOnly,
  });

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="HTTP request" nodeId={node.id} type="http" />
      {scaffolding.warnings}
      {scaffolding.incomingPaths}
      <Field label="Label">
        <input
          aria-label="Label"
          className={FIELD_INPUT}
          value={node.data.label ?? ''}
          disabled={readOnly}
          maxLength={200}
          placeholder="Shown on the canvas"
          onChange={e => update({ label: e.target.value || undefined })}
        />
      </Field>
      <Field
        label="Instructions"
        aside={hasInstructions && (
          <span title="With instructions, this node runs an agent loop with its tools and picks its own outgoing path. Costs more tokens than a plain step." className={tag(true)}>
            Agent loop
          </span>
        )}
      >
        <textarea
          aria-label="Instructions"
          rows={4}
          className={FIELD_TEXTAREA}
          value={node.data.instructions ?? ''}
          disabled={readOnly}
          placeholder="Optional. What the agent should do — use {{nodeId.field}} for upstream values."
          onChange={e => update({ instructions: e.target.value || undefined })}
        />
      </Field>
      <Field label="Method">
        <FieldSelect
          aria-label="Method"
          value={node.data.method}
          disabled={readOnly}
          onChange={e => update({ method: e.target.value as HttpMethod })}
        >
          {METHODS.map(m => <option key={m} value={m}>{m}</option>)}
        </FieldSelect>
      </Field>
      <HighlightWrap active={highlighted('url')}>
        <Field label="URL" hint="Supports {{nodeId.field}}.">
          <input
            aria-label="URL"
            className={FIELD_MONO}
            value={node.data.url}
            disabled={readOnly}
            onChange={e => update({ url: e.target.value })}
            placeholder="https://api.example.com/v1/x"
          />
        </Field>
      </HighlightWrap>
      <Field label="Headers" hint="A JSON object.">
        <textarea
          aria-label="Headers"
          rows={3}
          className={FIELD_TEXTAREA_MONO}
          value={node.data.headers ? JSON.stringify(node.data.headers, null, 2) : ''}
          disabled={readOnly}
          onChange={e => {
            try {
              const parsed = e.target.value.trim() ? JSON.parse(e.target.value) : undefined;
              update({ headers: parsed });
            } catch { /* keep raw input on parse failure; user fixes JSON before save validation */ }
          }}
        />
      </Field>
      <Field label="Body" hint="JSON or plain text.">
        <textarea
          aria-label="Body"
          rows={3}
          className={FIELD_TEXTAREA_MONO}
          value={node.data.body !== undefined ? (typeof node.data.body === 'string' ? node.data.body : JSON.stringify(node.data.body, null, 2)) : ''}
          disabled={readOnly}
          onChange={e => {
            const raw = e.target.value;
            if (!raw) { update({ body: undefined }); return; }
            try {
              update({ body: JSON.parse(raw) });
            } catch {
              update({ body: raw });
            }
          }}
        />
      </Field>
      {scaffolding.outgoingPaths}
    </div>
  );
}
