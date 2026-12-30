import { useEffect, useState } from 'react';
import { usePrefs } from '@/state/prefs';
import { isSettingsView, useUi } from '@/state/ui';

/** Below this width the window has no room for a sidebar column beside the
 *  content: the sidebar starts collapsed there. */
const NARROW_QUERY = '(max-width: 860px)';

/** Whether the window is too narrow for a sidebar column beside the content. */
export function useNarrowWindow(): boolean {
  const [narrow, setNarrow] = useState(() => typeof matchMedia !== 'undefined' && matchMedia(NARROW_QUERY).matches);
  useEffect(() => {
    const mq = matchMedia(NARROW_QUERY);
    const onChange = () => setNarrow(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

/** True while the sidebar is not taking a column: collapsed by the user, or
 *  because the window is narrow, where it opens as a drawer. The buttons that
 *  bring it back then stand at the top left of the page, so whatever a page
 *  puts there (a title, a back button) has to leave them room. */
export function useSidebarAway(): boolean {
  const collapsed = usePrefs((s) => s.sidebarCollapsed);
  const narrow = useNarrowWindow();
  // The settings have a navigation of their own and no sidebar to bring back.
  const inSettings = useUi((s) => isSettingsView(s.view));
  return !inSettings && (narrow || collapsed);
}
