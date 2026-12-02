import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export function loadConfig() {
  const envPath = join(ROOT, '.env');
  if (existsSync(envPath)) process.loadEnvFile(envPath);

  const missing = ['SIGNALWIRE_SPACE', 'SIGNALWIRE_PROJECT_ID', 'SIGNALWIRE_API_TOKEN']
    .filter((key) => !process.env[key]?.trim());
  if (missing.length) {
    const hint = existsSync(envPath)
      ? `Add ${missing.join(', ')} to ${envPath}.`
      : `Copy .env.example to .env and fill in your space credentials.`;
    throw new Error(`Missing configuration: ${missing.join(', ')}. ${hint}`);
  }

  return {
    space: normalizeSpace(process.env.SIGNALWIRE_SPACE),
    projectId: process.env.SIGNALWIRE_PROJECT_ID.trim(),
    token: process.env.SIGNALWIRE_API_TOKEN.trim(),
    port: Number(process.env.PORT) || 3000,
    host: process.env.HOST || '127.0.0.1',
    concurrency: Math.min(16, Math.max(1, Number(process.env.SYNC_CONCURRENCY) || 4)),
  };
}

// Accepts "example", "example.signalwire.com" or "https://example.signalwire.com/".
function normalizeSpace(value) {
  const host = value.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  return host.includes('.') ? host : `${host}.signalwire.com`;
}
