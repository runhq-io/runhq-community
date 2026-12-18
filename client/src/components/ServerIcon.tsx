/**
 * ServerIcon — renders a server's icon consistently everywhere servers are
 * listed (Home-hub server grid, server switcher dropdown).
 *
 * Icons come in two user-set forms (see ServerSettings and the BE's
 * PATCH /api/servers/:id validation): an uploaded image stored as a data: URL,
 * or an emoji string. Falls back to a first-letter monogram when no icon is
 * set.
 */

const SIZES = {
  /** Dropdown rows (ServerSwitcherMenu). */
  sm: { box: 'w-5 h-5 rounded', emoji: 'text-sm', monogram: 'text-[11px]' },
  /** Home-hub server cards (DashboardPage). */
  lg: { box: 'w-10 h-10 rounded-xl', emoji: 'text-2xl', monogram: 'text-lg' },
  /**
   * The server rail's squares (ServerRail). The radius is inherited rather
   * than fixed: the rail square morphs from a squircle to a rounded square on
   * hover/active, and the icon has to follow that transition.
   */
  rail: { box: 'w-10 h-10 rounded-[inherit]', emoji: 'text-2xl', monogram: 'text-lg' },
} as const;

export interface ServerIconProps {
  name: string;
  iconUrl?: string | null;
  size: keyof typeof SIZES;
}

export function ServerIcon({ name, iconUrl, size }: ServerIconProps) {
  const s = SIZES[size];
  if (iconUrl && iconUrl.startsWith('data:')) {
    return <img src={iconUrl} alt="" className={`${s.box} object-cover shrink-0`} />;
  }
  // Non-data icons are emoji strings — render as text.
  if (iconUrl) {
    return (
      <span
        className={`${s.box} ${s.emoji} bg-slate-600 flex items-center justify-center overflow-hidden shrink-0`}
      >
        {iconUrl}
      </span>
    );
  }
  return (
    <span
      className={`${s.box} ${s.monogram} bg-slate-600 text-white font-semibold flex items-center justify-center shrink-0`}
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}
