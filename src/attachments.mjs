// Upload validation. Images go to the model inline; other files are staged
// inside the session working directory so JCode can read them with its tools.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { bad } from './http.mjs';

export const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL = 16 * 1024 * 1024;
export const MAX_ATTACHMENTS = 5;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function safeUploadName(value) {
  const name = path.basename(String(value || 'upload')).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 100);
  return name || 'upload';
}

function decodeAttachment(value) {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !BASE64.test(value)) throw bad('Invalid attachment data');
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) throw bad('Each attachment must be between 1 byte and 8 MiB');
  return bytes;
}

export async function prepareAttachments(session, attachments) {
  if (attachments === undefined) return { images: [], files: [] };
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) throw bad('Attach up to 5 files at a time');
  let total = 0;
  const images = [];
  const files = [];
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') throw bad('Invalid attachment');
    const type = typeof attachment.type === 'string' ? attachment.type.toLowerCase().slice(0, 120) : 'application/octet-stream';
    const bytes = decodeAttachment(attachment.data);
    total += bytes.length;
    if (total > MAX_ATTACHMENT_TOTAL) throw bad('Attachments are limited to 16 MiB per message');
    if (INLINE_IMAGE_TYPES.has(type)) {
      images.push([type, bytes.toString('base64')]);
      continue;
    }
    if (!session?.working_dir || !path.isAbsolute(session.working_dir)) throw bad('This session has no usable working directory for file uploads');
    const directory = path.join(session.working_dir, '.jcode-mobile-uploads');
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    const storedName = `${randomBytes(8).toString('hex')}-${safeUploadName(attachment.name)}`;
    await fsp.writeFile(path.join(directory, storedName), bytes, { flag: 'wx', mode: 0o600 });
    files.push({ name: safeUploadName(attachment.name), path: `.jcode-mobile-uploads/${storedName}`, absolutePath: path.join(directory, storedName) });
  }
  return { images, files };
}

/** Compose the prompt text plus notes for staged files. */
export function promptWithFiles(prompt, prepared) {
  const notes = prepared.files.map((file) => `Attached file "${file.name}" is available at ${file.path}.`);
  return [prompt.trim(), ...notes].filter(Boolean).join('\n\n') || 'Please inspect the attached image.';
}

export async function discardStagedFiles(prepared) {
  await Promise.all(prepared.files.map((file) => fsp.rm(file.absolutePath, { force: true }).catch(() => {})));
}

export function safeHistoryImages(images) {
  if (!Array.isArray(images)) return [];
  return images.filter((image) => INLINE_IMAGE_TYPES.has(String(image?.media_type || '').toLowerCase()) && typeof image.data === 'string' && image.data.length % 4 === 0 && BASE64.test(image.data) && image.data.length <= Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4)
    .slice(0, 32)
    .map((image) => ({
      media_type: String(image.media_type).toLowerCase(),
      data: image.data,
      label: typeof image.label === 'string' ? image.label.slice(0, 200) : undefined,
      history_message_index: Number.isInteger(image.history_message_index) ? image.history_message_index : undefined
    }));
}
