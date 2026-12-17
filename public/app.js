/**
 * StageList Pro – Hlavní aplikační logika, UI vykreslování, stopky a správa stavu
 */
import {
  ROLES,
  normalizeRole,
  SYNC_OPS,
  SESSION_STATUS,
  SET_STATUS,
  ITEM_STATUS,
  LIVE_MODES,
  ERROR_CODES,
  HISTORY_FIELDS,
  DEFAULT_BAND_ID,
  DEFAULT_PLAYLIST_ID
} from './contract.js';

import {
  isDeviceOffline,
  getBandReadToken,
  getBandAuthEntry,
  setBandAuthEntry,
  clearBandAuthEntry,
  canUseServerSync,
  pingServerConnection,
  loginRoleOnServer,
  fetchStateFromServer,
  flushSyncQueue as apiFlushSyncQueue,
  downloadBackupFromServer
} from './api.js';

const STORAGE_KEY = 'stagelist_pro_v5_state';
const SYNC_STORAGE_PING_KEY = 'stagelist_pro_v5_ping';
const ROLE_LOCKOUT_MAX_ATTEMPTS = 5;
const ROLE_LOCKOUT_SECONDS = 15;

let state = null;
let roleAuthAttempts = 0;
let roleAuthLockoutUntil = 0;
let roleLockoutInterval = null;
let pollTimerId = null;
let liveTickIntervalId = null;
let wakeLockSentinel = null;
let hasTriggeredInitialSync = false;
let bulkModeActive = false;
let bulkSelectedSongIds = [];

let modalDismissLocked = false;
let pendingRoleTarget = null;
let stageReadOnlySetNumber = null;
let adhocInsertAfterIdx = 0;
let adhocSearchQuery = '';
let adhocModeTab = 'repertoire';

let editorTargetSessionId = null;
let editorSelectedSetNumber = 1;
let editorReadOnlySetNumber = null;
let editorSourcePlaylistId = null;
let pendingImportPreview = null;

function createEmptyState() {
  return {
    currentRole: ROLES.PLAYER,
    activeTab: 'stage',
    activeBandId: DEFAULT_BAND_ID,
    activeSessionId: null,
    editorMobilePane: 'repertoire',
    editorHidePlayed: true,
    editorSearch: '',
    repSearch: '',
    repViewPlaylistId: null,
    selectedHistorySessionId: null,
    adhocHidePlayed: true,
    expandedSessionIds: {},
    bands: [],
    playlists: [],
    songs: [],
    sessions: [],
    bandTokens: {},
    authTokens: {},
    syncStateByBand: {},
    apiConfig: {
      wakeLockEnabled: true
    },
    syncStats: {
      lastSyncAt: null,
      lastPollDurationMs: null,
      lastError: null
    },
    syncQueue: []
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const fresh = createEmptyState();
      saveState(fresh);
      return fresh;
    }
    const parsed = JSON.parse(raw);
    const normalized = normalizeState(parsed);
    saveState(normalized);
    return normalized;
  } catch {
    const fresh = createEmptyState();
    saveState(fresh);
    return fresh;
  }
}

function normalizeState(raw) {
  const base = createEmptyState();
  const s = Object.assign(base, raw || {});

  s.currentRole = normalizeRole(s.currentRole);
  if (!Array.isArray(s.bands)) s.bands = [];
  if (!Array.isArray(s.playlists)) s.playlists = [];
  if (!Array.isArray(s.songs)) s.songs = [];
  if (!Array.isArray(s.sessions)) s.sessions = [];
  if (!Array.isArray(s.syncQueue)) s.syncQueue = [];

  s.bandTokens = s.bandTokens && typeof s.bandTokens === 'object' ? s.bandTokens : {};
  s.authTokens = s.authTokens && typeof s.authTokens === 'object' ? s.authTokens : {};
  s.syncStateByBand = s.syncStateByBand && typeof s.syncStateByBand === 'object' ? s.syncStateByBand : {};
  s.expandedSessionIds = s.expandedSessionIds && typeof s.expandedSessionIds === 'object' ? s.expandedSessionIds : {};

  // Migrace staršího formátu syncStateByBand (versionTimestamp -> revision)
  Object.keys(s.syncStateByBand).forEach((bid) => {
    const meta = s.syncStateByBand[bid];
    if (meta && typeof meta === 'object') {
      if (typeof meta.revision !== 'number') {
        meta.revision = 0;
      }
      delete meta.versionTimestamp;
    }
  });

  // Odstranění případných zastaralých polí z předchozí GAS verze
  delete s.verifiedPins;
  delete s.bandSecurityCache;

  s.bands = s.bands
    .filter((b) => b && b.id && b.active !== false)
    .map((b) => {
      if (b.readToken && !s.bandTokens[b.id]) {
        s.bandTokens[b.id] = String(b.readToken);
      }
      return {
        id: String(b.id),
        name: String(b.name || 'Kapela'),
        active: true
      };
    });

  s.playlists = s.playlists
    .filter((p) => p && p.id && p.active !== false)
    .map((p) => ({
      id: String(p.id),
      bandId: String(p.bandId || s.activeBandId || DEFAULT_BAND_ID),
      name: String(p.name || 'Playlist'),
      active: true
    }));

  s.songs = s.songs
    .filter((song) => song && song.id && song.active !== false)
    .map((song) => ({
      id: String(song.id),
      bandId: String(song.bandId || s.activeBandId || DEFAULT_BAND_ID),
      playlistId: String(song.playlistId || DEFAULT_PLAYLIST_ID),
      number: String(song.number || ''),
      title: String(song.title || ''),
      artist: String(song.artist || ''),
      key: String(song.key || ''),
      bpm: song.bpm ? Number(song.bpm) : null,
      durationSec: song.durationSec ? Number(song.durationSec) : 210,
      note: String(song.note || ''),
      genre: String(song.genre || ''),
      active: true
    }));

  s.sessions = s.sessions.map((sess) => {
    const cloned = Object.assign({}, sess);
    cloned.id = String(cloned.id || uid('sess'));
    cloned.bandId = String(cloned.bandId || s.activeBandId || DEFAULT_BAND_ID);
    cloned.name = String(cloned.name || 'Akce');
    cloned.location = String(cloned.location || '');
    cloned.date = String(cloned.date || getTodayDateStr());
    cloned.status = [SESSION_STATUS.ACTIVE, SESSION_STATUS.PLANNED, SESSION_STATUS.CLOSED].includes(cloned.status)
      ? cloned.status
      : SESSION_STATUS.PLANNED;
    cloned.playlistId = String(cloned.playlistId || DEFAULT_PLAYLIST_ID);
    cloned.sets = Array.isArray(cloned.sets) ? cloned.sets.map(normalizeSetObject) : [];
    if (!cloned.liveState || typeof cloned.liveState !== 'object') {
      cloned.liveState = {
        mode: LIVE_MODES.IDLE,
        currentSetNumber: 1,
        currentSongIndex: 0,
        setStartTime: null,
        songStartTime: null,
        songPausedAt: null,
        songAccumulatedPauseMs: 0,
        breakStartTime: null,
        lastActionId: '',
        updatedByRole: ROLES.PLAYER
      };
    }
    return cloned;
  });

  s.apiConfig = {
    wakeLockEnabled: s.apiConfig && s.apiConfig.wakeLockEnabled !== undefined ? Boolean(s.apiConfig.wakeLockEnabled) : true
  };
  s.syncStats = {
    lastSyncAt: s.syncStats ? s.syncStats.lastSyncAt || null : null,
    lastPollDurationMs: s.syncStats ? s.syncStats.lastPollDurationMs || null : null,
    lastError: s.syncStats ? s.syncStats.lastError || null : null
  };

  if (!s.activeBandId) {
    s.activeBandId = s.bands.length ? s.bands[0].id : DEFAULT_BAND_ID;
  }

  // Ověříme platnost 24h JWT pro aktivní kapelu (jinak bezpečně spadne do Hráče)
  if (s.currentRole !== ROLES.PLAYER) {
    const auth = getBandAuthEntry(s, s.activeBandId);
    if (!auth || (auth.role !== s.currentRole && auth.role !== ROLES.KAPELNIK)) {
      s.currentRole = ROLES.PLAYER;
    }
  }

  return s;
}

function normalizeSetObject(setObj, idx) {
  const s = Object.assign({}, setObj || {});
  s.id = String(s.id || uid('set'));
  s.setNumber = Number(s.setNumber || idx + 1);
  s.status = [SET_STATUS.DRAFT, SET_STATUS.PUBLISHED, SET_STATUS.PLAYING, SET_STATUS.COMPLETED].includes(s.status)
    ? s.status
    : SET_STATUS.DRAFT;
  s.startTime = s.startTime ? Number(s.startTime) : null;
  s.endTime = s.endTime ? Number(s.endTime) : null;
  s.durationSec = s.durationSec ? Number(s.durationSec) : 0;
  s.breakBeforeSec = s.breakBeforeSec ? Number(s.breakBeforeSec) : 0;
  s.items = Array.isArray(s.items)
    ? s.items.map((it) => ({
        id: String(it.id || uid('item')),
        songId: it.songId ? String(it.songId) : null,
        playlistId: String(it.playlistId || ''),
        number: String(it.number || ''),
        title: String(it.title || ''),
        artist: String(it.artist || ''),
        note: String(it.note || ''),
        isCustom: Boolean(it.isCustom),
        estimatedSec: it.estimatedSec ? Number(it.estimatedSec) : 210,
        status: [
          ITEM_STATUS.PENDING,
          ITEM_STATUS.PLAYING,
          ITEM_STATUS.PLAYED,
          ITEM_STATUS.SKIPPED,
          ITEM_STATUS.UNPLAYED
        ].includes(it.status)
          ? it.status
          : ITEM_STATUS.PENDING,
        actualDurationSec:
          it.actualDurationSec !== null && it.actualDurationSec !== undefined ? Number(it.actualDurationSec) : null,
        startTime: it.startTime ? Number(it.startTime) : null,
        endTime: it.endTime ? Number(it.endTime) : null,
        wasPaused: Boolean(it.wasPaused)
      }))
    : [];
  return s;
}

function saveState(targetState, emitStoragePing) {
  const s = targetState || state;
  if (!s) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    if (emitStoragePing) {
      localStorage.setItem(SYNC_STORAGE_PING_KEY, String(Date.now()));
    }
  } catch {}
}

function parseShareHashFromUrl() {
  try {
    const hash = String(window.location.hash || '').replace(/^#/, '');
    if (!hash) return false;
    const params = new URLSearchParams(hash);
    const bandId = (params.get('band') || '').trim();
    const rt = (params.get('rt') || '').trim();
    if (!bandId && !rt) return false;

    const targetBandId = bandId || state.activeBandId || DEFAULT_BAND_ID;
    if (bandId) state.activeBandId = bandId;
    if (rt) state.bandTokens[targetBandId] = rt;

    // Sdílený QR odkaz vždy připojuje do bezpečné role Hráč
    state.currentRole = ROLES.PLAYER;
    state.activeTab = 'stage';
    state.authTokens = {};
    state.activeSessionId = null;

    saveState(state, false);
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch {
      window.location.hash = '';
    }
    return true;
  } catch {
    return false;
  }
}

// =============================================================================
// POMOCNÉ FUNKCE
// =============================================================================

function uid(prefix) {
  return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripDiacritics(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function getTodayDateStr() {
  const d = new Date();
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  );
}

function formatDateCZ(isoDate) {
  if (!isoDate) return '';
  const parts = String(isoDate).split('-');
  if (parts.length !== 3) return String(isoDate);
  return Number(parts[2]) + '. ' + Number(parts[1]) + '. ' + parts[0];
}

function formatClock(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) {
    return String(hrs).padStart(2, '0') + ':' + String(mins).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
  }
  return String(mins).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
}

function formatDurationMinSec(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function formatTimeHHMMSS(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  return (
    String(d.getHours()).padStart(2, '0') +
    ':' +
    String(d.getMinutes()).padStart(2, '0') +
    ':' +
    String(d.getSeconds()).padStart(2, '0')
  );
}

function parseDurationInputToSec(val) {
  const str = String(val || '').trim();
  if (!str) return 210;
  if (str.indexOf(':') !== -1) {
    const parts = str.split(':');
    const m = Number(parts[0]) || 0;
    const s = Number(parts[1]) || 0;
    return Math.max(15, m * 60 + s);
  }
  const n = Number(str);
  if (Number.isNaN(n) || n <= 0) return 210;
  return n < 25 ? Math.round(n * 60) : Math.round(n);
}

function copyToClipboard(text, successMsg) {
  const val = String(text || '');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard
      .writeText(val)
      .then(() => showToast(successMsg || 'Zkopírováno do schránky.', 'success'))
      .catch(() => fallbackCopyToClipboard(val, successMsg));
  } else {
    fallbackCopyToClipboard(val, successMsg);
  }
}

function fallbackCopyToClipboard(text, successMsg) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(successMsg || 'Zkopírováno do schránky.', 'success');
  } catch {
    showToast('Nepodařilo se zkopírovat do schránky.', 'error');
  }
}

function isBandleader() {
  return state.currentRole === ROLES.KAPELNIK;
}

function canEditStage() {
  return state.currentRole === ROLES.FRONTMAN || state.currentRole === ROLES.KAPELNIK;
}

function getRoleLabel(role) {
  if (role === ROLES.KAPELNIK) return 'Kapelník';
  if (role === ROLES.FRONTMAN) return 'Frontman';
  return 'Hráč';
}

function getActiveBand() {
  if (!state.bands.length) return null;
  return state.bands.find((b) => b.id === state.activeBandId) || state.bands[0] || null;
}

function getActiveBandIdSafe() {
  const b = getActiveBand();
  return b ? b.id : state.activeBandId || DEFAULT_BAND_ID;
}

function getActiveBandPlaylists() {
  const bid = getActiveBandIdSafe();
  return state.playlists.filter((p) => p.bandId === bid && p.active !== false);
}

function getPlaylistById(playlistId) {
  const bid = getActiveBandIdSafe();
  return (
    state.playlists.find((p) => p.bandId === bid && p.id === playlistId && p.active !== false) ||
    state.playlists.find((p) => p.id === playlistId && p.active !== false) ||
    null
  );
}

function getBandSongs(bandId, playlistId) {
  const bid = bandId || getActiveBandIdSafe();
  return state.songs.filter((s) => {
    if (s.bandId !== bid || s.active === false) return false;
    if (playlistId && s.playlistId !== playlistId) return false;
    return true;
  });
}

function getBandSessions(bandId) {
  const bid = bandId || getActiveBandIdSafe();
  return state.sessions.filter((s) => s.bandId === bid);
}

function getActiveSession() {
  const bid = getActiveBandIdSafe();
  const bandSessions = getBandSessions(bid);
  if (state.activeSessionId) {
    const found = bandSessions.find((s) => s.id === state.activeSessionId);
    if (found) return found;
  }
  return bandSessions.find((s) => s.status === SESSION_STATUS.ACTIVE) || null;
}

function getSessionById(sessionId) {
  return state.sessions.find((s) => s.id === sessionId) || null;
}

function getSessionPlayedSongMap(session) {
  const map = {};
  if (!session || !Array.isArray(session.sets)) return map;
  for (let i = 0; i < session.sets.length; i++) {
    const setObj = session.sets[i];
    const items = setObj.items || [];
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      if (it.songId && it.status === ITEM_STATUS.PLAYED) {
        map[it.songId] = setObj.setNumber;
      }
    }
  }
  return map;
}

function findSongLocationInSession(session, songId, excludeSetNumber) {
  if (!session || !songId || !Array.isArray(session.sets)) return null;
  for (let i = 0; i < session.sets.length; i++) {
    const setObj = session.sets[i];
    if (excludeSetNumber && setObj.setNumber === excludeSetNumber) continue;
    const items = setObj.items || [];
    for (let j = 0; j < items.length; j++) {
      if (
        items[j].songId === songId &&
        (items[j].status === ITEM_STATUS.PLAYED ||
          items[j].status === ITEM_STATUS.PENDING ||
          items[j].status === ITEM_STATUS.PLAYING)
      ) {
        return {
          setNumber: setObj.setNumber,
          itemIndex: j,
          status: items[j].status,
          item: items[j]
        };
      }
    }
  }
  return null;
}

function getSmartSongDurationInfo(songId, fallbackSec, bandId) {
  const base = Math.max(30, Number(fallbackSec) || 210);
  if (!songId) return { seconds: base, source: 'odhad', samplesCount: 0 };

  const bid = bandId || getActiveBandIdSafe();
  const bandSessions = getBandSessions(bid);
  const rawSamples = [];

  for (let i = 0; i < bandSessions.length; i++) {
    const sets = bandSessions[i].sets || [];
    for (let j = 0; j < sets.length; j++) {
      const items = sets[j].items || [];
      for (let k = 0; k < items.length; k++) {
        const it = items[k];
        if (
          it.songId === songId &&
          it.status === ITEM_STATUS.PLAYED &&
          !it.wasPaused &&
          it.actualDurationSec !== null &&
          it.actualDurationSec > 0
        ) {
          rawSamples.push(Number(it.actualDurationSec));
        }
      }
    }
  }

  if (!rawSamples.length) {
    return { seconds: base, source: 'odhad', samplesCount: 0 };
  }

  const validSamples = rawSamples.filter((sec) => sec >= base * 0.3 && sec <= base * 2.0);
  const finalPool = validSamples.length
    ? validSamples
    : rawSamples.filter((sec) => sec >= 30 && sec <= 1200);

  if (!finalPool.length) {
    return { seconds: base, source: 'odhad', samplesCount: 0 };
  }

  const sum = finalPool.reduce((a, b) => a + b, 0);
  return {
    seconds: Math.round(sum / finalPool.length),
    source: 'průměr z historie',
    samplesCount: finalPool.length
  };
}

function getItemEstimatedSec(item, bandId) {
  if (!item) return 210;
  if (item.songId) {
    const song = state.songs.find((s) => s.id === item.songId);
    const fallback = song ? song.durationSec : item.estimatedSec;
    return getSmartSongDurationInfo(item.songId, fallback, bandId).seconds;
  }
  return Math.max(30, Number(item.estimatedSec) || 210);
}

function getSetEstimatedDurationSec(setObj, bandId) {
  if (!setObj || !Array.isArray(setObj.items)) return 0;
  return setObj.items.reduce((sum, it) => {
    if (it.status === ITEM_STATUS.SKIPPED) return sum;
    return sum + getItemEstimatedSec(it, bandId);
  }, 0);
}

// =============================================================================
// HISTORIE, CSV, NATIVNÍ EXCEL (.XLSX) A TISK A4
// =============================================================================

function buildHistoryRowsForSet(session, setObj) {
  if (!session || !setObj) return [];
  const items = setObj.items || [];
  const stavSession = session.status === SESSION_STATUS.CLOSED ? 'UKONČENO' : 'LIVE';
  const delkaSetu = Number(setObj.durationSec || 0);
  const delkaPauzy = Number(setObj.breakBeforeSec || 0);

  return items.map((it, idx) => ({
    [HISTORY_FIELDS.BAND_ID]: session.bandId,
    [HISTORY_FIELDS.SESSION_ID]: session.id,
    [HISTORY_FIELDS.DATUM]: session.date || '',
    [HISTORY_FIELDS.NAZEV_AKCE]: session.name || '',
    [HISTORY_FIELDS.LOKACE]: session.location || '',
    [HISTORY_FIELDS.STAV_SESSION]: stavSession,
    [HISTORY_FIELDS.PLAYLIST_ID]: it.playlistId || session.playlistId || '',
    [HISTORY_FIELDS.SET_ID]: setObj.id,
    [HISTORY_FIELDS.SET_CISLO]: setObj.setNumber,
    [HISTORY_FIELDS.PORADI]: idx + 1,
    [HISTORY_FIELDS.SONG_ID]: it.songId || (it.isCustom ? 'CUSTOM' : ''),
    [HISTORY_FIELDS.CISLO_ZPEVNIK]: it.number || '',
    [HISTORY_FIELDS.NAZEV]: it.title || '',
    [HISTORY_FIELDS.INTERPRET]: it.artist || '',
    [HISTORY_FIELDS.CUSTOM]: Boolean(it.isCustom),
    [HISTORY_FIELDS.STAV_PISEN]: it.status || ITEM_STATUS.PENDING,
    [HISTORY_FIELDS.POZASTAVENO]: Boolean(it.wasPaused),
    [HISTORY_FIELDS.ODHAD_DELKA_SEK]: Number(it.estimatedSec || 210),
    [HISTORY_FIELDS.SKUTECNA_DELKA_SEK]:
      it.actualDurationSec !== null && it.actualDurationSec !== undefined ? Number(it.actualDurationSec) : null,
    [HISTORY_FIELDS.CAS_ZACATKU_MS]: it.startTime ? Number(it.startTime) : null,
    [HISTORY_FIELDS.CAS_KONCE_MS]: it.endTime ? Number(it.endTime) : null,
    [HISTORY_FIELDS.CAS_ZACATKU]: formatTimeHHMMSS(it.startTime),
    [HISTORY_FIELDS.CAS_KONCE]: formatTimeHHMMSS(it.endTime),
    [HISTORY_FIELDS.DELKA_SETU_SEK]: delkaSetu,
    [HISTORY_FIELDS.DELKA_PAUZY_PRED_SEK]: delkaPauzy,
    [HISTORY_FIELDS.POZNAMKA]: it.note || ''
  }));
}

function reconstructClosedSessionsFromHistory(bandId, historyRows, existingSessionIds) {
  if (!Array.isArray(historyRows) || !historyRows.length) return [];
  const sessionsMap = {};

  for (let i = 0; i < historyRows.length; i++) {
    const r = historyRows[i];
    const sessId = String(r[HISTORY_FIELDS.SESSION_ID] || '').trim();
    if (!sessId) continue;
    if (existingSessionIds && existingSessionIds[sessId]) continue;

    if (!sessionsMap[sessId]) {
      const rawStatus = String(r[HISTORY_FIELDS.STAV_SESSION] || 'UKONČENO').toUpperCase();
      sessionsMap[sessId] = {
        id: sessId,
        bandId: String(r[HISTORY_FIELDS.BAND_ID] || bandId),
        name: String(r[HISTORY_FIELDS.NAZEV_AKCE] || 'Odehraná akce'),
        location: String(r[HISTORY_FIELDS.LOKACE] || ''),
        date: String(r[HISTORY_FIELDS.DATUM] || ''),
        status: rawStatus === 'UKONČENO' ? SESSION_STATUS.CLOSED : SESSION_STATUS.ACTIVE,
        playlistId: String(r[HISTORY_FIELDS.PLAYLIST_ID] || DEFAULT_PLAYLIST_ID),
        setsMap: {},
        liveState: {
          mode: LIVE_MODES.IDLE,
          currentSetNumber: 1,
          currentSongIndex: 0,
          setStartTime: null,
          songStartTime: null,
          songPausedAt: null,
          songAccumulatedPauseMs: 0,
          breakStartTime: null,
          lastActionId: '',
          updatedByRole: ROLES.KAPELNIK
        }
      };
    }

    const sess = sessionsMap[sessId];
    const setNum = Number(r[HISTORY_FIELDS.SET_CISLO] || 1);
    if (!sess.setsMap[setNum]) {
      sess.setsMap[setNum] = {
        id: String(r[HISTORY_FIELDS.SET_ID] || `${sessId}-set-${setNum}`),
        setNumber: setNum,
        status: SET_STATUS.COMPLETED,
        startTime: null,
        endTime: null,
        durationSec: Number(r[HISTORY_FIELDS.DELKA_SETU_SEK] || 0),
        breakBeforeSec: Number(r[HISTORY_FIELDS.DELKA_PAUZY_PRED_SEK] || 0),
        items: []
      };
    }

    const isCustom = r[HISTORY_FIELDS.CUSTOM] === true || String(r[HISTORY_FIELDS.CUSTOM]).toUpperCase() === 'ANO';
    const rawSongId = String(r[HISTORY_FIELDS.SONG_ID] || '').trim();
    const songId = !isCustom && rawSongId && rawSongId !== 'CUSTOM' ? rawSongId : null;
    const actualSec =
      r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] !== null &&
      r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] !== undefined &&
      r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] !== ''
        ? Number(r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK])
        : null;

    sess.setsMap[setNum].items.push({
      poradi: Number(r[HISTORY_FIELDS.PORADI] || 1),
      id: uid('histitem'),
      songId,
      playlistId: String(r[HISTORY_FIELDS.PLAYLIST_ID] || sess.playlistId || ''),
      number: String(r[HISTORY_FIELDS.CISLO_ZPEVNIK] || ''),
      title: String(r[HISTORY_FIELDS.NAZEV] || ''),
      artist: String(r[HISTORY_FIELDS.INTERPRET] || ''),
      note: String(r[HISTORY_FIELDS.POZNAMKA] || ''),
      isCustom,
      estimatedSec: Number(r[HISTORY_FIELDS.ODHAD_DELKA_SEK] || actualSec || 210),
      status: String(r[HISTORY_FIELDS.STAV_PISEN] || ITEM_STATUS.PLAYED),
      actualDurationSec: actualSec,
      startTime: r[HISTORY_FIELDS.CAS_ZACATKU_MS] ? Number(r[HISTORY_FIELDS.CAS_ZACATKU_MS]) : null,
      endTime: r[HISTORY_FIELDS.CAS_KONCE_MS] ? Number(r[HISTORY_FIELDS.CAS_KONCE_MS]) : null,
      wasPaused: r[HISTORY_FIELDS.POZASTAVENO] === true || String(r[HISTORY_FIELDS.POZASTAVENO]).toUpperCase() === 'ANO'
    });
  }

  return Object.keys(sessionsMap).map((sid) => {
    const s = sessionsMap[sid];
    const sets = Object.keys(s.setsMap)
      .map(Number)
      .sort((a, b) => a - b)
      .map((num) => {
        const st = s.setsMap[num];
        st.items.sort((a, b) => a.poradi - b.poradi);
        return st;
      });
    delete s.setsMap;
    s.sets = sets;
    return s;
  });
}

