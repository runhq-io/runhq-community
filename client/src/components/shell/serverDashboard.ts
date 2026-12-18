/**
 * The Server Dashboard as the shell names it — one label + icon, read by the
 * channel pane's row, the top bar's heading and the page's own title, so the
 * row you click, the header you land under and the page you read all say the
 * same thing. The Account Dashboard (the Home hub's landing) is the other
 * dashboard; naming both by their scope is what keeps them apart.
 */
import { BarChart3, LayoutDashboard } from 'lucide-react';
import { SERVER_DASHBOARD_LABEL } from '@runhq/ui';
import type { HomeSectionMeta } from './homeSections';

export const SERVER_DASHBOARD: HomeSectionMeta = { label: SERVER_DASHBOARD_LABEL, icon: LayoutDashboard };

/**
 * The server-wide Reports page, opened from the Server Dashboard's Reports
 * card — named by its scope for the same reason, beside each project's own
 * Reports tool (which shares its icon).
 */
export const SERVER_REPORTS: HomeSectionMeta = { label: 'Server Reports', icon: BarChart3 };
