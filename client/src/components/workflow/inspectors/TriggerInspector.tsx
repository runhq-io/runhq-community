import { useMemo } from 'react';
import { parseExpression as parseCronExpression } from 'cron-parser';
import cronstrue from 'cronstrue';
import { Play, Loader2 } from 'lucide-react';
import type { WorkflowNode, TriggerData, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_MONO, FieldSelect } from './Field';
import { INPUT_SM_MONO, LinkButton } from '../../settings/settingsForm';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../users/crmControls';
import { generateWebhookSecret } from '../secrets';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';

// Workspace-scoped URL/header helpers — see workflowStore.ts for rationale.
const buildUrl = (path: string): string =>
  (window as any).server?.connection?.buildUrl?.(path) ?? path;
const getHeaders = (contentType?: string): HeadersInit =>
  (window as any).server?.connection?.getHeaders?.(contentType) ?? {};

type TriggerNode = Extract<WorkflowNode, { type: 'trigger' }>;

interface Props {
  node: TriggerNode;
  def: WorkflowDefinition;
  onChange: (n: TriggerNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  agentId?: string;
  onSelectNode?: (id: string) => void;
  /** When set, render a "Run" button that fires this trigger node on demand.
   *  Receives this node's id. Owned by the job workspace (confirmation + run
   *  navigation); undefined on agent-template / read-only surfaces. */
  onRun?: (triggerNodeId: string) => void;
  /** True while a run is being created — spins/disables the Run button. */
  running?: boolean;
  /** Disable Run (e.g. unsaved/invalid graph), with an explanatory tooltip. */
  runDisabled?: boolean;
  runDisabledReason?: string;
}

export function TriggerInspector({ node, def, onChange, onEdgesChange, readOnly, agentId, onSelectNode, onRun, running, runDisabled, runDisabledReason }: Props) {
  const updateData = (data: TriggerData) => onChange({ ...node, data });
  const kind = node.data.kind;
  const scaffolding = useInspectorScaffolding({
    node, def, templatedStrings: [], onSelectNode, onEdgesChange, readOnly,
  });

  const cronInfo = useMemo(() => {
    if (kind !== 'cron') return null;
    const sched = (node.data as { schedule?: string }).schedule ?? '';
    if (!sched.trim()) return { ok: false as const, error: 'empty', nextFires: [], description: null };
    try {
      const it = parseCronExpression(sched, {
        tz: (node.data as any).timezone,
        currentDate: new Date(),
      });
      const nextFires: Date[] = [];
      for (let i = 0; i < 3; i++) nextFires.push(it.next().toDate());
      let description: string | null = null;
      try {
        description = cronstrue.toString(sched, { use24HourTimeFormat: false });
      } catch {
        description = null;
      }
      return { ok: true as const, nextFires, description };
    } catch (err) {
      return { ok: false as const, error: (err as Error).message, nextFires: [], description: null };
    }
  }, [kind, (node.data as any).schedule, (node.data as any).timezone]);

  const webhookUrl = agentId && kind === 'webhook'
    ? `${typeof window !== 'undefined' ? window.location.origin : ''}/api/workflows/${agentId}/webhook/${(node.data as Extract<TriggerData, { kind: 'webhook' }>).secretToken}`
    : null;

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="Trigger" nodeId={node.id} type="trigger" />
      {onRun && !readOnly && (
        <button
          type="button"
          onClick={() => onRun(node.id)}
          disabled={!!running || !!runDisabled}
          title={runDisabledReason ?? 'Run this trigger now'}
          aria-label="Run trigger"
          className={`${PRIMARY_BUTTON} w-full`}
        >
          {running
            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
            : <Play className="h-3.5 w-3.5" />}
          {running ? 'Running…' : 'Run'}
        </button>
      )}
      {scaffolding.warnings}
      <Field
        label="Fires on"
        hint={
          kind === 'widget-message' ? <>A widget user’s message goes to the running coder; it answers with <code className="text-slate-300">post_to_widget</code>.</>
          : kind === 'chat-message' ? 'Any message in this agent’s live chat goes to the running coder.'
          : undefined
        }
      >
        <FieldSelect
          aria-label="Kind"
          value={kind}
          disabled={readOnly}
          onChange={e => {
            const next = e.target.value as TriggerData['kind'];
            if (next === 'job-started') updateData({ kind: 'job-started' });
            else if (next === 'cron') updateData({ kind: 'cron', schedule: '0 9 * * *' });
            else if (next === 'widget-message') updateData({ kind: 'widget-message' });
            else if (next === 'chat-message') updateData({ kind: 'chat-message' });
            else {
              // Mint a fresh webhook secret each time we switch *into* webhook
              // mode. Kept here (not at palette level) because the Trigger
              // palette entry now defaults to `job-started` — secrets only get
              // generated when the author actually opts into a webhook.
              updateData({ kind: 'webhook', secretToken: generateWebhookSecret() });
            }
          }}
        >
          <option value="job-started">Job started</option>
          <option value="cron">Schedule</option>
          <option value="webhook">Webhook</option>
          <option value="widget-message">Widget message</option>
          <option value="chat-message">Chat message</option>
        </FieldSelect>
      </Field>
      {kind === 'cron' && (
        <Field
          label="Cron expression"
          help="Runs this workflow in a job of its own, with no task. For recurring work you want in the task list, use a Scheduled task instead — it makes a real job per run."
        >
          <input
            aria-label="Cron expression"
            className={FIELD_MONO}
            value={(node.data as Extract<TriggerData, { kind: 'cron' }>).schedule}
            disabled={readOnly}
            onChange={e => updateData({ kind: 'cron', schedule: e.target.value, timezone: (node.data as any).timezone })}
          />
          {cronInfo && (
            cronInfo.ok ? (
              <div className="mt-1.5 space-y-0.5 text-xs">
                {cronInfo.description && <p className="text-slate-200">{cronInfo.description}</p>}
                <p className="tabular-nums text-slate-400">
                  Next fires: {cronInfo.nextFires.map(d => d.toISOString().replace('T', ' ').slice(0, 16)).join(', ')}
                </p>
              </div>
            ) : (
              <p className="mt-1.5 text-xs text-rose-300">Invalid cron: {cronInfo.error}</p>
            )
          )}
        </Field>
      )}
      {kind === 'webhook' && (
        <>
          <Field label="Secret token" hint="At least 32 characters.">
            <input
              type="password"
              aria-label="Secret token"
              className={FIELD_MONO}
              value={(node.data as Extract<TriggerData, { kind: 'webhook' }>).secretToken}
              disabled={readOnly}
              onChange={e => updateData({ kind: 'webhook', secretToken: e.target.value })}
            />
          </Field>
          {webhookUrl && (
            <Field
              label="Webhook URL"
              help={<>POST JSON to this URL. Send <code>X-RunHQ-Timestamp</code> for replay protection.</>}
            >
              <div className="flex gap-2">
                <input readOnly aria-label="Webhook URL" className={`${INPUT_SM_MONO} min-w-0 flex-1 text-slate-300`} value={webhookUrl} />
                <button
                  type="button"
                  onClick={() => { navigator.clipboard.writeText(webhookUrl).catch(() => {}); }}
                  className={SECONDARY_BUTTON}
                  title="Copy URL"
                >Copy</button>
              </div>
            </Field>
          )}
          {agentId && !readOnly && (
            <LinkButton
              onClick={async () => {
                if (!window.confirm('Rotate the webhook secret? Any existing integrations will need to be updated with the new token.')) return;
                const res = await fetch(
                  buildUrl(`/api/agent-entities/${agentId}/workflow/webhook/${node.id}/rotate`),
                  { method: 'POST', headers: getHeaders() },
                );
                if (!res.ok) { alert('Rotate failed: ' + (await res.text())); return; }
                const updatedWf = await res.json();
                const updatedNode = updatedWf.definition.nodes.find((n: any) => n.id === node.id);
                if (updatedNode) onChange(updatedNode);
              }}
              className="-ml-2"
            >Rotate token</LinkButton>
          )}
        </>
      )}
      {scaffolding.incomingPaths}
      {scaffolding.outgoingPaths}
    </div>
  );
}
