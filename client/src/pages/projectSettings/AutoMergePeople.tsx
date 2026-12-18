import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader, Search, X } from 'lucide-react';
import { useConnectionStore } from '@runhq/ui';
import { Avatar } from '../../components/Avatar';
import { useUserDirectory, useUserDirectoryStatus } from '../../stores/userDirectoryStore';
import { readAppUsers, searchAppUsers, type AutoMergeAppUser } from './autoMergeAppUsers';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';

/** Whose work merges itself, by kind of person — the two lists the server keeps. */
export interface AutoMergePeopleLists {
  /** Team members (workspace user ids). */
  userIds: string[];
  /** App users (widget user ids): their widget tickets. */
  appUserIds: string[];
}

type Kind = 'member' | 'app';

interface Person {
  kind: Kind;
  id: string;
  name: string;
  avatarUrl: string | null;
  /** What tells this person apart: email, the app's id for them, when they were last seen. */
  detail: string;
}

/** How many of each kind the suggestions offer; typing narrows the rest. */
const SUGGESTION_LIMIT = 8;
const LOOKUP_DEBOUNCE_MS = 200;
const POPOVER_MIN_WIDTH = 320;

const KIND_LABEL: Record<Kind, string> = { member: 'Team', app: 'App user' };

function appUserPerson(u: AutoMergeAppUser): Person {
  return { kind: 'app', id: u.id, name: u.name, avatarUrl: null, detail: u.detail };
}

/**
 * The app users a stored list names, read by id. Null while being read; an id
 * the answer doesn't hold stays out of the map (shown as unknown).
 */
function useListedAppUsers(serverId: string | null, projectId: string, ids: string[]) {
  const [byId, setById] = useState<Map<string, Person> | null>(null);
  const [failed, setFailed] = useState(false);
  const key = [...ids].sort().join(',');
  useEffect(() => {
    if (!serverId || ids.length === 0) { setById(new Map()); setFailed(false); return; }
    const ctrl = new AbortController();
    setFailed(false);
    readAppUsers(serverId, projectId, ids, ctrl.signal)
      .then((users) => setById(new Map(users.map((u) => [u.id, appUserPerson(u)]))))
      .catch(() => { if (!ctrl.signal.aborted) { setById(new Map()); setFailed(true); } });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, projectId, key]);
  return { byId, failed };
}

/**
 * Whose work auto-merge may merge: the people on the list, and a search to add
 * anyone — a team member, or an app user who files tickets through the widget.
 * A PR merges on its own only when its task's author is listed (a member's task
 * by the member, a widget ticket by the app user who filed it) and whoever ran
 * its job is a listed team member — enforced server-side (AutoMergeService,
 * `isAutoMergeTrustedWork`). Error-report and Evolve tasks never merge themselves.
 *
 * Instant-save like the switches around it: an add or remove shows at once and
 * rolls back if the write fails. Someone listed who can no longer be found stays
 * visible so they can be taken off.
 *
 * Shown directly under the "Merge when ready" switch in Jobs settings ›
 * Automation — the setting's one home: the list IS what the switch means.
 */
