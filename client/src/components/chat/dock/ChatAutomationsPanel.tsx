/**
 * ChatAutomationsPanel — what this chat is WAITING FOR.
 *
 * An agent chat can arm automations (`packages/protocol/src/chatAutomation.ts`).
 * One concept, two kinds: a TRIGGER waits for something to happen (a job
 * finishing, a task reaching a status, a PR merging, a deploy landing) and a
 * SCHEDULE waits for a time (one instant, or a cron inside an optional
 * window). Both carry an INSTRUCTION — what the agent is told when it fires —
 * and both fire the same way: an unattended turn in this room, posted here, so
 * the chat is the log.
 *
 * This panel is that list, made readable. Two rules shape it:
 *
 *  - **It is read in words, not in syntax.** `0 9 * * *` is a fact about the
 *    storage, not an answer to "what is this chat going to do?", so every row
 *    reads as a sentence — cronstrue for the repeat, the zone it is read in,
 *    the window it lives inside, the job or task or project it is about by
 *    NAME when the workspace knows one.
 *  - **Triggers are not a form here.** They are armed in conversation ("tell
 *    me when this job is done and then merge it") because the thing a trigger
 *    is about is whatever the agent and the person were just discussing —
 *    picking a job out of a dropdown is the slow way to say something the chat
 *    already knows. So triggers are listed, enabled/disabled and cancelled
 *    here, and the panel says in one line where they come from. A SCHEDULE has
 *    no such context (nine o'clock is nine o'clock), so that half is a form.
 *
 * Every mutation REFETCHES rather than patching the list in place: an
 * automation is server state with a lifecycle of its own — it disarms itself
 * when a one-shot fires, it disables itself past its window — so an optimistic
 * row would start lying the moment the server disagreed.
 */
import { withoutPurchaseWording } from '@runhq/ui/platform/purchases';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import cronstrue from 'cronstrue';
import {
  CHAT_SCHEDULE_PRESETS,
  cronForPreset,
  isCronShape,
  type ChatAutomation,
  type ChatScheduleSpec,
  type ChatSchedulePreset,
  type ChatTriggerSpec,
} from '@runhq/server-protocol';
import { useJobStore, useProjectStore, useTodoStore } from '@runhq/ui';
import { AlertTriangle, Bell, CalendarClock, Loader2, Plus, Trash2, X } from 'lucide-react';
import {
  listChatAutomations,
  createChatAutomation,
  updateChatAutomation,
  deleteChatAutomation,
} from '../../../api/chatAutomationsApi';
import { formatRelativeTime } from '../../../utils/relativeTime';
import { PRIMARY_BUTTON, SECONDARY_BUTTON, Switch } from '../../users/crmControls';
import { browserTimeZone, timeZoneOptions } from '../../../lib/timezones';

// ---------------------------------------------------------------------------
// Wall-clock time in a named zone
// ---------------------------------------------------------------------------

/**
 * How far `timeZone` is ahead of UTC at a given instant, in ms.
 *
 * `Intl` is the only thing in the browser that knows a zone's rules, so the
 * offset is read back OUT of a formatted date rather than looked up: format
 * the instant in the zone, read the wall clock it produced, and the difference
 * from the same wall clock in UTC is the offset — DST included, because the
 * formatter applied it.
 */
export function zoneOffsetMs(timeZone: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  // `hour12: false` prints midnight as 24 in some engines.
  const hour = read('hour') % 24;
  // Sub-second precision survives the round trip: a formatter has no
  // milliseconds part, so they are carried over from the instant itself —
  // without that, an end-of-day `23:59:59.999` came back a second late.
  const ms = ((utcMs % 1000) + 1000) % 1000;
  const asUtc = Date.UTC(read('year'), read('month') - 1, read('day'), hour, read('minute'), read('second'), ms);
  return asUtc - utcMs;
}

export interface WallClock {
  year: number; month: number; day: number;
  hour?: number; minute?: number; second?: number; ms?: number;
}

