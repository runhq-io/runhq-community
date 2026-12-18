import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Plus, Globe, Terminal, Database, Wand2, Loader2, Sparkles, SlidersHorizontal, FileStack, Trash2, ChevronDown, AlertTriangle, type LucideIcon } from 'lucide-react';
import type { PreviewMode, PreviewServiceEntry } from '@runhq/server-protocol';
import { ListDetail, ListDetailPane, useListSelection, type ListDetailItem } from '../../components/settings/ListDetail';
import { FormRow, TEXTAREA, inputClass } from '../../components/settings/settingsForm';
import { Switch, SECONDARY_BUTTON } from '../../components/users/crmControls';
import { PreviewModeToggle, PreviewCopyPathsEditor, makeServiceId } from '../../components/channel-settings/PreviewSlotModeEditor';
import { makeId } from '../../components/channel-settings/PrPreviewStartCommandsEditor';
import { usePreviewAutoDetect, type StartupEntry } from '../../components/channel-settings/usePreviewAutoDetect';
import { usePublicLinkCopy } from '../../components/channel-settings/usePublicLinkCopy';
import { useProjectStore } from '@runhq/ui';
import { publicPortStatus } from './publicPortStatus';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';

/**
 * Project settings › Preview: everything the workspace preview runs, as one
 * list on the left and the selected item's form on the right.
 *
 * The preview is made of three different kinds of thing, and the old page's
 * single "Add command → Browser | Terminal" plus a separate Services card never
 * said which is which. Here each kind is named and explained where it is
 * added and where it is edited:
 *
 *   - **Web page** (a `browser` tab) — an address of the app, opened in a
 *     browser tab;
 *   - **Command** (a `terminal` tab) — runs in a terminal tab; the dev server
 *     that serves those pages;
 *   - **Service** — a database/queue/cache: background, no tab, never stopped
 *     by a preview.
 *
 * Web pages and commands are the preview's TABS — one ordered list (the top
 * one opens first), reordered in the rail. Services are their own group. The
 * two preview-wide settings — the mode and the files copied into previews —
 * sit under them, so the whole Preview section is one card with no scroll.
 *
 * Controlled: the page owns every value and saves them on its Save bar.
 */
interface Props {
  /** Enables Auto-detect, which reads this project's code. */
  projectId: string;
  tabs: StartupEntry[];
  onTabsChange: (next: StartupEntry[]) => void;
  services: PreviewServiceEntry[];
  onServicesChange: (next: PreviewServiceEntry[]) => void;
  mode: PreviewMode;
  onModeChange: (next: PreviewMode) => void;
  basePort: number | null;
  onBasePortChange: (next: number | null) => void;
  copyPaths: string[];
  onCopyPathsChange: (next: string[]) => void;
}

/** Rail ids of the two settings rows — never a tab's or a service's id (uuids, `svc_…`). */
const MODE_ID = '@preview-mode';
const FILES_ID = '@preview-files';

type Kind = 'page' | 'command' | 'service';

const KIND_ICON: Record<Kind, LucideIcon> = {
  page: Globe,
  command: Terminal,
  service: Database,
};

const firstLine = (s: string): string => s.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';

/** Reorder `list` to `orderedIds`, as the rail reports it. */
function byIds<T extends { id: string }>(list: T[], orderedIds: string[]): T[] {
  const byId = new Map(list.map((x) => [x.id, x]));
  return orderedIds.map((id) => byId.get(id)).filter((x): x is T => !!x);
}

