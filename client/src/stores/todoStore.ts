// todoStore was lifted into @runhq/ui (Phase 4.F prerequisite) so the mobile
// app can consume it too. This module is kept as a thin re-export so the
// existing client import sites (and the registerTodoStoreAdapter wiring in
// main.tsx) keep working unchanged against the single shared store instance.
export {
  useTodoStore,
  useTodo,
  useTodosByProject,
  useTodosByChannel,
  useActiveTodoIdsKey,
  useTodosByChannels,
  useTodoIndexByChannels,
  useActiveTodoIdsKeyMulti,
} from '@runhq/ui';