/**
 * The instant at which a wall clock reads this, in this zone.
 *
 * Two passes: the first offset is the one at the naive UTC guess, which is
 * wrong by an hour when the guess and the answer fall on opposite sides of a
 * DST change; applying it and re-reading the offset at that corrected instant
 * settles it. (An hour that does not exist — the spring-forward gap — lands on
 * the instant the clock jumps to, which is the only honest answer.)
 */
export function wallClockToEpoch(at: WallClock, timeZone: string): number {
  const guess = Date.UTC(at.year, at.month - 1, at.day, at.hour ?? 0, at.minute ?? 0, at.second ?? 0, at.ms ?? 0);
  const first = guess - zoneOffsetMs(timeZone, guess);
  return guess - zoneOffsetMs(timeZone, first);
}

/** `2026-10-03` → its parts, or null when it is not a date. */
export function parseDateInput(value: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

/** `09:30` (or `09:30:00`) → its parts, or null when it is not a time. */
export function parseTimeInput(value: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value.trim());
  if (!m) return null;
  const [hour, minute] = [Number(m[1]), Number(m[2])];
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}


const DATE_TIME = new Intl.DateTimeFormat(undefined, {
  weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
});
const DATE_ONLY = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

// ---------------------------------------------------------------------------
// Saying it in words
// ---------------------------------------------------------------------------

/** Names the workspace already knows for the things a trigger can be about. */
export interface AutomationSubjectNames {
  job?: (id: string) => string | null;
  task?: (id: string) => string | null;
  project?: (id: string) => string | null;
}

/** An id has no business being read aloud in full. */
function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 8)}…` : id;
}

function humanList(values: readonly string[]): string {
  const words = values.map((v) => v.replace(/_/g, ' '));
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

/** What a repeating expression says, in words — the raw cron if it cannot be read. */
export function cronSentence(cron: string): string {
  try {
    // VERBOSE: "At 09:00 AM" alone does not say every day, and the panel's
    // whole job is that a person can read what the chat will do.
    return cronstrue.toString(cron, { use24HourTimeFormat: false, verbose: true });
  } catch {
    return `Cron ${cron}`;
  }
}

/** Is this something croner (and the person) will accept? */
export function cronProblem(cron: string): string | null {
  const value = cron.trim();
  if (!value) return 'A cron expression is five fields: minute hour day month weekday.';
  if (!isCronShape(value)) return 'That is not a five-field cron expression.';
  try {
    cronstrue.toString(value);
  } catch {
    return 'That cron expression could not be read.';
  }
  return null;
}

/** One schedule, as a sentence. */
export function scheduleSentence(spec: ChatScheduleSpec, now = Date.now()): string {
  if (spec.runAt !== undefined && spec.runAt !== null) {
    const when = DATE_TIME.format(new Date(spec.runAt));
    return spec.runAt <= now ? `Once — was due ${when}` : `Once, on ${when}`;
  }
  if (!spec.cron) return 'A schedule with no time';
  const zone = spec.timezone ? ` (${spec.timezone})` : '';
  const from = spec.startsAt ? `from ${DATE_ONLY.format(new Date(spec.startsAt))}` : '';
  const until = spec.endsAt ? `until ${DATE_ONLY.format(new Date(spec.endsAt))}` : '';
  const window = [from, until].filter(Boolean).join(' ');
  return `${cronSentence(spec.cron)}${zone}${window ? `, ${window}` : ''}`;
}

/** One trigger, as a sentence — by name wherever the workspace knows one. */
export function triggerSentence(spec: ChatTriggerSpec, names: AutomationSubjectNames = {}): string {
  const { scope, match } = spec;
  const jobName = scope.jobId ? names.job?.(scope.jobId) ?? `job ${shortId(scope.jobId)}` : null;
  const taskName = scope.taskId ? names.task?.(scope.taskId) ?? `task ${shortId(scope.taskId)}` : null;
  const projectName = scope.projectId ? names.project?.(scope.projectId) ?? 'this project' : null;
  const inProject = projectName ? ` in ${projectName}` : '';

  let sentence: string;
  switch (spec.event) {
    case 'job.finished':
      sentence = `When ${jobName ?? `any job${inProject || ''}`} finishes`;
      if (match?.failedOnly) sentence += ', and it failed';
      break;
    case 'job.needs_help':
      sentence = `When ${jobName ?? `any job${inProject || ''}`} needs help`;
      break;
    case 'task.status':
      sentence = match?.statuses?.length
        ? `When ${taskName ?? `any task${inProject || ''}`} becomes ${humanList(match.statuses)}`
        : `When ${taskName ?? `any task${inProject || ''}`} changes status`;
      break;
    case 'pr.merged':
      sentence = scope.prNumber !== undefined
        ? `When PR #${scope.prNumber} merges`
        : `When a pull request${inProject || ''} merges`;
      break;
    case 'deploy.finished': {
      const where = match?.environmentIds?.length ? ` to ${humanList(match.environmentIds)}` : '';
      sentence = `When a deploy${inProject || ''}${where} finishes`;
      if (match?.failedOnly) sentence += ', and it failed';
      break;
    }
    default:
      sentence = spec.event;
  }
  return spec.once ? sentence : `${sentence} — every time`;
}

