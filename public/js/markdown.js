// Safe Markdown subset rendered with DOM nodes only; no HTML string parsing.
import { el } from './dom.js';
import { diagramBlock } from './diagrams.js';

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]|\*[^*\n]+\*|_[^_\n]+_)/g;

export function appendInline(parent, text) {
  let cursor = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    const start = match.index ?? 0;
    if (start > cursor) parent.append(document.createTextNode(text.slice(cursor, start)));
    if (token.startsWith('`')) parent.append(el('code', 'inline-code', token.slice(1, -1)));
    else if (token.startsWith('**') || token.startsWith('__')) { const strong = el('strong'); appendInline(strong, token.slice(2, -2)); parent.append(strong); }
    else if (token.startsWith('~~')) { const del = el('del'); appendInline(del, token.slice(2, -2)); parent.append(del); }
    else if (token.startsWith('[')) {
      const parts = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      const href = parts?.[2]?.trim() || '';
      if (parts && /^(https?:|mailto:)/i.test(href)) parent.append(link(parts[1], href));
      else parent.append(document.createTextNode(token));
    } else if (/^https?:/i.test(token)) parent.append(link(token, token));
    else { const em = el('em'); appendInline(em, token.slice(1, -1)); parent.append(em); }
    cursor = start + token.length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function link(text, href) {
  const anchor = el('a', '', text);
  anchor.href = href; anchor.target = '_blank'; anchor.rel = 'noreferrer';
  return anchor;
}

export function splitTableRow(line) {
  let value = String(line).trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1);
  return value.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
}

export function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line) && line.includes('-');
}

function codeBlock(language, code, closed = true) {
  const wrap = el('div', 'code-block');
  const head = el('div', 'code-head');
  head.append(el('span', '', language || 'text'));
  const copy = el('button', 'code-copy', 'Copy');
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(code); copy.textContent = 'Copied'; }
    catch { copy.textContent = 'Copy failed'; }
    setTimeout(() => { copy.textContent = 'Copy'; }, 1400);
  });
  head.append(copy);
  const pre = el('pre', 'markdown-code');
  pre.append(el('code', '', code));
  wrap.append(head, pre);
  // An unclosed fence is still streaming in; draw it once the closing ``` arrives.
  if (closed && /^mermaid$/i.test(language) && code.trim()) diagramBlock(code, { head, pre, wrap });
  return wrap;
}

function table(header, rows) {
  const wrap = el('div', 'markdown-table-wrap');
  const tableElement = el('table', 'markdown-table');
  const head = el('thead');
  const headRow = el('tr');
  for (const cell of header) { const th = el('th'); appendInline(th, cell); headRow.append(th); }
  head.append(headRow);
  const body = el('tbody');
  for (const cells of rows) {
    const row = el('tr');
    for (let i = 0; i < header.length; i++) { const td = el('td'); appendInline(td, cells[i] || ''); row.append(td); }
    body.append(row);
  }
  tableElement.append(head, body);
  wrap.append(tableElement);
  return wrap;
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

export function renderMarkdown(target, markdown) {
  target.replaceChildren();
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  let paragraph = [];
  const flush = () => {
    if (!paragraph.length) return;
    const block = el('p');
    paragraph.forEach((line, index) => { if (index) block.append(el('br')); appendInline(block, line); });
    target.append(block);
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = line.match(/^\s*(```+|~~~+)\s*([^\s`]*)/);
    if (fence) {
      flush();
      const close = new RegExp(`^\\s*${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}\\s*$`);
      const code = [];
      index++;
      while (index < lines.length && !close.test(lines[index])) code.push(lines[index++]);
      target.append(codeBlock(fence[2], code.join('\n'), index < lines.length));
      continue;
    }
    if (line.includes('|') && lines[index + 1] && isTableSeparator(lines[index + 1])) {
      flush();
      const header = splitTableRow(line);
      const rows = [];
      index += 2;
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) rows.push(splitTableRow(lines[index++]));
      index--;
      target.append(table(header, rows));
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) { flush(); const block = el(`h${Math.min(6, heading[1].length + 1)}`); appendInline(block, heading[2]); target.append(block); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); target.append(el('hr')); continue; }
    const item = line.match(LIST_ITEM);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      const list = el(ordered ? 'ol' : 'ul');
      if (ordered) list.start = Number.parseInt(item[2], 10) || 1;
      while (index < lines.length) {
        const current = lines[index].match(LIST_ITEM);
        if (!current || /\d/.test(current[2]) !== ordered) break;
        const li = el('li');
        appendInline(li, current[3]);
        // Indented continuation lines belong to this item.
        while (lines[index + 1] && /^\s{2,}\S/.test(lines[index + 1]) && !LIST_ITEM.test(lines[index + 1])) {
          li.append(el('br'));
          appendInline(li, lines[++index].trim());
        }
        list.append(li);
        index++;
      }
      index--;
      target.append(list);
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) { flush(); const block = el('blockquote'); appendInline(block, quote[1]); target.append(block); continue; }
    if (!line.trim()) flush();
    else paragraph.push(line);
  }
  flush();
}
