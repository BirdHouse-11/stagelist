/**
 * StageList Pro – Cloudflare Worker API + Static Assets Handler
 */
import {
  ROLES,
  normalizeRole,
  API_ENDPOINTS,
  HTTP_HEADERS,
  SYNC_OPS,
  SESSION_STATUS,
  ERROR_CODES,
  HISTORY_FIELDS,
  PBKDF2_ITERATIONS,
  DEFAULT_BAND_ID,
  DEFAULT_PLAYLIST_ID
} from './public/contract.js';

const LOCKOUT_TIERS_SEC = [15, 60, 300, 900]; // 15 s -> 60 s -> 5 min -> 15 min
const ACTION_TTL_MS = 24 * 60 * 60 * 1000;
const D1_BATCH_CHUNK = 80;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (!url.pathname.startsWith('/api/')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return jsonResponse({ ok: false, errorCode: ERROR_CODES.BAD_REQUEST, error: 'Nenalezeno.' }, 404, request);
    }

    try {
      if (url.pathname === API_ENDPOINTS.STATE && request.method === 'GET') {
        return await handleGetState(request, env, url);
      }
      if (url.pathname === API_ENDPOINTS.LOGIN && request.method === 'POST') {
        return await handleAuthLogin(request, env);
      }
      if (url.pathname === API_ENDPOINTS.SYNC && request.method === 'POST') {
        return await handlePostSync(request, env);
      }
      if (url.pathname === API_ENDPOINTS.BACKUP && request.method === 'GET') {
        return await handleGetBackup(request, env, url);
      }

      return jsonResponse(
        { ok: false, code: 404, errorCode: ERROR_CODES.BAD_REQUEST, error: 'Neznámý API endpoint.' },
        404,
        request
      );
    } catch (err) {
      return jsonResponse(
        {
          ok: false,
          code: 500,
          errorCode: ERROR_CODES.SERVER_ERROR,
          error: 'Chyba serveru: ' + (err && err.message ? err.message : 'Neznámá chyba')
        },
        500,
        request
      );
    }
  }
};

function corsHeaders(request) {
  const origin = request ? request.headers.get('Origin') : null;
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': `Content-Type, ${HTTP_HEADERS.AUTHORIZATION}, ${HTTP_HEADERS.READ_TOKEN}`,
    'Access-Control-Max-Age': '86400'
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  } else {
    headers['Access-Control-Allow-Origin'] = '*';
  }
  return headers;
}

function jsonResponse(payload, status = 200, request = null, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(request),
      ...extraHeaders
    }
  });
}

// =============================================================================
// KRYPTOGRAFIE (PBKDF2-SHA256 + HS256 JWT přes Web Crypto API)
// =============================================================================

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  const padLen = (4 - (str.length % 4)) % 4;
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return base64ToBytes(b64);
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function hashPin(pin, iterations = PBKDF2_ITERATIONS) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(pin)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$${iterations}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
}

export async function verifyPin(pin, storedHash) {
  if (!pin || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 1000) return false;

  const salt = base64ToBytes(parts[2]);
  const expected = base64ToBytes(parts[3]);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(pin)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    expected.length * 8
  );
  return constantTimeEqual(new Uint8Array(bits), expected);
}

function getJwtSecret(env) {
  const secret = env && env.JWT_SECRET ? String(env.JWT_SECRET).trim() : '';
  if (!secret) {
    throw new Error('Chybí secret JWT_SECRET v konfiguraci Workeru.');
  }
  return secret;
}

async function getHmacKey(secret, usage) {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  );
}

