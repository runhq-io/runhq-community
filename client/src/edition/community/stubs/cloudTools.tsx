/**
 * Community edition stand-in for `@/tools/cloudTools` (client/build-config/edition.ts).
 * RunHQ Community has none of the cloud's tools: no icons, views or cards to
 * add to the shared tables.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle. The empty tables are
 * exact in Community, where the edition's tool and card ids are `never`.
 */
import type { LucideIcon } from 'lucide-react';
import type { EditionDashboardCardId, EditionToolId } from '@runhq/ui';
import type { ToolDashboardCard } from '@/components/dashboard/cardContext';
import type { ToolView } from '@/tools/toolView';

export const CLOUD_TOOL_ICONS = {} as Record<EditionToolId, LucideIcon>;

export const CLOUD_TOOL_VIEWS = {} as Record<EditionToolId, ToolView>;

export const CLOUD_TOOL_DASHBOARD_CARDS = {} as Record<EditionDashboardCardId, ToolDashboardCard>;
