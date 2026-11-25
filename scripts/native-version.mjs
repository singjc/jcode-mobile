import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const baseVersion = String(packageJson.version).split('-')[0];
const parts = baseVersion.split('.').map((part) => Number(part));

if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
  throw new Error(`Expected package version in MAJOR.MINOR.PATCH form, got ${packageJson.version}`);
}

const versionCode = parts[0] * 1_000_000 + parts[1] * 1_000 + parts[2];
const androidFile = path.join(root, 'android', 'app', 'build.gradle');
const iosFile = path.join(root, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');

let android = await readFile(androidFile, 'utf8');
const androidCode = android.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
const androidVersion = androidCode.replace(/versionName\s+"[^"]+"/, `versionName "${baseVersion}"`);
if (!/versionCode\s+\d+/.test(android) || !/versionName\s+"[^"]+"/.test(android)) throw new Error('Android version settings were not found');
await writeFile(androidFile, androidVersion);

let ios = await readFile(iosFile, 'utf8');
const iosBuild = ios.replaceAll(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${versionCode};`);
const iosVersion = iosBuild.replaceAll(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${baseVersion};`);
if (!/CURRENT_PROJECT_VERSION = \d+;/.test(ios) || !/MARKETING_VERSION = [^;]+;/.test(ios)) throw new Error('iOS version settings were not found');
await writeFile(iosFile, iosVersion);

console.log(`Native app version synchronized to ${baseVersion} (${versionCode})`);
