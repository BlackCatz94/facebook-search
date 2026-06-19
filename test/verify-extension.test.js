import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const required = [
  'manifest.json',
  'background/service-worker.js',
  'content/search-inject.js',
  'content/facebook-resolver.js',
  'sidepanel/sidepanel.html',
  'sidepanel/sidepanel.js',
  'sidepanel/sidepanel.css',
  'lib/messaging.js',
  'lib/profile-resolver.js',
  'lib/photo-parser.js',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png',
];

let failed = false;

for (const file of required) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) {
    console.error(`missing: ${file}`);
    failed = true;
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) failed = true;
if (!manifest.permissions?.includes('sidePanel')) failed = true;
if (!manifest.host_permissions?.some((p) => p.includes('facebook.com'))) failed = true;

if (failed) {
  process.exit(1);
}

console.log('extension structure verification passed');