function buildHistoryCsvForBand(bandId) {
  const band = state.bands.find((b) => b.id === bandId);
  const sessions = getBandSessions(bandId);
  const header = [
    'Band_ID',
    'Nazev_Kapely',
    'Session_ID',
    'Datum',
    'Nazev_Akce',
    'Lokace',
    'Stav_Session',
    'Playlist_ID',
    'Set_ID',
    'Set_Cislo',
    'Poradi',
    'Song_ID',
    'Cislo_Zpevnik',
    'Nazev',
    'Interpret',
    'Custom',
    'Stav_Pisen',
    'Pozastaveno',
    'Skutecna_Delka_Sek',
    'Cas_Zacatku',
    'Cas_Konce',
    'Delka_Setu_Sek',
    'Delka_Pauzy_Pred_Sek'
  ];
  const rows = [header];

  for (let i = 0; i < sessions.length; i++) {
    const sess = sessions[i];
    const sets = sess.sets || [];
    for (let j = 0; j < sets.length; j++) {
      const setRows = buildHistoryRowsForSet(sess, sets[j]);
      for (let k = 0; k < setRows.length; k++) {
        const r = setRows[k];
        rows.push([
          bandId,
          band ? band.name : bandId,
          r[HISTORY_FIELDS.SESSION_ID],
          r[HISTORY_FIELDS.DATUM],
          r[HISTORY_FIELDS.NAZEV_AKCE],
          r[HISTORY_FIELDS.LOKACE],
          r[HISTORY_FIELDS.STAV_SESSION],
          r[HISTORY_FIELDS.PLAYLIST_ID],
          r[HISTORY_FIELDS.SET_ID],
          r[HISTORY_FIELDS.SET_CISLO],
          r[HISTORY_FIELDS.PORADI],
          r[HISTORY_FIELDS.SONG_ID],
          r[HISTORY_FIELDS.CISLO_ZPEVNIK],
          r[HISTORY_FIELDS.NAZEV],
          r[HISTORY_FIELDS.INTERPRET],
          r[HISTORY_FIELDS.CUSTOM] ? 'ANO' : 'NE',
          r[HISTORY_FIELDS.STAV_PISEN],
          r[HISTORY_FIELDS.POZASTAVENO] ? 'ANO' : 'NE',
          r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] !== null ? r[HISTORY_FIELDS.SKUTECNA_DELKA_SEK] : '',
          r[HISTORY_FIELDS.CAS_ZACATKU],
          r[HISTORY_FIELDS.CAS_KONCE],
          r[HISTORY_FIELDS.DELKA_SETU_SEK],
          r[HISTORY_FIELDS.DELKA_PAUZY_PRED_SEK]
        ]);
      }
    }
  }
  return rows.map(csvRowToLine).join('\n');
}

function buildRepertoireCsvForPlaylist(bandId, playlistId) {
  const songs = getBandSongs(bandId, playlistId);
  const header = ['Cislo', 'Nazev', 'Interpret', 'Tonina', 'BPM', 'Delka_Sek', 'Poznamka', 'Zanr'];
  const rows = [header];
  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    rows.push([
      s.number || '',
      s.title || '',
      s.artist || '',
      s.key || '',
      s.bpm || '',
      s.durationSec || 210,
      s.note || '',
      s.genre || ''
    ]);
  }
  return rows.map(csvRowToLine).join('\n');
}

function csvRowToLine(arr) {
  return arr
    .map((cell) => {
      const str = String(cell === null || cell === undefined ? '' : cell);
      if (str.indexOf(',') !== -1 || str.indexOf('"') !== -1 || str.indexOf('\n') !== -1) {
        return '"' + str.replace(/"/g, '""') + '"';
      }
      return str;
    })
    .join(',');
}

function exportCurrentPlaylistXlsx() {
  if (typeof window.XLSX === 'undefined') {
    showToast('Knihovna XLSX není načtena.', 'error');
    return;
  }
  const bid = getActiveBandIdSafe();
  const band = getActiveBand();
  const plId = state.repViewPlaylistId || DEFAULT_PLAYLIST_ID;
  const pl = getPlaylistById(plId);
  const songs = getBandSongs(bid, plId);

  const aoa = [['Číslo', 'Název', 'Interpret', 'Tónina', 'BPM', 'Délka', 'Žánr', 'Poznámka']];
  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    const smart = getSmartSongDurationInfo(s.id, s.durationSec, bid);
    aoa.push([
      s.number || '',
      s.title || '',
      s.artist || '',
      s.key || '',
      s.bpm || '',
      formatDurationMinSec(smart.seconds),
      s.genre || '',
      s.note || ''
    ]);
  }

  const wb = window.XLSX.utils.book_new();
  const ws = window.XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [{ wch: 8 }, { wch: 30 }, { wch: 24 }, { wch: 10 }, { wch: 8 }, { wch: 8 }, { wch: 16 }, { wch: 32 }];
  window.XLSX.utils.book_append_sheet(wb, ws, (pl ? pl.name : 'Repertoár').slice(0, 31));
  const safeName = stripDiacritics((band ? band.name : 'kapela') + '-' + (pl ? pl.name : 'repertoar')).replace(/[^a-z0-9]+/g, '-');
  window.XLSX.writeFile(wb, `stagelist-${safeName}.xlsx`);
  showToast('Excel repertoáru stažen.', 'success');
}

function exportSessionSetlistXlsx(sessionId) {
  if (typeof window.XLSX === 'undefined') {
    showToast('Knihovna XLSX není načtena.', 'error');
    return;
  }
  const sess = getSessionById(sessionId);
  if (!sess) return;
  const sets = sess.sets || [];

  const aoa = [
    ['Akce', sess.name || '', 'Datum', formatDateCZ(sess.date), 'Lokace', sess.location || ''],
    [],
    ['Set', 'Pořadí', 'Číslo', 'Název', 'Interpret', 'Tónina', 'BPM', 'Délka', 'Stav', 'Poznámka']
  ];

  const statusLabels = {
    pending: 'Připraveno',
    playing: 'Hraje se',
    played: 'Odehráno',
    skipped: 'Přeskočeno',
    unplayed: 'Neodehráno'
  };

  for (let i = 0; i < sets.length; i++) {
    const st = sets[i];
    const items = st.items || [];
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      const song = it.songId ? state.songs.find((s) => s.id === it.songId) : null;
      const durSec = it.actualDurationSec !== null && it.actualDurationSec !== undefined
        ? it.actualDurationSec
        : getItemEstimatedSec(it, sess.bandId);
      aoa.push([
        `Set č. ${st.setNumber}`,
        j + 1,
        it.number || '',
        it.title || '',
        it.artist || '',
        song ? song.key || '' : '',
        song && song.bpm ? song.bpm : '',
        formatDurationMinSec(durSec),
        statusLabels[it.status] || it.status,
        it.note || (song ? song.note || '' : '')
      ]);
    }
  }

  const wb = window.XLSX.utils.book_new();
  const ws = window.XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [{ wch: 10 }, { wch: 8 }, { wch: 8 }, { wch: 30 }, { wch: 24 }, { wch: 10 }, { wch: 8 }, { wch: 8 }, { wch: 12 }, { wch: 30 }];
  window.XLSX.utils.book_append_sheet(wb, ws, 'Setlist');
  const safeName = stripDiacritics(sess.name || 'setlist').replace(/[^a-z0-9]+/g, '-');
  window.XLSX.writeFile(wb, `stagelist-setlist-${safeName}.xlsx`);
  showToast('Excel setlistu stažen.', 'success');
}

function printClientRepertoire() {
  const printEl = document.getElementById('print-area');
  if (!printEl) return;
  const bid = getActiveBandIdSafe();
  const band = getActiveBand();
  const plId = state.repViewPlaylistId || DEFAULT_PLAYLIST_ID;
  const pl = getPlaylistById(plId);
  const songs = getBandSongs(bid, plId);

  const rowsHtml = songs
    .map((s, idx) => {
      const smart = getSmartSongDurationInfo(s.id, s.durationSec, bid);
      return (
        '<tr>' +
        `<td>${idx + 1}.</td>` +
        `<td class="mono">${s.number ? '#' + escapeHtml(s.number) : ''}</td>` +
        `<td class="bold">${escapeHtml(s.title)}</td>` +
        `<td>${escapeHtml(s.artist)}</td>` +
        `<td>${escapeHtml(s.genre || '')}</td>` +
        `<td class="mono right">${formatDurationMinSec(smart.seconds)}</td>` +
        '</tr>'
      );
    })
    .join('');

  printEl.innerHTML =
    '<div class="print-sheet print-mode-client">' +
    '  <div class="print-header">' +
    '    <div>' +
    `      <div class="print-kicker">${escapeHtml(band ? band.name : 'StageList')} · Klientský repertoár</div>` +
    `      <h1>${escapeHtml(pl ? pl.name : 'Repertoár')}</h1>` +
    '    </div>' +
    `    <div class="print-meta">${songs.length} skladeb<br/>Vytištěno ${formatDateCZ(getTodayDateStr())}</div>` +
    '  </div>' +
    '  <table class="print-table">' +
    '    <thead><tr><th>#</th><th>Č.</th><th>Název skladby</th><th>Interpret</th><th>Žánr</th><th class="right">Délka</th></tr></thead>' +
    `    <tbody>${rowsHtml || '<tr><td colspan="6">Playlist neobsahuje žádné skladby.</td></tr>'}</tbody>` +
    '  </table>' +
    '</div>';

  window.print();
}

function printStageSetlist(sessionId) {
  const printEl = document.getElementById('print-area');
  const sess = getSessionById(sessionId);
  if (!printEl || !sess) return;
  const band = state.bands.find((b) => b.id === sess.bandId) || getActiveBand();
  const sets = sess.sets || [];

  const setsHtml = sets
    .map((st) => {
      const items = st.items || [];
      const estSec = getSetEstimatedDurationSec(st, sess.bandId);
      const rows = items
        .map((it, idx) => {
          const song = it.songId ? state.songs.find((s) => s.id === it.songId) : null;
          const techParts = [];
          if (song && song.key) techParts.push('Tónina: ' + song.key);
          if (song && song.bpm) techParts.push(song.bpm + ' BPM');
          const noteText = it.note || (song ? song.note || '' : '');
          if (noteText) techParts.push(noteText);
          const durSec =
            it.actualDurationSec !== null && it.actualDurationSec !== undefined
              ? it.actualDurationSec
              : getItemEstimatedSec(it, sess.bandId);

          return (
            `<tr class="${it.status === ITEM_STATUS.SKIPPED ? 'print-skipped' : ''}">` +
            `<td class="mono bold">${idx + 1}.</td>` +
            `<td class="mono bold">${it.number ? '#' + escapeHtml(it.number) : ''}</td>` +
            `<td><div class="stage-title">${escapeHtml(it.title)}</div>` +
            (it.artist ? `<div class="stage-artist">${escapeHtml(it.artist)}</div>` : '') +
            `</td>` +
            `<td class="stage-tech">${escapeHtml(techParts.join(' · '))}</td>` +
            `<td class="mono right">${formatDurationMinSec(durSec)}</td>` +
            '</tr>'
          );
        })
        .join('');

      return (
        '<section class="print-set-block">' +
        `  <div class="print-set-head"><span>SET č. ${st.setNumber}</span><span>${items.length} písní · ${Math.round(estSec / 60)} min</span></div>` +
        '  <table class="print-table stage-table">' +
        '    <thead><tr><th>Poř.</th><th>Zpěv.</th><th>Skladba / Interpret</th><th>Poznámka pro pódium &amp; zvuk</th><th class="right">Čas</th></tr></thead>' +
        `    <tbody>${rows || '<tr><td colspan="5">Prázdný set</td></tr>'}</tbody>` +
        '  </table>' +
        '</section>'
      );
    })
    .join('');

  printEl.innerHTML =
    '<div class="print-sheet print-mode-stage">' +
    '  <div class="print-header">' +
    '    <div>' +
    `      <div class="print-kicker">${escapeHtml(band ? band.name : 'StageList')} · Pódiový setlist</div>` +
    `      <h1>${escapeHtml(sess.name)}</h1>` +
    '    </div>' +
    `    <div class="print-meta">${formatDateCZ(sess.date)}${sess.location ? '<br/>' + escapeHtml(sess.location) : ''}</div>` +
    '  </div>' +
    (setsHtml || '<p>Session zatím neobsahuje žádné sety.</p>') +
    '</div>';

  window.print();
}

// =============================================================================
// SYNCHRONIZAČNÍ FRONTA & POLLING
// =============================================================================

function getCurrentPollingIntervalMs() {
  const sess = getActiveSession();
  if (!sess) return 30000;
  if (sess.liveState && sess.liveState.mode === LIVE_MODES.PLAYING) return 5000;
  return 12000;
}

function getBandSyncMeta(bandId) {
  const bid = bandId || getActiveBandIdSafe();
  if (!state.syncStateByBand[bid]) {
    state.syncStateByBand[bid] = { revision: 0, lastActionId: '' };
  }
  return state.syncStateByBand[bid];
}

function buildLiveSyncPayload(bandId) {
  const bid = bandId || getActiveBandIdSafe();
  const bandSessions = getBandSessions(bid);
  const activeOrPlanned = bandSessions.filter((s) => s.status !== SESSION_STATUS.CLOSED || s.id === state.activeSessionId);
  return {
    activeSessionId: state.activeBandId === bid ? state.activeSessionId : null,
    sessions: activeOrPlanned
  };
}

function enqueueOperation(bandId, operation) {
  const bid = bandId || getActiveBandIdSafe();
  const op = Object.assign(
    {
      id: uid('op'),
      bandId: bid,
      createdAt: Date.now()
    },
    operation || {}
  );

  // Koalescence po sobě jdoucích LIVE_STATE operací pro tutéž kapelu (se zachováním serverového baseRevision)
  if (op.type === SYNC_OPS.LIVE_STATE) {
    const prevQueued = state.syncQueue.find((queued) => queued.bandId === bid && queued.type === SYNC_OPS.LIVE_STATE);
    if (prevQueued && typeof prevQueued.baseRevision === 'number') {
      op.baseRevision = prevQueued.baseRevision;
    }
    state.syncQueue = state.syncQueue.filter((queued) => !(queued.bandId === bid && queued.type === SYNC_OPS.LIVE_STATE));
  }

  state.syncQueue.push(op);
  saveState(state, true);
}

function enqueueLiveStateSync(bandId, actionId) {
  const bid = bandId || getActiveBandIdSafe();
  const meta = getBandSyncMeta(bid);
  const actId = String(actionId || uid('act'));
  meta.lastActionId = actId;

  enqueueOperation(bid, {
    type: SYNC_OPS.LIVE_STATE,
    baseRevision: Number(meta.revision || 0),
    lastActionId: actId,
    state: buildLiveSyncPayload(bid)
  });
}

function recordStageAction(session, _opType, extraOp) {
  if (!session) return;
  const actId = uid('act');
  if (!session.liveState) session.liveState = {};
  session.liveState.lastActionId = actId;
  session.liveState.updatedByRole = state.currentRole;

  enqueueLiveStateSync(session.bandId, actId);
  if (extraOp) {
    enqueueOperation(session.bandId, extraOp);
  }
  saveState(state, true);
  scheduleQueueFlushSoon();
}

function scheduleQueueFlushSoon() {
  if (isDeviceOffline()) return;
  setTimeout(() => {
    flushSyncQueue(false);
  }, 150);
}

function handleServerAuthFailure(errorCode, errorMsg) {
  const bid = getActiveBandIdSafe();
  if (errorCode === ERROR_CODES.INVALID_READ_TOKEN) {
    delete state.bandTokens[bid];
  }
  clearBandAuthEntry(state, bid);
  state.currentRole = ROLES.PLAYER;
  if (state.activeTab === 'editor' || state.activeTab === 'repertoire') {
    state.activeTab = 'stage';
  }
  state.syncStats.lastError = errorMsg || 'Neplatné ověření přístupu (401/403).';
  saveState(state, false);
  showToast(errorMsg || 'Přístup odmítnut serverem – přepnuto do bezpečné role Hráč.', 'error');
  renderAllPreservingScroll();
}

function applyIncomingLiveState(bandId, serverRevision, lastActionId, incomingLiveState, forceOverride = false) {
  if (!incomingLiveState || typeof incomingLiveState !== 'object') return false;
  const bid = bandId || getActiveBandIdSafe();
  const meta = getBandSyncMeta(bid);

  if (!forceOverride) {
    if (lastActionId && meta.lastActionId && lastActionId === meta.lastActionId) {
      return false;
    }
    if (typeof serverRevision === 'number' && meta.revision && serverRevision < meta.revision) {
      return false;
    }
    const pendingLive = state.syncQueue.find((op) => op.bandId === bid && op.type === SYNC_OPS.LIVE_STATE);
    if (pendingLive) {
      return false;
    }
  }

  const incomingSessions = Array.isArray(incomingLiveState.sessions)
    ? incomingLiveState.sessions.map(normalizeSetSessionsSafe)
    : [];

  const otherBandSessions = state.sessions.filter((s) => s.bandId !== bid);
  const closedThisBand = state.sessions.filter(
    (s) => s.bandId === bid && s.status === SESSION_STATUS.CLOSED && !incomingSessions.some((inc) => inc.id === s.id)
  );

  state.sessions = otherBandSessions.concat(incomingSessions).concat(closedThisBand);
  if (state.activeBandId === bid && incomingLiveState.activeSessionId !== undefined) {
    state.activeSessionId = incomingLiveState.activeSessionId;
  }

  meta.revision = Number(serverRevision || 0);
  meta.lastActionId = String(lastActionId || '');
  return true;
}

function normalizeSetSessionsSafe(sess) {
  const cloned = Object.assign({}, sess || {});
  cloned.sets = Array.isArray(cloned.sets) ? cloned.sets.map(normalizeSetObject) : [];
  return cloned;
}

function mergeFullServerPayload(data) {
  const bid = String(data.bandId || getActiveBandIdSafe());

  if (Array.isArray(data.bands) && data.bands.length) {
    state.bands = data.bands.map((b) => ({
      id: String(b.id),
      name: String(b.name || 'Kapela'),
      active: true
    }));
    if (!state.bands.some((b) => b.id === state.activeBandId)) {
      state.activeBandId = state.bands[0].id;
    }
  }

  if (Array.isArray(data.playlists)) {
    const otherPls = state.playlists.filter((p) => p.bandId !== bid);
    const incomingPls = data.playlists.map((p) => ({
      id: String(p.id),
      bandId: String(p.bandId || bid),
      name: String(p.name || 'Playlist'),
      active: true
    }));
    state.playlists = otherPls.concat(incomingPls);
  }

  if (Array.isArray(data.songs)) {
    const otherSongs = state.songs.filter((s) => s.bandId !== bid);
    const incomingSongs = data.songs.map((s) => ({
      id: String(s.id),
      bandId: String(s.bandId || bid),
      playlistId: String(s.playlistId || DEFAULT_PLAYLIST_ID),
      number: String(s.number || ''),
      title: String(s.title || ''),
      artist: String(s.artist || ''),
      key: String(s.key || ''),
      bpm: s.bpm ? Number(s.bpm) : null,
      durationSec: s.durationSec ? Number(s.durationSec) : 210,
      note: String(s.note || ''),
      genre: String(s.genre || ''),
      active: true
    }));
    state.songs = otherSongs.concat(incomingSongs);
  }

  const meta = getBandSyncMeta(bid);
  const serverRev = Number(data.revision || 0);
  const pendingLive = state.syncQueue.find((op) => op.bandId === bid && op.type === SYNC_OPS.LIVE_STATE);

  if (!pendingLive) {
    if (data.liveState && typeof data.liveState === 'object') {
      const incomingSessions = Array.isArray(data.liveState.sessions)
        ? data.liveState.sessions.map(normalizeSetSessionsSafe)
        : [];
      const existingMap = {};
      for (let i = 0; i < incomingSessions.length; i++) {
        existingMap[incomingSessions[i].id] = true;
      }
      const closedSessions = Array.isArray(data.history)
        ? reconstructClosedSessionsFromHistory(bid, data.history, existingMap)
        : [];

      const otherSessions = state.sessions.filter((s) => s.bandId !== bid);
      state.sessions = otherSessions.concat(incomingSessions).concat(closedSessions);

      if (state.activeBandId === bid) {
        state.activeSessionId = data.liveState.activeSessionId || null;
      }
    } else if (Array.isArray(data.history)) {
      const closedOnly = reconstructClosedSessionsFromHistory(bid, data.history, {});
      const otherSessions = state.sessions.filter((s) => s.bandId !== bid);
      state.sessions = otherSessions.concat(closedOnly);
      if (state.activeBandId === bid) {
        state.activeSessionId = null;
      }
    }
    meta.revision = serverRev;
    meta.lastActionId = String(data.lastActionId || '');
  }
}

const apiCallbacks = {
  getActiveBandIdSafe,
  getBandSyncMeta,
  saveState,
  showToast,
  handleServerAuthFailure,
  mergeFullServerPayload,
  applyIncomingLiveState,
  renderAllPreservingScroll
};

async function fetchPollFromServer(fullLoad, silent) {
  return await fetchStateFromServer(state, fullLoad, silent, apiCallbacks);
}

async function flushSyncQueue(manualTrigger) {
  return await apiFlushSyncQueue(state, manualTrigger, apiCallbacks);
}

async function adaptiveSyncTick() {
  if (document.hidden) return;
  if (state.syncQueue.length > 0 && !isDeviceOffline()) {
    await flushSyncQueue(false);
  }
  await fetchPollFromServer(false, true);
  scheduleNextPoll();
}

function scheduleNextPoll() {
  if (pollTimerId) {
    clearTimeout(pollTimerId);
    pollTimerId = null;
  }
  if (document.hidden) return;
  const intervalMs = getCurrentPollingIntervalMs();
  pollTimerId = setTimeout(adaptiveSyncTick, intervalMs);
}

function handleStorageSyncEvent(e) {
  if (!e || (e.key !== STORAGE_KEY && e.key !== SYNC_STORAGE_PING_KEY)) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const incoming = normalizeState(JSON.parse(raw));
    incoming.currentRole = state.currentRole;
    incoming.activeTab = state.activeTab;
    incoming.editorSearch = state.editorSearch;
    incoming.repSearch = state.repSearch;
    incoming.authTokens = state.authTokens;
    state = incoming;
    renderAllPreservingScroll();
  } catch {}
}

// =============================================================================
// WAKE LOCK, TOASTY, MODÁLNÍ OKNA & RENDEROVÁNÍ
// =============================================================================

function updateWakeLockUI() {
  const statusEl = document.getElementById('cfg-wakelock-status');
  if (statusEl) {
    if (!('wakeLock' in navigator)) {
      statusEl.textContent = 'Nepodporováno prohlížečem';
    } else if (!state.apiConfig.wakeLockEnabled) {
      statusEl.textContent = 'Vypnuto v nastavení';
    } else if (wakeLockSentinel) {
      statusEl.textContent = 'Aktivní (displej nezhasne)';
    } else {
      statusEl.textContent = 'Čeká na aktivaci';
    }
  }
}

async function requestWakeLock() {
  if (!state || !state.apiConfig.wakeLockEnabled) return;
  if (!('wakeLock' in navigator)) {
    updateWakeLockUI();
    return;
  }
  try {
    if (!wakeLockSentinel) {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
        updateWakeLockUI();
      });
    }
  } catch {
    wakeLockSentinel = null;
  }
  updateWakeLockUI();
}

async function releaseWakeLock() {
  try {
    if (wakeLockSentinel) {
      await wakeLockSentinel.release();
      wakeLockSentinel = null;
    }
  } catch {}
  updateWakeLockUI();
}

function toggleWakeLockSetting(enabled) {
  state.apiConfig.wakeLockEnabled = Boolean(enabled);
  saveState(state, false);
  if (state.apiConfig.wakeLockEnabled) {
    requestWakeLock();
  } else {
    releaseWakeLock();
  }
  updateWakeLockUI();
}

function showToast(message, type) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  let colors = 'bg-[#1D1D1D] border-[#333] text-neutral-100';
  if (type === 'success') colors = 'bg-emerald-950/95 border-emerald-500/60 text-emerald-100';
  if (type === 'error') colors = 'bg-red-950/95 border-red-500/70 text-red-100';
  if (type === 'info') colors = 'bg-cyan-950/95 border-cyan-500/60 text-cyan-100';

  toast.className =
    'pointer-events-auto rounded-xl border px-3.5 py-2.5 text-xs font-semibold shadow-2xl backdrop-blur-md transition-all duration-200 ' +
    colors;
  toast.textContent = String(message || '');
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-6px)';
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 200);
  }, 3800);
}

function openModal(html, lockDismiss) {
  const backdrop = document.getElementById('modal-backdrop');
  const container = document.getElementById('modal-container');
  if (!backdrop || !container) return;
  modalDismissLocked = Boolean(lockDismiss);
  container.innerHTML = html;
  backdrop.classList.remove('hidden');
  backdrop.classList.add('flex');
  document.body.style.overflow = 'hidden';
  backdrop.scrollTop = 0;
}

function closeModal(force) {
  if (modalDismissLocked && !force) return;
  const backdrop = document.getElementById('modal-backdrop');
  const container = document.getElementById('modal-container');
  if (!backdrop || !container) return;
  modalDismissLocked = false;
  backdrop.classList.add('hidden');
  backdrop.classList.remove('flex');
  container.innerHTML = '';
  document.body.style.overflow = '';
}

function updateHeaderHeightCssVar() {
  const header = document.getElementById('app-header');
  if (header) {
    const h = Math.ceil(header.getBoundingClientRect().height);
    document.documentElement.style.setProperty('--header-height', h + 'px');
  }
}

