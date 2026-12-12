// Transcript paging. Phones only ever receive a bounded window of recent
// messages; large tool outputs are truncated before they leave the laptop.
import { INLINE_IMAGE_TYPES, safeHistoryImages } from './attachments.mjs';

export const DEFAULT_PAGE = 60;
export const MAX_PAGE = 200;
export const MAX_DEPTH = 4000;
const MAX_TEXT = 120_000;
const MAX_TOOL_TEXT = 12_000;
// Base64 image budget per page, so one screenshot-heavy turn cannot make a page megabytes large.
export const MAX_PAGE_IMAGE_CHARS = 1_500_000;

/** Keep the newest images that fit the budget; report how many were left out. */
function budgetImages(images) {
  const kept = [];
  let used = 0;
  for (let i = images.length - 1; i >= 0; i--) {
    const size = images[i].data.length;
    if (used + size > MAX_PAGE_IMAGE_CHARS) continue;
    used += size;
    kept.unshift(images[i]);
  }
  return { images: kept, images_omitted: images.length - kept.length };
}

function truncate(value, max) {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n… ${new Intl.NumberFormat('en').format(text.length - max)} more characters not shown on mobile`;
}

function toolSummary(tool) {
  if (!tool || typeof tool !== 'object') return undefined;
  const input = tool.input && typeof tool.input === 'object' ? tool.input : {};
  const detail = [input.intent, input.description, input.command, input.file_path, input.path, input.query, input.action, tool.detail]
    .find((value) => typeof value === 'string' && value.trim());
  return {
    ...(typeof tool.id === 'string' ? { id: tool.id.slice(0, 120) } : {}),
    name: typeof tool.name === 'string' ? tool.name.slice(0, 80) : 'tool',
    ...(detail ? { detail: detail.trim().split('\n')[0].slice(0, 240) } : {})
  };
}

/** Reduce one bridge message to the fields the mobile UI renders. */
export function compactMessage(message) {
  const role = typeof message?.role === 'string' ? message.role.slice(0, 40) : 'assistant';
  const tool = toolSummary(message?.tool);
  return {
    role,
    content: truncate(message?.content, role === 'tool' ? MAX_TOOL_TEXT : MAX_TEXT),
    ...(tool ? { tool } : {}),
    ...(message?.running === true ? { running: true } : {}),
    ...(message?.response_stats ? { final: true } : {})
  };
}

/**
 * Window over a complete history. `before` counts messages already shown
 * from the end, so a client can page backwards without absolute indexes.
 */
export function pageFromFull(history, { limit = DEFAULT_PAGE, before = 0, imageRefs = false } = {}) {
  const all = Array.isArray(history?.messages) ? history.messages : [];
  const end = Math.max(0, all.length - before);
  const start = Math.max(0, end - limit);
  const page = { messages: all.slice(start, end).map(compactMessage), has_more: start > 0, total: all.length };
  if (imageRefs) {
    // Images are fetched separately by reference, so a page stays small however many it has.
    const seen = new Map();
    const refs = [];
    for (const image of Array.isArray(history?.images) ? history.images : []) {
      const index = image?.history_message_index;
      if (!Number.isInteger(index)) continue;
      const ordinal = seen.get(index) ?? 0;
      seen.set(index, ordinal + 1);
      if (index < start || index >= end || !INLINE_IMAGE_TYPES.has(image.media_type)) continue;
      refs.push({ media_type: image.media_type, ref: { m: index, k: ordinal }, history_message_index: index - start, ...(image.label ? { label: String(image.label).slice(0, 200) } : {}) });
    }
    return { ...page, images: refs, images_omitted: 0 };
  }
  const inWindow = (Array.isArray(history?.images) ? history.images : [])
    .filter((image) => !Number.isInteger(image?.history_message_index) ? before === 0 : image.history_message_index >= start && image.history_message_index < end);
  const safe = safeHistoryImages(inWindow)
    .map((image) => image.history_message_index === undefined ? image : { ...image, history_message_index: image.history_message_index - start });
  return { ...page, ...budgetImages(safe) };
}

/** The `k`-th image anchored to message `m`, as referenced by `pageFromFull(..., { imageRefs: true })`. */
export function findHistoryImage(history, m, k) {
  const matches = (Array.isArray(history?.images) ? history.images : []).filter((image) => image?.history_message_index === m);
  const image = matches[k];
  return image && INLINE_IMAGE_TYPES.has(image.media_type) && typeof image.data === 'string' ? image : null;
}

/**
 * Window over `peek_session(limit + before)` (newest snapshot messages) plus
 * `tail`, messages appended to the journal after that snapshot.
 */
export function pageFromPeek(peeked, { limit = DEFAULT_PAGE, before = 0 } = {}, tail = [], tailImages = []) {
  const snapshot = Array.isArray(peeked) ? peeked : [];
  const all = [...snapshot, ...(Array.isArray(tail) ? tail : [])];
  const end = Math.max(0, all.length - before);
  const start = Math.max(0, end - limit);
  const images = safeHistoryImages((Array.isArray(tailImages) ? tailImages : [])
    .map((image) => ({ ...image, history_message_index: image.history_message_index + snapshot.length }))
    .filter((image) => image.history_message_index >= start && image.history_message_index < end))
    .map((image) => ({ ...image, history_message_index: image.history_message_index - start }));
  return {
    messages: all.slice(start, end).map(compactMessage),
    ...budgetImages(images),
    has_more: start > 0 || (snapshot.length >= limit + before && limit + before < MAX_DEPTH)
  };
}
