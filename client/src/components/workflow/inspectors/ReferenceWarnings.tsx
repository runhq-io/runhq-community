import type { UnresolvedReference } from './availableVariables';

interface Props {
  unresolved: UnresolvedReference[];
  /**
   * Optional suggestion lookup — given an unresolved root segment, returns
   * the closest valid alternative (e.g. `payload` → `body`). Computed by
   * the inspector from the available-variables list.
   */
  suggestionFor?: (ref: UnresolvedReference) => string | null;
}

/**
 * Warning banner for `{{path}}` references the inspector can't statically
 * satisfy. Renders nothing when `unresolved` is empty.
 *
 * This is a *warning*, not a save-blocker — incremental authoring routinely
 * leaves dangling references while wiring up upstream nodes. The runtime
 * still throws `UnresolvedReferenceError` if the workflow runs with one of
 * these references unresolved, so authors get a hard signal eventually.
 * This banner just gives them an earlier, gentler one at design-time.
 */
export function ReferenceWarnings({ unresolved, suggestionFor }: Props) {
  if (unresolved.length === 0) return null;
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2.5">
      <svg viewBox="0 0 16 16" fill="currentColor" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300">
        <path d="M7.566 1.566a.75.75 0 0 1 .868 0l6.5 4.5A.75.75 0 0 1 14.5 7.36V12a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2V7.36a.75.75 0 0 1-.434-1.294l6.5-4.5z" />
      </svg>
      <div className="min-w-0 text-xs">
        <div className="text-amber-200 font-medium">
          {unresolved.length} unresolved reference{unresolved.length === 1 ? '' : 's'}
        </div>
        <ul className="mt-1 space-y-0.5 text-amber-200/80">
          {unresolved.map((u) => {
            const suggestion = suggestionFor?.(u);
            return (
              <li key={u.path}>
                <code className="text-amber-100">{`{{${u.path}}}`}</code>{' '}
                {u.rootResolvedButFieldDidNot
                  ? <>— field <code className="text-amber-100">{u.path.split('.').slice(1).join('.')}</code> not declared on <code className="text-amber-100">{u.rootSegment}</code>.</>
                  : <>— <code className="text-amber-100">{u.rootSegment}</code> isn't a reachable upstream node or well-known variable.</>}
                {suggestion && (
                  <> Did you mean <code className="text-amber-100">{`{{${suggestion}}}`}</code>?</>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
