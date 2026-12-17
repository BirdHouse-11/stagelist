#!/usr/bin/env node
/**
 * Lokální generátor seed.local.sql pro výchozí kapelu (TT-band).
 * Používá stejný PBKDF2-SHA256 formát se solí jako worker.js.
 *
 * Použití:
 *   node scripts/generate-seed.mjs
 *   node scripts/generate-seed.mjs --kapelnik-pin 1234 --frontman-pin 5678 --band-name "TakyTaky"
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PBKDF2_ITERATIONS, DEFAULT_BAND_ID, DEFAULT_PLAYLIST_ID } from '../public/contract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (key.startsWith('--') && i + 1 < argv.length) {
      args[key.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return args;
}

function randomFourDigitPin(excludePin) {
  let pin;
  do {
    const arr = crypto.getRandomValues(new Uint32Array(1));
    pin = String(1000 + (arr[0] % 9000));
  } while (pin === excludePin);
  return pin;
}

function generateReadToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return 'rt-' + hex;
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function hashPin(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(pin)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
}

function sqlEscape(val) {
  return "'" + String(val).replace(/'/g, "''") + "'";
}

async function main() {
  const args = parseArgs(process.argv);
  const bandId = String(args['band-id'] || DEFAULT_BAND_ID).trim();
  const bandName = String(args['band-name'] || 'TakyTaky').trim();
  const kapPin = String(args['kapelnik-pin'] || randomFourDigitPin('')).trim();
  const frontPin = String(args['frontman-pin'] || randomFourDigitPin(kapPin)).trim();
  const readToken = String(args['read-token'] || generateReadToken()).trim();
  const outPath = path.resolve(rootDir, args.out || 'seed.local.sql');

  if (kapPin.length < 4 || frontPin.length < 4) {
    console.error('Chyba: PINy musí mít alespoň 4 znaky.');
    process.exit(1);
  }
  if (kapPin === frontPin) {
    console.error('Chyba: PIN Kapelníka a PIN Frontmana nesmí být shodné.');
    process.exit(1);
  }

  const kapHash = await hashPin(kapPin);
  const frontHash = await hashPin(frontPin);
  const nowIso = new Date().toISOString();

  const sql = [
    '-- Lokálně vygenerovaná inicializační data pro StageList Pro (NEKOMITOVAT DO GITU)',
    `INSERT OR REPLACE INTO bands (id, name, read_token, pin_kapelnik_hash, pin_frontman_hash, active, created_at, updated_at)`,
    `VALUES (${sqlEscape(bandId)}, ${sqlEscape(bandName)}, ${sqlEscape(readToken)}, ${sqlEscape(kapHash)}, ${sqlEscape(frontHash)}, 1, ${sqlEscape(nowIso)}, ${sqlEscape(nowIso)});`,
    '',
    `INSERT OR IGNORE INTO playlists (id, band_id, name, active, updated_at)`,
    `VALUES (${sqlEscape(DEFAULT_PLAYLIST_ID)}, ${sqlEscape(bandId)}, 'Hlavní repertoár', 1, ${sqlEscape(nowIso)});`,
    '',
    `INSERT OR IGNORE INTO live_state (band_id, revision, last_action_id, updated_by_role, updated_at, state_json)`,
    `VALUES (${sqlEscape(bandId)}, 0, '', 'kapelnik', ${sqlEscape(nowIso)}, '{}');`,
    ''
  ].join('\n');

  fs.writeFileSync(outPath, sql, 'utf8');

  console.log('Soubor vygenerován:', outPath);
  console.log('Band_ID:       ', bandId);
  console.log('Název kapely:  ', bandName);
  console.log('Read_Token:    ', readToken);
  console.log('PIN Kapelník:  ', kapPin);
  console.log('PIN Frontman:  ', frontPin);
  console.log('Ulož si tyto údaje bezpečně – v databázi D1 jsou uloženy pouze zahashované PINy.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