export const PreviewItemsEditor: React.FC<Props> = ({
  projectId,
  tabs,
  onTabsChange,
  services,
  onServicesChange,
  mode,
  onModeChange,
  basePort,
  onBasePortChange,
  copyPaths,
  onCopyPathsChange,
}) => {
  const { t } = useTranslation(['projects', 'channels']);
  const slot = mode === 'slot';

  const [selectedId, select] = useListSelection([
    ...tabs.map((x) => x.id),
    ...services.map((x) => x.id),
    MODE_ID,
    FILES_ID,
  ]);

  // Auto-detect's suggestions go first — they are how the app starts, so the
  // page they open should be the one Preview opens — and the first is shown.
  const onDetected = useCallback((additions: StartupEntry[]) => {
    onTabsChange([...additions, ...tabs]);
    select(additions[0].id);
  }, [onTabsChange, tabs, select]);
  const wand = usePreviewAutoDetect(projectId, onDetected);

  // A new item goes to the end of its group, and opens for editing.
  const add = (kind: Kind) => {
    if (kind === 'service') {
      const svc: PreviewServiceEntry = { id: makeServiceId(), name: '', command: '' };
      onServicesChange([...services, svc]);
      select(svc.id);
      return;
    }
    const tab: StartupEntry = kind === 'page'
      ? { id: makeId(), type: 'browser', url: '' }
      : { id: makeId(), type: 'terminal', command: '' };
    onTabsChange([...tabs, tab]);
    select(tab.id);
  };

  const patchTab = (id: string, patch: Partial<StartupEntry>) =>
    onTabsChange(tabs.map((x) => (x.id === id ? ({ ...x, ...patch } as StartupEntry) : x)));
  const patchService = (id: string, patch: Partial<PreviewServiceEntry>) =>
    onServicesChange(services.map((x) => (x.id === id ? { ...x, ...patch } : x)));

  const tabTitle = (tab: StartupEntry): string =>
    tab.name?.trim()
    || (tab.type === 'browser' ? tab.url.trim() : firstLine(tab.command))
    || (tab.type === 'browser' ? t('previewUntitledPage') : t('previewUntitledCommand'));
  const serviceTitle = (svc: PreviewServiceEntry): string =>
    svc.name?.trim() || firstLine(svc.command) || t('previewUntitledService');

  const tabRows: ListDetailItem[] = tabs.map((tab, index) => {
    const kind: Kind = tab.type === 'browser' ? 'page' : 'command';
    const Icon = KIND_ICON[kind];
    const body = tab.type === 'browser' ? tab.url.trim() : firstLine(tab.command);
    return {
      id: tab.id,
      icon: <Icon className="h-4 w-4" />,
      title: tabTitle(tab),
      label: tabTitle(tab),
      // The name is the title; the address/command is the line under it. With
      // no name the title already IS the address, so the line says the kind.
      subtitle: tab.name?.trim()
        ? <span className={tab.type === 'browser' || body ? 'font-mono' : ''}>{body || (tab.type === 'browser' ? t('previewNoUrl') : t('previewNoCommand'))}</span>
        : index === 0 ? t('previewOpensFirst') : kindLabel(kind),
      invalid: body.length === 0,
      testId: `preview-item-${tab.type}`,
    };
  });

  const serviceRows: ListDetailItem[] = services.map((svc) => ({
    id: svc.id,
    icon: <Database className="h-4 w-4" />,
    title: serviceTitle(svc),
    label: serviceTitle(svc),
    subtitle: svc.name?.trim() && svc.command.trim()
      ? <span className="font-mono">{firstLine(svc.command)}</span>
      : undefined,
    invalid: svc.command.trim().length === 0,
    testId: 'preview-item-service',
  }));

  function kindLabel(kind: Kind): string {
    return kind === 'page' ? t('previewKindPage') : kind === 'command' ? t('previewKindCommand') : t('previewKindService');
  }

  const removeButton = (name: string, onRemove: () => void) => (
    <button
      type="button"
      onClick={onRemove}
      title={t('previewRemove')}
      aria-label={t('previewRemoveItem', { name })}
      data-testid="preview-item-remove"
      className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-rose-300"
    >
      <Trash2 className="h-4 w-4" />
    </button>
  );

  const renderDetail = (): React.ReactNode => {
    if (selectedId === MODE_ID) {
      return (
        <ListDetailPane
          icon={<SlidersHorizontal className="h-4 w-4 text-slate-300" />}
          title={t('previewModeItem')}
          testId="preview-detail-mode"
        >
          <PreviewModeToggle
            mode={mode}
            onModeChange={onModeChange}
            terminalTabs={tabs}
            basePort={basePort}
            onBasePortChange={onBasePortChange}
          />
          {slot && <p className="text-xs text-slate-400">{t('previewModeSlotNote')}</p>}
        </ListDetailPane>
      );
    }
    if (selectedId === FILES_ID) {
      return (
        <ListDetailPane
          icon={<FileStack className="h-4 w-4 text-slate-300" />}
          title={t('previewFilesItem')}
          testId="preview-detail-files"
        >
          <PreviewCopyPathsEditor copyPaths={copyPaths} onCopyPathsChange={onCopyPathsChange} />
        </ListDetailPane>
      );
    }

    const svc = services.find((x) => x.id === selectedId);
    if (svc) {
      const name = serviceTitle(svc);
      return (
        <ListDetailPane
          icon={<Database className="h-4 w-4 text-slate-300" />}
          title={name}
          kind={t('previewKindService')}
          about={t('previewServiceAbout')}
          actions={removeButton(name, () => onServicesChange(services.filter((x) => x.id !== svc.id)))}
          testId="preview-detail-service"
        >
          <FormRow label={t('previewFieldName')} htmlFor={`svc-${svc.id}-name`}>
            <input
              id={`svc-${svc.id}-name`}
              type="text"
              value={svc.name ?? ''}
              onChange={(e) => patchService(svc.id, { name: e.target.value })}
              placeholder="Postgres"
              className={`${inputClass()} sm:max-w-xs`}
            />
          </FormRow>
          <FormRow label={t('previewFieldCommand')} htmlFor={`svc-${svc.id}-command`} stack>
            <textarea
              id={`svc-${svc.id}-command`}
              data-testid="preview-service-command"
              value={svc.command}
              onChange={(e) => patchService(svc.id, { command: e.target.value })}
              placeholder="pg_ctlcluster 15 main start"
              rows={3}
              spellCheck={false}
              className={`${TEXTAREA} w-full resize-y font-mono !text-xs leading-relaxed`}
            />
          </FormRow>
        </ListDetailPane>
      );
    }

    const tab = tabs.find((x) => x.id === selectedId);
    if (!tab) return null;
    const name = tabTitle(tab);
    const first = tabs[0]?.id === tab.id;
    const remove = removeButton(name, () => onTabsChange(tabs.filter((x) => x.id !== tab.id)));
    const nameRow = (
      <FormRow label={t('previewFieldName')} htmlFor={`tab-${tab.id}-name`} hint={t('previewFieldNameHint')}>
        <input
          id={`tab-${tab.id}-name`}
          type="text"
          value={tab.name ?? ''}
          onChange={(e) => patchTab(tab.id, { name: e.target.value })}
          placeholder={t('channels:startCommandNamePlaceholder')}
          className={`${inputClass()} sm:max-w-xs`}
        />
      </FormRow>
    );

    if (tab.type === 'browser') {
      return (
        <ListDetailPane
          icon={<Globe className="h-4 w-4 text-slate-300" />}
          title={name}
          kind={first ? `${t('previewKindPage')} · ${t('previewOpensFirst')}` : t('previewKindPage')}
          about={t('previewPageAbout')}
          actions={remove}
          testId="preview-detail-page"
        >
          {nameRow}
          <FormRow label={t('previewFieldAddress')} htmlFor={`tab-${tab.id}-url`}>
            <input
              id={`tab-${tab.id}-url`}
              type="text"
              data-testid="startup-url"
              value={tab.url}
              onChange={(e) => patchTab(tab.id, { url: e.target.value })}
              placeholder="http://localhost:3000"
              className={inputClass({ mono: true })}
            />
          </FormRow>
          <PublicRow tab={tab} projectId={projectId} onToggle={() => patchTab(tab.id, { public: !tab.public })} />
        </ListDetailPane>
      );
    }

    return (
      <ListDetailPane
        icon={<Terminal className="h-4 w-4 text-slate-300" />}
        title={name}
        kind={first ? `${t('previewKindCommand')} · ${t('previewOpensFirst')}` : t('previewKindCommand')}
        about={t('previewCommandAbout')}
        actions={remove}
        testId="preview-detail-command"
      >
        {slot && (
          <p className="flex items-start gap-1.5 rounded-lg border border-amber-800/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden />
            {t('previewCommandSlotNote')}
          </p>
        )}
        {nameRow}
        <FormRow label={t('previewFieldCommand')} htmlFor={`tab-${tab.id}-command`} stack>
          <textarea
            id={`tab-${tab.id}-command`}
            data-testid="startup-command"
            value={tab.command}
            onChange={(e) => patchTab(tab.id, { command: e.target.value })}
            placeholder={t('channels:startCommandPlaceholder')}
            rows={5}
            spellCheck={false}
            className={`${TEXTAREA} w-full resize-y font-mono !text-xs leading-relaxed`}
          />
        </FormRow>
      </ListDetailPane>
    );
  };

  return (
    <ListDetail
      label={t('previewItemsLabel')}
      testId="preview-items"
      selectedId={selectedId}
      onSelect={select}
      reorderHint={t('previewReorderHint')}
      reorderLabel={(name) => t('previewReorderLabel', { name })}
      toolbar={
        <>
          <AddItemMenu onAdd={add} kindLabel={kindLabel} />
          <button
            type="button"
            data-testid="magic-setup-preview"
            onClick={() => void wand.run()}
            disabled={wand.busy}
            title={t('channels:magicSetupPreviewTitle')}
            className={SECONDARY_BUTTON}
          >
            {wand.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
            {wand.busy ? t('channels:magicSetupBusy') : t('channels:magicSetupPreview')}
          </button>
        </>
      }
      notice={(wand.note || wand.error) && (
        wand.error ? (
          <p className="text-xs text-amber-300" data-testid="magic-setup-error">{wand.error}</p>
        ) : (
          <p className="flex items-start gap-1.5 text-xs text-blue-200">
            <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>{wand.note}</span>
          </p>
        )
      )}
      groups={[
        {
          id: 'tabs',
          heading: t('previewGroupTabs'),
          hint: t('previewGroupTabsHint'),
          items: tabRows,
          onReorder: (ids) => onTabsChange(byIds(tabs, ids)),
          empty: t('previewGroupTabsEmpty'),
        },
        {
          id: 'services',
          heading: t('previewGroupServices'),
          hint: t('previewGroupServicesHint'),
          items: serviceRows,
          onReorder: (ids) => onServicesChange(byIds(services, ids)),
          empty: t('previewGroupServicesEmpty'),
        },
        {
          id: 'settings',
          heading: t('previewGroupSettings'),
          items: [
            {
              id: MODE_ID,
              icon: <SlidersHorizontal className="h-4 w-4" />,
              title: t('previewModeItem'),
              label: t('previewModeItem'),
              subtitle: slot ? t('previewModeSlot') : t('previewModeAlwaysOn'),
              testId: 'preview-item-mode',
            },
            {
              id: FILES_ID,
              icon: <FileStack className="h-4 w-4" />,
              title: t('previewFilesItem'),
              label: t('previewFilesItem'),
              subtitle: copyPaths.length > 0 ? <span className="font-mono">{copyPaths.join(', ')}</span> : t('previewFilesNone'),
              testId: 'preview-item-files',
            },
          ],
        },
      ]}
    >
      {renderDetail()}
    </ListDetail>
  );
};

/**
 * A web page's "Public" switch, its shareable link, and what turning it on means — or why it can't be
 * (publicPortStatus: the workspace's own rules). An address off this machine shows no switch; one already on
 * stays switchable so it can be turned off.
 */
const PublicRow: React.FC<{ tab: Extract<StartupEntry, { type: 'browser' }>; projectId: string; onToggle: () => void }> = ({ tab, projectId, onToggle }) => {
  const { t } = useTranslation('channels');
  const { copiedId, copy } = usePublicLinkCopy();
  const projects = useProjectStore((s) => s.projects);
  const on = tab.public === true;
  const status = publicPortStatus(tab.url, projectId, projects.values());
  if (status.kind === 'not-local' && !on) {
    return <FormRow label={t('publicPreviewToggle')} note={t('publicPreviewLocalOnly')}>{null}</FormRow>;
  }
  const note = !on
    ? undefined
    : status.kind === 'not-local'
      ? <span className="text-amber-300">{t('publicPreviewLocalOnly')}</span>
      : status.kind === 'blocked'
        ? <span className="text-amber-300">{t('publicPreviewBlocked', { project: status.projectName, port: status.port })}</span>
        : <span className="text-amber-300">{t('publicPreviewHint')}</span>;
  return (
    <FormRow label={t('publicPreviewToggle')} note={note}>
      <Switch on={on} label={t('publicPreviewToggle')} onToggle={onToggle} />
      {on && status.kind === 'ok' && (
        <button
          type="button"
          data-testid={`copy-public-link-${tab.id}`}
          onClick={() => void copy(tab.id, tab.url)}
          className={SECONDARY_BUTTON}
        >
          {copiedId === tab.id ? t('publicLinkCopied') : t('copyPublicLink')}
        </button>
      )}
    </FormRow>
  );
};

const MENU_WIDTH = 300;

/**
 * "Add ▾": the three kinds of preview item, each with the one line that says
 * what it is — the choice the old Browser/Terminal menu left to guesswork. A
 * fixed-position portal, so the rail's card never crops it.
 */
const AddItemMenu: React.FC<{ onAdd: (kind: Kind) => void; kindLabel: (kind: Kind) => string }> = ({ onAdd, kindLabel }) => {
  const { t } = useTranslation('projects');
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, btnRef, menuRef, MENU_WIDTH);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node) || menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      btnRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const about: Record<Kind, string> = {
    page: t('previewAddPageAbout'),
    command: t('previewAddCommandAbout'),
    service: t('previewAddServiceAbout'),
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-testid="add-preview-item"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={SECONDARY_BUTTON}
      >
        <Plus className="h-3.5 w-3.5" /> {t('previewAdd')} <ChevronDown className="h-3 w-3 text-slate-400" />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{
            position: 'fixed',
            top: pos?.top ?? 0,
            left: pos?.left ?? 0,
            width: MENU_WIDTH,
            visibility: pos ? undefined : 'hidden',
          }}
          className="z-50 overflow-hidden rounded-lg border border-slate-600 bg-slate-800 py-1 shadow-xl"
        >
          {(['command', 'page', 'service'] as const).map((kind) => {
            const Icon = KIND_ICON[kind];
            return (
              <button
                key={kind}
                type="button"
                role="menuitem"
                data-testid={`add-preview-${kind}`}
                onClick={() => { setOpen(false); onAdd(kind); }}
                className="flex w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-slate-700/60 focus:bg-slate-700/60 focus:outline-none"
              >
                <Icon className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-slate-100">{kindLabel(kind)}</span>
                  <span className="mt-0.5 block text-xs leading-snug text-slate-400">{about[kind]}</span>
                </span>
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
};