function pinElementUnderHeader(el) {
  if (!el) return;
  updateHeaderHeightCssVar();
  setTimeout(() => {
    try {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch {}
  }, 80);
}

function updateScrollToTopButton() {
  const btn = document.getElementById('scroll-to-top-btn');
  if (!btn) return;
  if (window.scrollY > 360) {
    btn.classList.remove('opacity-0', 'translate-y-3', 'pointer-events-none');
    btn.classList.add('opacity-100', 'translate-y-0', 'pointer-events-auto');
  } else {
    btn.classList.add('opacity-0', 'translate-y-3', 'pointer-events-none');
    btn.classList.remove('opacity-100', 'translate-y-0', 'pointer-events-auto');
  }
}

function scrollToPageTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderAllPreservingScroll() {
  const savedX = window.scrollX;
  const savedY = window.scrollY;
  const activeEl = document.activeElement;
  const mainEl = document.getElementById('app-main');
  let focusMeta = null;

  if (activeEl && mainEl && mainEl.contains(activeEl) && activeEl.id) {
    focusMeta = {
      id: activeEl.id,
      start: typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null,
      end: typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null
    };
  }

  renderAll();
  window.scrollTo(savedX, savedY);

  if (focusMeta) {
    const restored = document.getElementById(focusMeta.id);
    if (restored) {
      try {
        restored.focus({ preventScroll: true });
        if (focusMeta.start !== null && typeof restored.setSelectionRange === 'function') {
          restored.setSelectionRange(focusMeta.start, focusMeta.end);
        }
      } catch {}
    }
  }
}

function renderAll() {
  renderHeaderAndNav();
  const mainEl = document.getElementById('app-main');
  if (!mainEl) return;

  if (!canEditStage() && state.activeTab === 'editor') {
    state.activeTab = 'stage';
  }
  if (!isBandleader() && state.activeTab === 'repertoire') {
    state.activeTab = 'stage';
  }

  if (state.activeTab === 'stage') {
    mainEl.innerHTML = renderStageTab();
  } else if (state.activeTab === 'editor') {
    mainEl.innerHTML = renderEditorTab();
  } else if (state.activeTab === 'sessions') {
    mainEl.innerHTML = renderSessionsTab();
    setTimeout(renderQrCodeIfPresent, 30);
  } else if (state.activeTab === 'repertoire') {
    mainEl.innerHTML = renderRepertoireTab();
  }

  updateHeaderHeightCssVar();
  updateWakeLockUI();
  updateScrollToTopButton();
}

function renderHeaderAndNav() {
  const sess = getActiveSession();
  const band = getActiveBand();
  const sessEl = document.getElementById('header-session-name');
  const bandSubEl = document.getElementById('header-band-subline');
  const dotEl = document.getElementById('role-badge-dot');
  const roleEl = document.getElementById('current-role-label');

  if (sessEl) {
    sessEl.textContent = sess ? sess.name : 'Žádná session';
  }
  if (bandSubEl) {
    if (state.bands.length > 1 && band) {
      bandSubEl.textContent = '🎸 ' + band.name;
      bandSubEl.classList.remove('hidden');
    } else {
      bandSubEl.textContent = '';
      bandSubEl.classList.add('hidden');
    }
  }

  if (dotEl && roleEl) {
    roleEl.textContent = getRoleLabel(state.currentRole);
    dotEl.className =
      'w-2.5 h-2.5 rounded-full ' +
      (state.currentRole === ROLES.KAPELNIK
        ? 'bg-cyan-400'
        : state.currentRole === ROLES.FRONTMAN
          ? 'bg-amber-400'
          : 'bg-neutral-400');
  }

  const navContainer = document.getElementById('nav-items-container');
  if (!navContainer) return;

  const tabs = [{ id: 'stage', label: 'Pódium', icon: '▶' }];
  if (canEditStage()) {
    tabs.push({ id: 'editor', label: 'Editor', icon: '✎' });
  }
  tabs.push({ id: 'sessions', label: 'Sessions', icon: '☰' });
  if (isBandleader()) {
    tabs.push({ id: 'repertoire', label: 'Repertoár', icon: '♪' });
  }

  navContainer.className =
    'max-w-md mx-auto grid gap-2 ' + (tabs.length === 4 ? 'grid-cols-4' : tabs.length === 3 ? 'grid-cols-3' : 'grid-cols-2');

  navContainer.innerHTML = tabs
    .map((t) => {
      const active = state.activeTab === t.id;
      return (
        '<button type="button" onclick="switchTab(\'' +
        t.id +
        '\')" ' +
        'class="h-12 rounded-xl font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition active:scale-95 ' +
        (active
          ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/60 shadow-[0_0_16px_rgba(34,211,238,0.18)]'
          : 'bg-[#171717] text-neutral-400 hover:text-neutral-200 border border-[#262626]') +
        '">' +
        '<span>' +
        t.icon +
        '</span><span>' +
        t.label +
        '</span>' +
        '</button>'
      );
    })
    .join('');
}

function switchTab(tabId) {
  if (tabId === 'editor' && !canEditStage()) return;
  if (tabId === 'repertoire' && !isBandleader()) return;
  state.activeTab = tabId;
  saveState(state, false);
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// =============================================================================
// PŘEPÍNÁNÍ ROLÍ & JWT AUTENTIZACE
// =============================================================================

function openRoleModal() {
  pendingRoleTarget = null;
  const roles = [
    { id: ROLES.PLAYER, name: 'Hráč', desc: 'Pouze čtení živého setlistu a stopek', dot: 'bg-neutral-400' },
    { id: ROLES.FRONTMAN, name: 'Frontman', desc: 'Skládání setu, řízení pódia a ad-hoc úpravy', dot: 'bg-amber-400' },
    { id: ROLES.KAPELNIK, name: 'Kapelník', desc: 'Plná správa kapel, sessions, repertoáru, záloh, QR a PINů', dot: 'bg-cyan-400' }
  ];

  const cardsHtml = roles
    .map((r) => {
      const active = state.currentRole === r.id;
      return (
        '<button type="button" onclick="prepareRoleSelection(\'' +
        r.id +
        '\')" ' +
        'class="w-full text-left p-3.5 rounded-xl border transition active:scale-[0.99] ' +
        (active ? 'bg-[#1D282C] border-cyan-500/70' : 'bg-[#1A1A1A] border-[#2C2C2C] hover:border-[#444]') +
        '">' +
        '<div class="flex items-center justify-between gap-2">' +
        '  <div class="flex items-center gap-2.5">' +
        '    <span class="w-3 h-3 rounded-full ' +
        r.dot +
        '"></span>' +
        '    <span class="font-extrabold text-sm text-white">' +
        r.name +
        '</span>' +
        '  </div>' +
        (active ? '<span class="text-[11px] font-bold text-cyan-300">Aktivní</span>' : '') +
        '</div>' +
        '<p class="text-xs text-neutral-400 mt-1">' +
        r.desc +
        '</p>' +
        '</button>'
      );
    })
    .join('');

  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">Přepnout roli</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400 hover:text-white flex items-center justify-center">✕</button>' +
    '  </div>' +
    '  <div class="space-y-2.5">' +
    cardsHtml +
    '</div>' +
    '  <div id="role-pin-box" class="hidden pt-2 border-t border-[#262626] space-y-2.5">' +
    '    <label id="pin-prompt-label" class="block text-xs font-bold text-neutral-300">Zadej PIN role</label>' +
    '    <form onsubmit="submitRolePinForm(event)" class="flex items-center gap-2">' +
    '      <input id="role-pin-input" type="password" inputmode="numeric" autocomplete="off" placeholder="PIN..." ' +
    '        class="flex-1 min-w-0 h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white text-lg font-mono tracking-widest focus:outline-none focus:border-cyan-400" />' +
    '      <button id="role-pin-submit-btn" type="submit" class="h-12 px-4 shrink-0 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black font-extrabold text-sm transition active:scale-95">Potvrdit</button>' +
    '    </form>' +
    '    <div id="role-pin-error" class="hidden text-xs font-semibold text-red-400"></div>' +
    '  </div>' +
    '</div>';

  openModal(html);
}

function prepareRoleSelection(roleId) {
  if (roleId === ROLES.PLAYER) {
    state.currentRole = ROLES.PLAYER;
    if (state.activeTab === 'editor' || state.activeTab === 'repertoire') {
      state.activeTab = 'stage';
    }
    saveState(state, false);
    closeModal();
    renderAll();
    showToast('Přepnuto do role Hráč (pouze čtení).', 'info');
    return;
  }

  pendingRoleTarget = roleId;
  const box = document.getElementById('role-pin-box');
  const label = document.getElementById('pin-prompt-label');
  const err = document.getElementById('role-pin-error');
  const input = document.getElementById('role-pin-input');

  if (box) box.classList.remove('hidden');
  if (label) label.textContent = 'Zadej PIN pro roli ' + getRoleLabel(roleId);
  if (err) err.classList.add('hidden');
  if (input) {
    input.value = '';
    input.focus();
  }
  updateRoleLockoutMessage();
}

function updateRoleLockoutMessage() {
  const err = document.getElementById('role-pin-error');
  const btn = document.getElementById('role-pin-submit-btn');
  if (!err) return;
  const now = Date.now();
  if (roleAuthLockoutUntil > now) {
    const secs = Math.ceil((roleAuthLockoutUntil - now) / 1000);
    err.textContent = 'Zadávání uzamčeno. Zkus to znovu za ' + secs + ' s.';
    err.classList.remove('hidden');
    if (btn) btn.disabled = true;
  } else if (btn) {
    btn.disabled = false;
  }
}

function startRoleLockoutTimer(seconds) {
  roleAuthLockoutUntil = Date.now() + (seconds || ROLE_LOCKOUT_SECONDS) * 1000;
  if (roleLockoutInterval) clearInterval(roleLockoutInterval);
  updateRoleLockoutMessage();
  roleLockoutInterval = setInterval(() => {
    if (Date.now() >= roleAuthLockoutUntil) {
      clearInterval(roleLockoutInterval);
      roleLockoutInterval = null;
      const err = document.getElementById('role-pin-error');
      const btn = document.getElementById('role-pin-submit-btn');
      if (err) err.classList.add('hidden');
      if (btn) btn.disabled = false;
    } else {
      updateRoleLockoutMessage();
    }
  }, 400);
}

async function submitRolePinForm(e) {
  e.preventDefault();
  if (!pendingRoleTarget) return;
  if (Date.now() < roleAuthLockoutUntil) {
    updateRoleLockoutMessage();
    return;
  }

  const input = document.getElementById('role-pin-input');
  const errEl = document.getElementById('role-pin-error');
  const btn = document.getElementById('role-pin-submit-btn');
  const enteredPin = input ? String(input.value || '').trim() : '';

  if (!enteredPin) return;

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Ověřuji...';
  }

  try {
    const bid = getActiveBandIdSafe();
    const res = await loginRoleOnServer(state, bid, pendingRoleTarget, enteredPin);

    if (!res || !res.ok) {
      if (res && (res.code === 429 || res.locked || res.errorCode === ERROR_CODES.PIN_LOCKED)) {
        startRoleLockoutTimer(res.retryAfterSec || ROLE_LOCKOUT_SECONDS);
        if (errEl) {
          errEl.textContent = res.error || 'Příliš mnoho chybných pokusů.';
          errEl.classList.remove('hidden');
        }
      } else {
        roleAuthAttempts++;
        if (errEl) {
          const left =
            res && typeof res.attemptsLeft === 'number'
              ? res.attemptsLeft
              : Math.max(0, ROLE_LOCKOUT_MAX_ATTEMPTS - roleAuthAttempts);
          errEl.textContent = ((res && res.error) ? res.error : 'Neplatný PIN.') + (left > 0 ? ' Zbývá pokusů: ' + left : '');
          errEl.classList.remove('hidden');
        }
      }
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Potvrdit';
      }
      return;
    }

    roleAuthAttempts = 0;
    roleAuthLockoutUntil = 0;
    state.currentRole = res.role || pendingRoleTarget;
    saveState(state, false);
    closeModal();
    showToast('Role ' + getRoleLabel(state.currentRole) + ' aktivována.', 'success');

    if (canUseServerSync(state, bid)) {
      await fetchPollFromServer(true, false);
      scheduleNextPoll();
    }
    renderAll();
  } catch (err) {
    if (errEl) {
      errEl.textContent = 'Chyba spojení: ' + (err.message || '');
      errEl.classList.remove('hidden');
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Potvrdit';
    }
  }
}

// =============================================================================
// TAB 1: PÓDIUM (ŽIVÉ HRANÍ + STOPKY + AD-HOC ÚPRAVY)
// =============================================================================

function getLiveSetElapsedSec(session) {
  if (!session || !session.liveState || !session.liveState.setStartTime) return 0;
  return Math.max(0, Math.floor((Date.now() - session.liveState.setStartTime) / 1000));
}

function getLiveSongElapsedSec(session) {
  if (!session || !session.liveState || !session.liveState.songStartTime) return 0;
  const ls = session.liveState;
  const endPoint = ls.songPausedAt ? ls.songPausedAt : Date.now();
  const rawMs = endPoint - ls.songStartTime - (ls.songAccumulatedPauseMs || 0);
  return Math.max(0, Math.floor(rawMs / 1000));
}

function getLiveBreakElapsedSec(session) {
  if (!session || !session.liveState || !session.liveState.breakStartTime) return 0;
  return Math.max(0, Math.floor((Date.now() - session.liveState.breakStartTime) / 1000));
}

function renderStageTab() {
  const session = getActiveSession();

  if (!session) {
    let roleHint = 'Čekej na spuštění koncertu Kapelníkem.';
    if (state.currentRole === ROLES.FRONTMAN) {
      roleHint = 'Požádej Kapelníka o založení nebo spuštění LIVE session v záložce Sessions.';
    } else if (isBandleader()) {
      roleHint = 'Přejdi do záložky Sessions a spusť naplánovanou session, nebo založ novou.';
    }

    return (
      '<div class="min-h-[60vh] flex items-center justify-center">' +
      '  <div class="w-full max-w-md bg-[#141414] border border-[#2A2A2A] rounded-2xl p-6 text-center space-y-4">' +
      '    <div class="w-14 h-14 mx-auto rounded-2xl bg-[#1D1D1D] border border-[#333] flex items-center justify-center text-2xl text-cyan-300">♫</div>' +
      '    <h2 class="text-xl font-black text-white">Není aktivní žádná session</h2>' +
      '    <p class="text-sm text-neutral-400 leading-relaxed">' +
      escapeHtml(roleHint) +
      '</p>' +
      '    <div class="pt-1 flex flex-col gap-2">' +
      '      <button type="button" onclick="switchTab(\'sessions\')" class="h-12 px-5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black font-extrabold text-sm transition active:scale-95">Otevřít Sessions &amp; Nastavení</button>' +
      '    </div>' +
      '  </div>' +
      '</div>'
    );
  }

  const ls = session.liveState || {};
  const sets = session.sets || [];
  const completedSets = sets.filter((s) => s.status === SET_STATUS.COMPLETED);

  let readOnlyBar = '';
  if (completedSets.length > 0) {
    const currentLabel = stageReadOnlySetNumber === null ? 'Aktuální dění' : '🔒 Set č. ' + stageReadOnlySetNumber;
    readOnlyBar =
      '<div class="flex items-center gap-2 overflow-x-auto pb-1 mb-3">' +
      '  <button type="button" onclick="selectStageReadOnlySet(null)" ' +
      '    class="h-10 px-3.5 rounded-xl text-xs font-bold shrink-0 border transition ' +
      (stageReadOnlySetNumber === null
        ? 'bg-cyan-500/20 border-cyan-500/60 text-cyan-300'
        : 'bg-[#161616] border-[#2A2A2A] text-neutral-400') +
      '">Živý stav</button>' +
      completedSets
        .map((cs) => {
          const active = stageReadOnlySetNumber === cs.setNumber;
          return (
            '<button type="button" onclick="selectStageReadOnlySet(' +
            cs.setNumber +
            ')" ' +
            'class="h-10 px-3.5 rounded-xl text-xs font-bold shrink-0 border transition ' +
            (active
              ? 'bg-amber-500/20 border-amber-500/60 text-amber-300'
              : 'bg-[#161616] border-[#2A2A2A] text-neutral-400') +
            '">🔒 Set č. ' +
            cs.setNumber +
            '</button>'
          );
        })
        .join('') +
      '  <span class="sr-only">' +
      escapeHtml(currentLabel) +
      '</span>' +
      '</div>';
  }

  if (stageReadOnlySetNumber !== null) {
    const roSet = completedSets.find((s) => s.setNumber === stageReadOnlySetNumber);
    if (roSet) {
      return readOnlyBar + renderReadOnlyCompletedSetCard(roSet);
    }
    stageReadOnlySetNumber = null;
  }

  const currentSet =
    sets.find((s) => s.setNumber === ls.currentSetNumber) ||
    sets.find((s) => s.status !== SET_STATUS.COMPLETED) ||
    null;

  if (ls.mode === LIVE_MODES.PREPARING || (!currentSet && ls.mode !== LIVE_MODES.PLAYING)) {
    const breakSec = getLiveBreakElapsedSec(session);
    if (!canEditStage()) {
      return (
        readOnlyBar +
        '<div class="min-h-[55vh] flex items-center justify-center">' +
        '  <div class="w-full max-w-md bg-[#141414] border border-amber-500/40 rounded-2xl p-6 text-center space-y-4">' +
        '    <div class="text-xs font-extrabold uppercase tracking-wider text-amber-400">Přestávka</div>' +
        '    <h2 class="text-2xl font-black text-white">Připravuje se další set…</h2>' +
        '    <div class="bg-[#0D0D0D] border border-[#262626] rounded-xl py-4 px-5">' +
        '      <div class="text-[11px] font-bold uppercase tracking-wider text-neutral-400">Délka pauzy</div>' +
        '      <div id="stage-break-timer" class="font-mono tabular-nums text-4xl font-black text-amber-300 mt-1">' +
        formatClock(breakSec) +
        '</div>' +
        '    </div>' +
        '    <p class="text-xs text-neutral-400">Jakmile Frontman nebo Kapelník setlist potvrdí, hned ho zde uvidíš.</p>' +
        '  </div>' +
        '</div>'
      );
    }

    return (
      readOnlyBar +
      '<div class="bg-[#141414] border border-amber-500/40 rounded-2xl p-5 space-y-4 text-center">' +
      '  <div class="text-xs font-extrabold uppercase tracking-wider text-amber-400">Pauza &amp; Příprava setlistu</div>' +
      '  <h2 class="text-xl font-black text-white">Připrav další set v Editoru</h2>' +
      (ls.breakStartTime
        ? '<div class="bg-[#0D0D0D] border border-[#262626] rounded-xl py-3 px-4 inline-block">' +
          '  <div class="text-[11px] font-bold text-neutral-400">Stopky pauzy</div>' +
          '  <div id="stage-break-timer" class="font-mono tabular-nums text-3xl font-black text-amber-300">' +
          formatClock(breakSec) +
          '</div>' +
          '</div>'
        : '') +
      '  <div>' +
      '    <button type="button" onclick="openEditorForNextSet()" class="w-full sm:w-auto h-12 px-6 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black font-extrabold text-sm transition active:scale-95">✎ Otevřít Editor setu</button>' +
      '  </div>' +
      '</div>'
    );
  }

  if (ls.mode !== LIVE_MODES.PLAYING) {
    const items = currentSet ? currentSet.items || [] : [];
    const estMin = Math.round(getSetEstimatedDurationSec(currentSet, session.bandId) / 60);
    const breakSec = getLiveBreakElapsedSec(session);

    return (
      readOnlyBar +
      '<div class="space-y-4">' +
      (ls.breakStartTime
        ? '<div class="bg-[#141414] border border-amber-500/40 rounded-2xl p-3.5 flex items-center justify-between">' +
          '  <span class="text-xs font-bold uppercase tracking-wider text-amber-300">Pauza běží</span>' +
          '  <span id="stage-break-timer" class="font-mono tabular-nums text-xl font-black text-amber-300">' +
          formatClock(breakSec) +
          '</span>' +
          '</div>'
        : '') +
      '  <div class="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-4 space-y-3">' +
      '    <div class="flex items-center justify-between gap-2">' +
      '      <div>' +
      '        <div class="text-xs font-bold uppercase tracking-wider text-cyan-400">Set č. ' +
      currentSet.setNumber +
      ' je připraven</div>' +
      '        <div class="text-xs text-neutral-400 mt-0.5">' +
      items.length +
      ' písní · Odhad ' +
      estMin +
      ' min</div>' +
      '      </div>' +
      '    </div>' +
      (canEditStage()
        ? '<div class="grid grid-cols-3 gap-2">' +
          '  <button type="button" onclick="startLiveSet(' +
          currentSet.setNumber +
          ')" ' +
          (items.length ? '' : 'disabled ') +
          '    class="col-span-2 h-14 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-black font-black text-base transition active:scale-95 flex items-center justify-center gap-2">' +
          '    ▶ Začít set č. ' +
          currentSet.setNumber +
          '  </button>' +
          '  <button type="button" onclick="editCurrentSetInEditor(' +
          currentSet.setNumber +
          ')" ' +
          '    class="col-span-1 h-14 rounded-xl bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-neutral-200 font-bold text-xs sm:text-sm transition active:scale-95">✏ Upravit set</button>' +
          '</div>'
        : '<div class="text-xs font-semibold text-neutral-400 bg-[#0F0F0F] border border-[#262626] rounded-xl px-3.5 py-2.5">Čeká se na spuštění setu Frontmanem nebo Kapelníkem.</div>') +
      '  </div>' +
      '  <div class="space-y-2">' +
      items
        .map(
          (it, idx) =>
            '<div class="bg-[#141414] border border-[#242424] rounded-xl p-3 flex items-center gap-3">' +
            '  <span class="text-xs font-mono text-neutral-500 w-6 text-right shrink-0">' +
            (idx + 1) +
            '.</span>' +
            '  <div class="min-w-0 flex-1">' +
            '    <div class="font-bold text-sm text-white">' +
            (it.number ? '<span class="text-cyan-300 font-mono mr-1.5">#' + escapeHtml(it.number) + '</span>' : '') +
            escapeHtml(it.title) +
            (it.isCustom ? ' <span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold">CUSTOM</span>' : '') +
            '    </div>' +
            (it.artist ? '<div class="text-xs text-neutral-400 mt-0.5">' + escapeHtml(it.artist) + '</div>' : '') +
            '  </div>' +
            '</div>'
        )
        .join('') +
      '  </div>' +
      '</div>'
    );
  }

  const items = currentSet ? currentSet.items || [] : [];
  const curIdx = Math.min(Math.max(0, Number(ls.currentSongIndex || 0)), Math.max(0, items.length - 1));
  const currentSong = items[curIdx] || null;
  let nextSong = null;
  for (let n = curIdx + 1; n < items.length; n++) {
    if (items[n].status !== ITEM_STATUS.SKIPPED) {
      nextSong = items[n];
      break;
    }
  }

  const setElapsed = getLiveSetElapsedSec(session);
  const songElapsed = getLiveSongElapsedSec(session);
  const isPaused = Boolean(ls.songPausedAt);
  const playedCount = items.filter((i) => i.status === ITEM_STATUS.PLAYED).length;
  const totalPlayable = items.filter((i) => i.status !== ITEM_STATUS.SKIPPED).length;

  let upcomingHtml = '';
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const isCurrent = i === curIdx;
    const isPlayed = it.status === ITEM_STATUS.PLAYED;
    const isSkipped = it.status === ITEM_STATUS.SKIPPED;
    const isUpcoming = i > curIdx && !isPlayed && !isSkipped;

    let cardCls = 'bg-[#141414] border-[#262626]';
    if (isCurrent) cardCls = 'bg-[#112328] border-cyan-500/70';
    else if (isPlayed) cardCls = 'bg-[#101010] border-[#1E1E1E] opacity-60';
    else if (isSkipped) cardCls = 'bg-[#121212] border-[#1F1F1F] opacity-45';

    upcomingHtml +=
      '<div class="rounded-xl border p-3.5 space-y-2 ' +
      cardCls +
      '">' +
      '  <div class="w-full">' +
      '    <div class="flex items-start justify-between gap-2">' +
      '      <div class="font-bold text-sm sm:text-base text-white leading-snug ' +
      (isPlayed || isSkipped ? 'line-through text-neutral-400' : '') +
      '">' +
      '        <span class="font-mono text-xs text-neutral-500 mr-1.5">' +
      (i + 1) +
      '.</span>' +
      (it.number ? '<span class="font-mono text-cyan-300 mr-1.5">#' + escapeHtml(it.number) + '</span>' : '') +
      escapeHtml(it.title) +
      (it.isCustom ? ' <span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold">CUSTOM</span>' : '') +
      '      </div>' +
      '      <div class="shrink-0 text-right font-mono text-xs tabular-nums">' +
      (isPlayed && it.actualDurationSec !== null
        ? '<span class="text-emerald-400">' + formatClock(it.actualDurationSec) + '</span>'
        : isSkipped
          ? '<span class="text-neutral-500">Přeskočeno</span>'
          : isCurrent
            ? '<span class="text-cyan-300 font-bold">Hraje se</span>'
            : '<span class="text-neutral-500">' + formatDurationMinSec(getItemEstimatedSec(it, session.bandId)) + '</span>') +
      '      </div>' +
      '    </div>' +
      (it.artist ? '<div class="text-xs text-neutral-400 mt-0.5">' + escapeHtml(it.artist) + '</div>' : '') +
      (it.note ? '<div class="text-xs text-amber-300/90 mt-1">Pozn.: ' + escapeHtml(it.note) + '</div>' : '') +
      '  </div>' +
      (canEditStage() && (isUpcoming || isCurrent)
        ? '<div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#222]">' +
          '  <button type="button" onclick="openAdhocInsertModal(' +
          i +
          ')" class="h-10 px-2.5 rounded-lg bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-xs font-bold text-cyan-300">+ Za ni</button>' +
          (isUpcoming
            ? '<button type="button" onclick="skipLiveSong(' +
              i +
              ')" class="h-10 px-2.5 rounded-lg bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-xs font-bold text-neutral-300">Přeskočit</button>' +
              '<button type="button" onclick="moveLiveSong(' +
              i +
              ', -1)" class="h-10 w-10 rounded-lg bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-xs font-bold text-neutral-200">↑</button>' +
              '<button type="button" onclick="moveLiveSong(' +
              i +
              ', 1)" class="h-10 w-10 rounded-lg bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-xs font-bold text-neutral-200">↓</button>' +
              '<button type="button" onclick="deleteLiveSong(' +
              i +
              ')" class="h-10 px-2.5 rounded-lg bg-red-950/50 hover:bg-red-900/60 border border-red-500/40 text-xs font-bold text-red-300 ml-auto">Smazat</button>'
            : '') +
          '</div>'
        : '') +
      '</div>';
  }

  return (
    readOnlyBar +
    '<div class="space-y-3.5">' +
    '  <div class="grid grid-cols-2 gap-2.5">' +
    '    <div class="bg-[#141414] border border-[#262626] rounded-2xl p-3">' +
    '      <div class="text-[11px] font-bold uppercase tracking-wider text-neutral-400">Set č. ' +
    currentSet.setNumber +
    ' (' +
    playedCount +
    '/' +
    totalPlayable +
    ')</div>' +
    '      <div id="stage-set-timer" class="font-mono tabular-nums text-2xl sm:text-3xl font-black text-white mt-0.5">' +
    formatClock(setElapsed) +
    '</div>' +
    '    </div>' +
    '    <div class="bg-[#141414] border ' +
    (isPaused ? 'border-amber-500/60' : 'border-[#262626]') +
    ' rounded-2xl p-3">' +
    '      <div class="flex items-center justify-between">' +
    '        <span class="text-[11px] font-bold uppercase tracking-wider text-neutral-400">Aktuální píseň</span>' +
    (isPaused ? '<span class="text-[10px] font-black px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300">PAUZA</span>' : '') +
    '      </div>' +
    '      <div id="stage-song-timer" class="font-mono tabular-nums text-2xl sm:text-3xl font-black ' +
    (isPaused ? 'text-amber-300' : 'text-cyan-300') +
    ' mt-0.5">' +
    formatClock(songElapsed) +
    '</div>' +
    '    </div>' +
    '  </div>' +
    (currentSong
      ? '<div class="live-active-card bg-[#0E1E22] border-2 border-cyan-400/80 rounded-2xl p-4 sm:p-5 space-y-2">' +
        '  <div class="flex items-center justify-between gap-2">' +
        '    <span class="text-[11px] font-black uppercase tracking-wider text-cyan-300">Právě hrajeme</span>' +
        (currentSong.number
          ? '<span class="font-mono text-2xl sm:text-3xl font-black text-cyan-300">#' + escapeHtml(currentSong.number) + '</span>'
          : '') +
        '  </div>' +
        '  <div class="text-2xl sm:text-3xl font-black text-white leading-tight">' +
        escapeHtml(currentSong.title) +
        '</div>' +
        (currentSong.artist
          ? '<div class="text-sm sm:text-base font-semibold text-neutral-300">' + escapeHtml(currentSong.artist) + '</div>'
          : '') +
        (currentSong.note
          ? '<div class="mt-2 px-3 py-2 rounded-xl bg-black/40 border border-cyan-500/30 text-xs sm:text-sm font-semibold text-amber-200">📝 ' +
            escapeHtml(currentSong.note) +
            '</div>'
          : '') +
        '</div>'
      : '') +
    (nextSong
      ? '<div class="bg-[#1C180A] border border-amber-400/60 rounded-2xl p-4 flex items-center justify-between gap-3">' +
        '  <div class="min-w-0 flex-1">' +
        '    <div class="text-[11px] font-extrabold uppercase tracking-wider text-amber-400">Následuje</div>' +
        '    <div class="text-lg sm:text-xl font-extrabold text-white truncate mt-0.5">' +
        escapeHtml(nextSong.title) +
        '</div>' +
        (nextSong.artist ? '<div class="text-xs text-neutral-300 truncate">' + escapeHtml(nextSong.artist) + '</div>' : '') +
        '  </div>' +
        (nextSong.number
          ? '<div class="font-mono text-3xl sm:text-4xl font-black text-amber-300 shrink-0">#' + escapeHtml(nextSong.number) + '</div>'
          : '') +
        '</div>'
      : '<div class="bg-[#141414] border border-[#262626] rounded-2xl px-4 py-3 text-xs font-bold text-neutral-400">Toto je poslední píseň v tomto setu.</div>') +
    (canEditStage()
      ? '<div class="space-y-2">' +
        '  <div class="flex items-stretch gap-2">' +
        '    <button type="button" onclick="completeCurrentSong()" class="flex-1 min-h-[3.75rem] px-4 rounded-2xl bg-cyan-500 hover:bg-cyan-400 text-black font-black text-base transition active:scale-[0.98]">' +
        (nextSong ? '✓ Další písnička (Dohráno)' : '✓ Dohráno – Ukončit set') +
        '    </button>' +
        '    <button type="button" onclick="stepBackSong()" title="Krok zpět" class="w-14 min-h-[3.75rem] shrink-0 rounded-2xl bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-neutral-200 font-black text-lg transition active:scale-95">↩</button>' +
        '  </div>' +
        '  <div class="grid grid-cols-2 gap-2">' +
        '    <button type="button" onclick="togglePauseCurrentSong()" class="h-12 rounded-xl bg-[#1A1A1A] hover:bg-[#242424] border border-[#333] text-xs sm:text-sm font-bold text-amber-300 transition active:scale-95">' +
        (isPaused ? '▶ Pokračovat ve hře' : '⏸ Pauza písně') +
        '    </button>' +
        '    <button type="button" onclick="confirmFinishSetEarly()" class="h-12 rounded-xl bg-red-950/50 hover:bg-red-900/60 border border-red-500/40 text-xs sm:text-sm font-bold text-red-300 transition active:scale-95">■ Ukončit set</button>' +
        '  </div>' +
        '</div>'
      : '') +
    '<div class="pt-2 space-y-2">' +
    '  <div class="flex items-center justify-between">' +
    '    <h3 class="text-xs font-extrabold uppercase tracking-wider text-neutral-400">Pořadí setu č. ' +
    currentSet.setNumber +
    '</h3>' +
    (canEditStage()
      ? '<button type="button" onclick="openAdhocInsertModal(' +
        (items.length - 1) +
        ')" class="h-10 px-3 rounded-xl bg-[#1A1A1A] hover:bg-[#242424] border border-cyan-500/50 text-xs font-bold text-cyan-300">+ Vložit píseň</button>'
      : '') +
    '  </div>' +
    '  <div class="space-y-2">' +
    upcomingHtml +
    '</div>' +
    '</div>' +
    '</div>'
  );
}

