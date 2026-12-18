/**
 * The Community app: the workspace UI on its one server, behind the server's
 * own sign-in. The shell is the cloud app's (App.tsx) minus what is RunHQ
 * cloud's — the console's feedback widget, AI credit, the phone, push,
 * desktop windows, notification mutes and the inbox the cloud API keeps.
 */
import { Route, Routes } from 'react-router-dom';
import { isSelectableText } from '@/lib/selectableText';
import { useKeyboardInset } from '@/hooks/useKeyboardInset';
import { useLongPressContextMenu } from '@/hooks/useLongPressContextMenu';
import ServerAiBanner from '@/components/ServerAiBanner';
import { StatusRegressionPrompt } from '@/components/StatusRegressionPrompt';
import { COMMUNITY_ROUTES, routeElement } from './routes';

export default function CommunityApp() {
  useKeyboardInset();
  useLongPressContextMenu();
  return (
    <div
      className="h-viewport flex flex-col bg-slate-900 text-white"
      onContextMenu={(e) => { if (!isSelectableText(e.target)) e.preventDefault(); }}
    >
      {/* The workspace's own AI has nothing to run on (no coder signed in on this computer) and its one fix. */}
      <ServerAiBanner />
      <StatusRegressionPrompt />
      <div data-testid="app-page" className="relative min-h-0 flex-1 overflow-y-auto">
        <Routes>
          {COMMUNITY_ROUTES.map((route) => (
            <Route key={route.path} path={route.path} element={routeElement(route)} />
          ))}
        </Routes>
      </div>
    </div>
  );
}
