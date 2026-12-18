/**
 * HomeNavPane — the Home hub's own left navigation, in the slot the project
 * `ChannelPane` occupies everywhere else in the shell.
 *
 * Home is the account-level landing above every server, so the pane beside it
 * must not be a project's channel list — that framed the hub as a sub-page of
 * whichever project happened to be selected. Instead it lists the hub's own
 * sections: the cross-server pages (Dashboard, PR reviews, Marketing) and, as
 * a Settings group, every account-settings section, rendered in place.
 *
 * Deliberately PRESENTATIONAL, like ChannelPane: the current section and the
 * server id arrive as props and selection is a callback, so it renders
 * identically in the desktop column and inside the mobile drawer, and tests
 * without a router or a store. The account menu is not here — it is in the
 * top bar, which is on screen alongside this pane.
 *
 * Every row is a REAL anchor to its hub URL (cmd/ctrl/middle-click opens a
 * new tab, "Copy link address" works), falling back to a button only when
 * there is no server to hang the URL off — the same rule as ChannelPane's rows
 * and HomeNavLink.
 */
import type { LucideIcon } from 'lucide-react';
import { Home as HomeIcon } from 'lucide-react';
import { HidePaneButton } from './HidePaneButton';
import { useTranslation } from 'react-i18next';
import { buildServerHomePath, type ServerHomeSection } from '../../pages/serverPath';
import { OFFERED_ACCOUNT_SETTINGS_SECTIONS } from '../../pages/accountSettingsSections';
import { isBrowserHandledClick } from '../../lib/browserHandledClick';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { RUNHQ_FONT_SIZE } from '../../constants';
import { HOME_PAGE_SECTIONS, describeHomeSection } from './homeSections';
import { activeRowClass, IDLE_ROW_CLASS, GROUP_LABEL_CLASS } from './shellStyles';

export interface HomeNavPaneProps {
  /** The server the hub URL hangs off; `null` degrades every row to a button. */
  serverId: string | null;
  /** The hub section on screen. */
  section: ServerHomeSection;
  onSelect: (section: ServerHomeSection) => void;
  /**
   * Folds the pane away — the "Hide sidebar" button in the header. The desktop
   * shell passes this (the navbar then offers the way back); the mobile drawer
   * does not.
   */
  onCollapse?: () => void;
  className?: string;
}

interface HomeNavRow {
  section: ServerHomeSection;
  label: string;
  icon: LucideIcon;
}

function GroupHeader({ label }: { label: string }) {
  return (
    <div className="px-3 pt-4 pb-1 select-none">
      <span className={GROUP_LABEL_CLASS}>{label}</span>
    </div>
  );
}

function NavRow({
  row,
  href,
  active,
  onSelect,
}: {
  row: HomeNavRow;
  href?: string;
  active: boolean;
  onSelect: (section: ServerHomeSection) => void;
}) {
  const Icon = row.icon;
  // Same density as ChannelPane's rows (and the jobs list they match).
  const className = `w-full flex items-center gap-1.5 pl-3 pr-2 py-1 rounded transition-colors min-w-0 ${
    active ? activeRowClass() : IDLE_ROW_CLASS
  }`;
  const body = (
    <>
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span className="flex-1 min-w-0 text-left truncate" style={{ fontSize: RUNHQ_FONT_SIZE }}>{row.label}</span>
    </>
  );
  const shared = {
    'aria-current': active ? ('true' as const) : undefined,
    title: row.label,
    className,
  };

  if (!href) {
    return (
      <button type="button" {...shared} onClick={() => onSelect(row.section)}>
        {body}
      </button>
    );
  }
  return (
    <a
      href={href}
      {...shared}
      onClick={(e) => {
        // Modified click: leave it to the browser, which opens the href in its
        // own tab/window. Navigating here would drag THIS tab along too.
        if (isBrowserHandledClick(e)) return;
        e.preventDefault();
        onSelect(row.section);
      }}
    >
      {body}
    </a>
  );
}

export function HomeNavPane({ serverId, section, onSelect, onCollapse, className }: HomeNavPaneProps) {
  const { t } = useTranslation('settings');

  const pageRows: HomeNavRow[] = [...HOME_PAGE_SECTIONS];
  const accountRows: HomeNavRow[] = OFFERED_ACCOUNT_SETTINGS_SECTIONS.map((id) => {
    const section: ServerHomeSection = `settings/${id}`;
    return { section, ...describeHomeSection(section, t) };
  });

  const renderRows = (rows: HomeNavRow[]) =>
    rows.map((row) => (
      <NavRow
        key={row.section}
        row={row}
        href={serverId ? buildServerHomePath(serverId, row.section) : undefined}
        active={row.section === section}
        onSelect={onSelect}
      />
    ));

  return (
    <nav
      aria-label="Home"
      className={`flex flex-col h-full min-h-0 w-60 shrink-0 bg-slate-800 border-r border-slate-700 ${className ?? ''}`}
    >
      {/* The header names the surface, where ChannelPane's names the project:
          the hub is the whole account, above every server. */}
      <div className="h-12 shrink-0 px-3 flex items-center gap-2 border-b border-slate-700">
        <HomeIcon className="w-4 h-4 shrink-0 text-blue-300" />
        <div className="min-w-0 leading-tight">
          <div className="text-sm font-semibold text-slate-100 truncate">Home</div>
          {/* Community has one server: there is no "all" to speak of. */}
          {!IS_COMMUNITY && <div className="text-xs text-slate-400 truncate">All your servers</div>}
        </div>
        {onCollapse && <HidePaneButton className="ml-auto" onClick={onCollapse} />}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-1 pb-2">
        <div className="pt-2">{renderRows(pageRows)}</div>
        <GroupHeader label="Settings" />
        <div>{renderRows(accountRows)}</div>
      </div>

    </nav>
  );
}
