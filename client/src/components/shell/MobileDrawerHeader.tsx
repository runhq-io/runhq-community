/**
 * The phone drawer's header row: Home, then the server switcher.
 *
 * Mobile has no server rail, so Home — which is cloud-wide, not part of any
 * one server — leads this row instead, in the same position the rail gives
 * it: before every server, outside the server switcher's menu. Everything
 * below it in the drawer is `ChannelPane` (with its own server header off).
 *
 * Its own component so the phone drawer can be rendered on its own — the
 * design snapshots draw it beside the RunHQ app's drawer
 * (apps/mobile ServerDrawer), which ports this row natively.
 */
import { Home as HomeIcon } from 'lucide-react';
import { HomeNavLink } from './HomeNavLink';
import { ServerSwitcherMenu, type ServerSwitcherMenuProps } from '../ServerSwitcherMenu';

export interface MobileDrawerHeaderProps {
  homeHref: string | null;
  isHomeActive: boolean;
  onGoHome: () => void;
  switcher: ServerSwitcherMenuProps;
}

export function MobileDrawerHeader({ homeHref, isHomeActive, onGoHome, switcher }: MobileDrawerHeaderProps) {
  return (
    <div className="h-12 px-2 shrink-0 w-60 flex items-center gap-1 bg-slate-800 border-r border-slate-700">
      <HomeNavLink
        href={homeHref}
        active={isHomeActive}
        onGoHome={onGoHome}
        className={`shrink-0 w-8 h-8 flex items-center justify-center rounded-lg transition-colors ${
          isHomeActive
            ? 'bg-slate-700 text-blue-300'
            : 'text-slate-300 hover:bg-slate-700/60 hover:text-slate-100'
        }`}
      >
        <HomeIcon className="w-4 h-4" />
      </HomeNavLink>
      <ServerSwitcherMenu {...switcher} />
    </div>
  );
}