function renderReadOnlyCompletedSetCard(setObj) {
  const items = setObj.items || [];
  return (
    '<div class="bg-[#141414] border border-amber-500/40 rounded-2xl p-4 space-y-3">' +
    '  <div class="flex items-center justify-between gap-2">' +
    '    <div>' +
    '      <div class="text-sm font-black text-amber-300">🔒 Odehraný Set č. ' +
    setObj.setNumber +
    ' (Pouze čtení)</div>' +
    '      <div class="text-xs text-neutral-400 mt-0.5">Délka setu: ' +
    formatClock(setObj.durationSec || 0) +
    (setObj.breakBeforeSec ? ' · Pauza před: ' + formatClock(setObj.breakBeforeSec) : '') +
    '</div>' +
    '    </div>' +
    '  </div>' +
    '  <div class="space-y-2">' +
    items
      .map(
        (it, idx) =>
          '<div class="bg-[#0F0F0F] border border-[#242424] rounded-xl p-3 flex items-center justify-between gap-2">' +
          '  <div class="min-w-0">' +
          '    <div class="text-sm font-bold text-neutral-200">' +
          (idx + 1) +
          '. ' +
          (it.number ? '<span class="font-mono text-cyan-300 mr-1">#' + escapeHtml(it.number) + '</span>' : '') +
          escapeHtml(it.title) +
          '</div>' +
          (it.artist ? '<div class="text-xs text-neutral-400">' + escapeHtml(it.artist) + '</div>' : '') +
          '  </div>' +
          '  <div class="font-mono text-xs shrink-0 ' +
          (it.status === ITEM_STATUS.PLAYED ? 'text-emerald-400' : 'text-neutral-500') +
          '">' +
          (it.status === ITEM_STATUS.PLAYED && it.actualDurationSec !== null ? formatClock(it.actualDurationSec) : it.status) +
          '  </div>' +
          '</div>'
      )
      .join('') +
    '  </div>' +
    '</div>'
  );
}

function selectStageReadOnlySet(setNumber) {
  stageReadOnlySetNumber = setNumber;
  renderAllPreservingScroll();
}

function startLiveSet(setNumber) {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === setNumber);
  if (!setObj || !setObj.items.length) {
    showToast('Set neobsahuje žádné písně.', 'error');
    return;
  }

  const now = Date.now();
  const ls = session.liveState;
  const breakSec = ls.breakStartTime ? Math.max(0, Math.floor((now - ls.breakStartTime) / 1000)) : 0;

  setObj.status = SET_STATUS.PLAYING;
  setObj.startTime = now;
  setObj.breakBeforeSec = breakSec;
  setObj.items[0].status = ITEM_STATUS.PLAYING;
  setObj.items[0].startTime = now;

  ls.mode = LIVE_MODES.PLAYING;
  ls.currentSetNumber = setNumber;
  ls.currentSongIndex = 0;
  ls.setStartTime = now;
  ls.songStartTime = now;
  ls.songPausedAt = null;
  ls.songAccumulatedPauseMs = 0;
  ls.breakStartTime = null;

  stageReadOnlySetNumber = null;
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAll();
  scheduleNextPoll();
}

function editCurrentSetInEditor(setNumber) {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session) return;
  editorTargetSessionId = session.id;
  editorSelectedSetNumber = setNumber;
  editorReadOnlySetNumber = null;
  state.editorSearch = '';
  state.activeTab = 'editor';
  saveState(state, false);
  renderAll();
}

function openEditorForNextSet() {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session) return;
  editorTargetSessionId = session.id;
  const existingDraft = session.sets.find((s) => s.status !== SET_STATUS.COMPLETED);
  if (existingDraft) {
    editorSelectedSetNumber = existingDraft.setNumber;
  } else {
    const nextNum = session.sets.reduce((m, s) => Math.max(m, s.setNumber), 0) + 1;
    session.sets.push({
      id: uid('set'),
      setNumber: nextNum,
      status: SET_STATUS.DRAFT,
      startTime: null,
      endTime: null,
      durationSec: 0,
      breakBeforeSec: 0,
      items: []
    });
    editorSelectedSetNumber = nextNum;
  }
  editorReadOnlySetNumber = null;
  state.editorSearch = '';
  state.activeTab = 'editor';
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAll();
}

function togglePauseCurrentSong() {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session || session.liveState.mode !== LIVE_MODES.PLAYING) return;
  const ls = session.liveState;
  const setObj = session.sets.find((s) => s.setNumber === ls.currentSetNumber);
  const curItem = setObj && setObj.items[ls.currentSongIndex];

  const now = Date.now();
  if (ls.songPausedAt) {
    ls.songAccumulatedPauseMs = (ls.songAccumulatedPauseMs || 0) + (now - ls.songPausedAt);
    ls.songPausedAt = null;
  } else {
    ls.songPausedAt = now;
    if (curItem) curItem.wasPaused = true;
  }

  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function completeCurrentSong() {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session || session.liveState.mode !== LIVE_MODES.PLAYING) return;

  const ls = session.liveState;
  const setObj = session.sets.find((s) => s.setNumber === ls.currentSetNumber);
  if (!setObj) return;

  const now = Date.now();
  const curIdx = ls.currentSongIndex;
  const curItem = setObj.items[curIdx];
  if (curItem) {
    const pausedMs = (ls.songAccumulatedPauseMs || 0) + (ls.songPausedAt ? now - ls.songPausedAt : 0);
    const durSec = Math.max(1, Math.round((now - (ls.songStartTime || now) - pausedMs) / 1000));
    curItem.status = ITEM_STATUS.PLAYED;
    curItem.endTime = now;
    curItem.actualDurationSec = durSec;
  }

  let nextIdx = -1;
  for (let i = curIdx + 1; i < setObj.items.length; i++) {
    if (setObj.items[i].status !== ITEM_STATUS.SKIPPED) {
      nextIdx = i;
      break;
    }
  }

  if (nextIdx === -1) {
    finishCurrentSetInternal(session, setObj, now);
    return;
  }

  setObj.items[nextIdx].status = ITEM_STATUS.PLAYING;
  setObj.items[nextIdx].startTime = now;
  ls.currentSongIndex = nextIdx;
  ls.songStartTime = now;
  ls.songPausedAt = null;
  ls.songAccumulatedPauseMs = 0;

  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function stepBackSong() {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session || session.liveState.mode !== LIVE_MODES.PLAYING) return;
  const ls = session.liveState;
  const setObj = session.sets.find((s) => s.setNumber === ls.currentSetNumber);
  if (!setObj) return;

  let prevIdx = -1;
  for (let i = ls.currentSongIndex - 1; i >= 0; i--) {
    if (setObj.items[i].status === ITEM_STATUS.PLAYED) {
      prevIdx = i;
      break;
    }
  }
  if (prevIdx === -1) {
    showToast('Není žádná předchozí odehraná píseň k vrácení.', 'info');
    return;
  }

  const curItem = setObj.items[ls.currentSongIndex];
  if (curItem && curItem.status === ITEM_STATUS.PLAYING) {
    curItem.status = ITEM_STATUS.PENDING;
    curItem.startTime = null;
  }

  const now = Date.now();
  const prevItem = setObj.items[prevIdx];
  prevItem.status = ITEM_STATUS.PLAYING;
  prevItem.endTime = null;
  prevItem.actualDurationSec = null;
  prevItem.startTime = now;

  ls.currentSongIndex = prevIdx;
  ls.songStartTime = now;
  ls.songPausedAt = null;
  ls.songAccumulatedPauseMs = 0;

  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function confirmFinishSetEarly() {
  if (!canEditStage()) return;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Ukončit aktuální set?</h2>' +
    '  <p class="text-xs text-neutral-300 leading-relaxed">Aktuálně rozehraná a zbývající nedohrané písně zůstanou označené jako neodehrané (budou k dispozici pro další set). Spustí se stopky pauzy.</p>' +
    '  <div class="grid grid-cols-2 gap-2.5">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="finishCurrentSetConfirmed()" class="h-12 rounded-xl bg-red-600 hover:bg-red-500 text-white font-extrabold text-sm">Ano, ukončit set</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function finishCurrentSetConfirmed() {
  closeModal();
  const session = getActiveSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === session.liveState.currentSetNumber);
  if (!setObj) return;
  finishCurrentSetInternal(session, setObj, Date.now());
}

function finishCurrentSetInternal(session, setObj, now) {
  const ls = session.liveState;

  for (let i = 0; i < setObj.items.length; i++) {
    const it = setObj.items[i];
    if (it.status === ITEM_STATUS.PLAYING || it.status === ITEM_STATUS.PENDING) {
      it.status = ITEM_STATUS.UNPLAYED;
      it.endTime = null;
      it.actualDurationSec = null;
    }
  }

  setObj.status = SET_STATUS.COMPLETED;
  setObj.endTime = now;
  setObj.durationSec = ls.setStartTime ? Math.max(0, Math.floor((now - ls.setStartTime) / 1000)) : 0;

  ls.mode = LIVE_MODES.PREPARING;
  ls.setStartTime = null;
  ls.songStartTime = null;
  ls.songPausedAt = null;
  ls.songAccumulatedPauseMs = 0;
  ls.breakStartTime = now;

  const nextPlannedSet = session.sets.find(
    (s) => s.setNumber > setObj.setNumber && s.status !== SET_STATUS.COMPLETED && s.items.length > 0
  );
  if (nextPlannedSet) {
    nextPlannedSet.status = SET_STATUS.PUBLISHED;
    ls.currentSetNumber = nextPlannedSet.setNumber;
    ls.mode = LIVE_MODES.READY;
  } else {
    ls.currentSetNumber = setObj.setNumber + 1;
  }

  state.editorSearch = '';
  const historyRows = buildHistoryRowsForSet(session, setObj);
  recordStageAction(session, SYNC_OPS.LIVE_STATE, {
    type: SYNC_OPS.APPEND_HISTORY_SET,
    rows: historyRows
  });

  renderAll();
  scheduleNextPoll();
  showToast('Set č. ' + setObj.setNumber + ' ukončen. Běží stopky pauzy.', 'success');
}

function skipLiveSong(index) {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === session.liveState.currentSetNumber);
  if (!setObj || !setObj.items[index]) return;
  setObj.items[index].status = ITEM_STATUS.SKIPPED;
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function moveLiveSong(index, delta) {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session) return;
  const ls = session.liveState;
  const setObj = session.sets.find((s) => s.setNumber === ls.currentSetNumber);
  if (!setObj) return;
  const target = index + delta;
  if (target <= ls.currentSongIndex || target >= setObj.items.length) return;
  const temp = setObj.items[index];
  setObj.items[index] = setObj.items[target];
  setObj.items[target] = temp;
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function deleteLiveSong(index) {
  if (!canEditStage()) return;
  const session = getActiveSession();
  if (!session) return;
  const ls = session.liveState;
  const setObj = session.sets.find((s) => s.setNumber === ls.currentSetNumber);
  if (!setObj || index <= ls.currentSongIndex) return;
  setObj.items.splice(index, 1);
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function openAdhocInsertModal(afterIndex) {
  if (!canEditStage()) return;
  adhocInsertAfterIdx = Number(afterIndex);
  adhocSearchQuery = '';
  adhocModeTab = 'repertoire';
  renderAdhocInsertModalContent();
}

function renderAdhocInsertModalContent() {
  const session = getActiveSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === session.liveState.currentSetNumber);
  if (!setObj) return;

  const playedMap = getSessionPlayedSongMap(session);
  const inCurrentSetMap = {};
  setObj.items.forEach((it, idx) => {
    if (it.songId && it.status !== ITEM_STATUS.SKIPPED) {
      inCurrentSetMap[it.songId] = idx + 1;
    }
  });

  const allSongs = getBandSongs(session.bandId);
  let hiddenCount = 0;
  const q = stripDiacritics(adhocSearchQuery.trim());
  const words = q ? q.split(/\s+/) : [];

  const filtered = allSongs.filter((s) => {
    const isUnavailable = Boolean(playedMap[s.id] || inCurrentSetMap[s.id]);
    if (isUnavailable) hiddenCount++;
    if (state.adhocHidePlayed && isUnavailable) return false;

    if (words.length) {
      const hay = stripDiacritics(s.number + ' ' + s.title + ' ' + s.artist + ' ' + s.genre);
      for (let w = 0; w < words.length; w++) {
        if (hay.indexOf(words[w]) === -1) return false;
      }
    }
    return true;
  });

  const listHtml = filtered.length
    ? filtered
        .map((s) => {
          const playedSetNum = playedMap[s.id];
          const curPos = inCurrentSetMap[s.id];
          let statusBadge = '';
          if (playedSetNum) {
            statusBadge =
              playedSetNum === setObj.setNumber
                ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-300 font-bold">Odehráno v tomto setu</span>'
                : '<span class="text-[10px] px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-300 font-bold">Odehráno v Setu č. ' +
                  playedSetNum +
                  '</span>';
          } else if (curPos) {
            statusBadge =
              '<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold">Už v aktuálním setu (pozice ' +
              curPos +
              '.)</span>';
          }

          return (
            '<button type="button" onclick="handleAdhocPickSong(\'' +
            s.id +
            '\')" ' +
            'class="w-full text-left p-3 rounded-xl bg-[#1A1A1A] hover:bg-[#232323] border border-[#2C2C2C] transition active:scale-[0.99]">' +
            '<div class="flex items-center justify-between gap-2">' +
            '  <div class="font-bold text-sm text-white">' +
            (s.number ? '<span class="font-mono text-cyan-300 mr-1.5">#' + escapeHtml(s.number) + '</span>' : '') +
            escapeHtml(s.title) +
            '  </div>' +
            statusBadge +
            '</div>' +
            (s.artist ? '<div class="text-xs text-neutral-400 mt-0.5">' + escapeHtml(s.artist) + '</div>' : '') +
            '</button>'
          );
        })
        .join('')
    : '<div class="text-center py-6 text-xs text-neutral-500">Žádné odpovídající písně.</div>';

  const html =
    '<div class="p-4 sm:p-5 space-y-3">' +
    '  <div class="flex items-center justify-between gap-2">' +
    '    <h2 class="text-base sm:text-lg font-extrabold text-white">Vložit píseň do setu</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400 hover:text-white flex items-center justify-center">✕</button>' +
    '  </div>' +
    '  <div class="grid grid-cols-2 gap-2">' +
    '    <button type="button" onclick="switchAdhocMode(\'repertoire\')" class="h-11 rounded-xl font-bold text-xs ' +
    (adhocModeTab === 'repertoire' ? 'bg-cyan-500 text-black' : 'bg-[#1E1E1E] text-neutral-300') +
    '">Z repertoáru</button>' +
    '    <button type="button" onclick="switchAdhocMode(\'custom\')" class="h-11 rounded-xl font-bold text-xs ' +
    (adhocModeTab === 'custom' ? 'bg-amber-400 text-black' : 'bg-[#1E1E1E] text-neutral-300') +
    '">+ CUSTOM píseň</button>' +
    '  </div>' +
    (adhocModeTab === 'repertoire'
      ? '<div class="modal-search-pin-bar sticky top-0 z-10 bg-[#141414] pt-1 pb-2 space-y-2">' +
        '  <div class="relative flex items-center">' +
        '    <input id="adhoc-search-input" type="text" value="' +
        escapeHtml(adhocSearchQuery) +
        '" oninput="onAdhocSearchInput(this.value)" onfocus="pinElementUnderHeader(this)" placeholder="Hledat číslo, název, interpreta..." ' +
        '      class="modal-search-pin-input w-full h-12 pl-3.5 pr-11 rounded-xl bg-[#0D0D0D] border border-[#333] text-white focus:outline-none focus:border-cyan-400" />' +
        (adhocSearchQuery
          ? '<button type="button" onclick="clearAdhocSearch()" class="absolute right-2 w-8 h-8 rounded-lg bg-[#262626] text-neutral-300 hover:text-white flex items-center justify-center text-xs font-bold">✕</button>'
          : '') +
        '  </div>' +
        '  <label class="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer select-none">' +
        '    <input type="checkbox" ' +
        (state.adhocHidePlayed ? 'checked' : '') +
        ' onchange="toggleAdhocHidePlayed(this.checked)" class="w-4 h-4 accent-cyan-500" />' +
        '    <span>Skrýt odehrané a v setu (' +
        hiddenCount +
        ')</span>' +
        '  </label>' +
        '</div>' +
        '<div id="adhoc-rep-list" class="space-y-2 min-h-[220px]">' +
        listHtml +
        '</div>'
      : '<form onsubmit="submitAdhocCustomForm(event)" class="space-y-3 pt-1">' +
        '  <div><label class="block text-xs font-bold text-neutral-300 mb-1">Název písně *</label>' +
        '  <input id="adhoc-custom-title" type="text" required class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white focus:outline-none focus:border-amber-400" /></div>' +
        '  <div><label class="block text-xs font-bold text-neutral-300 mb-1">Interpret (volitelné)</label>' +
        '  <input id="adhoc-custom-artist" type="text" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white focus:outline-none focus:border-amber-400" /></div>' +
        '  <div><label class="block text-xs font-bold text-neutral-300 mb-1">Poznámka k aranži</label>' +
        '  <input id="adhoc-custom-note" type="text" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white focus:outline-none focus:border-amber-400" /></div>' +
        '  <button type="submit" class="w-full h-12 rounded-xl bg-amber-400 hover:bg-amber-300 text-black font-extrabold text-sm">Vložit CUSTOM píseň</button>' +
        '</form>') +
    '</div>';

  openModal(html);
}

function switchAdhocMode(mode) {
  adhocModeTab = mode;
  renderAdhocInsertModalContent();
}

function onAdhocSearchInput(val) {
  adhocSearchQuery = val;
  const inpPos = document.getElementById('adhoc-search-input');
  const pos = inpPos ? inpPos.selectionStart : null;
  renderAdhocInsertModalContent();
  const restored = document.getElementById('adhoc-search-input');
  if (restored) {
    restored.focus({ preventScroll: true });
    if (pos !== null) restored.setSelectionRange(pos, pos);
  }
}

function clearAdhocSearch() {
  adhocSearchQuery = '';
  renderAdhocInsertModalContent();
}

function toggleAdhocHidePlayed(checked) {
  state.adhocHidePlayed = Boolean(checked);
  saveState(state, false);
  renderAdhocInsertModalContent();
}

function handleAdhocPickSong(songId) {
  const session = getActiveSession();
  if (!session) return;
  const song = state.songs.find((s) => s.id === songId);
  if (!song) return;

  const existing = findSongLocationInSession(session, songId, null);
  if (existing) {
    const html =
      '<div class="p-5 space-y-4">' +
      '  <h2 class="text-base font-extrabold text-white">Píseň už je v této session zařazena</h2>' +
      '  <p class="text-xs text-neutral-300 leading-relaxed">Píseň <strong>' +
      escapeHtml(song.title) +
      '</strong> už je v Setu č. ' +
      existing.setNumber +
      '.</p>' +
      '  <div class="space-y-2">' +
      '    <button type="button" onclick="confirmAdhocInsertSong(\'' +
      song.id +
      '\', false)" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Zduplikovat (přidat i sem)</button>' +
      (existing.status === ITEM_STATUS.PENDING
        ? '<button type="button" onclick="confirmAdhocInsertSong(\'' +
          song.id +
          '\', true)" class="w-full h-12 rounded-xl bg-amber-400 text-black font-extrabold text-sm">Přesunout (smazat z původního setu)</button>'
        : '') +
      '    <button type="button" onclick="renderAdhocInsertModalContent()" class="w-full h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Nepřidávat (zpět)</button>' +
      '  </div>' +
      '</div>';
    openModal(html);
    return;
  }

  confirmAdhocInsertSong(songId, false);
}

