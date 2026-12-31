/** What has to survive the reload below, e.g. text nobody has sent yet. */
export const beforeReload = new Set<() => void>();

/** Reloads the page if the server has a newer build than the one running here.
 *  A tab left open over an update asks for chunks that no longer exist. */
export async function reloadIfOutdated(): Promise<boolean> {
  const running = document.querySelector('script[type="module"][src]')?.getAttribute('src');
  if (!running) return false;
  try {
    const res = await fetch('/', { cache: 'no-store' });
    const page = await res.text();
    // Anything but the app's own page (a proxy's error, say) proves nothing.
    if (!res.ok || !page.includes('id="root"') || page.includes(running)) return false;
  } catch {
    return false;
  }
  beforeReload.forEach((keep) => keep());
  location.reload();
  return true;
}
