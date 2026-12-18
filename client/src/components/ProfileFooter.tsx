/**
 * ProfileFooter — the avatar + name + notifications-bell row pinned to the
 * bottom of a sidebar, with a popover for Settings / Admin Console / Sign Out.
 *
 * Extracted from Layout's inline `userMenuFooter`; Layout renders it both as
 * the mobile drawer footer and (via the `navbar` variant) as the top-right
 * account menu. Owns its own open/close state and outside-click handling;
 * everything else comes through props so it stays connection-agnostic.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { User, ChevronUp, ChevronDown, Server, Settings, Terminal, LogOut, Megaphone, Download } from 'lucide-react';
import { NotificationBell } from './notifications/NotificationBell';
import { canUpdateItself, requestUpdateCheck } from '../desktop/updater';
import { ThemeSwitch } from './ThemePicker';
import { MENU_SURFACE, MENU_ITEM, MENU_ICON, MENU_DIVIDER } from './shell/shellStyles';

export interface ProfileFooterUser {
  name?: string;
  username?: string;
  email?: string;
  picture?: string;
  isAdmin?: boolean;
}

export interface ProfileFooterProps {
  user: ProfileFooterUser | null;
  onOpenSettings: () => void;
  onSignOut: () => void;
  /** When provided, shows the My Servers item — opens the full server roster. */
  onOpenServers?: () => void;
  /** Cross-server marketing — every project you can reach, on any server. */
  onOpenMarketing?: () => void;
  /** When provided (and the user is an admin), shows the Admin Console item. */
  onOpenAdminConsole?: () => void;
  /**
   * Placement of the control. `footer` (default) is the sidebar-bottom style:
   * top border, bottom padding, chevron up, popover opening upward. `navbar`
   * strips that footer chrome to sit cleanly in the top bar — no extra padding
   * (so the notification badge isn't clipped), chevron down, popover opening
   * downward.
   */
  variant?: 'footer' | 'navbar';
}

export function ProfileFooter({ user, onOpenSettings, onSignOut, onOpenServers, onOpenMarketing, onOpenAdminConsole, variant = 'footer' }: ProfileFooterProps) {
  const { t } = useTranslation(['common', 'appUpdate']);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const label = user?.username || user?.name || t('user');
  /** Run a menu item's action once the menu is gone. */
  const pick = (action: () => void) => () => { setOpen(false); action(); };
  const isNavbar = variant === 'navbar';
  const Chevron = isNavbar ? ChevronDown : ChevronUp;

  return (
    <div
      ref={ref}
      className={
        isNavbar
          ? 'shrink-0'
          : 'mt-auto shrink-0 border-t border-slate-700 bg-slate-900/40 pb-[env(safe-area-inset-bottom,0px)]'
      }
    >
      <div className="relative flex items-center">
        <button
          onClick={() => setOpen((o) => !o)}
          className={`min-w-0 flex items-center gap-2 hover:bg-slate-700/60 transition-colors rounded-lg ${isNavbar ? 'h-7 pl-1 pr-2' : 'h-12 px-3 flex-1'}`}
          title={label}
        >
          {user?.picture ? (
            <img src={user.picture} alt="" className={`rounded-full shrink-0 ${isNavbar ? 'w-5 h-5' : 'w-7 h-7'}`} />
          ) : (
            <div className={`rounded-full bg-slate-700 flex items-center justify-center shrink-0 ${isNavbar ? 'w-5 h-5' : 'w-7 h-7'}`}>
              <User className={`text-slate-300 ${isNavbar ? 'w-3 h-3' : 'w-4 h-4'}`} />
            </div>
          )}
          <span className={`min-w-0 text-left text-slate-200 font-medium truncate ${isNavbar ? 'hidden sm:block max-w-[10rem] text-[13px]' : 'flex-1 text-sm'}`}>{label}</span>
          <Chevron className={`text-slate-400 shrink-0 transition-transform ${isNavbar ? 'w-3.5 h-3.5' : 'w-4 h-4'} ${open ? 'rotate-180' : ''}`} />
        </button>
        {/* Notification bell intentionally omitted in the top navbar — kept only in
            the sidebar/home footer where the feature is wired up. */}
        {!isNavbar && (
          <div className="px-1 shrink-0">
            <NotificationBell />
          </div>
        )}
        {open && (
          <div className={`absolute ${isNavbar ? 'top-full right-0 mt-1.5 w-64' : 'bottom-full left-2 right-2 mb-1'} overflow-hidden z-50 ${MENU_SURFACE}`}>
            <div className="px-3 pt-1.5 pb-2.5">
              <div className="text-sm font-medium text-slate-100 truncate">{user?.name || label}</div>
              {user?.email && <div className="text-xs text-slate-400 truncate">{user.email}</div>}
            </div>
            {/* The theme, one click from anywhere (also in Settings › Appearance). */}
            <div className="px-2 pb-2">
              <ThemeSwitch />
            </div>
            <div className={MENU_DIVIDER} />
            {onOpenServers && (
              <button onClick={pick(onOpenServers)} className={MENU_ITEM}>
                <Server className={MENU_ICON} /><span>{t('myServers')}</span>
              </button>
            )}
            {onOpenMarketing && (
              <button onClick={pick(onOpenMarketing)} className={MENU_ITEM}>
                <Megaphone className={MENU_ICON} /><span>Marketing</span>
              </button>
            )}
            <button onClick={pick(onOpenSettings)} className={MENU_ITEM}>
              <Settings className={MENU_ICON} /><span>{t('settings')}</span>
            </button>
            {user?.isAdmin && onOpenAdminConsole && (
              <button onClick={pick(onOpenAdminConsole)} className={MENU_ITEM}>
                <Terminal className={MENU_ICON} /><span>{t('adminConsole')}</span>
              </button>
            )}
            {canUpdateItself() && (
              <button onClick={pick(requestUpdateCheck)} className={MENU_ITEM}>
                <Download className={MENU_ICON} /><span>{t('appUpdate:checkForUpdates')}</span>
              </button>
            )}
            <div className={MENU_DIVIDER} />
            <button onClick={pick(onSignOut)} className={MENU_ITEM}>
              <LogOut className={MENU_ICON} /><span>{t('signOut')}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
