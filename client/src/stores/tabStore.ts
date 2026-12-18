// tabStore was lifted into @runhq/ui so the mobile app can consume it too.
// This module is kept as a thin re-export so client import sites keep working
// against the single shared store instance.
export { useTabStore } from '@runhq/ui';
export type { ProjectPaneLayout } from '@runhq/ui';
