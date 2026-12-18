/**
 * Show a picture by itself in a new tab ("Show original" / "Open original").
 *
 * A picture fetched with the session's auth is shown through a `blob:` URL,
 * and a blob URL belongs to THIS page's origin. Navigating a tab to one makes
 * its bytes a document of their own type on the app's origin — and that type
 * is the workspace's to say: an agent can write `diagram.svg` holding a
 * `<script>`, which `/files/raw` serves as `image/svg+xml`. Opened as a page,
 * that script runs as the signed-in member. So a `blob:` (or `data:`) picture
 * is never a tab's address: the tab is a blank page of ours with the picture
 * in an `<img>`, where an SVG still draws but never runs.
 *
 * Any other picture opens at its own http(s) address, with no handle back to
 * this page; a source that is neither is not opened at all.
 */
export function openImageInNewTab(src: string): void {
  if (src.startsWith('blob:') || src.startsWith('data:')) {
    showInBlankTab(src);
    return;
  }
  let url: URL;
  try {
    url = new URL(src, window.location.href);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  window.open(url.href, '_blank', 'noopener,noreferrer');
}

function showInBlankTab(src: string): void {
  const tab = window.open('', '_blank');
  if (!tab) return;
  // The page is ours alone; nothing in it needs to reach back.
  tab.opener = null;
  const doc = tab.document;
  doc.title = 'Image';
  doc.body.style.cssText = 'margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e0e0e';
  const img = doc.createElement('img');
  img.src = src;
  img.alt = '';
  img.style.cssText = 'max-width:100%;max-height:100vh;object-fit:contain';
  doc.body.replaceChildren(img);
}
