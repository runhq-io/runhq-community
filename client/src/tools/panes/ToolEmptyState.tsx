/**
 * What a tool shows when the thing it is about is not there — no project, no
 * files channel, no job picked. One component so every tool says it the same
 * way and in the same place on the screen.
 */
export const ToolEmptyState: React.FC<{ message: string }> = ({ message }) => (
  <div className="h-full flex items-center justify-center">
    <p className="text-sm text-slate-500">{message}</p>
  </div>
);
