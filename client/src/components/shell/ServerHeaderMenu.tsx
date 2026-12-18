/**
 * ServerHeaderMenu — the channel pane's header: the connected server's name,
 * with a menu of the SERVER-level actions.
 *
 * It replaced the project picker when the pane started listing every project
 * as a category: with all projects visible, a dropdown to choose one was a
 * second, worse copy of the pane itself. What the picker's menu also carried —
 * the actions that are about the server, not any project — is what lives
 * here, and nothing else: New project, Server settings, Invite member, Leave
 * server. Switching servers is the rail's job; the Server Dashboard is a row
 * of the pane itself (right under this header) rather than an item in here,
 * and the projects are the pane's categories, so neither needs a menu entry.
 *
 * Presentational + self-contained: owns only its open/close state; navigation
 * goes through react-router and the server-level actions are the same window
 * events Layout has always handled. Hover opens the menu transiently; a click
 * "pins" it open so it survives the mouse leaving (an outside click / Escape /
 * re-click closes + unpins it) — the picker's idiom, kept so the header does
 * not feel different from the control it replaced.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronUp, LogOut, Settings, Sparkles, UserPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '@runhq/ui';
import { SystemMetricMini } from '../sidebar/SystemMetricMini';
import { buildServerSettingsPath } from '../../pages/serverPath';
import { createProjectEvent } from '../build/createProjectEvent';
import { MENU_SURFACE, MENU_ITEM, MENU_ITEM_DANGER, MENU_ICON, MENU_DIVIDER } from './shellStyles';

export interface ServerHeaderMenuProps {
  serverId: string | null;
  serverName: string | null;
  /** Gates the rows that lead to admin-only pages. */
  isAdmin: boolean;
}

export function ServerHeaderMenu({ serverId, serverName, isAdmin }: ServerHeaderMenuProps) {
  // The new-project strings live in the `welcome` namespace alongside the
  // composer's, so this entry point names the same action the same way.
  const { t } = useTranslation('welcome');
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const close = () => {
    setOpen(false);
    setPinned(false);
  };

  /**
   * Close the menu AND the mobile drawer — for the rows that navigate THIS tab.
   *
   * On mobile the pane lives inside the slide-in drawer, so every such row is
   * also a departure from the drawer; leaving it open parks it over the very
   * thing the user asked for. Deliberately not folded into `close()`, which
   * also runs on Escape and on an outside click — neither of which should
   * dismiss the drawer. No-op on desktop, where nothing ever opens it.
   */
  const leave = () => {
    close();
    useAppStore.getState().setMobileDrawerOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  /**
   * Open the server-settings page. The in-memory `serverSettingsTab` is a
   * competing source of truth that WINS over the URL when the page mounts, so
   * it is cleared here — otherwise a leftover tab would land the user on a
   * section they did not ask for.
   */
  const openServerSettings = () => {
    useAppStore.getState().setServerSettingsTab(null);
    if (serverId) navigate(buildServerSettingsPath(serverId));
  };

  const run = (fn: () => void) => () => {
    leave();
    fn();
  };

  // Clicking the trigger toggles the "pinned" state: pinning keeps the menu open
  // after the mouse leaves; clicking a pinned (or hover-opened) menu closes it.
  const onTriggerClick = () => {
    if (pinned) close();
    else {
      setPinned(true);
      setOpen(true);
    }
  };
  const onMouseEnter = () => setOpen(true);
  const onMouseLeave = () => {
    if (!pinned) setOpen(false);
  };


  return (
    <div className="relative min-w-0" ref={ref} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
      <button
        onClick={onTriggerClick}
        aria-haspopup="menu"
        aria-expanded={open}
        className="min-w-0 flex items-center gap-2 px-2 py-1 hover:bg-slate-700/60 rounded-lg transition-colors"
      >
        {/* Live server CPU/Mem/Disk indicator. */}
        <SystemMetricMini />
        <span className="text-left text-sm font-semibold text-slate-100 truncate">{serverName || 'Server'}</span>
        {open ? (
          <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
        ) : (
          <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
        )}
      </button>

      {open && (
        // The outer wrapper's `pt-1` provides the visual gap below the trigger
        // while keeping that gap inside the hover area, so moving the cursor from
        // the trigger onto the menu doesn't trip `onMouseLeave` and close it.
        <div className="absolute left-0 top-full pt-1 min-w-[14rem] z-50">
          <div role="menu" className={`overflow-hidden ${MENU_SURFACE}`}>
            {isAdmin && (
              <button
                role="menuitem"
                onClick={run(() => window.dispatchEvent(createProjectEvent('build')))}
                className={MENU_ITEM}
              >
                <Sparkles className="w-4 h-4 shrink-0 text-blue-300" />
                <span className="flex-1 text-left">{t('newProject')}</span>
              </button>
            )}
            {isAdmin && (
              <button role="menuitem" onClick={run(openServerSettings)} className={MENU_ITEM}>
                <Settings className={MENU_ICON} />
                <span className="flex-1 text-left">Server settings</span>
              </button>
            )}
            <button
              role="menuitem"
              onClick={run(() => window.dispatchEvent(new CustomEvent('runhq:invite-member')))}
              className={MENU_ITEM}
            >
              <UserPlus className={MENU_ICON} />
              <span className="flex-1 text-left">Invite member</span>
            </button>

            <div className={MENU_DIVIDER} />

            {/* Shown to everyone in a server. The owner can't actually leave —
                the handler in Layout intercepts the owner and explains why
                (routing them to delete the workspace from Server Settings). */}
            <button
              role="menuitem"
              onClick={run(() => window.dispatchEvent(new CustomEvent('runhq:leave-server')))}
              className={MENU_ITEM_DANGER}
            >
              <LogOut className="w-4 h-4 shrink-0" />
              <span className="flex-1 text-left">Leave server</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