async function signJwt(payload, env) {
  const secret = getJwtSecret(env);
  const ttlSec = Math.max(300, Number(env.JWT_TTL_SECONDS || 86400));
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSec
  };

  const headerPart = bytesToBase64Url(textEncoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payloadPart = bytesToBase64Url(textEncoder.encode(JSON.stringify(fullPayload)));
  const signingInput = `${headerPart}.${payloadPart}`;
  const key = await getHmacKey(secret, 'sign');
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(signingInput));
  const token = `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;

  return { token, expiresAt: fullPayload.exp * 1000 };
}

async function verifyJwt(token, env) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const secret = getJwtSecret(env);
  const key = await getHmacKey(secret, 'verify');
  const signingInput = `${parts[0]}.${parts[1]}`;
  let sigBytes;
  try {
    sigBytes = base64UrlToBytes(parts[2]);
  } catch {
    return null;
  }

  const validSig = await crypto.subtle.verify('HMAC', key, sigBytes, textEncoder.encode(signingInput));
  if (!validSig) return null;

  try {
    const claims = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[1])));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!claims || typeof claims.exp !== 'number' || claims.exp <= nowSec) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

function extractBearerToken(request) {
  const raw = request.headers.get(HTTP_HEADERS.AUTHORIZATION) || '';
  if (!raw.toLowerCase().startsWith('bearer ')) return '';
  return raw.slice(7).trim();
}

function extractReadToken(request) {
  return String(request.headers.get(HTTP_HEADERS.READ_TOKEN) || '').trim();
}

function generateReadToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return 'rt-' + hex;
}

function formatTimeHHMMSS(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  return (
    String(d.getUTCHours()).padStart(2, '0') +
    ':' +
    String(d.getUTCMinutes()).padStart(2, '0') +
    ':' +
    String(d.getUTCSeconds()).padStart(2, '0')
  );
}

async function runBatched(db, statements) {
  if (!statements.length) return [];
  const results = [];
  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK) {
    const chunk = statements.slice(i, i + D1_BATCH_CHUNK);
    const res = await db.batch(chunk);
    results.push(...res);
  }
  return results;
}

// =============================================================================
// AUTENTIZACE & RATE LIMITING (POST /api/auth/login)
// =============================================================================

async function handleAuthLogin(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      { ok: false, code: 400, errorCode: ERROR_CODES.BAD_REQUEST, error: 'Neplatné JSON tělo.' },
      400,
      request
    );
  }

  const bandId = String(body.bandId || DEFAULT_BAND_ID).trim();
  const role = normalizeRole(body.role);
  const pin = String(body.pin || '').trim();
  const readToken = extractReadToken(request);

  if (role !== ROLES.FRONTMAN && role !== ROLES.KAPELNIK) {
    return jsonResponse(
      { ok: false, code: 400, errorCode: ERROR_CODES.INVALID_ROLE, error: 'Neplatná role pro přihlášení PINem.' },
      400,
      request
    );
  }

  const band = await env.DB.prepare('SELECT * FROM bands WHERE id = ? AND active = 1').bind(bandId).first();
  if (!band) {
    return jsonResponse(
      { ok: false, code: 404, errorCode: ERROR_CODES.BAND_NOT_FOUND, error: 'Kapela nebyla nalezena nebo není aktivní.' },
      404,
      request
    );
  }

  // Frontman vyžaduje platný Read_Token kapely; Kapelník může bootstrapovat i z čistého zařízení
  if (role === ROLES.FRONTMAN && (!readToken || readToken !== band.read_token)) {
    return jsonResponse(
      { ok: false, code: 403, errorCode: ERROR_CODES.INVALID_READ_TOKEN, error: 'Neplatný přístupový klíč kapely (Read_Token).' },
      403,
      request
    );
  }

  const ip = String(request.headers.get('CF-Connecting-IP') || 'unknown').trim();
  const nowMs = Date.now();
  const maxAttempts = Math.max(1, Number(env.MAX_PIN_ATTEMPTS || 5));

  // Periodický úklid starších záznamů (> 24 h)
  await env.DB.prepare('DELETE FROM auth_attempts WHERE updated_at < ?')
    .bind(nowMs - ACTION_TTL_MS)
    .run();

  const attemptRow = await env.DB.prepare(
    'SELECT fails, lock_level, locked_until FROM auth_attempts WHERE ip = ? AND band_id = ? AND role = ?'
  )
    .bind(ip, band.id, role)
    .first();

  if (attemptRow && Number(attemptRow.locked_until) > nowMs) {
    const retryAfterSec = Math.max(1, Math.ceil((Number(attemptRow.locked_until) - nowMs) / 1000));
    return jsonResponse(
      {
        ok: false,
        code: 429,
        errorCode: ERROR_CODES.PIN_LOCKED,
        locked: true,
        retryAfterSec,
        error: `Příliš mnoho chybných pokusů. Zkus to znovu za ${retryAfterSec} s.`
      },
      429,
      request,
      { 'Retry-After': String(retryAfterSec) }
    );
  }

  const targetHash = role === ROLES.KAPELNIK ? band.pin_kapelnik_hash : band.pin_frontman_hash;
  const pinValid = await verifyPin(pin, targetHash);

  if (!pinValid) {
    const prevFails = attemptRow ? Number(attemptRow.fails) : 0;
    const prevLockLevel = attemptRow ? Number(attemptRow.lock_level) : 0;
    const nextFails = prevFails + 1;

    if (nextFails >= maxAttempts) {
      const nextLockLevel = prevLockLevel + 1;
      const tierIdx = Math.min(nextLockLevel - 1, LOCKOUT_TIERS_SEC.length - 1);
      const lockSec = LOCKOUT_TIERS_SEC[tierIdx];
      const lockedUntil = nowMs + lockSec * 1000;

      await env.DB.prepare(
        `INSERT INTO auth_attempts (ip, band_id, role, fails, lock_level, locked_until, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ip, band_id, role) DO UPDATE SET
           fails = excluded.fails,
           lock_level = excluded.lock_level,
           locked_until = excluded.locked_until,
           updated_at = excluded.updated_at`
      )
        .bind(ip, band.id, role, nextFails, nextLockLevel, lockedUntil, nowMs)
        .run();

      return jsonResponse(
        {
          ok: false,
          code: 429,
          errorCode: ERROR_CODES.PIN_LOCKED,
          locked: true,
          retryAfterSec: lockSec,
          error: `PIN zadán chybně. Zadávání uzamčeno na ${lockSec} s.`
        },
        429,
        request,
        { 'Retry-After': String(lockSec) }
      );
    }

    await env.DB.prepare(
      `INSERT INTO auth_attempts (ip, band_id, role, fails, lock_level, locked_until, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(ip, band_id, role) DO UPDATE SET
         fails = excluded.fails,
         updated_at = excluded.updated_at`
    )
      .bind(ip, band.id, role, nextFails, nowMs)
      .run();

    const attemptsLeft = maxAttempts - nextFails;
    return jsonResponse(
      {
        ok: false,
        code: 403,
        errorCode: ERROR_CODES.INVALID_ROLE_PIN,
        attemptsLeft,
        error: 'Neplatný PIN.'
      },
      403,
      request
    );
  }

  // Úspěšné přihlášení -> reset čítače pro tuto IP + kapelu + roli
  if (attemptRow) {
    await env.DB.prepare('DELETE FROM auth_attempts WHERE ip = ? AND band_id = ? AND role = ?')
      .bind(ip, band.id, role)
      .run();
  }

  const { token, expiresAt } = await signJwt({ sub: role, bandId: band.id }, env);
  const response = {
    ok: true,
    token,
    expiresAt,
    role,
    bandId: band.id,
    bandName: band.name
  };

  if (role === ROLES.KAPELNIK) {
    response.readToken = band.read_token;
    response.bands = await getPublicBandsList(env.DB);
  }

  return jsonResponse(response, 200, request);
}

// =============================================================================
// ČTENÍ STAVU (GET /api/state)
// =============================================================================

async function handleGetState(request, env, url) {
  const action = String(url.searchParams.get('action') || '').trim();
  if (action === 'ping') {
    await env.DB.prepare('SELECT 1').first();
    return jsonResponse({ ok: true, app: 'StageList API', timestamp: Date.now() }, 200, request);
  }

  const requestedBandId = String(url.searchParams.get('bandId') || '').trim();
  const fullLoad = url.searchParams.get('full') === '1';
  const clientRevision = Number(url.searchParams.get('v') || 0);
  const readToken = extractReadToken(request);
  const bearer = extractBearerToken(request);

  let jwtClaims = null;
  if (bearer) {
    jwtClaims = await verifyJwt(bearer, env);
  }

  let band = null;
  if (requestedBandId) {
    band = await env.DB.prepare('SELECT * FROM bands WHERE id = ? AND active = 1').bind(requestedBandId).first();
  } else if (readToken) {
    band = await env.DB.prepare('SELECT * FROM bands WHERE read_token = ? AND active = 1').bind(readToken).first();
  } else {
    band = await env.DB.prepare('SELECT * FROM bands WHERE id = ? AND active = 1').bind(DEFAULT_BAND_ID).first();
  }

  if (!band) {
    return jsonResponse(
      { ok: false, code: 404, errorCode: ERROR_CODES.BAND_NOT_FOUND, error: 'Kapela nebyla nalezena nebo není aktivní.' },
      404,
      request
    );
  }

  const hasValidJwtForBand =
    jwtClaims && (jwtClaims.sub === ROLES.KAPELNIK || jwtClaims.bandId === band.id);
  const hasValidReadToken = Boolean(readToken && readToken === band.read_token);

  if (!hasValidJwtForBand && !hasValidReadToken) {
    return jsonResponse(
      {
        ok: false,
        code: 403,
        errorCode: ERROR_CODES.INVALID_READ_TOKEN,
        error: 'Neplatný přístupový klíč kapely (Read_Token).'
      },
      403,
      request
    );
  }

  const liveRow = await env.DB.prepare(
    'SELECT revision, last_action_id, updated_by_role, state_json FROM live_state WHERE band_id = ?'
  )
    .bind(band.id)
    .first();

  const serverRevision = liveRow ? Number(liveRow.revision || 0) : 0;
  const lastActionId = liveRow ? String(liveRow.last_action_id || '') : '';

  if (!fullLoad && clientRevision > 0 && serverRevision <= clientRevision) {
    return jsonResponse(
      {
        ok: true,
        changed: false,
        bandId: band.id,
        bandName: band.name,
        revision: serverRevision,
        lastActionId
      },
      200,
      request
    );
  }

  let parsedLiveState = null;
  if (liveRow && liveRow.state_json) {
    try {
      parsedLiveState = JSON.parse(liveRow.state_json);
    } catch {
      parsedLiveState = null;
    }
  }

  const payload = {
    ok: true,
    changed: true,
    bandId: band.id,
    bandName: band.name,
    revision: serverRevision,
    lastActionId,
    updatedByRole: liveRow ? String(liveRow.updated_by_role || '') : '',
    liveState: parsedLiveState
  };

  if (fullLoad) {
    const [bandsRes, playlistsRes, songsRes, historyRes] = await env.DB.batch([
      env.DB.prepare('SELECT id, name, active FROM bands WHERE active = 1 ORDER BY created_at ASC, name ASC'),
      env.DB.prepare('SELECT id, band_id, name, active FROM playlists WHERE band_id = ? AND active = 1 ORDER BY name ASC').bind(band.id),
      env.DB.prepare(
        `SELECT id, band_id, playlist_id, number, title, artist, song_key, bpm, duration_sec, note, genre, active
         FROM songs WHERE band_id = ? AND active = 1 ORDER BY CAST(number AS INTEGER) ASC, number ASC, title ASC`
      ).bind(band.id),
      env.DB.prepare(
        `SELECT h.*, s.name AS session_name, s.location AS session_location, s.event_date AS session_date, s.status AS session_status
         FROM history_items h
         JOIN sessions s ON s.id = h.session_id AND s.band_id = h.band_id
         WHERE h.band_id = ?
         ORDER BY s.event_date DESC, h.session_id ASC, h.set_number ASC, h.position ASC`
      ).bind(band.id)
    ]);

    payload.bands = (bandsRes.results || []).map((b) => ({
      id: String(b.id),
      name: String(b.name),
      active: Boolean(b.active)
    }));

    payload.playlists = (playlistsRes.results || []).map((p) => ({
      id: String(p.id),
      bandId: String(p.band_id),
      name: String(p.name),
      active: Boolean(p.active)
    }));

    payload.songs = (songsRes.results || []).map((s) => ({
      id: String(s.id),
      bandId: String(s.band_id),
      playlistId: String(s.playlist_id),
      number: String(s.number || ''),
      title: String(s.title || ''),
      artist: String(s.artist || ''),
      key: String(s.song_key || ''),
      bpm: s.bpm !== null && s.bpm !== undefined ? Number(s.bpm) : null,
      durationSec: Number(s.duration_sec || 210),
      note: String(s.note || ''),
      genre: String(s.genre || ''),
      active: true
    }));

    payload.history = (historyRes.results || []).map((h) => ({
      [HISTORY_FIELDS.BAND_ID]: String(h.band_id),
      [HISTORY_FIELDS.SESSION_ID]: String(h.session_id),
      [HISTORY_FIELDS.DATUM]: String(h.session_date || ''),
      [HISTORY_FIELDS.NAZEV_AKCE]: String(h.session_name || ''),
      [HISTORY_FIELDS.LOKACE]: String(h.session_location || ''),
      [HISTORY_FIELDS.STAV_SESSION]: h.session_status === SESSION_STATUS.CLOSED ? 'UKONČENO' : 'LIVE',
      [HISTORY_FIELDS.PLAYLIST_ID]: String(h.playlist_id || ''),
      [HISTORY_FIELDS.SET_ID]: String(h.set_id || ''),
      [HISTORY_FIELDS.SET_CISLO]: Number(h.set_number || 1),
      [HISTORY_FIELDS.PORADI]: Number(h.position || 1),
      [HISTORY_FIELDS.SONG_ID]: String(h.song_id || ''),
      [HISTORY_FIELDS.CISLO_ZPEVNIK]: String(h.song_number || ''),
      [HISTORY_FIELDS.NAZEV]: String(h.title || ''),
      [HISTORY_FIELDS.INTERPRET]: String(h.artist || ''),
      [HISTORY_FIELDS.CUSTOM]: Boolean(h.is_custom),
      [HISTORY_FIELDS.STAV_PISEN]: String(h.item_status || 'played'),
      [HISTORY_FIELDS.POZASTAVENO]: Boolean(h.was_paused),
      [HISTORY_FIELDS.ODHAD_DELKA_SEK]: Number(h.estimated_sec || 210),
      [HISTORY_FIELDS.SKUTECNA_DELKA_SEK]:
        h.actual_duration_sec !== null && h.actual_duration_sec !== undefined ? Number(h.actual_duration_sec) : null,
      [HISTORY_FIELDS.CAS_ZACATKU_MS]:
        h.start_time_ms !== null && h.start_time_ms !== undefined ? Number(h.start_time_ms) : null,
      [HISTORY_FIELDS.CAS_KONCE_MS]:
        h.end_time_ms !== null && h.end_time_ms !== undefined ? Number(h.end_time_ms) : null,
      [HISTORY_FIELDS.CAS_ZACATKU]: String(h.start_time_hhmmss || ''),
      [HISTORY_FIELDS.CAS_KONCE]: String(h.end_time_hhmmss || ''),
      [HISTORY_FIELDS.DELKA_SETU_SEK]: Number(h.set_duration_sec || 0),
      [HISTORY_FIELDS.DELKA_PAUZY_PRED_SEK]: Number(h.break_before_sec || 0),
      [HISTORY_FIELDS.POZNAMKA]: String(h.note || '')
    }));
  }

  return jsonResponse(payload, 200, request);
}

// =============================================================================
// SYNCHRONIZACE OPERACÍ (POST /api/sync)
// =============================================================================

async function handlePostSync(request, env) {
  const bearer = extractBearerToken(request);
  const claims = await verifyJwt(bearer, env);
  if (!claims) {
    return jsonResponse(
      { ok: false, code: 401, errorCode: ERROR_CODES.UNAUTHORIZED, error: 'Vypršel nebo chybí přístupový token.' },
      401,
      request
    );
  }

  const role = normalizeRole(claims.sub);
  if (role !== ROLES.FRONTMAN && role !== ROLES.KAPELNIK) {
    return jsonResponse(
      { ok: false, code: 403, errorCode: ERROR_CODES.FORBIDDEN, error: 'Nedostatečná oprávnění.' },
      403,
      request
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      { ok: false, code: 400, errorCode: ERROR_CODES.BAD_REQUEST, error: 'Neplatné JSON tělo.' },
      400,
      request
    );
  }

  const targetBandId = String(body.bandId || claims.bandId || DEFAULT_BAND_ID).trim();
  if (role !== ROLES.KAPELNIK && claims.bandId !== targetBandId) {
    return jsonResponse(
      { ok: false, code: 403, errorCode: ERROR_CODES.FORBIDDEN, error: 'Token není platný pro zvolenou kapelu.' },
      403,
      request
    );
  }

  let activeBand = await env.DB.prepare('SELECT * FROM bands WHERE id = ? AND active = 1').bind(targetBandId).first();
  if (!activeBand) {
    return jsonResponse(
      { ok: false, code: 404, errorCode: ERROR_CODES.BAND_NOT_FOUND, error: 'Kapela nebyla nalezena nebo není aktivní.' },
      404,
      request
    );
  }

  const operations = Array.isArray(body.operations) ? body.operations : [];
  const results = [];

  for (let i = 0; i < operations.length; i++) {
    const op = operations[i];
    if (!op || !op.type) continue;

    switch (op.type) {
      case SYNC_OPS.LIVE_STATE: {
        const res = await processLiveStateOp(env.DB, activeBand.id, role, op);
        results.push(res);
        break;
      }

      case SYNC_OPS.APPEND_HISTORY_SET: {
        const count = await processAppendHistorySetOp(env.DB, activeBand.id, op.rows || []);
        results.push({ id: op.id || '', ok: true, count });
        break;
      }

      case SYNC_OPS.UPDATE_SESSION_HISTORY_META: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může upravovat údaje sessions.' });
          break;
        }
        const updated = await processUpdateSessionMetaOp(env.DB, activeBand.id, String(op.sessionId || ''), op.meta || {});
        results.push({ id: op.id || '', ok: true, updated });
        break;
      }

      case SYNC_OPS.UPSERT_SONG: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může upravovat repertoár.' });
          break;
        }
        const plId = String(op.playlistId || DEFAULT_PLAYLIST_ID);
        const plName = String(op.playlistName || (plId === DEFAULT_PLAYLIST_ID ? 'Hlavní repertoár' : 'Playlist'));
        await processBulkUpsertSongsOp(env.DB, activeBand.id, plId, plName, [op.song || {}]);
        results.push({ id: op.id || '', ok: true });
        break;
      }

      case SYNC_OPS.BULK_UPSERT_SONGS: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může hromadně upravovat repertoár.' });
          break;
        }
        const plId = String(op.playlistId || DEFAULT_PLAYLIST_ID);
        const plName = String(op.playlistName || (plId === DEFAULT_PLAYLIST_ID ? 'Hlavní repertoár' : 'Playlist'));
        const songs = Array.isArray(op.songs) ? op.songs : [];
        const count = await processBulkUpsertSongsOp(env.DB, activeBand.id, plId, plName, songs);
        results.push({ id: op.id || '', ok: true, count });
        break;
      }

      case SYNC_OPS.REPLACE_PLAYLIST_SONGS: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může nahrazovat playlist.' });
          break;
        }
        const plId = String(op.playlistId || DEFAULT_PLAYLIST_ID);
        const plName = String(op.playlistName || (plId === DEFAULT_PLAYLIST_ID ? 'Hlavní repertoár' : 'Playlist'));
        const songs = Array.isArray(op.songs) ? op.songs : [];
        const count = await processReplacePlaylistSongsOp(env.DB, activeBand.id, plId, plName, songs);
        results.push({ id: op.id || '', ok: true, count });
        break;
      }

      case SYNC_OPS.SOFT_DELETE_SONG: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může mazat skladby.' });
          break;
        }
        const count = await processBulkSoftDeleteSongsOp(env.DB, activeBand.id, String(op.playlistId || ''), [String(op.songId || '')]);
        results.push({ id: op.id || '', ok: true, count });
        break;
      }

      case SYNC_OPS.BULK_SOFT_DELETE_SONGS: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může hromadně mazat skladby.' });
          break;
        }
        const ids = Array.isArray(op.songIds) ? op.songIds.map(String) : [];
        const count = await processBulkSoftDeleteSongsOp(env.DB, activeBand.id, String(op.playlistId || ''), ids);
        results.push({ id: op.id || '', ok: true, count });
        break;
      }

      case SYNC_OPS.CREATE_PLAYLIST: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může zakládat playlisty.' });
          break;
        }
        const plId = String(op.playlistId || ('pl-' + Date.now().toString(36)));
        const plName = String(op.playlistName || 'Nový playlist').trim() || 'Nový playlist';
        const nowIso = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO playlists (id, band_id, name, active, updated_at)
           VALUES (?, ?, ?, 1, ?)
           ON CONFLICT(band_id, id) DO UPDATE SET name = excluded.name, active = 1, updated_at = excluded.updated_at`
        )
          .bind(plId, activeBand.id, plName, nowIso)
          .run();
        results.push({ id: op.id || '', ok: true, playlistId: plId });
        break;
      }

      case SYNC_OPS.RENAME_PLAYLIST: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může přejmenovat playlist.' });
          break;
        }
        const cleanName = String(op.playlistName || '').trim();
        if (!cleanName) {
          results.push({ id: op.id || '', ok: false, error: 'Název playlistu nesmí být prázdný.' });
          break;
        }
        const res = await env.DB.prepare(
          'UPDATE playlists SET name = ?, updated_at = ? WHERE band_id = ? AND id = ? AND active = 1'
        )
          .bind(cleanName, new Date().toISOString(), activeBand.id, String(op.playlistId || ''))
          .run();
        results.push({ id: op.id || '', ok: Boolean(res.meta && res.meta.changes > 0) });
        break;
      }

      case SYNC_OPS.DELETE_PLAYLIST: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může mazat playlisty.' });
          break;
        }
        const countRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM playlists WHERE band_id = ? AND active = 1')
          .bind(activeBand.id)
          .first();
        if (!countRow || Number(countRow.cnt) <= 1) {
          results.push({ id: op.id || '', ok: false, error: 'Nelze odstranit poslední aktivní playlist.' });
          break;
        }
        const plId = String(op.playlistId || '');
        const nowIso = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE playlists SET active = 0, updated_at = ? WHERE band_id = ? AND id = ?').bind(nowIso, activeBand.id, plId),
          env.DB.prepare('UPDATE songs SET active = 0, updated_at = ? WHERE band_id = ? AND playlist_id = ? AND active = 1').bind(nowIso, activeBand.id, plId)
        ]);
        results.push({ id: op.id || '', ok: true });
        break;
      }

      case SYNC_OPS.CREATE_BAND: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může zakládat profily kapel.' });
          break;
        }
        const newBandId = String(op.newBandId || ('band-' + Date.now().toString(36))).trim();
        const newBandName = String(op.newBandName || 'Nová kapela').trim() || 'Nová kapela';
        const newRt = String(op.readToken || generateReadToken()).trim();
        const kapHash = op.pinKapelnik ? await hashPin(op.pinKapelnik) : activeBand.pin_kapelnik_hash;
        const frontHash = op.pinFrontman ? await hashPin(op.pinFrontman) : activeBand.pin_frontman_hash;
        const defPlId = String(op.defaultPlaylistId || DEFAULT_PLAYLIST_ID);
        const defPlName = String(op.defaultPlaylistName || 'Hlavní repertoár');
        const nowIso = new Date().toISOString();

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO bands (id, name, read_token, pin_kapelnik_hash, pin_frontman_hash, active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, active = 1, updated_at = excluded.updated_at`
          ).bind(newBandId, newBandName, newRt, kapHash, frontHash, nowIso, nowIso),
          env.DB.prepare(
            `INSERT OR IGNORE INTO playlists (id, band_id, name, active, updated_at) VALUES (?, ?, ?, 1, ?)`
          ).bind(defPlId, newBandId, defPlName, nowIso),
          env.DB.prepare(
            `INSERT OR IGNORE INTO live_state (band_id, revision, last_action_id, updated_by_role, updated_at, state_json)
             VALUES (?, 0, '', ?, ?, '{}')`
          ).bind(newBandId, role, nowIso)
        ]);
        results.push({ id: op.id || '', ok: true, bandId: newBandId, readToken: newRt });
        break;
      }

      case SYNC_OPS.RENAME_BAND: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může přejmenovat kapelu.' });
          break;
        }
        const tBandId = String(op.targetBandId || activeBand.id);
        const cleanName = String(op.newBandName || '').trim();
        if (!cleanName) {
          results.push({ id: op.id || '', ok: false, error: 'Název kapely nesmí být prázdný.' });
          break;
        }
        await env.DB.prepare('UPDATE bands SET name = ?, updated_at = ? WHERE id = ? AND active = 1')
          .bind(cleanName, new Date().toISOString(), tBandId)
          .run();
        results.push({ id: op.id || '', ok: true });
        break;
      }

      case SYNC_OPS.DELETE_BAND: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může mazat profily kapel.' });
          break;
        }
        const countRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM bands WHERE active = 1').first();
        if (!countRow || Number(countRow.cnt) <= 1) {
          results.push({ id: op.id || '', ok: false, error: 'Nelze odstranit poslední aktivní kapelu.' });
          break;
        }
        const tBandId = String(op.targetBandId || activeBand.id);
        await env.DB.prepare('UPDATE bands SET active = 0, updated_at = ? WHERE id = ?')
          .bind(new Date().toISOString(), tBandId)
          .run();
        results.push({ id: op.id || '', ok: true });
        break;
      }

      case SYNC_OPS.UPDATE_SECURITY: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může měnit PINy.' });
          break;
        }
        const secRes = await processUpdateSecurityOp(env.DB, activeBand, op.security || {});
        if (secRes.ok) {
          activeBand = (await env.DB.prepare('SELECT * FROM bands WHERE id = ?').bind(activeBand.id).first()) || activeBand;
        }
        results.push({ id: op.id || '', ...secRes });
        break;
      }

      case SYNC_OPS.ROTATE_READ_TOKEN: {
        if (role !== ROLES.KAPELNIK) {
          results.push({ id: op.id || '', ok: false, errorCode: ERROR_CODES.FORBIDDEN, error: 'Pouze Kapelník může rotovat Read_Token.' });
          break;
        }
        const newRt = generateReadToken();
        await env.DB.prepare('UPDATE bands SET read_token = ?, updated_at = ? WHERE id = ?')
          .bind(newRt, new Date().toISOString(), activeBand.id)
          .run();
        results.push({ id: op.id || '', ok: true, readToken: newRt });
        break;
      }

      default:
        results.push({ id: op.id || '', ok: false, error: 'Nepodporovaná operace: ' + op.type });
    }
  }

  const currentLive = await env.DB.prepare(
    'SELECT revision, last_action_id FROM live_state WHERE band_id = ?'
  )
    .bind(activeBand.id)
    .first();

  return jsonResponse(
    {
      ok: true,
      bandId: activeBand.id,
      revision: currentLive ? Number(currentLive.revision || 0) : 0,
      lastActionId: currentLive ? String(currentLive.last_action_id || '') : '',
      results
    },
    200,
    request
  );
}

async function processLiveStateOp(db, bandId, role, op) {
  const actionId = String(op.lastActionId || op.actionId || '').trim();
  const stateObj = op.state && typeof op.state === 'object' ? op.state : {};
  const stateJson = JSON.stringify(stateObj);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // 1. Idempotence podle live_actions (ochrana proti opakovanému odeslání stejné akce)
  if (actionId) {
    const existingAction = await db
      .prepare('SELECT resulting_revision FROM live_actions WHERE band_id = ? AND action_id = ?')
      .bind(bandId, actionId)
      .first();
    if (existingAction) {
      return {
        id: op.id || '',
        ok: true,
        applied: false,
        idempotent: true,
        revision: Number(existingAction.resulting_revision || 0)
      };
    }
  }

  const existingLive = await db
    .prepare('SELECT revision, last_action_id, state_json FROM live_state WHERE band_id = ?')
    .bind(bandId)
    .first();

  const hasBaseRev = op.baseRevision !== undefined && op.baseRevision !== null && op.baseRevision !== '';
  const baseRev = hasBaseRev ? Number(op.baseRevision) : (existingLive ? Number(existingLive.revision) : 0);

  let newRevision = 1;
  if (!existingLive) {
    if (hasBaseRev && baseRev !== 0) {
      return {
        id: op.id || '',
        ok: false,
        errorCode: ERROR_CODES.REVISION_CONFLICT,
        error: 'Konflikt revize živého stavu.',
        currentRevision: 0,
        lastActionId: '',
        currentState: null
      };
    }
    const ins = await db
      .prepare(
        `INSERT OR IGNORE INTO live_state (band_id, revision, last_action_id, updated_by_role, updated_at, state_json)
         VALUES (?, 1, ?, ?, ?, ?)`
      )
      .bind(bandId, actionId, role, nowIso, stateJson)
      .run();

    if (!ins.meta || ins.meta.changes === 0) {
      const fresh = await db
        .prepare('SELECT revision, last_action_id, state_json FROM live_state WHERE band_id = ?')
        .bind(bandId)
        .first();
      return buildRevisionConflictResult(op.id, fresh);
    }
    newRevision = 1;
  } else {
    const upd = await db
      .prepare(
        `UPDATE live_state
         SET revision = revision + 1,
             last_action_id = ?,
             updated_by_role = ?,
             updated_at = ?,
             state_json = ?
         WHERE band_id = ? AND revision = ?`
      )
      .bind(actionId, role, nowIso, stateJson, bandId, baseRev)
      .run();

    if (!upd.meta || upd.meta.changes === 0) {
      const fresh = await db
        .prepare('SELECT revision, last_action_id, state_json FROM live_state WHERE band_id = ?')
        .bind(bandId)
        .first();
      return buildRevisionConflictResult(op.id, fresh);
    }
    newRevision = baseRev + 1;
  }

  // Zápis do live_actions + úklid starých záznamů + synchronizace metadat sessions/session_sets
  const batchStmts = [];
  if (actionId) {
    batchStmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO live_actions (band_id, action_id, resulting_revision, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .bind(bandId, actionId, newRevision, nowMs)
    );
  }
  batchStmts.push(db.prepare('DELETE FROM live_actions WHERE created_at < ?').bind(nowMs - ACTION_TTL_MS));

  if (Array.isArray(stateObj.sessions)) {
    for (let i = 0; i < stateObj.sessions.length; i++) {
      const sess = stateObj.sessions[i];
      if (!sess || !sess.id) continue;
      batchStmts.push(
        db
          .prepare(
            `INSERT INTO sessions (id, band_id, name, location, event_date, status, playlist_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               location = excluded.location,
               event_date = excluded.event_date,
               status = excluded.status,
               playlist_id = excluded.playlist_id,
               updated_at = excluded.updated_at`
          )
          .bind(
            String(sess.id),
            bandId,
            String(sess.name || 'Akce'),
            String(sess.location || ''),
            String(sess.date || ''),
            String(sess.status || SESSION_STATUS.PLANNED),
            String(sess.playlistId || DEFAULT_PLAYLIST_ID),
            nowIso
          )
      );

      if (Array.isArray(sess.sets)) {
        for (let j = 0; j < sess.sets.length; j++) {
          const st = sess.sets[j];
          if (!st || !st.id) continue;
          batchStmts.push(
            db
              .prepare(
                `INSERT INTO session_sets (id, band_id, session_id, set_number, status, start_time, end_time, duration_sec, break_before_sec, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(band_id, session_id, set_number) DO UPDATE SET
                   id = excluded.id,
                   status = excluded.status,
                   start_time = excluded.start_time,
                   end_time = excluded.end_time,
                   duration_sec = excluded.duration_sec,
                   break_before_sec = excluded.break_before_sec,
                   updated_at = excluded.updated_at`
              )
              .bind(
                String(st.id),
                bandId,
                String(sess.id),
                Number(st.setNumber || j + 1),
                String(st.status || 'draft'),
                st.startTime ? Number(st.startTime) : null,
                st.endTime ? Number(st.endTime) : null,
                Number(st.durationSec || 0),
                Number(st.breakBeforeSec || 0),
                nowIso
              )
          );
        }
      }
    }
  }

  await runBatched(db, batchStmts);

  return {
    id: op.id || '',
    ok: true,
    applied: true,
    revision: newRevision,
    lastActionId: actionId
  };
}

function buildRevisionConflictResult(opId, freshRow) {
  let currentState = null;
  if (freshRow && freshRow.state_json) {
    try {
      currentState = JSON.parse(freshRow.state_json);
    } catch {
      currentState = null;
    }
  }
  return {
    id: opId || '',
    ok: false,
    errorCode: ERROR_CODES.REVISION_CONFLICT,
    error: 'Stav na pódiu mezitím změnil jiný člen kapely.',
    currentRevision: freshRow ? Number(freshRow.revision || 0) : 0,
    lastActionId: freshRow ? String(freshRow.last_action_id || '') : '',
    currentState
  };
}

async function processAppendHistorySetOp(db, bandId, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const nowIso = new Date().toISOString();
  const first = rows[0];
  const sessionId = String(first[HISTORY_FIELDS.SESSION_ID] || '');
  const setNumber = Number(first[HISTORY_FIELDS.SET_CISLO] || 1);
  const setId = String(first[HISTORY_FIELDS.SET_ID] || `${sessionId}-set-${setNumber}`);
  if (!sessionId) return 0;

  const stmts = [];

  // Ujistíme se, že existuje záznam v sessions a session_sets
  const rawStatus = String(first[HISTORY_FIELDS.STAV_SESSION] || 'UKONČENO').toUpperCase();
  const sessionStatus = rawStatus === 'UKONČENO' ? SESSION_STATUS.CLOSED : SESSION_STATUS.ACTIVE;
  stmts.push(
    db
      .prepare(
        `INSERT INTO sessions (id, band_id, name, location, event_date, status, playlist_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           location = excluded.location,
           event_date = excluded.event_date,
           status = excluded.status,
           updated_at = excluded.updated_at`
      )
      .bind(
        sessionId,
        bandId,
        String(first[HISTORY_FIELDS.NAZEV_AKCE] || 'Akce'),
        String(first[HISTORY_FIELDS.LOKACE] || ''),
        String(first[HISTORY_FIELDS.DATUM] || ''),
        sessionStatus,
        String(first[HISTORY_FIELDS.PLAYLIST_ID] || DEFAULT_PLAYLIST_ID),
        nowIso
      )
  );

  stmts.push(
    db
      .prepare(
        `INSERT INTO session_sets (id, band_id, session_id, set_number, status, start_time, end_time, duration_sec, break_before_sec, updated_at)
         VALUES (?, ?, ?, ?, 'completed', NULL, NULL, ?, ?, ?)
         ON CONFLICT(band_id, session_id, set_number) DO UPDATE SET
           id = excluded.id,
           status = 'completed',
           duration_sec = excluded.duration_sec,
           break_before_sec = excluded.break_before_sec,
           updated_at = excluded.updated_at`
      )
      .bind(
        setId,
        bandId,
        sessionId,
        setNumber,
        Number(first[HISTORY_FIELDS.DELKA_SETU_SEK] || 0),
        Number(first[HISTORY_FIELDS.DELKA_PAUZY_PRED_SEK] || 0),
        nowIso
      )
  );

  // Atomická náhrada všech řádků tohoto setu (eliminuje osiřelé položky na vyšších pozicích při znovuzapsání)
  stmts.push(
    db
      .prepare('DELETE FROM history_items WHERE band_id = ? AND session_id = ? AND set_number = ?')
      .bind(bandId, sessionId, setNumber)
  );

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const pos = Number(r[HISTORY_FIELDS.PORADI] || i + 1);
    const startMs =
      r[HISTORY_FIELDS.CAS_ZACATKU_MS] !== null && r[HISTORY_FIELDS.CAS_ZACATKU_MS] !== undefined
        ? Number(r[HISTORY_FIELDS.CAS_ZACATKU_MS])
        : null;
    const endMs =
      r[HISTORY_FIELDS.CAS_KONCE_MS] !== null && r[HISTORY_FIELDS.CAS_KONCE_MS] !== undefined
        ? Number(r[HISTORY_FIELDS.CAS_KONCE_MS])
        : null;
    const startStr = String(r[HISTORY_FIELDS.CAS_ZACATKU] || (startMs ? formatTimeHHMMSS(startMs) : ''));
    const endStr = String(r[HISTORY_FIELDS.CAS_KONCE] || (endMs ? formatTimeHHMMSS(endMs) : ''));
    const isCustom = r[HISTORY_FIELDS.CUSTOM] === true || String(r[HISTORY_FIELDS.CUSTOM]).toUpperCase() === 'ANO';
    const rawSongId = String(r[HISTORY_FIELDS.SONG_ID] || '');
    const songId = !isCustom && rawSongId && rawSongId !== 'CUSTOM' ? rawSongId : '';
    const actualSec =
      r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] !== null &&
      r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] !== undefined &&
      r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] !== ''
        ? Number(r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK])
        : null;

    stmts.push(
      db
        .prepare(
          `INSERT INTO history_items (
            id, band_id, session_id, playlist_id, set_id, set_number, position,
            song_id, song_number, title, artist, note, is_custom, item_status, was_paused,
            estimated_sec, actual_duration_sec, start_time_ms, end_time_ms,
            start_time_hhmmss, end_time_hhmmss, set_duration_sec, break_before_sec, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          `${sessionId}-s${setNumber}-p${pos}`,
          bandId,
          sessionId,
          String(r[HISTORY_FIELDS.PLAYLIST_ID] || ''),
          String(r[HISTORY_FIELDS.SET_ID] || setId),
          setNumber,
          pos,
          songId,
          String(r[HISTORY_FIELDS.CISLO_ZPEVNIK] || ''),
          String(r[HISTORY_FIELDS.NAZEV] || ''),
          String(r[HISTORY_FIELDS.INTERPRET] || ''),
          String(r[HISTORY_FIELDS.POZNAMKA] || ''),
          isCustom ? 1 : 0,
          String(r[HISTORY_FIELDS.STAV_PISEN] || 'played'),
          r[HISTORY_FIELDS.POZASTAVENO] === true || String(r[HISTORY_FIELDS.POZASTAVENO]).toUpperCase() === 'ANO' ? 1 : 0,
          Number(r[HISTORY_FIELDS.ODHAD_DELKA_SEK] || 210),
          actualSec,
          startMs,
          endMs,
          startStr,
          endStr,
          Number(r[HISTORY_FIELDS.DELKA_SETU_SEK] || 0),
          Number(r[HISTORY_FIELDS.DELKA_PAUZY_PRED_SEK] || 0),
          nowIso
        )
    );
  }

  await runBatched(db, stmts);
  return rows.length;
}

async function processUpdateSessionMetaOp(db, bandId, sessionId, meta) {
  if (!sessionId) return 0;
  const sets = [];
  const binds = [];

  if (meta.name !== undefined) {
    sets.push('name = ?');
    binds.push(String(meta.name));
  }
  if (meta.location !== undefined) {
    sets.push('location = ?');
    binds.push(String(meta.location));
  }
  if (meta.date !== undefined) {
    sets.push('event_date = ?');
    binds.push(String(meta.date));
  }
  if (meta.status !== undefined) {
    const raw = String(meta.status).toUpperCase();
    const mapped =
      raw === 'UKONČENO' || raw === 'CLOSED'
        ? SESSION_STATUS.CLOSED
        : raw === 'PLÁN' || raw === 'PLANNED'
          ? SESSION_STATUS.PLANNED
          : SESSION_STATUS.ACTIVE;
    sets.push('status = ?');
    binds.push(mapped);
  }

  if (!sets.length) return 0;
  sets.push('updated_at = ?');
  binds.push(new Date().toISOString(), sessionId, bandId);

  const res = await db
    .prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ? AND band_id = ?`)
    .bind(...binds)
    .run();

  return res.meta ? Number(res.meta.changes || 0) : 0;
}

function buildSongUpsertStmt(db, bandId, playlistId, song, nowIso) {
  const songId = String(song.id || `song-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);
  return db
    .prepare(
      `INSERT INTO songs (id, band_id, playlist_id, number, title, artist, song_key, bpm, duration_sec, note, genre, active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET
         playlist_id = excluded.playlist_id,
         number = excluded.number,
         title = excluded.title,
         artist = excluded.artist,
         song_key = excluded.song_key,
         bpm = excluded.bpm,
         duration_sec = excluded.duration_sec,
         note = excluded.note,
         genre = excluded.genre,
         active = 1,
         updated_at = excluded.updated_at`
    )
    .bind(
      songId,
      bandId,
      playlistId,
      String(song.number || ''),
      String(song.title || ''),
      String(song.artist || ''),
      String(song.key || ''),
      song.bpm ? Number(song.bpm) : null,
      song.durationSec ? Number(song.durationSec) : 210,
      String(song.note || ''),
      String(song.genre || ''),
      nowIso
    );
}

