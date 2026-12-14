// Tiny DOM helpers shared by every view module.
export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label, className = 'secondary', onClick) {
  const node = el('button', className, label);
  node.type = 'button';
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

/** Full-screen image view. Large images (diagrams) keep their natural size and can be panned. */
export function openImageViewer(src, alt, { width, height } = {}) {
  const viewer = el('div', 'image-viewer');
  const img = el('img');
  img.src = src;
  img.alt = alt;
  if ((width && width > window.innerWidth) || (height && height > window.innerHeight)) {
    viewer.classList.add('pannable');
    img.style.width = `${Math.min(width, 2400)}px`;
  }
  viewer.append(img);
  // The viewer gets its own history entry so swipe-back/Back closes it instead of leaving the chat.
  if (history.state?.jcodeMobile) {
    history.pushState({ ...history.state, overlay: 'image' }, '', location.href);
    viewer.dataset.historyEntry = 'true';
  }
  viewer.addEventListener('click', () => dismissImageViewer());
  document.body.append(viewer);
}

/** Closes the viewer the way Back would. Returns false when no viewer is open. */
export function dismissImageViewer() {
  const viewer = document.querySelector('.image-viewer');
  if (!viewer) return false;
  if (viewer.dataset.historyEntry && history.state?.overlay === 'image') history.back();
  else viewer.remove();
  return true;
}

/** Called from popstate: removes a viewer whose history entry was just popped. */
export function closeImageViewerForHistory() {
  const viewers = document.querySelectorAll('.image-viewer');
  for (const viewer of viewers) viewer.remove();
  return viewers.length > 0;
}

let toastTimer;
export function toast(message, { error = false } = {}) {
  const node = $('toast');
  node.textContent = message;
  node.classList.toggle('toast-error', error);
  node.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add('hidden'), 4200);
}

export function relativeTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const seconds = Math.max(0, (Date.now() - ms) / 1000);
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)}d`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Run at most once per animation frame; the latest call wins. */
export function frameThrottle(fn) {
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; fn(); });
  };
}

export function openDialog(id) {
  const dialog = $(id);
  if (!dialog.open) dialog.showModal();
  return dialog;
}

/** Close any dialog when its backdrop is tapped. */
export function closeOnBackdrop(dialog) {
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
}