/** Either kind, as a sentence. */
export function automationSentence(
  automation: ChatAutomation,
  names: AutomationSubjectNames = {},
  now = Date.now(),
): string {
  if (automation.kind === 'schedule' && automation.schedule) return scheduleSentence(automation.schedule, now);
  if (automation.kind === 'trigger' && automation.trigger) return triggerSentence(automation.trigger, names);
  return automation.kind === 'trigger' ? 'A trigger with nothing to wait for' : 'A schedule with no time';
}

// ---------------------------------------------------------------------------
// The add-a-schedule form, as values
// ---------------------------------------------------------------------------

/** The form's fields. Kept out of the component so the arithmetic is testable. */
export interface ScheduleFormValues {
  preset: ChatSchedulePreset;
  /** `once` only: the day it fires. */
  date: string;
  /** `HH:MM`, read in `timezone`. Unused by `custom`, which carries its own. */
  time: string;
  /** `weekly`: 0–6, Sunday first. */
  weekday: number;
  /** `monthly`: 1–31. */
  dayOfMonth: number;
  /** `custom`: the expression as typed. */
  cron: string;
  timezone: string;
  /** Optional window, as dates in `timezone`. Not offered for `once`. */
  startDate: string;
  endDate: string;
}

export const PRESET_LABELS: Record<ChatSchedulePreset, string> = {
  once: 'Once',
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly',
  monthly: 'Monthly',
  custom: 'Custom cron',
};

const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function defaultScheduleForm(timezone = browserTimeZone(), now = Date.now()): ScheduleFormValues {
  // Tomorrow, in the viewer's own zone, is the only day a "once" can default
  // to that is certainly still ahead of them.
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(now + 24 * 60 * 60 * 1000));
  return {
    preset: 'daily',
    date: parts,
    time: '09:00',
    weekday: 1,
    dayOfMonth: 1,
    cron: '',
    timezone,
    startDate: '',
    endDate: '',
  };
}

/**
 * The `ChatScheduleSpec` a form describes — or the one thing wrong with it.
 * Never both: a spec that cannot be built is a `problem`, and the Save button
 * is what a problem disables.
 */