function confirmAdhocInsertSong(songId, moveFromExisting) {
  const session = getActiveSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === session.liveState.currentSetNumber);
  const song = state.songs.find((s) => s.id === songId);
  if (!setObj || !song) return;

  if (moveFromExisting) {
    for (let i = 0; i < session.sets.length; i++) {
      const st = session.sets[i];
      st.items = st.items.filter((it, idx) => {
        if (st.setNumber === setObj.setNumber && idx <= session.liveState.currentSongIndex) return true;
        return !(it.songId === songId && it.status === ITEM_STATUS.PENDING);
      });
    }
  }

  const newItem = {
    id: uid('item'),
    songId: song.id,
    playlistId: song.playlistId,
    number: song.number,
    title: song.title,
    artist: song.artist,
    note: song.note || '',
    isCustom: false,
    estimatedSec: getSmartSongDurationInfo(song.id, song.durationSec, session.bandId).seconds,
    status: ITEM_STATUS.PENDING,
    actualDurationSec: null,
    startTime: null,
    endTime: null,
    wasPaused: false
  };

  const insertPos = Math.min(setObj.items.length, Math.max(session.liveState.currentSongIndex + 1, adhocInsertAfterIdx + 1));
  setObj.items.splice(insertPos, 0, newItem);

  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  closeModal();
  renderAllPreservingScroll();
  showToast('Píseň "' + song.title + '" vložena do setu.', 'success');
}

function submitAdhocCustomForm(e) {
  e.preventDefault();
  const title = String(document.getElementById('adhoc-custom-title').value || '').trim();
  const artist = String(document.getElementById('adhoc-custom-artist').value || '').trim();
  const note = String(document.getElementById('adhoc-custom-note').value || '').trim();
  if (!title) return;

  const session = getActiveSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === session.liveState.currentSetNumber);
  if (!setObj) return;

  const insertPos = Math.min(setObj.items.length, Math.max(session.liveState.currentSongIndex + 1, adhocInsertAfterIdx + 1));
  setObj.items.splice(insertPos, 0, {
    id: uid('custom'),
    songId: null,
    playlistId: '',
    number: '',
    title,
    artist,
    note,
    isCustom: true,
    estimatedSec: 210,
    status: ITEM_STATUS.PENDING,
    actualDurationSec: null,
    startTime: null,
    endTime: null,
    wasPaused: false
  });

  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  closeModal();
  renderAllPreservingScroll();
  showToast('CUSTOM píseň vložena do setu.', 'success');
}

// =============================================================================
// TAB 2: EDITOR SETLISTU
// =============================================================================

function getEditorTargetSession() {
  if (editorTargetSessionId) {
    const s = getSessionById(editorTargetSessionId);
    if (s && s.bandId === getActiveBandIdSafe() && s.status !== SESSION_STATUS.CLOSED) return s;
  }
  const active = getActiveSession();
  if (active) {
    editorTargetSessionId = active.id;
    return active;
  }
  return null;
}

function renderEditorTab() {
  const session = getEditorTargetSession();
  if (!session) {
    return (
      '<div class="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-6 text-center space-y-3">' +
      '  <h2 class="text-lg font-extrabold text-white">Není vybrána žádná session pro Editor</h2>' +
      '  <p class="text-xs text-neutral-400">Založ novou session nebo klikni na "✏ Upravit sety" u naplánované session v záložce Sessions.</p>' +
      '  <button type="button" onclick="switchTab(\'sessions\')" class="h-12 px-5 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Přejít do Sessions</button>' +
      '</div>'
    );
  }

  if (!session.sets.length) {
    session.sets.push({
      id: uid('set'),
      setNumber: 1,
      status: SET_STATUS.DRAFT,
      startTime: null,
      endTime: null,
      durationSec: 0,
      breakBeforeSec: 0,
      items: []
    });
  }

  const isPlannedMode = session.status === SESSION_STATUS.PLANNED;
  const completedSets = session.sets.filter((s) => s.status === SET_STATUS.COMPLETED);
  const editableSets = session.sets.filter((s) => s.status !== SET_STATUS.COMPLETED);

  if (!editableSets.some((s) => s.setNumber === editorSelectedSetNumber)) {
    editorSelectedSetNumber = editableSets.length ? editableSets[0].setNumber : session.sets[0].setNumber;
  }

  const activeDraftSet = session.sets.find((s) => s.setNumber === editorSelectedSetNumber) || session.sets[0];
  const playlists = getActiveBandPlaylists();
  if (!editorSourcePlaylistId || !playlists.some((p) => p.id === editorSourcePlaylistId)) {
    editorSourcePlaylistId =
      session.playlistId && playlists.some((p) => p.id === session.playlistId)
        ? session.playlistId
        : playlists[0]
          ? playlists[0].id
          : DEFAULT_PLAYLIST_ID;
  }

  const setTabsHtml =
    '<div class="flex items-center gap-2 overflow-x-auto pb-1">' +
    session.sets
      .map((st) => {
        const isCompleted = st.status === SET_STATUS.COMPLETED;
        const isSelected =
          editorReadOnlySetNumber !== null ? editorReadOnlySetNumber === st.setNumber : editorSelectedSetNumber === st.setNumber;

        if (isCompleted) {
          return (
            '<button type="button" onclick="selectEditorSet(' +
            st.setNumber +
            ', true)" ' +
            'class="h-10 px-3 rounded-xl text-xs font-bold shrink-0 border transition ' +
            (isSelected ? 'bg-amber-500/20 border-amber-500/60 text-amber-300' : 'bg-[#171717] border-[#2A2A2A] text-neutral-400') +
            '">🔒 Set č. ' +
            st.setNumber +
            '</button>'
          );
        }
        return (
          '<button type="button" onclick="selectEditorSet(' +
          st.setNumber +
          ', false)" ' +
          'class="h-10 px-3.5 rounded-xl text-xs font-bold shrink-0 border transition ' +
          (isSelected ? 'bg-cyan-500/20 border-cyan-500/60 text-cyan-300' : 'bg-[#171717] border-[#2A2A2A] text-neutral-300') +
          '">Set č. ' +
          st.setNumber +
          ' (' +
          st.items.length +
          ')</button>'
        );
      })
      .join('') +
    '  <button type="button" onclick="addNextSetInEditor()" class="h-10 px-3 rounded-xl bg-[#1C1C1C] hover:bg-[#262626] border border-[#333] text-xs font-bold text-cyan-300 shrink-0">+ Další set</button>' +
    '</div>';

  if (editorReadOnlySetNumber !== null) {
    const ro = completedSets.find((s) => s.setNumber === editorReadOnlySetNumber);
    if (ro) {
      return '<div class="space-y-3">' + setTabsHtml + renderReadOnlyCompletedSetCard(ro) + '</div>';
    }
    editorReadOnlySetNumber = null;
  }

  const playedMap = getSessionPlayedSongMap(session);
  const q = stripDiacritics(state.editorSearch.trim());
  const words = q ? q.split(/\s+/) : [];
  const playlistSongs = getBandSongs(session.bandId, editorSourcePlaylistId);

  const visibleSongs = playlistSongs.filter((s) => {
    if (state.editorHidePlayed && playedMap[s.id]) return false;
    if (words.length) {
      const hay = stripDiacritics(s.number + ' ' + s.title + ' ' + s.artist + ' ' + s.genre);
      for (let w = 0; w < words.length; w++) {
        if (hay.indexOf(words[w]) === -1) return false;
      }
    }
    return true;
  });

  const draftSongs = activeDraftSet ? activeDraftSet.items || [] : [];
  const draftEstMin = Math.round(getSetEstimatedDurationSec(activeDraftSet, session.bandId) / 60);

  const repertoirePaneHtml =
    '<div class="space-y-3">' +
    '  <div class="flex items-center gap-2">' +
    '    <select onchange="changeEditorSourcePlaylist(this.value)" class="stage-select-input flex-1 h-11 px-3 rounded-xl bg-[#141414] border border-[#2C2C2C] text-sm font-bold text-white focus:outline-none focus:border-cyan-400">' +
    playlists
      .map(
        (pl) =>
          '<option value="' +
          escapeHtml(pl.id) +
          '" ' +
          (pl.id === editorSourcePlaylistId ? 'selected' : '') +
          '>' +
          escapeHtml(pl.name) +
          '</option>'
      )
      .join('') +
    '    </select>' +
    '  </div>' +
    '  <div class="search-pin-bar sticky top-[var(--header-height,58px)] z-20 bg-[#0A0A0A]/95 backdrop-blur-md py-1.5 space-y-2">' +
    '    <div class="relative flex items-center">' +
    '      <input id="editor-search-input" type="text" value="' +
    escapeHtml(state.editorSearch) +
    '" oninput="onEditorSearchInput(this.value)" onfocus="pinElementUnderHeader(this)" placeholder="Hledat číslo, název, interpreta..." ' +
    '        class="search-pin-input w-full h-12 pl-3.5 pr-11 rounded-xl bg-[#141414] border border-[#333] text-white focus:outline-none focus:border-cyan-400" />' +
    (state.editorSearch
      ? '<button type="button" onclick="clearEditorSearch()" class="absolute right-2 w-8 h-8 rounded-lg bg-[#262626] text-neutral-300 hover:text-white flex items-center justify-center text-xs font-bold">✕</button>'
      : '') +
    '    </div>' +
    '    <label class="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer select-none">' +
    '      <input type="checkbox" ' +
    (state.editorHidePlayed ? 'checked' : '') +
    ' onchange="toggleEditorHidePlayed(this.checked)" class="w-4 h-4 accent-cyan-500" />' +
    '      <span>Skrýt již odehrané</span>' +
    '    </label>' +
    '  </div>' +
    '  <div id="editor-repertoire-list" class="space-y-2 min-h-[240px]">' +
    (visibleSongs.length
      ? visibleSongs
          .map((s) => {
            const playedInSet = playedMap[s.id];
            const alreadyInThisDraft = draftSongs.some((it) => it.songId === s.id);
            const smart = getSmartSongDurationInfo(s.id, s.durationSec, session.bandId);

            return (
              '<button type="button" onclick="addSongToEditorDraft(\'' +
              s.id +
              '\')" ' +
              'class="w-full text-left p-3 rounded-xl border transition active:scale-[0.99] ' +
              (playedInSet
                ? 'bg-[#101010] border-[#222] opacity-55'
                : alreadyInThisDraft
                  ? 'bg-[#112025] border-cyan-500/50'
                  : 'bg-[#141414] hover:bg-[#1B1B1B] border-[#262626]') +
              '">' +
              '<div class="flex items-start justify-between gap-2">' +
              '  <div class="font-bold text-sm text-white leading-snug ' +
              (playedInSet ? 'line-through text-neutral-400' : '') +
              '">' +
              (s.number ? '<span class="font-mono text-cyan-300 mr-1.5">#' + escapeHtml(s.number) + '</span>' : '') +
              escapeHtml(s.title) +
              '  </div>' +
              '  <div class="shrink-0 flex items-center gap-1.5">' +
              (playedInSet
                ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-300 font-bold">Set č. ' +
                  playedInSet +
                  '</span>'
                : '') +
              (alreadyInThisDraft
                ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 font-bold">V setu</span>'
                : '') +
              '    <span class="font-mono text-[11px] text-neutral-500">' +
              formatDurationMinSec(smart.seconds) +
              '</span>' +
              '  </div>' +
              '</div>' +
              (s.artist ? '<div class="text-xs text-neutral-400 mt-0.5">' + escapeHtml(s.artist) + '</div>' : '') +
              '</button>'
            );
          })
          .join('')
      : '<div class="text-center py-8 text-xs text-neutral-500 bg-[#121212] border border-[#222] rounded-xl">Žádné skladby k zobrazení.</div>') +
    '  </div>' +
    '</div>';

  const setOrderPaneHtml =
    '<div class="space-y-3">' +
    '  <div class="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-3.5 space-y-2.5">' +
    '    <div class="flex items-center justify-between gap-2">' +
    '      <div class="text-xs font-bold text-neutral-300">Vybráno: <span class="text-white font-black">' +
    draftSongs.length +
    '</span> písní | Odhad času: <span class="text-cyan-300 font-black">' +
    draftEstMin +
    ' min</span></div>' +
    '      <button type="button" onclick="openEditorCustomSongModal()" class="h-10 px-3 rounded-xl bg-[#1E1E1E] hover:bg-[#282828] border border-amber-500/40 text-xs font-bold text-amber-300">+ CUSTOM</button>' +
    '    </div>' +
    (isPlannedMode
      ? '<div class="text-[11px] font-semibold text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded-xl px-3 py-2">Režim PLÁN: Úpravy se ukládají do naplánované session bez spuštění LIVE koncertu.</div>'
      : '<button type="button" onclick="confirmPublishEditorSet()" ' +
        (draftSongs.length ? '' : 'disabled ') +
        '  class="w-full h-12 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-black font-extrabold text-sm transition active:scale-95">✓ Potvrdit a odeslat set kapele</button>') +
    '  </div>' +
    '  <div id="editor-set-list" class="space-y-2">' +
    (draftSongs.length
      ? draftSongs
          .map((it, idx) => {
            const est = getItemEstimatedSec(it, session.bandId);
            return (
              '<div class="bg-[#141414] border border-[#262626] rounded-xl p-3 space-y-2">' +
              '  <div class="flex items-start justify-between gap-2">' +
              '    <div class="font-bold text-sm text-white leading-snug">' +
              '      <span class="font-mono text-xs text-neutral-500 mr-1.5">' +
              (idx + 1) +
              '.</span>' +
              (it.number ? '<span class="font-mono text-cyan-300 mr-1.5">#' + escapeHtml(it.number) + '</span>' : '') +
              escapeHtml(it.title) +
              (it.isCustom ? ' <span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold">CUSTOM</span>' : '') +
              '    </div>' +
              '    <span class="font-mono text-xs text-neutral-400 shrink-0">' +
              formatDurationMinSec(est) +
              '</span>' +
              '  </div>' +
              (it.artist ? '<div class="text-xs text-neutral-400">' + escapeHtml(it.artist) + '</div>' : '') +
              '  <div class="flex items-center gap-1.5 pt-1 border-t border-[#222]">' +
              '    <button type="button" onclick="moveDraftItem(' +
              idx +
              ', -1)" class="h-10 w-10 rounded-lg bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">↑</button>' +
              '    <button type="button" onclick="moveDraftItem(' +
              idx +
              ', 1)" class="h-10 w-10 rounded-lg bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">↓</button>' +
              '    <button type="button" onclick="removeDraftItem(' +
              idx +
              ')" class="h-10 px-3 rounded-lg bg-red-950/50 border border-red-500/40 text-xs font-bold text-red-300 ml-auto">Smazat</button>' +
              '  </div>' +
              '</div>'
            );
          })
          .join('')
      : '<div class="text-center py-8 text-xs text-neutral-500 bg-[#121212] border border-[#222] rounded-xl">Set je zatím prázdný. Vyber písně z repertoáru.</div>') +
    '  </div>' +
    '</div>';

  return (
    '<div class="space-y-3">' +
    '  <div class="flex items-center justify-between gap-2">' +
    '    <div class="text-xs font-bold text-neutral-400 truncate">Session: <span class="text-white">' +
    escapeHtml(session.name) +
    '</span></div>' +
    (isPlannedMode ? '<span class="text-[11px] font-extrabold px-2 py-0.5 rounded bg-amber-500/20 text-amber-300">PLÁN</span>' : '') +
    '  </div>' +
    setTabsHtml +
    '  <div class="md:hidden grid grid-cols-2 gap-2">' +
    '    <button type="button" onclick="switchEditorMobilePane(\'repertoire\')" class="h-11 rounded-xl text-xs font-extrabold ' +
    (state.editorMobilePane === 'repertoire' ? 'bg-cyan-500 text-black' : 'bg-[#171717] border border-[#2C2C2C] text-neutral-300') +
    '">Repertoár</button>' +
    '    <button type="button" onclick="switchEditorMobilePane(\'set\')" class="h-11 rounded-xl text-xs font-extrabold ' +
    (state.editorMobilePane === 'set' ? 'bg-cyan-500 text-black' : 'bg-[#171717] border border-[#2C2C2C] text-neutral-300') +
    '">Pořadí v setu (' +
    draftSongs.length +
    ')</button>' +
    '  </div>' +
    '  <div class="hidden md:grid md:grid-cols-2 md:gap-4 md:items-start">' +
    '    <div>' +
    repertoirePaneHtml +
    '</div>' +
    '    <div>' +
    setOrderPaneHtml +
    '</div>' +
    '  </div>' +
    '  <div class="md:hidden">' +
    (state.editorMobilePane === 'repertoire' ? repertoirePaneHtml : setOrderPaneHtml) +
    '  </div>' +
    '</div>'
  );
}

function switchEditorMobilePane(pane) {
  state.editorMobilePane = pane;
  saveState(state, false);
  renderAll();
}

function selectEditorSet(setNumber, isReadOnly) {
  if (isReadOnly) {
    editorReadOnlySetNumber = setNumber;
  } else {
    editorReadOnlySetNumber = null;
    editorSelectedSetNumber = setNumber;
  }
  renderAll();
}

function addNextSetInEditor() {
  const session = getEditorTargetSession();
  if (!session) return;
  const maxNum = session.sets.reduce((m, s) => Math.max(m, s.setNumber), 0);
  const nextNum = maxNum + 1;
  session.sets.push({
    id: uid('set'),
    setNumber: nextNum,
    status: SET_STATUS.DRAFT,
    startTime: null,
    endTime: null,
    durationSec: 0,
    breakBeforeSec: 0,
    items: []
  });
  editorReadOnlySetNumber = null;
  editorSelectedSetNumber = nextNum;
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAll();
}

function changeEditorSourcePlaylist(plId) {
  editorSourcePlaylistId = plId;
  renderAllPreservingScroll();
}

function onEditorSearchInput(val) {
  state.editorSearch = val;
  saveState(state, false);
  renderAllPreservingScroll();
}

function clearEditorSearch() {
  state.editorSearch = '';
  saveState(state, false);
  renderAllPreservingScroll();
}

function toggleEditorHidePlayed(checked) {
  state.editorHidePlayed = Boolean(checked);
  saveState(state, false);
  renderAllPreservingScroll();
}

function addSongToEditorDraft(songId) {
  const session = getEditorTargetSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === editorSelectedSetNumber);
  const song = state.songs.find((s) => s.id === songId);
  if (!setObj || !song) return;

  const existing = findSongLocationInSession(session, songId, null);
  if (existing) {
    const html =
      '<div class="p-5 space-y-4">' +
      '  <h2 class="text-base font-extrabold text-white">Píseň ' +
      escapeHtml(song.title) +
      ' už je v této session zařazena</h2>' +
      '  <p class="text-xs text-neutral-300">Nachází se v Setu č. ' +
      existing.setNumber +
      '.</p>' +
      '  <div class="space-y-2">' +
      '    <button type="button" onclick="confirmAddSongToEditor(\'' +
      song.id +
      '\', false)" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Zduplikovat</button>' +
      (existing.status === ITEM_STATUS.PENDING
        ? '<button type="button" onclick="confirmAddSongToEditor(\'' +
          song.id +
          '\', true)" class="w-full h-12 rounded-xl bg-amber-400 text-black font-extrabold text-sm">Přesunout (smazat z původního setu)</button>'
        : '') +
      '    <button type="button" onclick="closeModal()" class="w-full h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Nepřidávat</button>' +
      '  </div>' +
      '</div>';
    openModal(html);
    return;
  }

  confirmAddSongToEditor(songId, false);
}

function confirmAddSongToEditor(songId, moveFromExisting) {
  closeModal();
  const session = getEditorTargetSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === editorSelectedSetNumber);
  const song = state.songs.find((s) => s.id === songId);
  if (!setObj || !song) return;

  if (moveFromExisting) {
    for (let i = 0; i < session.sets.length; i++) {
      if (session.sets[i].status === SET_STATUS.COMPLETED) continue;
      session.sets[i].items = session.sets[i].items.filter((it) => !(it.songId === songId && it.status === ITEM_STATUS.PENDING));
    }
  }

  setObj.items.push({
    id: uid('item'),
    songId: song.id,
    playlistId: song.playlistId,
    number: song.number,
    title: song.title,
    artist: song.artist,
    note: song.note || '',
    isCustom: false,
    estimatedSec: getSmartSongDurationInfo(song.id, song.durationSec, session.bandId).seconds,
    status: ITEM_STATUS.PENDING,
    actualDurationSec: null,
    startTime: null,
    endTime: null,
    wasPaused: false
  });

  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
  showToast('Přidáno do Setu č. ' + setObj.setNumber + '.', 'success');
}

function openEditorCustomSongModal() {
  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">Vlastní (CUSTOM) píseň</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <form onsubmit="submitEditorCustomSong(event)" class="space-y-3">' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Název *</label>' +
    '    <input id="ed-custom-title" type="text" required class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Interpret (volitelné)</label>' +
    '    <input id="ed-custom-artist" type="text" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Poznámka</label>' +
    '    <input id="ed-custom-note" type="text" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <button type="submit" class="w-full h-12 rounded-xl bg-amber-400 text-black font-extrabold text-sm">Přidat do setu</button>' +
    '  </form>' +
    '</div>';
  openModal(html);
}

function submitEditorCustomSong(e) {
  e.preventDefault();
  const title = String(document.getElementById('ed-custom-title').value || '').trim();
  const artist = String(document.getElementById('ed-custom-artist').value || '').trim();
  const note = String(document.getElementById('ed-custom-note').value || '').trim();
  if (!title) return;

  const session = getEditorTargetSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === editorSelectedSetNumber);
  if (!setObj) return;

  setObj.items.push({
    id: uid('custom'),
    songId: null,
    playlistId: '',
    number: '',
    title,
    artist,
    note,
    isCustom: true,
    estimatedSec: 210,
    status: ITEM_STATUS.PENDING,
    actualDurationSec: null,
    startTime: null,
    endTime: null,
    wasPaused: false
  });

  closeModal();
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function moveDraftItem(index, delta) {
  const session = getEditorTargetSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === editorSelectedSetNumber);
  if (!setObj) return;
  const target = index + delta;
  if (target < 0 || target >= setObj.items.length) return;
  const tmp = setObj.items[index];
  setObj.items[index] = setObj.items[target];
  setObj.items[target] = tmp;
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function removeDraftItem(index) {
  const session = getEditorTargetSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === editorSelectedSetNumber);
  if (!setObj) return;
  setObj.items.splice(index, 1);
  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
}

function confirmPublishEditorSet() {
  const session = getEditorTargetSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === editorSelectedSetNumber);
  if (!setObj || !setObj.items.length) return;

  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Odeslat Set č. ' +
    setObj.setNumber +
    ' kapele?</h2>' +
    '  <p class="text-xs text-neutral-300 leading-relaxed">Set obsahuje <strong>' +
    setObj.items.length +
    ' písní</strong>. Po potvrzení zmizí hráčům obrazovka přípravy a uvidí kompletní setlist.</p>' +
    '  <div class="grid grid-cols-2 gap-2.5">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zpět</button>' +
    '    <button type="button" onclick="executePublishEditorSet()" class="h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Potvrdit a odeslat</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function executePublishEditorSet() {
  closeModal();
  const session = getEditorTargetSession();
  if (!session) return;
  const setObj = session.sets.find((s) => s.setNumber === editorSelectedSetNumber);
  if (!setObj) return;

  setObj.status = SET_STATUS.PUBLISHED;
  if (session.liveState.mode !== LIVE_MODES.PLAYING) {
    session.liveState.mode = LIVE_MODES.READY;
    session.liveState.currentSetNumber = setObj.setNumber;
  }
  state.editorSearch = '';
  state.activeTab = 'stage';

  recordStageAction(session, SYNC_OPS.LIVE_STATE);
  renderAll();
  showToast('Set č. ' + setObj.setNumber + ' byl odeslán kapele!', 'success');
}

// =============================================================================
// TAB 3: SESSIONS + KAPELY + ZÁLOHA + NASTAVENÍ & QR
// =============================================================================