export const AutoMergePeople: React.FC<{
  projectId: string;
  userIds: string[];
  appUserIds: string[];
  disabled: boolean;
  /** Saves the list that changed; the other is left out. */
  onChange: (next: Partial<AutoMergePeopleLists>) => Promise<unknown>;
  onError: (message: string) => void;
}> = ({ projectId, userIds, appUserIds, disabled, onChange, onError }) => {
  const serverId = useConnectionStore((s) => s.serverId);
  const directory = useUserDirectory();
  const directoryStatus = useUserDirectoryStatus();
  const [members, setMembers] = useState(userIds);
  const [appUsers, setAppUsers] = useState(appUserIds);
  const membersKey = userIds.join(',');
  const appUsersKey = appUserIds.join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setMembers(userIds); }, [membersKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setAppUsers(appUserIds); }, [appUsersKey]);

  // App users picked in this visit are known by what the search said about them;
  // the rest are read by id.
  const [picked, setPicked] = useState<Map<string, Person>>(new Map());
  const listed = useListedAppUsers(serverId, projectId, appUsers.filter((id) => !picked.has(id)));

  const memberPerson = useCallback((id: string): Person => {
    const u = directory.get(id);
    // One the directory doesn't hold is named by what we know: a former member
    // once it has answered, unknown if it couldn't be asked, pending while asked.
    const name = u?.name ?? (directoryStatus === 'loaded' ? 'Former member' : directoryStatus === 'failed' ? 'Unknown member' : 'Loading…');
    return { kind: 'member', id, name, avatarUrl: u?.avatarUrl ?? null, detail: 'Team member · their tasks, and the jobs they run' };
  }, [directory, directoryStatus]);

  const people = useMemo<Person[]>(() => [
    ...members.map(memberPerson).sort((a, b) => a.name.localeCompare(b.name)),
    ...appUsers.map((id) => picked.get(id) ?? listed.byId?.get(id) ?? {
      kind: 'app' as const,
      id,
      name: listed.byId === null ? 'Loading…' : listed.failed ? 'Unknown app user' : 'App user no longer found',
      avatarUrl: null,
      detail: 'App user',
    }),
  ], [members, appUsers, memberPerson, picked, listed.byId, listed.failed]);

  const save = (kind: Kind, next: string[]) => {
    const before = kind === 'member' ? members : appUsers;
    const set = kind === 'member' ? setMembers : setAppUsers;
    set(next);
    onChange(kind === 'member' ? { userIds: next } : { appUserIds: next }).catch((err: unknown) => {
      set(before);
      onError(err instanceof Error ? err.message : 'Couldn’t update who auto-merges');
    });
  };
  const add = (p: Person) => {
    if (p.kind === 'app') setPicked((m) => new Map(m).set(p.id, p));
    const list = p.kind === 'member' ? members : appUsers;
    if (!list.includes(p.id)) save(p.kind, [...list, p.id]);
  };
  const remove = (p: Person) => {
    const list = p.kind === 'member' ? members : appUsers;
    save(p.kind, list.filter((id) => id !== p.id));
  };

  return (
    <div>
      <div className="text-sm text-slate-200">Whose work merges itself</div>
      <p className="mt-0.5 text-xs text-slate-400">
        Add team members, and app users who file tickets through the widget. A task merges itself when its author is listed and whoever runs its job is a listed team member. Everyone else’s waits for a manual merge, and so do error-report tasks.
      </p>
      {directoryStatus === 'failed' && (
        <p className="pt-2 text-xs text-rose-300" role="alert">Couldn’t load the workspace’s members.</p>
      )}
      {!disabled && serverId && (
        <PersonSearch
          serverId={serverId}
          projectId={projectId}
          directory={directory}
          listedMembers={members}
          listedAppUsers={appUsers}
          memberPerson={memberPerson}
          onPick={add}
        />
      )}
      {people.length === 0 ? (
        <p className="pt-2 text-xs text-slate-500">Nobody yet — nothing merges itself until you add someone.</p>
      ) : (
        <ul className="space-y-1.5 pt-2" aria-label="Whose work merges itself">
          {people.map((p) => (
            <li key={`${p.kind}:${p.id}`} className={`flex items-center gap-2 ${disabled ? 'opacity-60' : ''}`}>
              <Avatar name={p.name} imageUrl={p.avatarUrl} size="xs" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm text-slate-200">{p.name}</span>
                  <KindTag kind={p.kind} />
                </div>
                <div className="truncate text-xs text-slate-500">{p.detail}</div>
              </div>
              {!disabled && (
                <button
                  type="button"
                  onClick={() => remove(p)}
                  aria-label={`Remove ${p.name}`}
                  title="Their work waits for a manual merge again"
                  className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

const KindTag: React.FC<{ kind: Kind }> = ({ kind }) => (
  <span className={`shrink-0 rounded px-1.5 py-px text-[10px] font-medium ${
    kind === 'member' ? 'bg-blue-950/60 text-blue-200' : 'bg-slate-800 text-slate-300'
  }`}
  >
    {KIND_LABEL[kind]}
  </span>
);

type AppLookup =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'no_widget' }
  | { status: 'ready'; people: Person[] };

/**
 * The box that adds someone: type a name, email or the app's id for them, and it
 * suggests team members (from the member directory) and app users (looked up as
 * you type, most recently active first). It only CHOOSES; the list writes it.
 */
const PersonSearch: React.FC<{
  serverId: string;
  projectId: string;
  directory: Map<string, { name: string; avatarUrl: string | null }>;
  listedMembers: string[];
  listedAppUsers: string[];
  memberPerson: (id: string) => Person;
  onPick: (p: Person) => void;
}> = ({ serverId, projectId, directory, listedMembers, listedAppUsers, memberPerson, onPick }) => {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [lookup, setLookup] = useState<AppLookup>({ status: 'loading' });
  const anchorRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const typed = text.trim();

  // Look app users up as the text is typed; a superseded request is aborted so
  // a slow answer to an older prefix never replaces the newer one.
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    setLookup({ status: 'loading' });
    const t = setTimeout(() => {
      searchAppUsers(serverId, projectId, typed || undefined, SUGGESTION_LIMIT, ctrl.signal)
        .then((users) => setLookup(users ? { status: 'ready', people: users.map(appUserPerson) } : { status: 'no_widget' }))
        .catch(() => { if (!ctrl.signal.aborted) setLookup({ status: 'error' }); });
    }, LOOKUP_DEBOUNCE_MS);
    return () => { ctrl.abort(); clearTimeout(t); };
  }, [open, typed, serverId, projectId]);

  const options = useMemo<Person[]>(() => {
    const needle = typed.toLowerCase();
    const memberMatches = [...directory]
      .filter(([id, u]) => !listedMembers.includes(id) && (!needle || u.name.toLowerCase().includes(needle)))
      .sort(([, a], [, b]) => a.name.localeCompare(b.name))
      .slice(0, SUGGESTION_LIMIT)
      .map(([id]) => memberPerson(id));
    const appMatches = lookup.status === 'ready' ? lookup.people.filter((p) => !listedAppUsers.includes(p.id)) : [];
    return [...memberMatches, ...appMatches];
  }, [typed, directory, listedMembers, listedAppUsers, memberPerson, lookup]);
  useEffect(() => { setActive(0); }, [options.length, typed]);

  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!anchorRef.current?.contains(target) && !popoverRef.current?.contains(target)) close();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, close]);

  const width = Math.max(POPOVER_MIN_WIDTH, anchorRef.current?.offsetWidth ?? 0);
  const pos = useAnchoredPopover(open, anchorRef, popoverRef, width);

  const pick = (i: number) => {
    const p = options[i];
    if (!p) return;
    onPick(p);
    setText('');
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, options.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (open) pick(active); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  };

  const appNote = lookup.status === 'loading' ? (
    <span className="inline-flex items-center gap-1.5"><Loader className="h-3 w-3 animate-spin" /> Looking up app users…</span>
  ) : lookup.status === 'error' ? 'Couldn’t look app users up.'
    : lookup.status === 'no_widget' ? 'No widget on this project yet, so no app users to add.'
      : options.length === 0 ? (typed ? `Nobody else matches “${typed}”.` : 'No one else to add.')
        : null;

  return (
    <div className="pt-2">
      <div ref={anchorRef} className="flex items-center gap-2 rounded border border-slate-600 bg-slate-900 px-2 focus-within:border-blue-500">
        <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
        <input
          value={text}
          onChange={(e) => { setText(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Add a person — search team members and app users by name, email or app id"
          aria-label="Add a person whose work merges itself"
          role="combobox"
          aria-expanded={open}
          aria-controls="auto-merge-person-suggestions"
          aria-autocomplete="list"
          className="min-w-0 flex-1 bg-transparent py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none"
        />
      </div>
      {open && createPortal(
        <div
          ref={popoverRef}
          style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width, visibility: pos ? undefined : 'hidden' }}
          className="z-50 rounded-lg border border-slate-700 bg-slate-800 p-1.5 shadow-xl"
        >
          <ul id="auto-merge-person-suggestions" role="listbox" aria-label="People" className="max-h-72 overflow-y-auto">
            {options.map((p, i) => (
              <li key={`${p.kind}:${p.id}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  // Keep focus in the box, so the next search can be typed at once.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(i)}
                  className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left ${i === active ? 'bg-slate-700/70' : ''}`}
                >
                  <Avatar name={p.name} imageUrl={p.avatarUrl} size="xs" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs text-slate-100">{p.name}</span>
                      <KindTag kind={p.kind} />
                    </div>
                    <div className="truncate text-[11px] text-slate-400">{p.detail}</div>
                  </div>
                </button>
              </li>
            ))}
          </ul>
          {appNote && <p className="px-2 py-1.5 text-xs text-slate-500">{appNote}</p>}
        </div>,
        document.body,
      )}
    </div>
  );
};
