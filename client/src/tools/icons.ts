/**
 * A tool's icon — the ONE binding between the catalog (`@runhq/server-protocol`,
 * data only) and lucide.
 *
 * Every surface that draws a tool reads it here: the top bar's strip and the
 * library's cards. The map is an exhaustive
 * `Record<ToolId, …>`, so a tool added to the catalog fails this app's
 * typecheck until it is given an icon — which is how a catalog entry can
 * never render as a blank square.
 *
 * It lives in the CLIENT rather than beside the catalog in `@runhq/ui`, and
 * it has to: this workspace resolves a different React for `@runhq/ui` (19)
 * than for the client (18), so a lucide COMPONENT reached through that
 * package builds elements this app's React refuses to render ("Objects are
 * not valid as a React child"). Data crosses that boundary safely; React
 * components do not — which is exactly why the catalog itself is data.
 */
import {
  BarChart3,
  Bot,
  CheckSquare,
  Code,
  FolderOpen,
  GitBranch,
  LayoutDashboard,
  Monitor,
  Rocket,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import type { CoreToolId, ToolId } from '@runhq/server-protocol';
import { CLOUD_TOOL_ICONS } from './cloudTools';

/** The icons of the tools every edition has. */
const CORE_TOOL_ICONS: Record<CoreToolId, LucideIcon> = {
  overview: LayoutDashboard,
  todo: CheckSquare,
  jobs: Bot,
  preview: Monitor,
  files: FolderOpen,
  editor: Code,
  commits: GitBranch,
  deploy: Rocket,
  reports: BarChart3,
  settings: Settings,
};

/** Every tool's icon: the shared tools', then the edition's (tools/cloudTools.tsx; none in Community). */
export const TOOL_ICONS: Record<ToolId, LucideIcon> = { ...CORE_TOOL_ICONS, ...CLOUD_TOOL_ICONS };
