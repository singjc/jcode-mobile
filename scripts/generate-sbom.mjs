import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

function packageName(location, entry) {
  if (typeof entry.name === 'string' && entry.name) return entry.name;
  const marker = 'node_modules/';
  const index = location.lastIndexOf(marker);
  return index >= 0 ? location.slice(index + marker.length) : location;
}

function component(location, entry) {
  const name = packageName(location, entry);
  const version = String(entry.version);
  const scope = name.startsWith('@') ? name.slice(1, name.indexOf('/')) : undefined;
  return {
    type: 'library',
    ...(scope ? { group: scope } : {}),
    name: scope ? name.slice(name.indexOf('/') + 1) : name,
    version,
    'bom-ref': `pkg:npm/${name}@${version}`
  };
}

const components = Object.entries(lock.packages || {})
  .filter(([location, entry]) => location && entry && entry.version)
  .map(([location, entry]) => component(location, entry))
  .sort((a, b) => `${a.group || ''}/${a.name}@${a.version}`.localeCompare(`${b.group || ''}/${b.name}@${b.version}`));

const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: 'JCode Mobile', name: 'generate-sbom.mjs', version: packageJson.version }],
    component: { type: 'application', name: packageJson.name, version: packageJson.version }
  },
  components
};

process.stdout.write(`${JSON.stringify(bom, null, 2)}\n`);