function renderSessionsTab() {
  const band = getActiveBand();
  const bid = getActiveBandIdSafe();
  const bandSessions = getBandSessions(bid)
    .slice()
    .sort((a, b) => {
      const order = { active: 0, planned: 1, closed: 2 };
      if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
      return String(b.date || '').localeCompare(String(a.date || ''));
    });
  const leader = isBandleader();

  const bandBarHtml =
    '<div class="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-4 space-y-3">' +
    '  <div class="flex items-center justify-between gap-2">' +
    '    <div class="text-xs font-extrabold uppercase tracking-wider text-amber-300">Profil kapely</div>' +
    (leader
      ? '<div class="flex items-center gap-1.5">' +
        '  <button type="button" onclick="openBandModal(\'create\')" class="h-10 px-3 rounded-xl bg-cyan-500/20 border border-cyan-500/50 text-xs font-bold text-cyan-300">+ Kapela</button>' +
        (band
          ? '<button type="button" onclick="openBandModal(\'rename\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">Přejmenovat</button>'
          : '') +
        (state.bands.length > 1 && band
          ? '<button type="button" onclick="confirmDeleteActiveBand()" class="h-10 px-3 rounded-xl bg-red-950/50 border border-red-500/40 text-xs font-bold text-red-300">Smazat</button>'
          : '') +
        '</div>'
      : '') +
    '  </div>' +
    (state.bands.length
      ? '<select onchange="switchActiveBand(this.value)" class="stage-select-input w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-sm font-bold text-white">' +
        state.bands
          .map(
            (b) =>
              '<option value="' +
              escapeHtml(b.id) +
              '" ' +
              (b.id === bid ? 'selected' : '') +
              '>' +
              escapeHtml(b.name) +
              '</option>'
          )
          .join('') +
        '</select>'
      : '<div class="text-xs text-neutral-400">Žádné kapely zatím nejsou načteny ze serveru.</div>') +
    '</div>';

  const sessionsHeaderHtml =
    '<div class="flex items-center justify-between gap-2 pt-1">' +
    '  <h2 class="text-sm font-extrabold uppercase tracking-wider text-neutral-300">Sessions (' +
    bandSessions.length +
    ')</h2>' +
    '  <div class="flex items-center gap-2">' +
    (bandSessions.length
      ? '<button type="button" onclick="openExportHistoryCsvModal()" class="h-11 px-3 rounded-xl bg-[#1A1A1A] border border-[#333] text-xs font-bold text-neutral-200">Export CSV</button>'
      : '') +
    (leader
      ? '<button type="button" onclick="openCreateSessionModal()" class="h-11 px-3.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black font-extrabold text-xs">+ Nová session</button>'
      : '') +
    '  </div>' +
    '</div>';

  const sessionsListHtml = bandSessions.length
    ? bandSessions
        .map((sess) => {
          const expanded = Boolean(state.expandedSessionIds[sess.id]);
          const sets = sess.sets || [];
          let badgeCls = 'bg-neutral-800 text-neutral-300';
          let badgeTxt = 'UKONČENO';
          if (sess.status === SESSION_STATUS.ACTIVE) {
            badgeCls = 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/50';
            badgeTxt = 'LIVE';
          }
          if (sess.status === SESSION_STATUS.PLANNED) {
            badgeCls = 'bg-amber-500/20 text-amber-300 border border-amber-500/50';
            badgeTxt = 'PLÁN';
          }

          return (
            '<div class="bg-[#141414] border border-[#262626] rounded-2xl p-4 space-y-3">' +
            '  <button type="button" onclick="toggleSessionExpanded(\'' +
            sess.id +
            '\')" class="w-full text-left flex items-start justify-between gap-2">' +
            '    <div class="min-w-0">' +
            '      <div class="flex items-center gap-2 flex-wrap">' +
            '        <span class="text-[10px] font-black px-2 py-0.5 rounded-md ' +
            badgeCls +
            '">' +
            badgeTxt +
            '</span>' +
            '        <span class="font-extrabold text-base text-white">' +
            escapeHtml(sess.name) +
            '</span>' +
            '      </div>' +
            '      <div class="text-xs text-neutral-400 mt-1">' +
            formatDateCZ(sess.date) +
            (sess.location ? ' · ' + escapeHtml(sess.location) : '') +
            ' · ' +
            sets.length +
            ' setů</div>' +
            '    </div>' +
            '    <span class="text-xs font-bold text-neutral-400 shrink-0 pt-1">' +
            (expanded ? '▲' : '▼') +
            '</span>' +
            '  </button>' +
            (leader || sets.length
              ? '<div class="flex flex-wrap gap-1.5 pt-2 border-t border-[#222]">' +
                (leader
                  ? (sess.status !== SESSION_STATUS.ACTIVE
                      ? sess.status === SESSION_STATUS.PLANNED
                        ? '<button type="button" onclick="activateSessionLive(\'' +
                          sess.id +
                          '\')" class="h-10 px-3 rounded-xl bg-cyan-500/20 border border-cyan-500/50 text-xs font-bold text-cyan-300">▶ Spustit LIVE</button>' +
                          '<button type="button" onclick="editPlannedSessionInEditor(\'' +
                          sess.id +
                          '\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-amber-300">✏ Upravit sety</button>'
                        : '<button type="button" onclick="reopenClosedSession(\'' +
                          sess.id +
                          '\')" class="h-10 px-3 rounded-xl bg-cyan-500/20 border border-cyan-500/50 text-xs font-bold text-cyan-300">↺ Znovuotevřít</button>'
                      : '<button type="button" onclick="closeActiveSession(\'' +
                        sess.id +
                        '\')" class="h-10 px-3 rounded-xl bg-red-950/50 border border-red-500/40 text-xs font-bold text-red-300">■ Ukončit</button>') +
                    '<button type="button" onclick="openEditSessionMetaModal(\'' +
                    sess.id +
                    '\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">⚙ Údaje</button>' +
                    '<button type="button" onclick="openCloneSessionModal(\'' +
                    sess.id +
                    '\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">❐ Zkopírovat</button>'
                  : '') +
                (sets.length
                  ? '<button type="button" onclick="exportSessionSetlistXlsx(\'' +
                    sess.id +
                    '\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-emerald-300">↧ Excel</button>' +
                    '<button type="button" onclick="printStageSetlist(\'' +
                    sess.id +
                    '\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-cyan-300">🖨 Pódiový tisk</button>'
                  : '') +
                '</div>'
              : '') +
            (expanded
              ? '<div class="pt-2 border-t border-[#222] space-y-2.5">' +
                (sets.length
                  ? sets
                      .map(
                        (st) =>
                          '<div class="bg-[#0E0E0E] border border-[#222] rounded-xl p-3 space-y-1.5">' +
                          '  <div class="flex items-center justify-between text-xs font-bold">' +
                          '    <span class="text-cyan-300">Set č. ' +
                          st.setNumber +
                          '</span>' +
                          '    <span class="font-mono text-neutral-400">' +
                          (st.durationSec ? formatClock(st.durationSec) : st.items.length + ' písní') +
                          '</span>' +
                          '  </div>' +
                          '  <div class="space-y-1">' +
                          (st.items || [])
                            .map(
                              (it, idx) =>
                                '<div class="flex items-center justify-between text-xs text-neutral-300 gap-2">' +
                                '  <span class="truncate">' +
                                (idx + 1) +
                                '. ' +
                                (it.number ? '#' + escapeHtml(it.number) + ' ' : '') +
                                escapeHtml(it.title) +
                                '</span>' +
                                '  <span class="font-mono text-[11px] text-neutral-500 shrink-0">' +
                                (it.actualDurationSec ? formatClock(it.actualDurationSec) : it.status) +
                                '  </span>' +
                                '</div>'
                            )
                            .join('') +
                          '  </div>' +
                          '</div>'
                      )
                      .join('')
                  : '<div class="text-xs text-neutral-500">Zatím bez setů.</div>') +
                '</div>'
              : '') +
            '</div>'
          );
        })
        .join('')
    : '<div class="bg-[#141414] border border-[#242424] rounded-2xl p-5 text-center text-xs text-neutral-400">Žádné sessions pro tuto kapelu.</div>';

  return (
    '<div class="space-y-4">' +
    bandBarHtml +
    sessionsHeaderHtml +
    '<div class="space-y-2.5">' +
    sessionsListHtml +
    '</div>' +
    renderSettingsAndQrSection() +
    '</div>'
  );
}

function renderSettingsAndQrSection() {
  const leader = isBandleader();
  const bid = getActiveBandIdSafe();
  const rt = getBandReadToken(state, bid);
  const offline = isDeviceOffline();
  const lastSyncText = state.syncStats.lastSyncAt ? formatTimeHHMMSS(state.syncStats.lastSyncAt) : 'Zatím neproběhlo';
  const pollMs = getCurrentPollingIntervalMs();
  const shareUrl = rt ? window.location.origin + '/#band=' + encodeURIComponent(bid) + '&rt=' + encodeURIComponent(rt) : '';

  return (
    '<div class="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-4 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h3 class="text-sm font-extrabold uppercase tracking-wider text-cyan-300">⚙ Synchronizace, Záloha &amp; QR</h3>' +
    '    <span class="text-[11px] font-bold px-2 py-0.5 rounded ' +
    (offline ? 'bg-red-950 text-red-300' : 'bg-emerald-950 text-emerald-300') +
    '">' +
    (offline ? 'OFFLINE' : 'ONLINE') +
    '    </span>' +
    '  </div>' +
    '  <div class="bg-[#0E0E0E] border border-[#242424] rounded-xl p-3 space-y-1.5 text-xs">' +
    '    <div class="flex justify-between"><span class="text-neutral-400">Poslední sync:</span><span class="font-mono text-neutral-200">' +
    lastSyncText +
    '</span></div>' +
    '    <div class="flex justify-between"><span class="text-neutral-400">Polling interval:</span><span class="font-mono text-neutral-200">' +
    Math.round(pollMs / 1000) +
    ' s</span></div>' +
    '    <div class="flex justify-between"><span class="text-neutral-400">Fronta k odeslání:</span><span class="font-mono text-neutral-200">' +
    state.syncQueue.length +
    '</span></div>' +
    '    <div class="flex justify-between"><span class="text-neutral-400">Wake Lock:</span><span id="cfg-wakelock-status" class="font-mono text-neutral-200">-</span></div>' +
    (state.syncStats.lastError ? '<div class="text-red-400 pt-1">Poslední chyba: ' + escapeHtml(state.syncStats.lastError) + '</div>' : '') +
    '  </div>' +
    '  <div class="grid grid-cols-2 gap-2">' +
    '    <button type="button" onclick="manualFullSyncNow()" class="h-11 rounded-xl bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-xs font-bold text-cyan-300">↻ Načíst ze serveru</button>' +
    '    <button type="button" onclick="flushSyncQueue(true)" class="h-11 rounded-xl bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-xs font-bold text-neutral-200">↑ Odeslat frontu (' +
    state.syncQueue.length +
    ')</button>' +
    '  </div>' +
    '  <div class="flex items-center justify-between bg-[#0E0E0E] border border-[#242424] rounded-xl px-3 py-2.5">' +
    '    <label class="text-xs font-bold text-neutral-300 flex items-center gap-2 cursor-pointer">' +
    '      <input type="checkbox" ' +
    (state.apiConfig.wakeLockEnabled ? 'checked' : '') +
    ' onchange="toggleWakeLockSetting(this.checked)" class="w-4 h-4 accent-cyan-500" />' +
    '      <span>Zabránit zhasínání displeje (Wake Lock)</span>' +
    '    </label>' +
    '  </div>' +
    (leader
      ? '<div class="pt-3 border-t border-[#242424] space-y-2.5">' +
        '  <h4 class="text-xs font-extrabold uppercase tracking-wider text-neutral-300">Záloha databáze</h4>' +
        '  <button type="button" onclick="triggerBackupDownload()" class="w-full h-11 rounded-xl bg-[#1E1E1E] hover:bg-[#282828] border border-cyan-500/50 text-xs font-bold text-cyan-300">⬇ Kompletní záloha (JSON)</button>' +
        '  <p class="text-[11px] text-neutral-400 leading-relaxed">Pozor: záloha obsahuje přístupový <code>read_token</code> kapely (nikoli PIN hashe). Uchovávej stažený soubor v soukromí.</p>' +
        '</div>' +
        '<div class="pt-3 border-t border-[#242424] space-y-3">' +
        '  <h4 class="text-xs font-extrabold uppercase tracking-wider text-neutral-300">Sdílení kapely (QR pro hráče)</h4>' +
        (shareUrl
          ? '<div class="bg-white p-3 rounded-2xl w-fit mx-auto"><div id="qr-code-box"></div></div>' +
            '<div class="grid grid-cols-2 gap-2">' +
            '  <button type="button" onclick="copyShareLink()" class="h-11 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-cyan-300">Kopírovat QR odkaz</button>' +
            '  <button type="button" onclick="confirmRotateReadToken()" class="h-11 rounded-xl bg-amber-950/60 border border-amber-500/40 text-xs font-bold text-amber-300">↻ Rotovat QR klíč</button>' +
            '</div>'
          : '<div class="text-xs text-neutral-400">Read_Token zatím není načten.</div>') +
        '</div>' +
        '<div class="pt-3 border-t border-[#242424] space-y-2.5">' +
        '  <h4 class="text-xs font-extrabold uppercase tracking-wider text-neutral-300">Změna PINů kapely</h4>' +
        '  <div class="grid grid-cols-2 gap-2">' +
        '    <div><label class="block text-[11px] font-bold text-neutral-400 mb-1">Nový PIN Kapelník</label>' +
        '    <input id="cfg-pin-kapelnik" type="password" inputmode="numeric" autocomplete="new-password" placeholder="Min. 4 znaky..." class="w-full h-11 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white font-mono" /></div>' +
        '    <div><label class="block text-[11px] font-bold text-neutral-400 mb-1">Nový PIN Frontman</label>' +
        '    <input id="cfg-pin-frontman" type="password" inputmode="numeric" autocomplete="new-password" placeholder="Min. 4 znaky..." class="w-full h-11 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white font-mono" /></div>' +
        '  </div>' +
        '  <button type="button" onclick="saveBandPins()" class="w-full h-11 rounded-xl bg-[#1E1E1E] hover:bg-[#282828] border border-cyan-500/50 text-xs font-bold text-cyan-300">Uložit nové PINy na server</button>' +
        '</div>'
      : '') +
    '</div>'
  );
}

function renderQrCodeIfPresent() {
  const box = document.getElementById('qr-code-box');
  if (!box || typeof window.QRCode === 'undefined') return;
  const bid = getActiveBandIdSafe();
  const rt = getBandReadToken(state, bid);
  if (!rt) return;

  const shareUrl = window.location.origin + '/#band=' + encodeURIComponent(bid) + '&rt=' + encodeURIComponent(rt);
  box.innerHTML = '';
  new window.QRCode(box, {
    text: shareUrl,
    width: 176,
    height: 176,
    colorDark: '#000000',
    colorLight: '#ffffff',
    correctLevel: window.QRCode.CorrectLevel.M
  });
}

function copyShareLink() {
  const bid = getActiveBandIdSafe();
  const rt = getBandReadToken(state, bid);
  if (!rt) return;
  const shareUrl = window.location.origin + '/#band=' + encodeURIComponent(bid) + '&rt=' + encodeURIComponent(rt);
  copyToClipboard(shareUrl, 'Bezpečný QR odkaz (pouze pro roli Hráč) zkopírován.');
}

async function manualFullSyncNow() {
  const bid = getActiveBandIdSafe();
  if (!canUseServerSync(state, bid)) {
    showToast('Připoj se přes QR odkaz nebo se přihlas jako Kapelník.', 'error');
    return;
  }
  const res = await fetchPollFromServer(true, false);
  if (res && res.ok) {
    showToast('Data byla aktualizována ze serveru.', 'success');
    renderAll();
  }
}

function triggerBackupDownload() {
  downloadBackupFromServer(state, getActiveBandIdSafe(), apiCallbacks);
}