async function processBulkUpsertSongsOp(db, bandId, playlistId, playlistName, songs) {
  const nowIso = new Date().toISOString();
  const stmts = [
    db
      .prepare(
        `INSERT INTO playlists (id, band_id, name, active, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(band_id, id) DO UPDATE SET active = 1, updated_at = excluded.updated_at`
      )
      .bind(playlistId, bandId, playlistName, nowIso)
  ];

  for (let i = 0; i < songs.length; i++) {
    if (songs[i]) {
      stmts.push(buildSongUpsertStmt(db, bandId, playlistId, songs[i], nowIso));
    }
  }
  await runBatched(db, stmts);
  return songs.length;
}

async function processReplacePlaylistSongsOp(db, bandId, playlistId, playlistName, newSongs) {
  const nowIso = new Date().toISOString();
  const stmts = [
    db
      .prepare(
        `INSERT INTO playlists (id, band_id, name, active, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(band_id, id) DO UPDATE SET active = 1, updated_at = excluded.updated_at`
      )
      .bind(playlistId, bandId, playlistName, nowIso),
    // Vždy měkká deaktivace (nikdy DELETE FROM songs kvůli integritě historie)
    db
      .prepare('UPDATE songs SET active = 0, updated_at = ? WHERE band_id = ? AND playlist_id = ? AND active = 1')
      .bind(nowIso, bandId, playlistId)
  ];

  for (let i = 0; i < newSongs.length; i++) {
    if (newSongs[i]) {
      stmts.push(buildSongUpsertStmt(db, bandId, playlistId, newSongs[i], nowIso));
    }
  }
  await runBatched(db, stmts);
  return newSongs.length;
}

