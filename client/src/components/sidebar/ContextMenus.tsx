import React from 'react';
import { UserPlus, RotateCw, LogOut } from 'lucide-react';
import { MuteSubmenu } from '../notifications/MuteSubmenu';

/**
 * ServerIconContextMenu — the server rail's right-click menu.
 *
 * This file used to hold two more menus, for the desktop sidebar that the
 * channel pane replaced: an agent-row menu and a blank-space/category menu.
 * Neither had a caller left — the pane owns channel actions now, and the
 * sidebar menu's only opener was a setter that was never called with anything
 * but `null`, so it could not be opened at all.
 */

export interface ServerIconContextMenuProps {
  serverMenuPosition: { x: number; y: number };
  serverMenuOpenId: string;
  wsIsAdmin: boolean;
  wsIsOwner: boolean;
  /** False for a workspace on the user's own machine — RunHQ cannot restart it. */
  canRestart: boolean;
  isRestarting: boolean;
  onClose: () => void;
  onInvite: () => void;
  onRestart: (serverId: string) => void;
  onLeave: (serverId: string) => void;
}

export const ServerIconContextMenu: React.FC<ServerIconContextMenuProps> = ({
  serverMenuPosition,
  serverMenuOpenId,
  wsIsAdmin,
  wsIsOwner,
  canRestart,
  isRestarting,
  onClose,
  onInvite,
  onRestart,
  onLeave,
}) => {
  return (
    <>
      <div
        className="fixed inset-0 z-50"
        onClick={onClose}
      />
      <div
        className="fixed bg-slate-700 rounded-lg shadow-lg overflow-hidden border border-slate-600 z-50 min-w-[160px]"
        style={{ left: serverMenuPosition.x, top: serverMenuPosition.y }}
      >
        <button
          onClick={() => { onClose(); onInvite(); }}
          className="w-full flex items-center gap-2 px-3 py-2 text-slate-300 hover:bg-slate-600 text-sm"
        >
          <UserPlus className="w-3.5 h-3.5" />
          <span>Invite Members</span>
        </button>
        {wsIsAdmin && canRestart && (
          <button
            onClick={() => onRestart(serverMenuOpenId)}
            disabled={isRestarting}
            className="w-full flex items-center gap-2 px-3 py-2 text-slate-300 hover:bg-slate-600 text-sm disabled:opacity-50"
          >
            <RotateCw className={`w-3.5 h-3.5 ${isRestarting ? 'animate-spin' : ''}`} />
            <span>{isRestarting ? 'Restarting...' : 'Restart'}</span>
          </button>
        )}
        <div className="border-t border-slate-600" />
        <MuteSubmenu
          scopeType="server"
          scopeId={serverMenuOpenId}
          onActionComplete={onClose}
        />
        {!wsIsOwner && (
          <>
            <div className="border-t border-slate-600" />
            <button
              onClick={() => { onLeave(serverMenuOpenId); onClose(); }}
              className="w-full flex items-center gap-2 px-3 py-2 text-red-400 hover:bg-slate-600 text-sm"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Leave Server</span>
            </button>
          </>
        )}
      </div>
    </>
  );
};