function confirmRotateReadToken() {
  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Rotovat QR klíč (Read_Token)?</h2>' +
    '  <p class="text-xs text-neutral-300 leading-relaxed">Vygeneruje se nový přístupový klíč kapely. Všechny dříve sdílené QR kódy a odkazy okamžitě přestanou fungovat.</p>' +
    '  <div class="grid grid-cols-2 gap-2.5">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="executeRotateReadToken()" class="h-12 rounded-xl bg-amber-400 text-black font-extrabold text-sm">Ano, vygenerovat nový</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

async function executeRotateReadToken() {
  closeModal();
  const bid = getActiveBandIdSafe();
  enqueueOperation(bid, { type: SYNC_OPS.ROTATE_READ_TOKEN });
  await flushSyncQueue(true);
  renderAll();
}

async function saveBandPins() {
  const bid = getActiveBandIdSafe();
  const kapInp = document.getElementById('cfg-pin-kapelnik');
  const frontInp = document.getElementById('cfg-pin-frontman');
  const kapPin = String((kapInp || {}).value || '').trim();
  const frontPin = String((frontInp || {}).value || '').trim();

  if (!kapPin && !frontPin) {
    showToast('Vyplň alespoň jeden nový PIN.', 'error');
    return;
  }
  if ((kapPin && kapPin.length < 4) || (frontPin && frontPin.length < 4)) {
    showToast('PIN musí mít alespoň 4 znaky.', 'error');
    return;
  }
  if (kapPin && frontPin && kapPin === frontPin) {
    showToast('PIN Kapelníka a PIN Frontmana nesmí být shodné.', 'error');
    return;
  }

  const securityPayload = {};
  if (kapPin) securityPayload.pinKapelnik = kapPin;
  if (frontPin) securityPayload.pinFrontman = frontPin;

  enqueueOperation(bid, {
    type: SYNC_OPS.UPDATE_SECURITY,
    security: securityPayload
  });
  await flushSyncQueue(true);

  if (kapInp) kapInp.value = '';
  if (frontInp) frontInp.value = '';
}

async function switchActiveBand(newBandId) {
  if (!newBandId || newBandId === state.activeBandId) return;
  const prevBandId = state.activeBandId;
  state.activeBandId = newBandId;
  state.activeSessionId = null;
  editorTargetSessionId = null;
  stageReadOnlySetNumber = null;
  editorReadOnlySetNumber = null;
  state.repViewPlaylistId = null;

  if (state.currentRole !== ROLES.PLAYER) {
    const prevKapAuth = getBandAuthEntry(state, prevBandId);
    const targetAuth = getBandAuthEntry(state, newBandId);
    if (state.currentRole === ROLES.KAPELNIK && prevKapAuth && prevKapAuth.role === ROLES.KAPELNIK && !targetAuth) {
      setBandAuthEntry(state, newBandId, prevKapAuth.token, ROLES.KAPELNIK, prevKapAuth.expiresAt);
    } else if (!targetAuth || (targetAuth.role !== state.currentRole && targetAuth.role !== ROLES.KAPELNIK)) {
      state.currentRole = ROLES.PLAYER;
    }
  }

  saveState(state, false);
  renderAll();

  if (canUseServerSync(state, newBandId)) {
    await fetchPollFromServer(true, false);
    scheduleNextPoll();
  } else {
    showToast('Pro načtení nové kapely se ověř vpravo nahoře jako Kapelník.', 'info');
  }
}

function openBandModal(mode) {
  const band = getActiveBand();
  const isRename = mode === 'rename' && band;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">' +
    (isRename ? 'Přejmenovat kapelu' : 'Nový profil kapely') +
    '</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <form onsubmit="submitBandForm(event, \'' +
    mode +
    '\')" class="space-y-3">' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Název kapely *</label>' +
    '    <input id="band-form-name" type="text" required value="' +
    (isRename ? escapeHtml(band.name) : '') +
    '" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <button type="submit" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">' +
    (isRename ? 'Uložit název' : 'Vytvořit kapelu') +
    '</button>' +
    '  </form>' +
    '</div>';
  openModal(html);
}

async function submitBandForm(e, mode) {
  e.preventDefault();
  const name = String(document.getElementById('band-form-name').value || '').trim();
  if (!name) return;
  const currentBid = getActiveBandIdSafe();

  if (mode === 'rename') {
    const b = getActiveBand();
    if (!b) return;
    b.name = name;
    enqueueOperation(currentBid, {
      type: SYNC_OPS.RENAME_BAND,
      targetBandId: b.id,
      newBandName: name
    });
    closeModal();
    saveState(state, false);
    renderAll();
    scheduleQueueFlushSoon();
    showToast('Kapela přejmenována.', 'success');
    return;
  }

  const newBandId = 'band-' + Date.now().toString(36);
  state.bands.push({ id: newBandId, name, active: true });
  state.playlists.push({
    id: DEFAULT_PLAYLIST_ID,
    bandId: newBandId,
    name: 'Hlavní repertoár',
    active: true
  });

  const curAuth = getBandAuthEntry(state, currentBid);
  if (curAuth && curAuth.role === ROLES.KAPELNIK) {
    setBandAuthEntry(state, newBandId, curAuth.token, ROLES.KAPELNIK, curAuth.expiresAt);
  }

  enqueueOperation(currentBid, {
    type: SYNC_OPS.CREATE_BAND,
    newBandId,
    newBandName: name,
    defaultPlaylistId: DEFAULT_PLAYLIST_ID,
    defaultPlaylistName: 'Hlavní repertoár'
  });

  closeModal();
  saveState(state, false);
  await flushSyncQueue(false);
  await switchActiveBand(newBandId);
  showToast('Kapela "' + name + '" vytvořena.', 'success');
}

function confirmDeleteActiveBand() {
  const band = getActiveBand();
  if (!band || state.bands.length <= 1) return;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Odstranit kapelu "' +
    escapeHtml(band.name) +
    '"?</h2>' +
    '  <p class="text-xs text-neutral-300">Profil kapely bude v aplikaci skryt (historická data v databázi zůstanou zachována).</p>' +
    '  <div class="grid grid-cols-2 gap-2.5">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="executeDeleteActiveBand()" class="h-12 rounded-xl bg-red-600 text-white font-extrabold text-sm">Odstranit</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function executeDeleteActiveBand() {
  closeModal();
  const band = getActiveBand();
  if (!band || state.bands.length <= 1) return;
  const delId = band.id;
  enqueueOperation(delId, { type: SYNC_OPS.DELETE_BAND, targetBandId: delId });
  state.bands = state.bands.filter((b) => b.id !== delId);
  state.activeBandId = state.bands[0].id;
  state.activeSessionId = null;
  saveState(state, false);
  renderAll();
  scheduleQueueFlushSoon();
  showToast('Kapela odstraněna.', 'info');
}

function toggleSessionExpanded(sessionId) {
  state.expandedSessionIds[sessionId] = !state.expandedSessionIds[sessionId];
  saveState(state, false);
  renderAllPreservingScroll();
}

function openCreateSessionModal() {
  const playlists = getActiveBandPlaylists();
  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">Nová session</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <form onsubmit="submitCreateSession(event)" class="space-y-3">' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Název akce *</label>' +
    '    <input id="sess-new-name" type="text" required placeholder="Např. Svatba Novákovi" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Lokace</label>' +
    '    <input id="sess-new-loc" type="text" placeholder="Město / sál / klub" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div class="grid grid-cols-2 gap-2.5">' +
    '      <div class="min-w-0"><label class="block text-xs font-bold text-neutral-300 mb-1">Datum</label>' +
    '      <input id="sess-new-date" type="date" value="' +
    getTodayDateStr() +
    '" class="stage-date-input h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '      <div class="min-w-0"><label class="block text-xs font-bold text-neutral-300 mb-1">Režim</label>' +
    '      <select id="sess-new-mode" class="stage-select-input h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white">' +
    '        <option value="active">Spustit LIVE</option>' +
    '        <option value="planned">Naplánovat (PLÁN)</option>' +
    '      </select></div>' +
    '    </div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Výchozí playlist</label>' +
    '    <select id="sess-new-playlist" class="stage-select-input h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white">' +
    playlists.map((p) => '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) + '</option>').join('') +
    '    </select></div>' +
    '    <button type="submit" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Vytvořit session</button>' +
    '  </form>' +
    '</div>';
  openModal(html);
}

function submitCreateSession(e) {
  e.preventDefault();
  const bid = getActiveBandIdSafe();
  const name = String(document.getElementById('sess-new-name').value || '').trim();
  const location = String(document.getElementById('sess-new-loc').value || '').trim();
  const date = String(document.getElementById('sess-new-date').value || getTodayDateStr());
  const mode = String(document.getElementById('sess-new-mode').value || SESSION_STATUS.ACTIVE);
  const playlistId = String(document.getElementById('sess-new-playlist').value || DEFAULT_PLAYLIST_ID);
  if (!name) return;

  if (mode === SESSION_STATUS.ACTIVE) {
    closeAllActiveSessionsForBand(bid);
  }

  const newSess = {
    id: uid('sess'),
    bandId: bid,
    name,
    location,
    date,
    status: mode,
    playlistId,
    sets: [
      {
        id: uid('set'),
        setNumber: 1,
        status: SET_STATUS.DRAFT,
        startTime: null,
        endTime: null,
        durationSec: 0,
        breakBeforeSec: 0,
        items: []
      }
    ],
    liveState: {
      mode: LIVE_MODES.PREPARING,
      currentSetNumber: 1,
      currentSongIndex: 0,
      setStartTime: null,
      songStartTime: null,
      songPausedAt: null,
      songAccumulatedPauseMs: 0,
      breakStartTime: null,
      lastActionId: '',
      updatedByRole: state.currentRole
    }
  };

  state.sessions.unshift(newSess);
  if (mode === SESSION_STATUS.ACTIVE) {
    state.activeSessionId = newSess.id;
    editorTargetSessionId = newSess.id;
    editorSelectedSetNumber = 1;
    state.activeTab = 'editor';
  }

  closeModal();
  recordStageAction(newSess, SYNC_OPS.LIVE_STATE);
  renderAll();
  showToast(mode === SESSION_STATUS.ACTIVE ? 'Session spuštěna jako LIVE.' : 'Session naplánována.', 'success');
}

function closeAllActiveSessionsForBand(bandId) {
  const bandSessions = getBandSessions(bandId);
  for (let i = 0; i < bandSessions.length; i++) {
    const s = bandSessions[i];
    if (s.status === SESSION_STATUS.ACTIVE) {
      s.status = SESSION_STATUS.CLOSED;
      s.liveState.mode = LIVE_MODES.IDLE;
      s.liveState.setStartTime = null;
      s.liveState.songStartTime = null;
      s.liveState.breakStartTime = null;
      const sets = s.sets || [];
      for (let j = 0; j < sets.length; j++) {
        if (sets[j].status === SET_STATUS.COMPLETED || sets[j].items.some((it) => it.status === ITEM_STATUS.PLAYED)) {
          enqueueOperation(bandId, {
            type: SYNC_OPS.APPEND_HISTORY_SET,
            rows: buildHistoryRowsForSet(s, sets[j])
          });
        }
      }
      enqueueOperation(bandId, {
        type: SYNC_OPS.UPDATE_SESSION_HISTORY_META,
        sessionId: s.id,
        meta: { status: 'UKONČENO' }
      });
    }
  }
}

function activateSessionLive(sessionId) {
  if (!isBandleader()) return;
  const target = getSessionById(sessionId);
  if (!target) return;

  closeAllActiveSessionsForBand(target.bandId);
  target.status = SESSION_STATUS.ACTIVE;
  const sets = target.sets || [];
  for (let i = 0; i < sets.length; i++) {
    sets[i].status = sets[i].items.length && i === 0 ? SET_STATUS.PUBLISHED : SET_STATUS.DRAFT;
    sets[i].startTime = null;
    sets[i].endTime = null;
    sets[i].durationSec = 0;
    sets[i].breakBeforeSec = 0;
    for (let j = 0; j < sets[i].items.length; j++) {
      sets[i].items[j].status = ITEM_STATUS.PENDING;
      sets[i].items[j].actualDurationSec = null;
      sets[i].items[j].startTime = null;
      sets[i].items[j].endTime = null;
      sets[i].items[j].wasPaused = false;
    }
  }

  const firstReady = sets.find((st) => st.items.length > 0);
  target.liveState = {
    mode: firstReady ? LIVE_MODES.READY : LIVE_MODES.PREPARING,
    currentSetNumber: firstReady ? firstReady.setNumber : 1,
    currentSongIndex: 0,
    setStartTime: null,
    songStartTime: null,
    songPausedAt: null,
    songAccumulatedPauseMs: 0,
    breakStartTime: null,
    lastActionId: '',
    updatedByRole: state.currentRole
  };

  state.activeSessionId = target.id;
  state.activeTab = 'stage';
  recordStageAction(target, SYNC_OPS.LIVE_STATE);
  renderAll();
  showToast('Session "' + target.name + '" je nyní LIVE!', 'success');
}

function editPlannedSessionInEditor(sessionId) {
  if (!isBandleader()) return;
  const target = getSessionById(sessionId);
  if (!target) return;
  editorTargetSessionId = target.id;
  editorSelectedSetNumber = target.sets.length ? target.sets[0].setNumber : 1;
  editorReadOnlySetNumber = null;
  state.editorSearch = '';
  state.activeTab = 'editor';
  saveState(state, false);
  renderAll();
}

function closeActiveSession(sessionId) {
  if (!isBandleader()) return;
  const target = getSessionById(sessionId);
  if (!target) return;

  target.status = SESSION_STATUS.CLOSED;
  target.liveState.mode = LIVE_MODES.IDLE;
  target.liveState.setStartTime = null;
  target.liveState.songStartTime = null;
  target.liveState.breakStartTime = null;
  if (state.activeSessionId === target.id) {
    state.activeSessionId = null;
  }

  const sets = target.sets || [];
  for (let i = 0; i < sets.length; i++) {
    if (sets[i].items && sets[i].items.length) {
      enqueueOperation(target.bandId, {
        type: SYNC_OPS.APPEND_HISTORY_SET,
        rows: buildHistoryRowsForSet(target, sets[i])
      });
    }
  }
  enqueueOperation(target.bandId, {
    type: SYNC_OPS.UPDATE_SESSION_HISTORY_META,
    sessionId: target.id,
    meta: { status: 'UKONČENO' }
  });

  recordStageAction(target, SYNC_OPS.LIVE_STATE);
  renderAll();
  showToast('Session ukončena a uložena do historie.', 'info');
}

function reopenClosedSession(sessionId) {
  if (!isBandleader()) return;
  const target = getSessionById(sessionId);
  if (!target) return;

  closeAllActiveSessionsForBand(target.bandId);
  target.status = SESSION_STATUS.ACTIVE;
  const nextSet = target.sets.find((s) => s.status !== SET_STATUS.COMPLETED);
  target.liveState.mode = nextSet && nextSet.items.length ? LIVE_MODES.READY : LIVE_MODES.PREPARING;
  target.liveState.currentSetNumber = nextSet ? nextSet.setNumber : target.sets.length + 1;
  state.activeSessionId = target.id;
  state.activeTab = 'stage';

  enqueueOperation(target.bandId, {
    type: SYNC_OPS.UPDATE_SESSION_HISTORY_META,
    sessionId: target.id,
    meta: { status: 'LIVE' }
  });
  recordStageAction(target, SYNC_OPS.LIVE_STATE);
  renderAll();
  showToast('Session znovuotevřena jako LIVE.', 'success');
}

function openEditSessionMetaModal(sessionId) {
  const sess = getSessionById(sessionId);
  if (!sess) return;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">Upravit údaje session</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <form onsubmit="submitEditSessionMeta(event, \'' +
    sess.id +
    '\')" class="space-y-3">' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Název akce *</label>' +
    '    <input id="edit-sess-name" type="text" required value="' +
    escapeHtml(sess.name) +
    '" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Lokace</label>' +
    '    <input id="edit-sess-loc" type="text" value="' +
    escapeHtml(sess.location || '') +
    '" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Datum</label>' +
    '    <input id="edit-sess-date" type="date" value="' +
    escapeHtml(sess.date || getTodayDateStr()) +
    '" class="stage-date-input h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <button type="submit" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Uložit změny</button>' +
    '  </form>' +
    '</div>';
  openModal(html);
}

function submitEditSessionMeta(e, sessionId) {
  e.preventDefault();
  const sess = getSessionById(sessionId);
  if (!sess) return;
  sess.name = String(document.getElementById('edit-sess-name').value || '').trim() || sess.name;
  sess.location = String(document.getElementById('edit-sess-loc').value || '').trim();
  sess.date = String(document.getElementById('edit-sess-date').value || sess.date);

  closeModal();
  enqueueOperation(sess.bandId, {
    type: SYNC_OPS.UPDATE_SESSION_HISTORY_META,
    sessionId: sess.id,
    meta: { name: sess.name, location: sess.location, date: sess.date }
  });
  recordStageAction(sess, SYNC_OPS.LIVE_STATE);
  renderAllPreservingScroll();
  showToast('Údaje session upraveny.', 'success');
}

function openCloneSessionModal(sessionId) {
  const sess = getSessionById(sessionId);
  if (!sess) return;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">Zkopírovat session</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <form onsubmit="submitCloneSession(event, \'' +
    sess.id +
    '\')" class="space-y-3">' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Nový název akce *</label>' +
    '    <input id="clone-sess-name" type="text" required value="' +
    escapeHtml(sess.name + ' (kopie)') +
    '" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Lokace</label>' +
    '    <input id="clone-sess-loc" type="text" value="' +
    escapeHtml(sess.location || '') +
    '" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <div class="grid grid-cols-2 gap-2.5">' +
    '      <div class="min-w-0"><label class="block text-xs font-bold text-neutral-300 mb-1">Datum</label>' +
    '      <input id="clone-sess-date" type="date" value="' +
    getTodayDateStr() +
    '" class="stage-date-input h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '      <div class="min-w-0"><label class="block text-xs font-bold text-neutral-300 mb-1">Režim</label>' +
    '      <select id="clone-sess-mode" class="stage-select-input h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white">' +
    '        <option value="planned">Naplánovat (PLÁN)</option>' +
    '        <option value="active">Spustit LIVE</option>' +
    '      </select></div>' +
    '    </div>' +
    '    <button type="submit" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Vytvořit kopii</button>' +
    '  </form>' +
    '</div>';
  openModal(html);
}

function submitCloneSession(e, sourceId) {
  e.preventDefault();
  const src = getSessionById(sourceId);
  if (!src) return;
  const name = String(document.getElementById('clone-sess-name').value || '').trim();
  const location = String(document.getElementById('clone-sess-loc').value || '').trim();
  const date = String(document.getElementById('clone-sess-date').value || getTodayDateStr());
  const mode = String(document.getElementById('clone-sess-mode').value || SESSION_STATUS.PLANNED);
  if (!name) return;

  if (mode === SESSION_STATUS.ACTIVE) {
    closeAllActiveSessionsForBand(src.bandId);
  }

  const clonedSets = (src.sets || []).map((st, idx) => ({
    id: uid('set'),
    setNumber: st.setNumber || idx + 1,
    status: idx === 0 && st.items.length ? SET_STATUS.PUBLISHED : SET_STATUS.DRAFT,
    startTime: null,
    endTime: null,
    durationSec: 0,
    breakBeforeSec: 0,
    items: (st.items || []).map((it) => ({
      id: uid('item'),
      songId: it.songId,
      playlistId: it.playlistId,
      number: it.number,
      title: it.title,
      artist: it.artist,
      note: it.note || '',
      isCustom: Boolean(it.isCustom),
      estimatedSec: it.estimatedSec || 210,
      status: ITEM_STATUS.PENDING,
      actualDurationSec: null,
      startTime: null,
      endTime: null,
      wasPaused: false
    }))
  }));

  const hasReady = clonedSets.length && clonedSets[0].items.length > 0;
  const cloned = {
    id: uid('sess'),
    bandId: src.bandId,
    name,
    location,
    date,
    status: mode,
    playlistId: src.playlistId,
    sets: clonedSets,
    liveState: {
      mode: hasReady ? LIVE_MODES.READY : LIVE_MODES.PREPARING,
      currentSetNumber: hasReady ? clonedSets[0].setNumber : 1,
      currentSongIndex: 0,
      setStartTime: null,
      songStartTime: null,
      songPausedAt: null,
      songAccumulatedPauseMs: 0,
      breakStartTime: null,
      lastActionId: '',
      updatedByRole: state.currentRole
    }
  };

  state.sessions.unshift(cloned);
  if (mode === SESSION_STATUS.ACTIVE) {
    state.activeSessionId = cloned.id;
    state.activeTab = 'stage';
  }

  closeModal();
  recordStageAction(cloned, SYNC_OPS.LIVE_STATE);
  renderAll();
  showToast('Session zkopírována s vynulovaným stavem.', 'success');
}

function openExportHistoryCsvModal() {
  const csv = buildHistoryCsvForBand(getActiveBandIdSafe());
  openExportTextModal('Export historie kapely (CSV)', csv, 'stagelist-historie.csv');
}

function openExportTextModal(title, csvContent, filename) {
  window.__lastExportCsv = csvContent;
  window.__lastExportFilename = filename || 'export.csv';
  const html =
    '<div class="p-5 space-y-3">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-base font-extrabold text-white">' +
    escapeHtml(title) +
    '</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <textarea readonly class="w-full h-48 p-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-[11px] font-mono text-neutral-300">' +
    escapeHtml(csvContent) +
    '</textarea>' +
    '  <div class="grid grid-cols-2 gap-2">' +
    '    <button type="button" onclick="copyToClipboard(window.__lastExportCsv, \'CSV zkopírováno.\')" class="h-11 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">Kopírovat text</button>' +
    '    <button type="button" onclick="downloadLastExportCsv()" class="h-11 rounded-xl bg-cyan-500 text-black text-xs font-extrabold">Stáhnout .csv</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function downloadLastExportCsv() {
  const blob = new Blob(['\uFEFF' + (window.__lastExportCsv || '')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = window.__lastExportFilename || 'export.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// =============================================================================
// TAB 4: REPERTOÁR (PLAYLISTY, CRUD, HROMADNÉ ÚPRAVY, IMPORT/EXPORT/TISK)
// =============================================================================

function renderRepertoireTab() {
  const bid = getActiveBandIdSafe();
  const playlists = getActiveBandPlaylists();
  if (!state.repViewPlaylistId || !playlists.some((p) => p.id === state.repViewPlaylistId)) {
    state.repViewPlaylistId = playlists[0] ? playlists[0].id : null;
  }
  const currentPl = state.repViewPlaylistId ? getPlaylistById(state.repViewPlaylistId) : null;
  const songs = currentPl ? getBandSongs(bid, currentPl.id) : [];

  const q = stripDiacritics(state.repSearch.trim());
  const words = q ? q.split(/\s+/) : [];
  const filtered = songs.filter((s) => {
    if (!words.length) return true;
    const hay = stripDiacritics(s.number + ' ' + s.title + ' ' + s.artist + ' ' + s.genre + ' ' + s.key);
    for (let w = 0; w < words.length; w++) {
      if (hay.indexOf(words[w]) === -1) return false;
    }
    return true;
  });

  return (
    '<div class="space-y-3.5">' +
    '  <div class="bg-[#141414] border border-[#2A2A2A] rounded-2xl p-4 space-y-3">' +
    '    <div class="flex items-center justify-between gap-2 flex-wrap">' +
    '      <span class="text-xs font-extrabold uppercase tracking-wider text-cyan-300">Playlist kapely</span>' +
    '      <div class="flex items-center gap-1.5 flex-wrap">' +
    '        <button type="button" onclick="openPlaylistModal(\'create\')" class="h-10 px-3 rounded-xl bg-cyan-500/20 border border-cyan-500/50 text-xs font-bold text-cyan-300">+ Nový</button>' +
    (currentPl
      ? '<button type="button" onclick="openPlaylistModal(\'clone\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">Klonovat</button>' +
        '<button type="button" onclick="openPlaylistModal(\'rename\')" class="h-10 px-3 rounded-xl bg-[#1E1E1E] border border-[#333] text-xs font-bold text-neutral-200">Přejmenovat</button>' +
        (playlists.length > 1
          ? '<button type="button" onclick="confirmDeletePlaylist()" class="h-10 px-3 rounded-xl bg-red-950/50 border border-red-500/40 text-xs font-bold text-red-300">Smazat</button>'
          : '')
      : '') +
    '      </div>' +
    '    </div>' +
    (playlists.length
      ? '<select onchange="changeRepertoirePlaylist(this.value)" class="stage-select-input w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-sm font-bold text-white">' +
        playlists
          .map((pl) => {
            const cnt = getBandSongs(bid, pl.id).length;
            return (
              '<option value="' +
              escapeHtml(pl.id) +
              '" ' +
              (pl.id === state.repViewPlaylistId ? 'selected' : '') +
              '>' +
              escapeHtml(pl.name) +
              ' (' +
              cnt +
              ')</option>'
            );
          })
          .join('') +
        '</select>'
      : '<div class="text-xs text-neutral-400">Zatím žádný playlist.</div>') +
    '  </div>' +
    '  <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">' +
    '    <button type="button" onclick="openSongFormModal(null)" class="h-11 rounded-xl bg-cyan-500 text-black font-extrabold text-xs">+ Přidat píseň</button>' +
    '    <button type="button" onclick="toggleBulkMode()" class="h-11 rounded-xl ' +
    (bulkModeActive ? 'bg-amber-400 text-black font-extrabold' : 'bg-[#1A1A1A] border border-[#333] text-neutral-200 font-bold') +
    ' text-xs">☑ Hromadné</button>' +
    '    <button type="button" onclick="openImportModal()" class="h-11 rounded-xl bg-[#1A1A1A] border border-[#333] text-neutral-200 font-bold text-xs">↥ Import / Excel</button>' +
    '    <button type="button" onclick="exportCurrentPlaylistXlsx()" class="h-11 rounded-xl bg-[#1A1A1A] border border-[#333] text-emerald-300 font-bold text-xs">↧ Export .xlsx</button>' +
    '    <button type="button" onclick="exportCurrentPlaylistCsv()" class="h-11 rounded-xl bg-[#1A1A1A] border border-[#333] text-neutral-200 font-bold text-xs">↧ Export CSV</button>' +
    '    <button type="button" onclick="printClientRepertoire()" class="h-11 rounded-xl bg-[#1A1A1A] border border-[#333] text-cyan-300 font-bold text-xs">🖨 Tisk (Klient A4)</button>' +
    '  </div>' +
    (bulkModeActive
      ? '<div class="bg-[#1C180A] border border-amber-500/50 rounded-2xl p-3.5 space-y-2.5">' +
        '  <div class="flex items-center justify-between text-xs">' +
        '    <span class="font-extrabold text-amber-300">Vybráno: ' +
        bulkSelectedSongIds.length +
        ' skladeb</span>' +
        '    <div class="flex gap-2">' +
        '      <button type="button" onclick="bulkSelectAllVisible()" class="text-cyan-300 font-bold underline">Vybrat vše</button>' +
        '      <button type="button" onclick="bulkClearSelection()" class="text-neutral-400 font-bold underline">Zrušit</button>' +
        '    </div>' +
        '  </div>' +
        '  <div class="grid grid-cols-3 gap-2">' +
        '    <button type="button" onclick="openBulkCopyModal()" class="h-10 rounded-xl bg-[#1E1E1E] border border-[#333] text-[11px] font-bold text-cyan-300">Kopírovat do PL</button>' +
        '    <button type="button" onclick="openBulkGenreModal()" class="h-10 rounded-xl bg-[#1E1E1E] border border-[#333] text-[11px] font-bold text-neutral-200">Nastavit žánr</button>' +
        '    <button type="button" onclick="confirmBulkSoftDelete()" class="h-10 rounded-xl bg-red-950/70 border border-red-500/50 text-[11px] font-bold text-red-300">Odstranit</button>' +
        '  </div>' +
        '</div>'
      : '') +
    '  <div class="search-pin-bar sticky top-[var(--header-height,58px)] z-20 bg-[#0A0A0A]/95 backdrop-blur-md py-1.5">' +
    '    <div class="relative flex items-center">' +
    '      <input id="rep-tab-search-input" type="text" value="' +
    escapeHtml(state.repSearch) +
    '" oninput="onRepSearchInput(this.value)" onfocus="pinElementUnderHeader(this)" placeholder="Hledat v playlistu (číslo, název, interpret, žánr)..." ' +
    '        class="search-pin-input w-full h-12 pl-3.5 pr-11 rounded-xl bg-[#141414] border border-[#333] text-white focus:outline-none focus:border-cyan-400" />' +
    (state.repSearch
      ? '<button type="button" onclick="clearRepSearch()" class="absolute right-2 w-8 h-8 rounded-lg bg-[#262626] text-neutral-300 hover:text-white flex items-center justify-center text-xs font-bold">✕</button>'
      : '') +
    '    </div>' +
    '  </div>' +
    '  <div id="history-repertoire-list" class="space-y-2">' +
    renderRepertoireTabItems(filtered, bid) +
    '  </div>' +
    '</div>'
  );
}

function renderRepertoireTabItems(filtered, bandId) {
  if (!filtered.length) {
    return '<div class="bg-[#141414] border border-[#242424] rounded-2xl p-6 text-center text-xs text-neutral-500">Žádné skladby k zobrazení.</div>';
  }

  return filtered
    .map((s) => {
      const smart = getSmartSongDurationInfo(s.id, s.durationSec, bandId);
      const checked = bulkSelectedSongIds.indexOf(s.id) !== -1;
      const metaParts = [];
      if (s.key) metaParts.push('Tónina: ' + s.key);
      if (s.bpm) metaParts.push(s.bpm + ' BPM');
      if (s.genre) metaParts.push(s.genre);

      return (
        '<div class="bg-[#141414] border ' +
        (checked ? 'border-amber-400/70' : 'border-[#262626]') +
        ' rounded-xl p-3.5 flex items-center justify-between gap-2.5">' +
        (bulkModeActive
          ? '<input type="checkbox" ' +
            (checked ? 'checked' : '') +
            ' onchange="toggleBulkSongSelect(\'' +
            s.id +
            '\')" class="w-5 h-5 accent-amber-400 shrink-0" />'
          : '') +
        '  <div class="min-w-0 flex-1">' +
        '    <div class="font-bold text-sm text-white leading-snug">' +
        (s.number ? '<span class="font-mono text-cyan-300 mr-1.5">#' + escapeHtml(s.number) + '</span>' : '') +
        escapeHtml(s.title) +
        '    </div>' +
        '    <div class="text-xs text-neutral-400 mt-0.5">' +
        escapeHtml(s.artist) +
        '</div>' +
        '    <div class="text-[11px] text-neutral-500 mt-1 flex flex-wrap gap-x-2.5 gap-y-0.5">' +
        '      <span class="font-mono text-neutral-400">' +
        formatDurationMinSec(smart.seconds) +
        (smart.samplesCount ? ' (průměr z ' + smart.samplesCount + '×)' : ' (odhad)') +
        '</span>' +
        (metaParts.length ? '<span>' + escapeHtml(metaParts.join(' · ')) + '</span>' : '') +
        '    </div>' +
        (s.note ? '<div class="text-[11px] text-amber-300/80 mt-0.5">📝 ' + escapeHtml(s.note) + '</div>' : '') +
        '  </div>' +
        (!bulkModeActive
          ? '<div class="flex items-center gap-1.5 shrink-0">' +
            '  <button type="button" onclick="openSongFormModal(\'' +
            s.id +
            '\')" title="Upravit" class="w-11 h-11 rounded-xl bg-[#1E1E1E] hover:bg-[#282828] border border-[#333] text-neutral-200 flex items-center justify-center text-sm">✏</button>' +
            '  <button type="button" onclick="confirmSoftDeleteSong(\'' +
            s.id +
            '\')" title="Smazat" class="w-11 h-11 rounded-xl bg-red-950/50 hover:bg-red-900/60 border border-red-500/40 text-red-300 flex items-center justify-center text-sm">🗑</button>' +
            '</div>'
          : '') +
        '</div>'
      );
    })
    .join('');
}

function changeRepertoirePlaylist(plId) {
  state.repViewPlaylistId = plId;
  bulkSelectedSongIds = [];
  saveState(state, false);
  renderAll();
}

function onRepSearchInput(val) {
  state.repSearch = val;
  saveState(state, false);
  renderAllPreservingScroll();
}

function clearRepSearch() {
  state.repSearch = '';
  saveState(state, false);
  renderAllPreservingScroll();
}

function openPlaylistModal(mode) {
  const cur = state.repViewPlaylistId ? getPlaylistById(state.repViewPlaylistId) : null;
  const titleMap = { create: 'Nový playlist', clone: 'Klonovat playlist', rename: 'Přejmenovat playlist' };
  const initVal = mode === 'rename' && cur ? cur.name : mode === 'clone' && cur ? cur.name + ' (kopie)' : '';

  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">' +
    (titleMap[mode] || 'Playlist') +
    '</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <form onsubmit="submitPlaylistModal(event, \'' +
    mode +
    '\')" class="space-y-3">' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Název playlistu *</label>' +
    '    <input id="pl-modal-name" type="text" required value="' +
    escapeHtml(initVal) +
    '" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <button type="submit" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Potvrdit</button>' +
    '  </form>' +
    '</div>';
  openModal(html);
}

function submitPlaylistModal(e, mode) {
  e.preventDefault();
  const bid = getActiveBandIdSafe();
  const name = String(document.getElementById('pl-modal-name').value || '').trim();
  if (!name) return;

  if (mode === 'rename') {
    const cur = getPlaylistById(state.repViewPlaylistId);
    if (!cur) return;
    cur.name = name;
    enqueueOperation(bid, { type: SYNC_OPS.RENAME_PLAYLIST, playlistId: cur.id, playlistName: name });
  } else {
    const newPlId = 'pl-' + Date.now().toString(36);
    state.playlists.push({
      id: newPlId,
      bandId: bid,
      name,
      active: true
    });
    enqueueOperation(bid, { type: SYNC_OPS.CREATE_PLAYLIST, playlistId: newPlId, playlistName: name });

    if (mode === 'clone' && state.repViewPlaylistId) {
      const srcSongs = getBandSongs(bid, state.repViewPlaylistId);
      const clonedSongs = srcSongs.map((s) => Object.assign({}, s, { id: uid('song'), playlistId: newPlId }));
      state.songs = state.songs.concat(clonedSongs);
      if (clonedSongs.length) {
        enqueueOperation(bid, {
          type: SYNC_OPS.BULK_UPSERT_SONGS,
          playlistId: newPlId,
          playlistName: name,
          songs: clonedSongs
        });
      }
    }
    state.repViewPlaylistId = newPlId;
  }

  closeModal();
  saveState(state, false);
  renderAll();
  scheduleQueueFlushSoon();
  showToast('Playlist uložen.', 'success');
}

function confirmDeletePlaylist() {
  const cur = getPlaylistById(state.repViewPlaylistId);
  const pls = getActiveBandPlaylists();
  if (!cur || pls.length <= 1) return;

  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Smazat playlist "' +
    escapeHtml(cur.name) +
    '"?</h2>' +
    '  <p class="text-xs text-neutral-300">Playlist bude označen jako neaktivní (historie odehraných akcí zůstane nedotčena).</p>' +
    '  <div class="grid grid-cols-2 gap-2.5">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="executeDeletePlaylist()" class="h-12 rounded-xl bg-red-600 text-white font-extrabold text-sm">Smazat</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function executeDeletePlaylist() {
  closeModal();
  const bid = getActiveBandIdSafe();
  const delId = state.repViewPlaylistId;
  enqueueOperation(bid, { type: SYNC_OPS.DELETE_PLAYLIST, playlistId: delId });
  state.playlists = state.playlists.filter((p) => !(p.bandId === bid && p.id === delId));
  state.songs = state.songs.filter((s) => !(s.bandId === bid && s.playlistId === delId));
  const remaining = getActiveBandPlaylists();
  state.repViewPlaylistId = remaining.length ? remaining[0].id : null;
  saveState(state, false);
  renderAll();
  scheduleQueueFlushSoon();
  showToast('Playlist odstraněn.', 'info');
}

function openSongFormModal(songId) {
  const existing = songId ? state.songs.find((s) => s.id === songId) : null;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">' +
    (existing ? 'Upravit píseň' : 'Nová píseň') +
    '</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <form onsubmit="submitSongForm(event, \'' +
    (existing ? existing.id : '') +
    '\')" class="space-y-3">' +
    '    <div class="grid grid-cols-3 gap-2">' +
    '      <div><label class="block text-xs font-bold text-neutral-300 mb-1">Číslo *</label>' +
    '      <input id="sf-number" type="text" required value="' +
    escapeHtml(existing ? existing.number : '') +
    '" class="w-full h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white font-mono" /></div>' +
    '      <div class="col-span-2"><label class="block text-xs font-bold text-neutral-300 mb-1">Název *</label>' +
    '      <input id="sf-title" type="text" required value="' +
    escapeHtml(existing ? existing.title : '') +
    '" class="w-full h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    </div>' +
    '    <div><label class="block text-xs font-bold text-neutral-300 mb-1">Interpret *</label>' +
    '    <input id="sf-artist" type="text" required value="' +
    escapeHtml(existing ? existing.artist : '') +
    '" class="w-full h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" /></div>' +
    '    <details class="bg-[#0E0E0E] border border-[#242424] rounded-xl p-3"' +
    (existing && (existing.key || existing.bpm || existing.genre || existing.note) ? ' open' : '') +
    '>' +
    '      <summary class="text-xs font-bold text-neutral-400 cursor-pointer">Volitelné údaje (Tónina, BPM, Délka, Žánr, Poznámka)</summary>' +
    '      <div class="space-y-2.5 pt-3">' +
    '        <div class="grid grid-cols-3 gap-2">' +
    '          <div><label class="block text-[11px] font-bold text-neutral-400 mb-1">Tónina</label>' +
    '          <input id="sf-key" type="text" value="' +
    escapeHtml(existing ? existing.key : '') +
    '" class="w-full h-11 px-3 rounded-xl bg-[#141414] border border-[#333] text-white" /></div>' +
    '          <div><label class="block text-[11px] font-bold text-neutral-400 mb-1">BPM</label>' +
    '          <input id="sf-bpm" type="number" value="' +
    escapeHtml(existing && existing.bpm ? existing.bpm : '') +
    '" class="w-full h-11 px-3 rounded-xl bg-[#141414] border border-[#333] text-white" /></div>' +
    '          <div><label class="block text-[11px] font-bold text-neutral-400 mb-1">Délka (mm:ss)</label>' +
    '          <input id="sf-dur" type="text" value="' +
    formatDurationMinSec(existing ? existing.durationSec : 210) +
    '" class="w-full h-11 px-3 rounded-xl bg-[#141414] border border-[#333] text-white font-mono" /></div>' +
    '        </div>' +
    '        <div><label class="block text-[11px] font-bold text-neutral-400 mb-1">Žánr / Kategorie</label>' +
    '        <input id="sf-genre" type="text" value="' +
    escapeHtml(existing ? existing.genre : '') +
    '" class="w-full h-11 px-3 rounded-xl bg-[#141414] border border-[#333] text-white" /></div>' +
    '        <div><label class="block text-[11px] font-bold text-neutral-400 mb-1">Poznámka k aranži</label>' +
    '        <input id="sf-note" type="text" value="' +
    escapeHtml(existing ? existing.note : '') +
    '" class="w-full h-11 px-3 rounded-xl bg-[#141414] border border-[#333] text-white" /></div>' +
    '      </div>' +
    '    </details>' +
    '    <button type="submit" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Uložit píseň</button>' +
    '  </form>' +
    '</div>';
  openModal(html);
}

function submitSongForm(e, existingId) {
  e.preventDefault();
  const bid = getActiveBandIdSafe();
  const plId = state.repViewPlaylistId || DEFAULT_PLAYLIST_ID;
  const pl = getPlaylistById(plId);

  const songData = {
    id: existingId || uid('song'),
    bandId: bid,
    playlistId: plId,
    number: String(document.getElementById('sf-number').value || '').trim(),
    title: String(document.getElementById('sf-title').value || '').trim(),
    artist: String(document.getElementById('sf-artist').value || '').trim(),
    key: String((document.getElementById('sf-key') || {}).value || '').trim(),
    bpm: (document.getElementById('sf-bpm') || {}).value ? Number(document.getElementById('sf-bpm').value) : null,
    durationSec: parseDurationInputToSec((document.getElementById('sf-dur') || {}).value),
    genre: String((document.getElementById('sf-genre') || {}).value || '').trim(),
    note: String((document.getElementById('sf-note') || {}).value || '').trim(),
    active: true
  };

  if (!songData.title || !songData.artist) return;

  const idx = state.songs.findIndex((s) => s.id === songData.id);
  if (idx !== -1) {
    state.songs[idx] = songData;
  } else {
    state.songs.push(songData);
  }

  enqueueOperation(bid, {
    type: SYNC_OPS.UPSERT_SONG,
    playlistId: plId,
    playlistName: pl ? pl.name : '',
    song: songData
  });

  closeModal();
  saveState(state, false);
  renderAllPreservingScroll();
  scheduleQueueFlushSoon();
  showToast('Píseň uložena.', 'success');
}

function confirmSoftDeleteSong(songId) {
  const song = state.songs.find((s) => s.id === songId);
  if (!song) return;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Smazat píseň "' +
    escapeHtml(song.title) +
    '"?</h2>' +
    '  <p class="text-xs text-neutral-300">Píseň se odebere z playlistu (historie odehraných koncertů zůstane zachována).</p>' +
    '  <div class="grid grid-cols-2 gap-2.5">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="executeSoftDeleteSong(\'' +
    song.id +
    '\')" class="h-12 rounded-xl bg-red-600 text-white font-extrabold text-sm">Odstranit</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function executeSoftDeleteSong(songId) {
  closeModal();
  const bid = getActiveBandIdSafe();
  const song = state.songs.find((s) => s.id === songId);
  if (!song) return;

  enqueueOperation(bid, {
    type: SYNC_OPS.SOFT_DELETE_SONG,
    playlistId: song.playlistId,
    songId: song.id
  });
  state.songs = state.songs.filter((s) => s.id !== songId);
  saveState(state, false);
  renderAllPreservingScroll();
  scheduleQueueFlushSoon();
  showToast('Píseň odstraněna z playlistu.', 'info');
}

function toggleBulkMode() {
  bulkModeActive = !bulkModeActive;
  bulkSelectedSongIds = [];
  renderAllPreservingScroll();
}

function toggleBulkSongSelect(songId) {
  const idx = bulkSelectedSongIds.indexOf(songId);
  if (idx === -1) bulkSelectedSongIds.push(songId);
  else bulkSelectedSongIds.splice(idx, 1);
  renderAllPreservingScroll();
}

function bulkSelectAllVisible() {
  const songs = getBandSongs(getActiveBandIdSafe(), state.repViewPlaylistId);
  bulkSelectedSongIds = songs.map((s) => s.id);
  renderAllPreservingScroll();
}

function bulkClearSelection() {
  bulkSelectedSongIds = [];
  renderAllPreservingScroll();
}

function openBulkCopyModal() {
  if (!bulkSelectedSongIds.length) {
    showToast('Nejprve vyber alespoň jednu píseň.', 'info');
    return;
  }
  const pls = getActiveBandPlaylists();
  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Kopírovat ' +
    bulkSelectedSongIds.length +
    ' písní do playlistu</h2>' +
    '  <select id="bulk-copy-target" class="stage-select-input w-full h-12 px-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-white">' +
    pls.map((p) => '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) + '</option>').join('') +
    '  </select>' +
    '  <div class="grid grid-cols-2 gap-2">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="executeBulkCopy()" class="h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Zkopírovat</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function executeBulkCopy() {
  const targetPlId = String(document.getElementById('bulk-copy-target').value || '');
  const bid = getActiveBandIdSafe();
  const pl = getPlaylistById(targetPlId);
  if (!targetPlId) return;

  const copies = [];
  bulkSelectedSongIds.forEach((sid) => {
    const src = state.songs.find((s) => s.id === sid);
    if (src) {
      copies.push(Object.assign({}, src, { id: uid('song'), playlistId: targetPlId }));
    }
  });
  state.songs = state.songs.concat(copies);
  enqueueOperation(bid, {
    type: SYNC_OPS.BULK_UPSERT_SONGS,
    playlistId: targetPlId,
    playlistName: pl ? pl.name : '',
    songs: copies
  });

  closeModal();
  bulkModeActive = false;
  bulkSelectedSongIds = [];
  saveState(state, false);
  renderAll();
  scheduleQueueFlushSoon();
  showToast('Zkopírováno ' + copies.length + ' písní.', 'success');
}

function openBulkGenreModal() {
  if (!bulkSelectedSongIds.length) {
    showToast('Nejprve vyber alespoň jednu píseň.', 'info');
    return;
  }
  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Nastavit žánr pro ' +
    bulkSelectedSongIds.length +
    ' písní</h2>' +
    '  <input id="bulk-genre-val" type="text" placeholder="Např. Rock / Pop / Lidovka" class="w-full h-12 px-3.5 rounded-xl bg-[#0D0D0D] border border-[#333] text-white" />' +
    '  <div class="grid grid-cols-2 gap-2">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="executeBulkGenre()" class="h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Uložit žánr</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function executeBulkGenre() {
  const genre = String(document.getElementById('bulk-genre-val').value || '').trim();
  const bid = getActiveBandIdSafe();
  const plId = state.repViewPlaylistId || DEFAULT_PLAYLIST_ID;
  const pl = getPlaylistById(plId);
  const updated = [];

  state.songs.forEach((s) => {
    if (bulkSelectedSongIds.indexOf(s.id) !== -1) {
      s.genre = genre;
      updated.push(s);
    }
  });

  if (updated.length) {
    enqueueOperation(bid, {
      type: SYNC_OPS.BULK_UPSERT_SONGS,
      playlistId: plId,
      playlistName: pl ? pl.name : '',
      songs: updated
    });
  }
  closeModal();
  bulkModeActive = false;
  bulkSelectedSongIds = [];
  saveState(state, false);
  renderAll();
  scheduleQueueFlushSoon();
  showToast('Žánr hromadně nastaven.', 'success');
}

function confirmBulkSoftDelete() {
  if (!bulkSelectedSongIds.length) {
    showToast('Nejprve vyber alespoň jednu píseň.', 'info');
    return;
  }
  const html =
    '<div class="p-5 space-y-4">' +
    '  <h2 class="text-lg font-extrabold text-white">Odstranit ' +
    bulkSelectedSongIds.length +
    ' vybraných písní?</h2>' +
    '  <div class="grid grid-cols-2 gap-2">' +
    '    <button type="button" onclick="closeModal()" class="h-12 rounded-xl bg-[#1E1E1E] border border-[#333] text-neutral-200 font-bold text-sm">Zrušit</button>' +
    '    <button type="button" onclick="executeBulkSoftDelete()" class="h-12 rounded-xl bg-red-600 text-white font-extrabold text-sm">Odstranit</button>' +
    '  </div>' +
    '</div>';
  openModal(html);
}

function executeBulkSoftDelete() {
  closeModal();
  const bid = getActiveBandIdSafe();
  const plId = state.repViewPlaylistId || DEFAULT_PLAYLIST_ID;
  const ids = bulkSelectedSongIds.slice();

  enqueueOperation(bid, {
    type: SYNC_OPS.BULK_SOFT_DELETE_SONGS,
    playlistId: plId,
    songIds: ids
  });
  state.songs = state.songs.filter((s) => ids.indexOf(s.id) === -1);
  bulkModeActive = false;
  bulkSelectedSongIds = [];
  saveState(state, false);
  renderAll();
  scheduleQueueFlushSoon();
  showToast('Vybrané písně odstraněny.', 'info');
}

function exportCurrentPlaylistCsv() {
  const bid = getActiveBandIdSafe();
  const plId = state.repViewPlaylistId || DEFAULT_PLAYLIST_ID;
  const csv = buildRepertoireCsvForPlaylist(bid, plId);
  openExportTextModal('Export repertoáru (CSV)', csv, 'stagelist-repertoar.csv');
}

function openImportModal() {
  pendingImportPreview = null;
  const html =
    '<div class="p-5 space-y-4">' +
    '  <div class="flex items-center justify-between">' +
    '    <h2 class="text-lg font-extrabold text-white">Import skladeb</h2>' +
    '    <button type="button" onclick="closeModal()" class="w-10 h-10 rounded-xl bg-[#1E1E1E] text-neutral-400">✕</button>' +
    '  </div>' +
    '  <div class="bg-[#0E0E0E] border border-[#242424] rounded-xl p-3 text-xs text-neutral-300 space-y-1.5">' +
    '    <div><strong>Povinné sloupce:</strong> <code class="text-cyan-300">Cislo, Nazev, Interpret</code></div>' +
    '    <div><strong>Volitelné:</strong> Tonina, BPM, Delka_Sek, Poznamka, Zanr</div>' +
    '    <button type="button" onclick="downloadSampleImportCsv()" class="text-cyan-300 font-bold underline pt-1">Stáhnout vzorový CSV soubor</button>' +
    '  </div>' +
    '  <div>' +
    '    <label class="block text-xs font-bold text-neutral-300 mb-1">Nahrát soubor (.xlsx, .xls, .csv)</label>' +
    '    <input type="file" accept=".xlsx,.xls,.csv" onchange="handleImportFileUpload(this)" class="w-full text-xs text-neutral-300 file:mr-3 file:py-2 file:px-3 file:rounded-xl file:border-0 file:bg-cyan-500 file:text-black file:font-bold" />' +
    '  </div>' +
    '  <div>' +
    '    <label class="block text-xs font-bold text-neutral-300 mb-1">Nebo vlož tabulku (Ctrl+V z Google Sheets / Excelu)</label>' +
    '    <textarea id="import-paste-box" oninput="handleImportPasteText(this.value)" placeholder="Vlož řádky se záhlavím..." class="w-full h-24 p-3 rounded-xl bg-[#0D0D0D] border border-[#333] text-xs font-mono text-white"></textarea>' +
    '  </div>' +
    '  <div id="import-preview-area" class="space-y-3"></div>' +
    '</div>';
  openModal(html);
}

function downloadSampleImportCsv() {
  const sample = 'Cislo,Nazev,Interpret,Tonina,BPM,Delka_Sek,Poznamka,Zanr\n1,Ukázková píseň,Kapela,G,120,210,Krátké intro,Rock';
  const blob = new Blob(['\uFEFF' + sample], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'stagelist-vzor-import.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function handleImportFileUpload(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      if (typeof window.XLSX === 'undefined') {
        showToast('Knihovna XLSX není načtena.', 'error');
        return;
      }
      const wb = window.XLSX.read(new Uint8Array(ev.target.result), { type: 'array' });
      const firstSheet = wb.Sheets[wb.SheetNames[0]];
      const aoa = window.XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: '' });
      processImportedMatrix(aoa);
    } catch (err) {
      showToast('Chyba čtení souboru: ' + err.message, 'error');
    }
  };
  reader.readAsArrayBuffer(file);
}

function handleImportPasteText(txt) {
  const raw = String(txt || '').trim();
  if (!raw) return;
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return;
  const sep = lines[0].indexOf('\t') !== -1 ? '\t' : lines[0].indexOf(';') !== -1 ? ';' : ',';
  const matrix = lines.map((line) => line.split(sep).map((c) => c.trim().replace(/^"|"$/g, '')));
  processImportedMatrix(matrix);
}

function processImportedMatrix(aoa) {
  const area = document.getElementById('import-preview-area');
  if (!area || !Array.isArray(aoa) || aoa.length < 2) return;

  const headers = aoa[0].map((h) => stripDiacritics(String(h || '').trim()));
  const findCol = (aliases) => {
    for (let i = 0; i < headers.length; i++) {
      for (let a = 0; a < aliases.length; a++) {
        if (headers[i].indexOf(aliases[a]) !== -1) return i;
      }
    }
    return -1;
  };

  const colNum = findCol(['cislo', 'number', 'č.']);
  const colTitle = findCol(['nazev', 'title', 'pisen', 'song']);
  const colArtist = findCol(['interpret', 'artist', 'autor']);
  const colKey = findCol(['tonina', 'key']);
  const colBpm = findCol(['bpm']);
  const colDur = findCol(['delka', 'duration']);
  const colNote = findCol(['poznamka', 'note']);
  const colGenre = findCol(['zanr', 'genre', 'kategorie']);

  if (colNum === -1 || colTitle === -1 || colArtist === -1) {
    area.innerHTML =
      '<div class="text-xs text-red-400 bg-red-950/40 border border-red-500/40 rounded-xl p-3">Chybí povinné sloupce (Cislo, Nazev, Interpret).</div>';
    return;
  }

  const validSongs = [];
  let skippedRows = 0;
  const seenKeys = {};

  for (let r = 1; r < aoa.length; r++) {
    const row = aoa[r];
    const num = String(row[colNum] || '').trim();
    const title = String(row[colTitle] || '').trim();
    const artist = String(row[colArtist] || '').trim();
    if (!title || !artist) {
      skippedRows++;
      continue;
    }
    const dupKey = stripDiacritics(num + '|' + title + '|' + artist);
    if (seenKeys[dupKey]) {
      skippedRows++;
      continue;
    }
    seenKeys[dupKey] = true;

    validSongs.push({
      id: uid('song'),
      number: num,
      title,
      artist,
      key: colKey !== -1 ? String(row[colKey] || '').trim() : '',
      bpm: colBpm !== -1 && row[colBpm] ? Number(row[colBpm]) : null,
      durationSec: colDur !== -1 && row[colDur] ? parseDurationInputToSec(row[colDur]) : 210,
      note: colNote !== -1 ? String(row[colNote] || '').trim() : '',
      genre: colGenre !== -1 ? String(row[colGenre] || '').trim() : '',
      active: true
    });
  }

  pendingImportPreview = validSongs;
  area.innerHTML =
    '<div class="bg-[#0E0E0E] border border-cyan-500/40 rounded-xl p-3 space-y-2.5">' +
    '  <div class="text-xs font-bold text-cyan-300">Načteno platných skladeb: ' +
    validSongs.length +
    (skippedRows ? ' (přeskočeno/duplicity: ' + skippedRows + ')' : '') +
    '</div>' +
    '  <select id="import-target-mode" onchange="toggleImportNewPlName(this.value)" class="stage-select-input w-full h-11 px-3 rounded-xl bg-[#141414] border border-[#333] text-xs font-bold text-white">' +
    '    <option value="append">Doplnit do aktuálního playlistu</option>' +
    '    <option value="replace">Nahradit obsah aktuálního playlistu</option>' +
    '    <option value="new">Vytvořit nový playlist</option>' +
    '  </select>' +
    '  <input id="import-new-pl-name" type="text" placeholder="Název nového playlistu..." class="hidden w-full h-11 px-3 rounded-xl bg-[#141414] border border-[#333] text-xs text-white" />' +
    '  <button type="button" onclick="confirmExecuteImport()" class="w-full h-12 rounded-xl bg-cyan-500 text-black font-extrabold text-sm">Importovat skladby</button>' +
    '</div>';
}

function toggleImportNewPlName(mode) {
  const inp = document.getElementById('import-new-pl-name');
  if (!inp) return;
  if (mode === 'new') inp.classList.remove('hidden');
  else inp.classList.add('hidden');
}

function confirmExecuteImport() {
  if (!pendingImportPreview || !pendingImportPreview.length) return;
  const mode = String((document.getElementById('import-target-mode') || {}).value || 'append');
  const bid = getActiveBandIdSafe();
  let targetPlId = state.repViewPlaylistId || DEFAULT_PLAYLIST_ID;
  let targetPlName = '';

  if (mode === 'new') {
    targetPlName =
      String((document.getElementById('import-new-pl-name') || {}).value || '').trim() || 'Import ' + getTodayDateStr();
    targetPlId = 'pl-' + Date.now().toString(36);
    state.playlists.push({
      id: targetPlId,
      bandId: bid,
      name: targetPlName,
      active: true
    });
    enqueueOperation(bid, { type: SYNC_OPS.CREATE_PLAYLIST, playlistId: targetPlId, playlistName: targetPlName });
    state.repViewPlaylistId = targetPlId;
  } else {
    const curPl = getPlaylistById(targetPlId);
    targetPlName = curPl ? curPl.name : 'Hlavní repertoár';
  }

  const importedSongs = pendingImportPreview.map((s) => Object.assign({}, s, { bandId: bid, playlistId: targetPlId }));

  if (mode === 'replace') {
    state.songs = state.songs.filter((s) => !(s.bandId === bid && s.playlistId === targetPlId));
    state.songs = state.songs.concat(importedSongs);
    enqueueOperation(bid, {
      type: SYNC_OPS.REPLACE_PLAYLIST_SONGS,
      playlistId: targetPlId,
      playlistName: targetPlName,
      songs: importedSongs
    });
  } else {
    state.songs = state.songs.concat(importedSongs);
    enqueueOperation(bid, {
      type: SYNC_OPS.BULK_UPSERT_SONGS,
      playlistId: targetPlId,
      playlistName: targetPlName,
      songs: importedSongs
    });
  }

  closeModal();
  saveState(state, false);
  renderAll();
  scheduleQueueFlushSoon();
  showToast('Importováno ' + importedSongs.length + ' skladeb.', 'success');
}

// =============================================================================
// ČASOVAČE, SERVICE WORKER, INICIALIZACE A GLOBÁLNÍ VAZBY NA WINDOW
// =============================================================================

function tickTimers() {
  const session = getActiveSession();
  if (!session || !session.liveState) return;
  const ls = session.liveState;

  if (ls.mode === LIVE_MODES.PLAYING) {
    const setEl = document.getElementById('stage-set-timer');
    const songEl = document.getElementById('stage-song-timer');
    if (setEl) setEl.textContent = formatClock(getLiveSetElapsedSec(session));
    if (songEl) songEl.textContent = formatClock(getLiveSongElapsedSec(session));
  } else if (ls.breakStartTime) {
    const breakEl = document.getElementById('stage-break-timer');
    if (breakEl) breakEl.textContent = formatClock(getLiveBreakElapsedSec(session));
  }
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

function initApp() {
  registerServiceWorker();
  state = loadState();
  const joinedFromQr = parseShareHashFromUrl();

  renderAll();
  updateScrollToTopButton();

  if (liveTickIntervalId) clearInterval(liveTickIntervalId);
  liveTickIntervalId = setInterval(tickTimers, 1000);

  window.addEventListener('scroll', updateScrollToTopButton, { passive: true });
  window.addEventListener('resize', updateHeaderHeightCssVar);
  window.addEventListener('storage', handleStorageSyncEvent);
  window.addEventListener('afterprint', () => {
    const printEl = document.getElementById('print-area');
    if (printEl) printEl.innerHTML = '';
  });

  window.addEventListener('online', () => {
    if (state.syncQueue.length > 0) flushSyncQueue(false);
    fetchPollFromServer(false, true);
    scheduleNextPoll();
    renderAllPreservingScroll();
  });

  window.addEventListener('offline', () => {
    renderAllPreservingScroll();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (pollTimerId) {
        clearTimeout(pollTimerId);
        pollTimerId = null;
      }
    } else {
      if (state.apiConfig.wakeLockEnabled) requestWakeLock();
      if (canUseServerSync(state, getActiveBandIdSafe())) {
        if (state.syncQueue.length > 0) flushSyncQueue(false);
        fetchPollFromServer(false, true);
        scheduleNextPoll();
      }
    }
  });

  const modalBackdrop = document.getElementById('modal-backdrop');
  if (modalBackdrop) {
    modalBackdrop.addEventListener('click', (e) => {
      if (e.target === modalBackdrop) closeModal();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });

  if (state.apiConfig.wakeLockEnabled) {
    requestWakeLock();
  }

  if (joinedFromQr) {
    showToast('Kapela připojena přes QR odkaz v roli Hráč.', 'info');
  }

  if (canUseServerSync(state, getActiveBandIdSafe()) && !hasTriggeredInitialSync) {
    hasTriggeredInitialSync = true;
    fetchPollFromServer(true, true).then(() => {
      scheduleNextPoll();
    });
  } else {
    scheduleNextPoll();
  }
}

// Explicitní navěšení všech inline handlerů z HTML / šablon na window (kvůli ES modulům)
Object.assign(window, {
  openRoleModal,
  prepareRoleSelection,
  submitRolePinForm,
  closeModal,
  scrollToPageTop,
  switchTab,
  pinElementUnderHeader,
  selectStageReadOnlySet,
  openEditorForNextSet,
  startLiveSet,
  editCurrentSetInEditor,
  completeCurrentSong,
  stepBackSong,
  togglePauseCurrentSong,
  confirmFinishSetEarly,
  finishCurrentSetConfirmed,
  openAdhocInsertModal,
  skipLiveSong,
  moveLiveSong,
  deleteLiveSong,
  switchAdhocMode,
  onAdhocSearchInput,
  clearAdhocSearch,
  toggleAdhocHidePlayed,
  handleAdhocPickSong,
  confirmAdhocInsertSong,
  renderAdhocInsertModalContent,
  submitAdhocCustomForm,
  selectEditorSet,
  addNextSetInEditor,
  changeEditorSourcePlaylist,
  onEditorSearchInput,
  clearEditorSearch,
  toggleEditorHidePlayed,
  addSongToEditorDraft,
  confirmAddSongToEditor,
  openEditorCustomSongModal,
  submitEditorCustomSong,
  moveDraftItem,
  removeDraftItem,
  confirmPublishEditorSet,
  executePublishEditorSet,
  switchEditorMobilePane,
  openBandModal,
  submitBandForm,
  confirmDeleteActiveBand,
  executeDeleteActiveBand,
  switchActiveBand,
  openExportHistoryCsvModal,
  openCreateSessionModal,
  submitCreateSession,
  toggleSessionExpanded,
  activateSessionLive,
  editPlannedSessionInEditor,
  reopenClosedSession,
  closeActiveSession,
  openEditSessionMetaModal,
  submitEditSessionMeta,
  openCloneSessionModal,
  submitCloneSession,
  exportSessionSetlistXlsx,
  printStageSetlist,
  manualFullSyncNow,
  flushSyncQueue,
  toggleWakeLockSetting,
  triggerBackupDownload,
  copyShareLink,
  confirmRotateReadToken,
  executeRotateReadToken,
  saveBandPins,
  copyToClipboard,
  downloadLastExportCsv,
  openPlaylistModal,
  submitPlaylistModal,
  confirmDeletePlaylist,
  executeDeletePlaylist,
  changeRepertoirePlaylist,
  openSongFormModal,
  submitSongForm,
  confirmSoftDeleteSong,
  executeSoftDeleteSong,
  toggleBulkMode,
  toggleBulkSongSelect,
  bulkSelectAllVisible,
  bulkClearSelection,
  openBulkCopyModal,
  executeBulkCopy,
  openBulkGenreModal,
  executeBulkGenre,
  confirmBulkSoftDelete,
  executeBulkSoftDelete,
  openImportModal,
  downloadSampleImportCsv,
  handleImportFileUpload,
  handleImportPasteText,
  toggleImportNewPlName,
  confirmExecuteImport,
  exportCurrentPlaylistCsv,
  exportCurrentPlaylistXlsx,
  printClientRepertoire,
  onRepSearchInput,
  clearRepSearch,
  pingServerConnection
});

document.addEventListener('DOMContentLoaded', initApp);