async function processBulkSoftDeleteSongsOp(db, bandId, playlistId, songIds) {
  const cleanIds = songIds.filter(Boolean);
  if (!cleanIds.length) return 0;
  const nowIso = new Date().toISOString();
  const stmts = cleanIds.map((sid) =>
    playlistId
      ? db
          .prepare('UPDATE songs SET active = 0, updated_at = ? WHERE id = ? AND band_id = ? AND playlist_id = ?')
          .bind(nowIso, sid, bandId, playlistId)
      : db.prepare('UPDATE songs SET active = 0, updated_at = ? WHERE id = ? AND band_id = ?').bind(nowIso, sid, bandId)
  );
  await runBatched(db, stmts);
  return cleanIds.length;
}

async function processUpdateSecurityOp(db, band, sec) {
  const rawKap = sec.pinKapelnik !== undefined ? String(sec.pinKapelnik).trim() : '';
  const rawFront = sec.pinFrontman !== undefined ? String(sec.pinFrontman).trim() : '';

  if (!rawKap && !rawFront) {
    return { ok: false, error: 'Zadej alespoň jeden nový PIN.' };
  }
  if ((rawKap && rawKap.length < 4) || (rawFront && rawFront.length < 4)) {
    return { ok: false, error: 'PIN musí mít alespoň 4 znaky.' };
  }
  if (rawKap && rawFront && rawKap === rawFront) {
    return { ok: false, error: 'PIN Kapelníka a PIN Frontmana nesmí být shodné.' };
  }

  // Ověříme nekolidování s neměněným PINem druhé role
  if (rawKap && !rawFront) {
    if (await verifyPin(rawKap, band.pin_frontman_hash)) {
      return { ok: false, error: 'PIN Kapelníka a PIN Frontmana nesmí být shodné.' };
    }
  }
  if (rawFront && !rawKap) {
    if (await verifyPin(rawFront, band.pin_kapelnik_hash)) {
      return { ok: false, error: 'PIN Kapelníka a PIN Frontmana nesmí být shodné.' };
    }
  }

  const updates = [];
  const binds = [];
  if (rawKap) {
    updates.push('pin_kapelnik_hash = ?');
    binds.push(await hashPin(rawKap));
  }
  if (rawFront) {
    updates.push('pin_frontman_hash = ?');
    binds.push(await hashPin(rawFront));
  }
  updates.push('updated_at = ?');
  binds.push(new Date().toISOString(), band.id);

  await db.prepare(`UPDATE bands SET ${updates.join(', ')} WHERE id = ?`).bind(...binds).run();
  return { ok: true };
}

