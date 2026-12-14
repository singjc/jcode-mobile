// Copies browser builds of runtime dependencies into public/vendor (gitignored) so the
// server and the native app bundle can load them under the 'self'-only CSP.
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Resolve through Node so a hoisted install (jcode-mobile as a dependency) is found too.
const source = path.dirname(fileURLToPath(import.meta.resolve('mermaid')));
const target = path.join(root, 'public', 'vendor', 'mermaid');

await rm(target, { recursive: true, force: true });
await mkdir(path.join(target, 'chunks', 'mermaid.esm.min'), { recursive: true });
await cp(path.join(source, 'mermaid.esm.min.mjs'), path.join(target, 'mermaid.esm.min.mjs'));
let count = 1;
for (const name of await readdir(path.join(source, 'chunks', 'mermaid.esm.min'))) {
  if (!name.endsWith('.mjs')) continue; // skip source maps
  await cp(path.join(source, 'chunks', 'mermaid.esm.min', name), path.join(target, 'chunks', 'mermaid.esm.min', name));
  count++;
}
console.log(`Vendored mermaid (${count} files) into public/vendor/mermaid`);
