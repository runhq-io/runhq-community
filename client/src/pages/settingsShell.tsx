/**
 * The app's settings pages — Account settings and Server settings — share
 * the CRM settings' shell (components/crm-settings/CrmSettings.tsx): a
 * grouped rail on the left and the chosen page beside it, under its title
 * and the one line saying what the page is for (PageHeader), its body a
 * stack of SettingsSection cards.
 *
 *   SettingsShell  the frame: rail + scrolling page. Set roomy (`text-roomy`).
 *                  Given `onClose`, an X in its top-right corner closes it.
 *   SettingsRail   the grouped section list, with the page's own title and a
 *                  way back above it. On a phone it is one strip across the
 *                  top (group names drop out), under a bar with the way back.
 *   SettingsPage   a section's column: PageHeader, then its cards.
 *   Notice         a card-wide state — loading, nothing to show, no access,
 *                  a failed read — said once, centred, with at most one action.
 */
import React from 'react';
import { ArrowLeft, Loader2, X } from 'lucide-react';
import { PAGE, PageHeader, SECTIONS } from '../components/settings/SettingsSection';

export interface RailItem<T extends string> {
  id: T;
  label: string;
}

export interface RailGroup<T extends string> {
  label: string;
  items: readonly RailItem<T>[];
}

const RAIL_ITEM = 'shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-left text-sm transition-colors lg:py-2';

export function SettingsRail<T extends string>({
  title,
  subtitle,
  label,
  groups,
  active,
  onSelect,
  onBack,
  backLabel = 'Back',
}: {
  title: string;
  /** Under the title: what these settings belong to ("Acme workspace"). */
  subtitle?: string;
  /** The tab list's accessible name. */
  label: string;
  groups: readonly RailGroup<T>[];
  active: T | null;
  onSelect: (id: T) => void;
  /** The way out; none in a host that owns navigation. */
  onBack?: () => void;
  backLabel?: string;
}) {
  const back = onBack && (
    <button
      type="button"
      onClick={onBack}
      aria-label={backLabel}
      title={backLabel}
      className="-ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
    >
      <ArrowLeft className="h-4 w-4" />
    </button>
  );
  const heading = (
    <div className="min-w-0">
      <h1 className="truncate text-[15px] font-semibold text-slate-100">{title}</h1>
      {subtitle && <p className="truncate text-xs text-slate-400">{subtitle}</p>}
    </div>
  );
  return (
    <div className="flex shrink-0 flex-col border-b border-slate-700/70 lg:w-56 lg:border-b-0 lg:border-r">
      {/* Phone: the way back and the title, above the strip. */}
      {/* A closable shell's X sits over these rows' right end; keep clear of it. */}
      <div className="flex items-center gap-2 px-4 pt-3 group-data-[closable]/settings:pr-14 lg:hidden">
        {back}
        {heading}
      </div>
      <div className="hidden items-start gap-2 px-6 pb-2 pt-6 lg:flex">
        {back}
        {heading}
      </div>
      <nav
        role="tablist"
        aria-label={label}
        aria-orientation="vertical"
        className="flex gap-1 overflow-x-auto px-3 py-2 [scrollbar-width:none] lg:flex-1 lg:flex-col lg:gap-0 lg:overflow-y-auto lg:overflow-x-visible lg:px-3 lg:pb-6 lg:pt-3"
      >
        {groups.map((group, i) => (
          <React.Fragment key={group.label}>
            <div
              role="presentation"
              className={`hidden px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 lg:block ${i > 0 ? 'mt-5 border-t border-slate-700/70 pt-5' : 'pt-2'}`}
            >
              {group.label}
            </div>
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active === item.id}
                onClick={() => onSelect(item.id)}
                className={`${RAIL_ITEM} ${
                  active === item.id
                    ? 'bg-slate-700/70 font-semibold text-slate-100'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
              >
                {item.label}
              </button>
            ))}
          </React.Fragment>
        ))}
      </nav>
    </div>
  );
}

/**
 * The frame: rail on the left (a strip on a phone), the page scrolling beside it.
 * `onClose` puts an X in the top-right corner, outside the scroll.
 */
export const SettingsShell: React.FC<{
  rail?: React.ReactNode;
  testId?: string;
  onClose?: () => void;
  closeLabel?: string;
  children: React.ReactNode;
}> = ({ rail, testId, onClose, closeLabel = 'Close', children }) => (
  <div
    className="text-roomy group/settings relative flex h-full min-h-0 flex-col bg-slate-900 text-slate-200 lg:flex-row"
    data-testid={testId}
    data-closable={onClose ? '' : undefined}
  >
    {rail}
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden lg:group-data-[closable]/settings:pr-10">{children}</main>
    {onClose && (
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        title={closeLabel}
        className="absolute right-3 top-2.5 z-10 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100 lg:right-5 lg:top-5"
      >
        <X className="h-4 w-4" />
      </button>
    )}
  </div>
);

/** A section's column: its title and purpose, then its cards. `wide` for a page of tables or a code view. */
export const SettingsPage: React.FC<{
  title: string;
  purpose: string;
  aside?: React.ReactNode;
  wide?: boolean;
  children: React.ReactNode;
}> = ({ title, purpose, aside, wide, children }) => (
  <div className={`${PAGE} ${wide ? 'lg:max-w-6xl' : ''}`}>
    <PageHeader title={title} purpose={purpose} aside={aside} />
    <div className={SECTIONS}>{children}</div>
  </div>
);

/** A whole-card state: loading, empty, no access, a failed read. One line, one action at most. */
export const Notice: React.FC<{
  icon?: React.ReactNode;
  title?: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
  loading?: boolean;
  role?: 'status' | 'alert';
}> = ({ icon, title, children, action, loading, role }) => (
  <div role={role} className="flex flex-col items-center gap-2 rounded-xl border border-slate-700/70 bg-slate-800/50 px-6 py-10 text-center">
    {loading ? <Loader2 className="h-5 w-5 animate-spin text-slate-400" aria-hidden /> : icon}
    {title && <p className="text-sm font-semibold text-slate-100">{title}</p>}
    {children && <div className="max-w-md text-xs text-slate-400">{children}</div>}
    {action && <div className="mt-2">{action}</div>}
  </div>
);

/** A label/value line inside a card, for what is read rather than set (Version, Platform). */
export const InfoRow: React.FC<{ label: React.ReactNode; children: React.ReactNode; testId?: string }> = ({ label, children, testId }) => (
  <div className="grid gap-x-6 gap-y-1 sm:grid-cols-[10rem_minmax(0,1fr)]" data-testid={testId}>
    <div className="text-sm text-slate-400">{label}</div>
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-slate-100">{children}</div>
  </div>
);

/** A card body's full-bleed list (rows with their own padding), cancelling the card body's padding. */
export const BLEED = '-mx-5 -my-4';
