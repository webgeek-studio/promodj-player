import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const errors = [];

function requireValue(condition, message) {
  if (!condition) errors.push(message);
}

requireValue(manifest.manifest_version === 3, 'manifest_version must be 3');
requireValue(typeof manifest.name === 'string' && manifest.name.length > 0, 'name is required');
requireValue(/^\d+\.\d+\.\d+$/.test(manifest.version || ''), 'version must be x.y.z');
requireValue(Array.isArray(manifest.permissions), 'permissions must be an array');

for (const permission of ['sidePanel', 'offscreen', 'storage', 'downloads']) {
  requireValue(
    Array.isArray(manifest.permissions) && manifest.permissions.includes(permission),
    `missing permission: ${permission}`
  );
}

const hosts = manifest.host_permissions || [];
requireValue(
  hosts.length > 0 &&
    hosts.every(
      (host) => host.startsWith('https://promodj.com/') || host.startsWith('https://*.promodj.com/')
    ),
  'host_permissions must be limited to promodj.com'
);

const referencedFiles = [
  manifest.background && manifest.background.service_worker,
  manifest.side_panel && manifest.side_panel.default_path,
  ...Object.values(manifest.icons || {}),
  ...Object.values((manifest.action && manifest.action.default_icon) || {})
].filter(Boolean);

for (const relativePath of new Set(referencedFiles)) {
  requireValue(
    fs.existsSync(path.join(root, relativePath)),
    `missing referenced file: ${relativePath}`
  );
}

if (errors.length) {
  console.error('Validation failed:');
  for (const error of errors) console.error(` - ${error}`);
  process.exit(1);
}

console.log(`PromoDJ Player ${manifest.version}: manifest and referenced paths OK`);
