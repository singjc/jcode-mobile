// Renders ```mermaid fences as diagrams. Mermaid is vendored (public/vendor, see scripts/vendor.mjs)
// and loaded only when a diagram first appears. The SVG is shown through an <img>, so nothing in it
// can run script or restyle the page, and the strict CSP stays unchanged.
import { el, openImageViewer } from './dom.js';

const MERMAID_URL = '/vendor/mermaid/mermaid.esm.min.mjs';
// Text is measured in the page and drawn inside the image, so both must resolve the same font.
const FONT = 'Arial, Helvetica, Roboto, sans-serif';
const MAX_CACHED = 40;

let mermaidModule = null;
let queue = Promise.resolve();
let counter = 0;
const pending = new Map(); // source -> Promise<diagram>
const ready = new Map();   // source -> diagram, for synchronous repaints while streaming

function loadMermaid() {
  mermaidModule ||= import(MERMAID_URL).then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'default',
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      fontFamily: FONT,
      themeVariables: { fontFamily: FONT }
    });
    return mermaid;
  }).catch((error) => { mermaidModule = null; throw error; });
  return mermaidModule;
}

function toImage(svg) {
  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  const box = (root.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
  const width = Math.ceil(box[2] || parseFloat(root.getAttribute('width')) || 600);
  const height = Math.ceil(box[3] || parseFloat(root.getAttribute('height')) || 400);
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));
  root.removeAttribute('style');
  const blob = new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' });
  return { src: URL.createObjectURL(blob), width, height };
}

function remember(source, diagram) {
  ready.set(source, diagram);
  while (ready.size > MAX_CACHED) {
    const [oldest, value] = ready.entries().next().value;
    ready.delete(oldest);
    pending.delete(oldest);
    URL.revokeObjectURL(value.src);
  }
}

/** Mermaid's render() shares global state, so diagrams render one at a time. */
export function renderDiagram(source) {
  if (pending.has(source)) return pending.get(source);
  const job = queue.then(async () => {
    const mermaid = await loadMermaid();
    const host = el('div', 'mermaid-measure');
    document.body.append(host);
    try {
      const { svg } = await mermaid.render(`mermaid-diagram-${++counter}`, source, host);
      const diagram = toImage(svg);
      remember(source, diagram);
      return diagram;
    } finally { host.remove(); }
  });
  queue = job.catch(() => {});
  pending.set(source, job);
  job.catch(() => { setTimeout(() => pending.delete(source), 30_000); });
  return job;
}

/** A code block that shows the rendered diagram, with Code/Diagram toggle and Copy of the source. */
export function diagramBlock(source, { head, pre, wrap }) {
  wrap.classList.add('diagram-block', 'show-diagram');
  const label = head.firstChild;
  const toggle = el('button', 'code-copy diagram-toggle', 'Code');
  toggle.type = 'button';
  toggle.addEventListener('click', () => {
    const showCode = wrap.classList.toggle('show-diagram') === false;
    toggle.textContent = showCode ? 'Diagram' : 'Code';
  });
  head.insertBefore(toggle, head.lastChild);

  const view = el('figure', 'mermaid-diagram');
  const img = el('img');
  img.alt = 'Mermaid diagram';
  img.decoding = 'async';
  img.addEventListener('click', () => {
    const diagram = ready.get(source);
    if (diagram) openImageViewer(diagram.src, img.alt, { width: diagram.width, height: diagram.height });
  });
  view.append(img);
  wrap.insertBefore(view, pre);

  const show = (diagram) => {
    img.src = diagram.src;
    img.width = diagram.width;
    img.height = diagram.height;
    view.classList.remove('loading');
    requestAnimationFrame(() => view.classList.toggle('clipped', view.scrollHeight > view.clientHeight + 4));
  };
  view.addEventListener('click', (event) => { if (event.target === view) img.click(); });
  const cached = ready.get(source);
  if (cached) { show(cached); return; }
  view.classList.add('loading');
  view.style.minHeight = '120px';
  renderDiagram(source).then((diagram) => { view.style.minHeight = ''; show(diagram); }).catch(() => {
    wrap.classList.remove('show-diagram');
    wrap.classList.add('diagram-failed');
    view.remove();
    toggle.remove();
    label.textContent = 'mermaid · could not render, showing source';
  });
}