export function buildScheduleSpec(
  values: ScheduleFormValues,
  now = Date.now(),
): { schedule: ChatScheduleSpec | null; problem: string | null } {
  const zone = values.timezone || browserTimeZone();

  if (values.preset === 'once') {
    const day = parseDateInput(values.date);
    const time = parseTimeInput(values.time);
    if (!day || !time) return { schedule: null, problem: 'Pick the day and time it should run.' };
    const runAt = wallClockToEpoch({ ...day, ...time }, zone);
    if (runAt <= now) return { schedule: null, problem: 'That moment has already passed.' };
    // A one-shot is an absolute instant; the zone was only how it was said.
    return { schedule: { runAt }, problem: null };
  }

  let cron: string | null;
  if (values.preset === 'custom') {
    const problem = cronProblem(values.cron);
    if (problem) return { schedule: null, problem };
    cron = values.cron.trim();
  } else {
    const time = parseTimeInput(values.time);
    if (!time) return { schedule: null, problem: 'Pick the time it should run.' };
    cron = cronForPreset(values.preset, { ...time, weekday: values.weekday, dayOfMonth: values.dayOfMonth });
  }
  if (!cron) return { schedule: null, problem: 'That repeat has no schedule of its own.' };

  const schedule: ChatScheduleSpec = { cron, timezone: zone };

  if (values.startDate) {
    const day = parseDateInput(values.startDate);
    if (!day) return { schedule: null, problem: 'The start date is not a date.' };
    schedule.startsAt = wallClockToEpoch(day, zone);
  }
  if (values.endDate) {
    const day = parseDateInput(values.endDate);
    if (!day) return { schedule: null, problem: 'The end date is not a date.' };
    // Through the END of that day: an automation asked to stop "on the 31st"
    // must still run on the 31st.
    schedule.endsAt = wallClockToEpoch({ ...day, hour: 23, minute: 59, second: 59, ms: 999 }, zone);
  }
  if (schedule.startsAt && schedule.endsAt && schedule.endsAt <= schedule.startsAt) {
    return { schedule: null, problem: 'The window ends before it starts.' };
  }
  if (schedule.endsAt && schedule.endsAt <= now) {
    return { schedule: null, problem: 'That window has already closed.' };
  }
  return { schedule, problem: null };
}

// ---------------------------------------------------------------------------
// The data
// ---------------------------------------------------------------------------

const NOT_CONNECTED = 'Not connected to this workspace.';

export interface ChatAutomationsState {
  automations: ChatAutomation[];
  loading: boolean;
  error: string | null;
  /** Re-read the list from the server. Every mutation ends in one. */
  reload: () => void;
}

export function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? withoutPurchaseWording(err.message) : fallback;
}

/**
 * What a chat is waiting for, kept in step with the server.
 *
 * Owned by the DOCK rather than by the panel, because the header's count needs
 * it whether the panel is open or not — one read, two readers.
 */
