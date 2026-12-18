/**
 * The look of the pages a person meets before (or on the way into) the app —
 * sign-in, sign-up, MFA, an invite or join link, an ownership transfer, the
 * OAuth hand-back, and the "can't reach your server" screens.
 *
 * One quiet layout for all of them: the page colour, a centred column, the
 * RunHQ wordmark, and a card holding the one thing the page asks for. Written
 * in dark-theme terms like the rest of the app, so the light themes mirror it.
 */
import React from 'react';
import type { LucideIcon } from 'lucide-react';

/** A text field on an entry page — a touch taller than the settings field. */
export const ENTRY_INPUT =
  'h-10 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 text-sm text-slate-100 placeholder:text-slate-500 transition-colors focus:border-blue-300 focus:outline-none focus:ring-2 focus:ring-blue-300/20';

/** The page's one primary action, full width. */
export const ENTRY_PRIMARY =
  'inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-blue-300 px-4 text-sm font-semibold text-slate-950 transition-colors hover:bg-blue-200 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400';

/** A secondary action at the same size as the primary. */
export const ENTRY_SECONDARY =
  'inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-slate-600 bg-slate-800/60 px-4 text-sm font-medium text-slate-200 transition-colors hover:border-slate-500 hover:bg-slate-700/60 disabled:cursor-not-allowed disabled:opacity-40';

/** A quiet text link under a form ("Forgot password?"). */
export const ENTRY_LINK = 'text-sm text-slate-400 transition-colors hover:text-slate-100';

/** A field's label. */
export const ENTRY_LABEL = 'mb-1.5 block text-sm font-medium text-slate-300';

/** The full-height page every entry screen stands on; it scrolls itself. */
export const EntryPage: React.FC<{ children: React.ReactNode; corner?: React.ReactNode; className?: string }> = ({
  children,
  corner,
  className,
}) => (
  <div className={`relative flex h-full flex-col overflow-y-auto bg-slate-900 px-4 ${className ?? ''}`}>
    {corner && <div className="absolute right-4 top-4">{corner}</div>}
    <div className="m-auto w-full max-w-sm py-10">{children}</div>
  </div>
);

/** The wordmark and the one line under it that says what this page is for. */
export const EntryHeader: React.FC<{ title?: React.ReactNode; subtitle?: React.ReactNode }> = ({ title, subtitle }) => (
  <div className="mb-6 text-center">
    <div className="text-[15px] font-bold tracking-tight text-slate-300">RunHQ</div>
    {title && <h1 className="mt-2 text-[22px] font-semibold tracking-tight text-slate-100">{title}</h1>}
    {subtitle && <p className="mt-1 text-sm text-slate-400">{subtitle}</p>}
  </div>
);

/** The card that holds a page's form or its one decision. */
export const EntryCard: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <div className={`rounded-xl border border-slate-700/70 bg-slate-800/50 p-6 shadow-sm ${className ?? ''}`}>{children}</div>
);

export type EntryTone = 'info' | 'good' | 'bad';

const NOTICE_TONE: Record<EntryTone, string> = {
  info: 'border-blue-300/25 bg-blue-300/10 text-blue-200',
  good: 'border-green-300/25 bg-green-300/10 text-green-200',
  bad: 'border-red-300/25 bg-red-300/10 text-red-200',
};

/** A one-line message inside or above a form. */
export const EntryNotice: React.FC<{ tone: EntryTone; children: React.ReactNode; className?: string; role?: string }> = ({
  tone,
  children,
  className,
  role,
}) => (
  <div role={role} className={`rounded-lg border px-3 py-2.5 text-sm ${NOTICE_TONE[tone]} ${className ?? ''}`}>{children}</div>
);

const ICON_TONE: Record<EntryTone | 'neutral', string> = {
  neutral: 'bg-slate-700/60 text-slate-300',
  info: 'bg-blue-300/15 text-blue-300',
  good: 'bg-green-300/15 text-green-300',
  bad: 'bg-red-300/15 text-red-300',
};

/**
 * A page that says one thing and offers one way on — "Invite not found",
 * "Check your email", "Signing you in…": an icon in a soft tile, a title, a
 * line, and its actions.
 */
export const EntryStatus: React.FC<{
  icon: LucideIcon;
  tone?: EntryTone | 'neutral';
  title: React.ReactNode;
  children?: React.ReactNode;
  actions?: React.ReactNode;
  spin?: boolean;
}> = ({ icon: Icon, tone = 'neutral', title, children, actions, spin }) => (
  <div className="text-center">
    <div className={`mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-xl ${ICON_TONE[tone]}`}>
      <Icon className={`h-6 w-6 ${spin ? 'animate-spin' : ''}`} aria-hidden="true" />
    </div>
    <h1 className="text-lg font-semibold tracking-tight text-slate-100">{title}</h1>
    {children && <div className="mt-1.5 text-sm text-slate-400">{children}</div>}
    {actions && <div className="mt-6 flex flex-col items-center gap-3">{actions}</div>}
  </div>
);
