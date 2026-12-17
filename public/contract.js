/**
 * StageList Pro – Jediný společný kontrakt pro frontend (public/) i backend (worker.js)
 */

export const ROLES = Object.freeze({
  PLAYER: 'player',
  FRONTMAN: 'frontman',
  KAPELNIK: 'kapelnik'
});

export function normalizeRole(rawRole) {
  const r = String(rawRole || '').trim().toLowerCase();
  if (r === 'bandleader' || r === ROLES.KAPELNIK) return ROLES.KAPELNIK;
  if (r === ROLES.FRONTMAN) return ROLES.FRONTMAN;
  return ROLES.PLAYER;
}

export const API_ENDPOINTS = Object.freeze({
  STATE: '/api/state',
  SYNC: '/api/sync',
  LOGIN: '/api/auth/login',
  BACKUP: '/api/backup'
});

export const HTTP_HEADERS = Object.freeze({
  READ_TOKEN: 'X-Read-Token',
  AUTHORIZATION: 'Authorization'
});

export const SYNC_OPS = Object.freeze({
  LIVE_STATE: 'LIVE_STATE',
  APPEND_HISTORY_SET: 'APPEND_HISTORY_SET',
  UPDATE_SESSION_HISTORY_META: 'UPDATE_SESSION_HISTORY_META',
  UPSERT_SONG: 'UPSERT_SONG',
  BULK_UPSERT_SONGS: 'BULK_UPSERT_SONGS',
  REPLACE_PLAYLIST_SONGS: 'REPLACE_PLAYLIST_SONGS',
  SOFT_DELETE_SONG: 'SOFT_DELETE_SONG',
  BULK_SOFT_DELETE_SONGS: 'BULK_SOFT_DELETE_SONGS',
  CREATE_PLAYLIST: 'CREATE_PLAYLIST',
  RENAME_PLAYLIST: 'RENAME_PLAYLIST',
  DELETE_PLAYLIST: 'DELETE_PLAYLIST',
  CREATE_BAND: 'CREATE_BAND',
  RENAME_BAND: 'RENAME_BAND',
  DELETE_BAND: 'DELETE_BAND',
  UPDATE_SECURITY: 'UPDATE_SECURITY',
  ROTATE_READ_TOKEN: 'ROTATE_READ_TOKEN'
});

export const SESSION_STATUS = Object.freeze({
  ACTIVE: 'active',
  PLANNED: 'planned',
  CLOSED: 'closed'
});

export const SET_STATUS = Object.freeze({
  DRAFT: 'draft',
  PUBLISHED: 'published',
  PLAYING: 'playing',
  COMPLETED: 'completed'
});

export const ITEM_STATUS = Object.freeze({
  PENDING: 'pending',
  PLAYING: 'playing',
  PLAYED: 'played',
  SKIPPED: 'skipped',
  UNPLAYED: 'unplayed'
});

export const LIVE_MODES = Object.freeze({
  IDLE: 'idle',
  PREPARING: 'preparing',
  READY: 'ready',
  PLAYING: 'playing'
});

export const ERROR_CODES = Object.freeze({
  UNAUTHORIZED: 'UNAUTHORIZED',
  INVALID_READ_TOKEN: 'INVALID_READ_TOKEN',
  INVALID_ROLE_PIN: 'INVALID_ROLE_PIN',
  INVALID_ROLE: 'INVALID_ROLE',
  PIN_LOCKED: 'PIN_LOCKED',
  BAND_NOT_FOUND: 'BAND_NOT_FOUND',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  FORBIDDEN: 'FORBIDDEN',
  BAD_REQUEST: 'BAD_REQUEST',
  SERVER_ERROR: 'SERVER_ERROR'
});

export const HISTORY_FIELDS = Object.freeze({
  BAND_ID: 'Band_ID',
  SESSION_ID: 'Session_ID',
  DATUM: 'Datum',
  NAZEV_AKCE: 'Nazev_Akce',
  LOKACE: 'Lokace',
  STAV_SESSION: 'Stav_Session',
  PLAYLIST_ID: 'Playlist_ID',
  SET_ID: 'Set_ID',
  SET_CISLO: 'Set_Cislo',
  PORADI: 'Poradi',
  SONG_ID: 'Song_ID',
  CISLO_ZPEVNIK: 'Cislo_Zpevnik',
  NAZEV: 'Nazev',
  INTERPRET: 'Interpret',
  CUSTOM: 'Custom',
  STAV_PISEN: 'Stav_Pisen',
  POZASTAVENO: 'Pozastaveno',
  ODHAD_DELKA_SEK: 'Odhad_Delka_Sek',
  SKUTECNA_DELKA_SEK: 'Skutecna_Delka_Sek',
  CAS_ZACATKU_MS: 'Cas_Zacatku_Ms',
  CAS_KONCE_MS: 'Cas_Konce_Ms',
  CAS_ZACATKU: 'Cas_Zacatku',
  CAS_KONCE: 'Cas_Konce',
  DELKA_SETU_SEK: 'Delka_Setu_Sek',
  DELKA_PAUZY_PRED_SEK: 'Delka_Pauzy_Pred_Sek',
  POZNAMKA: 'Poznamka'
});

export const PBKDF2_ITERATIONS = 10000;
export const DEFAULT_BAND_ID = 'TT-band';
export const DEFAULT_PLAYLIST_ID = 'default';