export function useChatAutomations(channelId: string | null): ChatAutomationsState {
  const [automations, setAutomations] = useState<ChatAutomation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);
  const reload = useCallback(() => setSeq((n) => n + 1), []);

  useEffect(() => {
    if (!channelId) {
      setAutomations([]);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    listChatAutomations(channelId)
      .then((rows) => {
        if (cancelled) return;
        if (rows === null) throw new Error(NOT_CONNECTED);
        setAutomations(rows);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setAutomations([]);
        setError(errorText(err, 'The automations could not be loaded.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [channelId, seq]);

  return { automations, loading, error, reload };
}

/** Triggers first, then schedules; newest first inside each. */
export function groupAutomations(automations: readonly ChatAutomation[]): {
  triggers: ChatAutomation[];
  schedules: ChatAutomation[];
} {
  const newestFirst = (a: ChatAutomation, b: ChatAutomation) => b.createdAt - a.createdAt;
  return {
    triggers: automations.filter((a) => a.kind === 'trigger').sort(newestFirst),
    schedules: automations.filter((a) => a.kind === 'schedule').sort(newestFirst),
  };
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

export interface ChatAutomationsPanelProps {
  channelId: string;
  /** The chat this belongs to, for the panel's own heading. */
  chatName: string;
  state: ChatAutomationsState;
  onClose: () => void;
}

const INPUT = 'w-full min-w-0 h-9 rounded-lg border border-slate-600 bg-slate-900 px-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none [color-scheme:dark]';
const LABEL = 'block text-xs font-medium text-slate-300 mb-1.5';

export function ChatAutomationsPanel({ channelId, chatName, state, onClose }: ChatAutomationsPanelProps) {
  const { automations, loading, error, reload } = state;
  const jobs = useJobStore((s) => s.jobs);
  const todos = useTodoStore((s) => s.todos);
  const projects = useProjectStore((s) => s.projects);
  const names = useMemo<AutomationSubjectNames>(() => ({
    job: (id) => jobs.get(id)?.name ?? null,
    task: (id) => todos.get(id)?.title ?? null,
    project: (id) => projects.get(id)?.name ?? null,
  }), [jobs, todos, projects]);

  const { triggers, schedules } = useMemo(() => groupAutomations(automations), [automations]);
  const [adding, setAdding] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  const empty = !loading && !error && automations.length === 0;

  return (
    <section
      aria-label={`Automations for ${chatName}`}
      data-testid="chat-automations-panel"
      className="absolute inset-0 z-10 flex flex-col bg-slate-900"
    >
      <header className="shrink-0 flex items-center gap-2 h-11 px-3 border-b border-slate-700">
        <Bell className="w-4 h-4 shrink-0 text-slate-400" />
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-slate-100">Automations</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close automations"
          className="shrink-0 w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto">
        {loading && (
          <p className="flex items-center gap-2 px-4 py-4 text-sm text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading automations…
          </p>
        )}

        {error && (
          <div role="alert" className="m-3 rounded-xl border border-rose-400/40 bg-rose-500/10 p-3">
            <p className="flex items-start gap-2 text-sm text-rose-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /><span className="min-w-0">{error}</span>
            </p>
            <button
              type="button"
              onClick={reload}
              className={`mt-2 ${SECONDARY_BUTTON}`}
            >
              Try again
            </button>
          </div>
        )}

        {rowError && (
          <p role="alert" className="mx-3 mt-3 rounded-lg border border-rose-400/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {rowError}
          </p>
        )}

        {empty && (
          <p className="px-4 py-8 text-center text-sm text-slate-400" data-testid="chat-automations-empty">
            Nothing yet. Ask the agent to watch something, or add a schedule.
          </p>
        )}

        {/*
          The Triggers group stands even with nothing in it, as long as the
          chat has SOMETHING armed: its note is the only place the panel says
          where triggers come from, and a chat that has only schedules would
          otherwise never learn that the other half exists. (With nothing
          armed at all the empty state below says the same thing.)
        */}
        {automations.length > 0 && (
          <Group
            title="Triggers"
            note="Ask the agent to watch a job, task, pull request or deploy."
          >
            {triggers.map((a) => (
              <AutomationRow key={a.id} automation={a} names={names} reload={reload} onError={setRowError} />
            ))}
          </Group>
        )}

        {schedules.length > 0 && (
          <Group title="Schedules">
            {schedules.map((a) => (
              <AutomationRow key={a.id} automation={a} names={names} reload={reload} onError={setRowError} />
            ))}
          </Group>
        )}

        {/*
          Only the SCHEDULE half is a form: what a trigger waits for is
          whatever the chat was just about, which the agent already has and a
          dropdown would make the person say again.
        */}
        <div className="p-3">
          {adding ? (
            <AddScheduleForm
              channelId={channelId}
              onDone={() => { setAdding(false); reload(); }}
              onCancel={() => setAdding(false)}
            />
          ) : (
            <button
              type="button"
              onClick={() => { setRowError(null); setAdding(true); }}
              className={`${SECONDARY_BUTTON} w-full h-9`}
            >
              <Plus className="w-3.5 h-3.5" /> Add a schedule
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function Group({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mx-3 mt-3 rounded-xl border border-slate-700/70 bg-slate-800/50">
      <div className="border-b border-slate-700/70 px-3 py-2.5">
        <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
        {note && <p className="mt-0.5 text-xs text-slate-400">{note}</p>}
      </div>
      <ul className="divide-y divide-slate-700/60">{children}</ul>
    </section>
  );
}

const INSTRUCTION_CLAMP = 'line-clamp-2';

function AutomationRow({
  automation, names, reload, onError,
}: {
  automation: ChatAutomation;
  names: AutomationSubjectNames;
  reload: () => void;
  onError: (message: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const sentence = automationSentence(automation, names);

  /**
   * Is the instruction actually longer than the two lines it is clamped to?
   * Measured rather than assumed: an instruction of five words needs no
   * "More", and a control that does nothing when pressed is worse than no
   * control. Not measured while expanded — nothing overflows then, and the
   * answer would take "Less" away mid-read.
   */
  const instructionRef = useRef<HTMLParagraphElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const el = instructionRef.current;
    if (!el || expanded) return;
    setOverflowing(el.scrollHeight > el.clientHeight + 1);
  }, [automation.instruction, expanded]);

  const run = async (what: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    onError(null);
    try {
      await what();
      reload();
    } catch (err) {
      onError(errorText(err, fallback));
    } finally {
      setBusy(false);
    }
  };

  const fired = automation.lastFiredAt
    ? `Last fired ${formatRelativeTime(automation.lastFiredAt)}${automation.fireCount > 1 ? ` · ${automation.fireCount} times` : ''}`
    : 'Never fired';

  return (
    <li
      data-testid={`automation-${automation.id}`}
      data-enabled={String(automation.enabled)}
      className={`px-3 py-3 ${automation.enabled ? '' : 'opacity-60'}`}
    >
      <div className="flex items-start gap-2">
        {automation.kind === 'schedule'
          ? <CalendarClock className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-400" />
          : <Bell className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-400" />}
        <p className="flex-1 min-w-0 text-sm font-medium text-slate-100 leading-snug break-words">{sentence}</p>
        <Switch
          on={automation.enabled}
          label={automation.enabled ? 'Enabled' : 'Disabled'}
          disabled={busy}
          onToggle={() => void run(
            () => updateChatAutomation(automation.id, { enabled: !automation.enabled }),
            automation.enabled ? 'It could not be disabled.' : 'It could not be enabled.',
          )}
        />
        {confirming ? (
          <button
            type="button"
            aria-label="Confirm delete"
            disabled={busy}
            onClick={() => void run(() => deleteChatAutomation(automation.id), 'It could not be deleted.')}
            className="shrink-0 px-2 h-6 rounded-md text-xs font-semibold bg-rose-300 text-slate-950 hover:bg-rose-200 disabled:opacity-50 transition-colors"
          >
            Delete?
          </button>
        ) : (
          <button
            type="button"
            aria-label="Delete"
            disabled={busy}
            onClick={() => setConfirming(true)}
            onBlur={() => setConfirming(false)}
            className="shrink-0 w-6 h-6 flex items-center justify-center rounded-md text-slate-400 hover:bg-slate-700/60 hover:text-rose-300 disabled:opacity-50 transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <p
        ref={instructionRef}
        className={`mt-1 pl-5 text-xs text-slate-300 leading-snug whitespace-pre-wrap break-words ${expanded ? '' : INSTRUCTION_CLAMP}`}
      >
        {automation.instruction}
      </p>
      <div className="mt-1 pl-5 flex items-center gap-2 flex-wrap">
        {(overflowing || expanded) && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="text-xs text-blue-300 hover:text-blue-200 transition-colors"
          >
            {expanded ? 'Less' : 'More'}
          </button>
        )}
        <span className="text-xs text-slate-400">{fired}</span>
        {automation.createdByName && <span className="text-xs text-slate-400">· by {automation.createdByName}</span>}
      </div>
      {automation.lastError && (
        <p className="pl-5 mt-1 text-xs text-amber-300 break-words">Last run: {automation.lastError}</p>
      )}
    </li>
  );
}

function AddScheduleForm({
  channelId, onDone, onCancel,
}: {
  channelId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [values, setValues] = useState<ScheduleFormValues>(() => defaultScheduleForm());
  const [instruction, setInstruction] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The viewer's own zone guaranteed present, then UTC.
  const zones = useMemo(() => timeZoneOptions(browserTimeZone(), 'UTC'), []);
  const set = <K extends keyof ScheduleFormValues>(key: K, value: ScheduleFormValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  const { schedule, problem } = useMemo(() => buildScheduleSpec(values), [values]);
  const sentence = schedule ? scheduleSentence(schedule) : null;
  const canSave = !!schedule && !!instruction.trim() && !saving;

  const save = async () => {
    if (!schedule || !instruction.trim()) return;
    setSaving(true);
    setSaveError(null);
    try {
      const made = await createChatAutomation(channelId, {
        kind: 'schedule',
        instruction: instruction.trim(),
        schedule,
      });
      if (made === null) throw new Error(NOT_CONNECTED);
      onDone();
    } catch (err) {
      setSaveError(errorText(err, 'The schedule could not be armed.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      aria-label="Add a schedule"
      className="space-y-2.5"
      onSubmit={(e) => { e.preventDefault(); void save(); }}
    >
      <div>
        <label className={LABEL} htmlFor="automation-repeat">Repeat</label>
        <select
          id="automation-repeat"
          className={INPUT}
          value={values.preset}
          onChange={(e) => set('preset', e.target.value as ChatSchedulePreset)}
        >
          {CHAT_SCHEDULE_PRESETS.map((p) => <option key={p} value={p}>{PRESET_LABELS[p]}</option>)}
        </select>
      </div>

      {values.preset === 'once' && (
        <div>
          <label className={LABEL} htmlFor="automation-date">Date</label>
          <input id="automation-date" type="date" className={INPUT} value={values.date} onChange={(e) => set('date', e.target.value)} />
        </div>
      )}

      {values.preset === 'weekly' && (
        <div>
          <label className={LABEL} htmlFor="automation-weekday">Day of the week</label>
          <select id="automation-weekday" className={INPUT} value={values.weekday} onChange={(e) => set('weekday', Number(e.target.value))}>
            {WEEKDAY_LABELS.map((label, index) => <option key={label} value={index}>{label}</option>)}
          </select>
        </div>
      )}

      {values.preset === 'monthly' && (
        <div>
          <label className={LABEL} htmlFor="automation-day-of-month">Day of the month</label>
          <select id="automation-day-of-month" className={INPUT} value={values.dayOfMonth} onChange={(e) => set('dayOfMonth', Number(e.target.value))}>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
      )}

      {values.preset === 'custom' ? (
        <div>
          <label className={LABEL} htmlFor="automation-cron">Cron expression</label>
          <input
            id="automation-cron"
            className={`${INPUT} font-mono`}
            placeholder="0 9 * * 1-5"
            value={values.cron}
            onChange={(e) => set('cron', e.target.value)}
          />
        </div>
      ) : (
        <div>
          <label className={LABEL} htmlFor="automation-time">Time</label>
          <input id="automation-time" type="time" className={INPUT} value={values.time} onChange={(e) => set('time', e.target.value)} />
        </div>
      )}

      <div>
        <label className={LABEL} htmlFor="automation-timezone">Timezone</label>
        <select id="automation-timezone" className={INPUT} value={values.timezone} onChange={(e) => set('timezone', e.target.value)}>
          {zones.map((z) => <option key={z} value={z}>{z}</option>)}
        </select>
      </div>

      {values.preset !== 'once' && (
        <div className="grid grid-cols-2 gap-2">
          <div className="min-w-0">
            <label className={LABEL} htmlFor="automation-start">Start (optional)</label>
            <input id="automation-start" type="date" className={INPUT} value={values.startDate} onChange={(e) => set('startDate', e.target.value)} />
          </div>
          <div className="min-w-0">
            <label className={LABEL} htmlFor="automation-end">End (optional)</label>
            <input id="automation-end" type="date" className={INPUT} value={values.endDate} onChange={(e) => set('endDate', e.target.value)} />
          </div>
        </div>
      )}

      <div>
        <label className={LABEL} htmlFor="automation-instruction">Tell the agent</label>
        <textarea
          id="automation-instruction"
          rows={3}
          className={`${INPUT} h-auto py-2 resize-y`}
          placeholder="Post a summary of what shipped yesterday."
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
        />
      </div>

      {/* What was just described, read back — before it is armed, not after. */}
      {sentence
        ? <p data-testid="automation-preview" className="text-xs text-emerald-300 leading-snug">{sentence}</p>
        : <p data-testid="automation-problem" className="text-xs text-amber-300 leading-snug">{problem}</p>}

      {saveError && <p role="alert" className="text-xs text-rose-300 leading-snug">{saveError}</p>}

      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={!canSave}
          className={`${PRIMARY_BUTTON} flex-1 h-9`}
        >
          {saving ? 'Arming…' : 'Save schedule'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className={`${SECONDARY_BUTTON} h-9`}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The count the dock's ⋯ menu shows beside "Automations…". */
export function armedCount(automations: readonly ChatAutomation[]): number {
  return automations.filter((a) => a.enabled).length;
}