async function getPublicBandsList(db) {
  const res = await db
    .prepare('SELECT id, name, active FROM bands WHERE active = 1 ORDER BY created_at ASC, name ASC')
    .all();
  return (res.results || []).map((b) => ({
    id: String(b.id),
    name: String(b.name),
    active: Boolean(b.active)
  }));
}

// =============================================================================
// KOMPLETNÍ ZÁLOHA PRO KAPELNÍKA (GET /api/backup)
// =============================================================================

async function handleGetBackup(request, env, url) {
  const bearer = extractBearerToken(request);
  const claims = await verifyJwt(bearer, env);
  if (!claims) {
    return jsonResponse(
      { ok: false, code: 401, errorCode: ERROR_CODES.UNAUTHORIZED, error: 'Vypršel nebo chybí přístupový token.' },
      401,
      request
    );
  }
  if (normalizeRole(claims.sub) !== ROLES.KAPELNIK) {
    return jsonResponse(
      { ok: false, code: 403, errorCode: ERROR_CODES.FORBIDDEN, error: 'Zálohu může stáhnout pouze Kapelník.' },
      403,
      request
    );
  }

  const bandId = String(url.searchParams.get('bandId') || claims.bandId || DEFAULT_BAND_ID).trim();

  const [bandsRes, playlistsRes, songsRes, sessionsRes, setsRes, historyRes, liveRes] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, read_token, active, created_at, updated_at FROM bands WHERE id = ?').bind(bandId),
    env.DB.prepare('SELECT id, band_id, name, active, updated_at FROM playlists WHERE band_id = ?').bind(bandId),
    env.DB.prepare('SELECT * FROM songs WHERE band_id = ?').bind(bandId),
    env.DB.prepare('SELECT * FROM sessions WHERE band_id = ?').bind(bandId),
    env.DB.prepare('SELECT * FROM session_sets WHERE band_id = ?').bind(bandId),
    env.DB.prepare('SELECT * FROM history_items WHERE band_id = ?').bind(bandId),
    env.DB.prepare('SELECT band_id, revision, last_action_id, updated_by_role, updated_at, state_json FROM live_state WHERE band_id = ?').bind(bandId)
  ]);

  const backupObj = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    bandId,
    securityNotice: 'Obsahuje read_token kapely (nikoli PIN hashe). Uchovávejte zálohu v soukromí.',
    bands: bandsRes.results || [],
    playlists: playlistsRes.results || [],
    songs: songsRes.results || [],
    sessions: sessionsRes.results || [],
    session_sets: setsRes.results || [],
    history_items: historyRes.results || [],
    live_state: liveRes.results || []
  };

  return jsonResponse(backupObj, 200, request, {
    'Content-Disposition': `attachment; filename="stagelist-backup-${bandId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${new Date().toISOString().slice(0, 10)}.json"`
  });
}
