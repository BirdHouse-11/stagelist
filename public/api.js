/**
 * StageList Pro – REST klient proti Cloudflare Workeru, správa tokenů a offline fronta syncQueue
 */
import {
  ROLES,
  API_ENDPOINTS,
  HTTP_HEADERS,
  SYNC_OPS,
  ERROR_CODES
} from './contract.js';

let isSyncInFlight = false;
let isPollingInFlight = false;

export function isDeviceOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function getBandReadToken(state, bandId) {
  if (!state || !state.bandTokens) return '';
  return String(state.bandTokens[bandId] || '').trim();
}

export function getBandAuthEntry(state, bandId) {
  if (!state || !state.authTokens) return null;
  const entry = state.authTokens[bandId];
  if (!entry || !entry.token) return null;
  if (entry.expiresAt && Number(entry.expiresAt) <= Date.now()) {
    delete state.authTokens[bandId];
    return null;
  }
  return entry;
}

export function setBandAuthEntry(state, bandId, token, role, expiresAt) {
  if (!state.authTokens) state.authTokens = {};
  state.authTokens[bandId] = {
    token: String(token),
    role: String(role),
    expiresAt: Number(expiresAt || Date.now() + 24 * 60 * 60 * 1000)
  };
}

export function clearBandAuthEntry(state, bandId) {
  if (state && state.authTokens && bandId) {
    delete state.authTokens[bandId];
  }
}

export function canUseServerSync(state, bandId) {
  const hasRt = Boolean(getBandReadToken(state, bandId));
  const hasJwt = Boolean(getBandAuthEntry(state, bandId));
  return hasRt || hasJwt;
}

async function safeFetchJson(url, options) {
  const fetchOpts = Object.assign(
    {
      credentials: 'same-origin',
      cache: 'no-store'
    },
    options || {}
  );

  let res = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, fetchOpts);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (typeof document !== 'undefined' && document.hidden) throw err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  if (lastErr || !res) {
    throw lastErr || new Error('Síťová chyba spojení se serverem.');
  }

  const rawText = await res.text();
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('Server vrátil prázdnou odpověď.');
  }
  if (trimmed.charAt(0) === '<') {
    throw new Error('Server vrátil HTML stránku místo JSON odpovědi.');
  }
  return JSON.parse(trimmed);
}

export async function pingServerConnection() {
  return await safeFetchJson(`${API_ENDPOINTS.STATE}?action=ping`, { method: 'GET' });
}

export async function loginRoleOnServer(state, bandId, role, pin) {
  if (isDeviceOffline()) {
    return { ok: false, code: 0, error: 'Zařízení je offline. Ověření PINu vyžaduje připojení k internetu.' };
  }

  const headers = { 'Content-Type': 'application/json' };
  const rt = getBandReadToken(state, bandId);
  if (rt) {
    headers[HTTP_HEADERS.READ_TOKEN] = rt;
  }

  const data = await safeFetchJson(API_ENDPOINTS.LOGIN, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bandId, role, pin })
  });

  if (!data || !data.ok) {
    return data || { ok: false, code: 500, error: 'Neplatná odpověď serveru.' };
  }

  const resolvedBandId = String(data.bandId || bandId);
  setBandAuthEntry(state, resolvedBandId, data.token, data.role || role, data.expiresAt);

  if (data.role === ROLES.KAPELNIK && data.readToken) {
    state.bandTokens[resolvedBandId] = String(data.readToken);
  }
  if (Array.isArray(data.bands) && data.bands.length) {
    state.bands = data.bands.map((b) => ({
      id: String(b.id),
      name: String(b.name || 'Kapela'),
      active: true
    }));
  }

  return data;
}

export async function fetchStateFromServer(state, fullLoad, silent, callbacks) {
  const bid = callbacks.getActiveBandIdSafe();
  const rt = getBandReadToken(state, bid);
  const auth = getBandAuthEntry(state, bid);

  if ((!rt && !auth) || isDeviceOffline()) {
    return { ok: false, skipped: true };
  }
  if (isPollingInFlight && !fullLoad) {
    return { ok: false, skipped: true };
  }

  isPollingInFlight = true;
  const startedAt = Date.now();
  const meta = callbacks.getBandSyncMeta(bid);

  try {
    const params = new URLSearchParams();
    if (bid) params.set('bandId', bid);
    params.set('v', String(fullLoad ? 0 : meta.revision || 0));
    params.set('full', fullLoad ? '1' : '0');

    const headers = {};
    if (rt) headers[HTTP_HEADERS.READ_TOKEN] = rt;
    if (auth && auth.token) headers[HTTP_HEADERS.AUTHORIZATION] = `Bearer ${auth.token}`;

    const data = await safeFetchJson(`${API_ENDPOINTS.STATE}?${params.toString()}`, {
      method: 'GET',
      headers
    });

    state.syncStats.lastPollDurationMs = Date.now() - startedAt;

    if (!data || !data.ok) {
      const code = data ? data.code : 500;
      const errCode = data ? data.errorCode : '';
      const errMsg = (data && data.error) ? data.error : 'Chyba synchronizace ze serveru.';
      state.syncStats.lastError = errMsg;

      if (code === 401 || code === 403 || errCode === ERROR_CODES.INVALID_READ_TOKEN || errCode === ERROR_CODES.UNAUTHORIZED) {
        callbacks.handleServerAuthFailure(errCode || ERROR_CODES.INVALID_READ_TOKEN, errMsg);
      } else if (!silent) {
        callbacks.showToast(errMsg, 'error');
      }
      callbacks.saveState(state, false);
      return { ok: false, error: errMsg };
    }

    const resolvedBandId = String(data.bandId || bid);
    if (rt && resolvedBandId && !state.bandTokens[resolvedBandId]) {
      state.bandTokens[resolvedBandId] = rt;
    }
    if (!state.activeBandId && resolvedBandId) {
      state.activeBandId = resolvedBandId;
    }

    state.syncStats.lastSyncAt = Date.now();
    state.syncStats.lastError = null;

    let changed = false;
    if (fullLoad) {
      callbacks.mergeFullServerPayload(data);
      changed = true;
    } else if (data.changed && data.liveState) {
      changed = callbacks.applyIncomingLiveState(
        resolvedBandId,
        data.revision,
        data.lastActionId,
        data.liveState
      );
    } else if (typeof data.revision === 'number') {
      const resolvedMeta = callbacks.getBandSyncMeta(resolvedBandId);
      resolvedMeta.revision = Math.max(resolvedMeta.revision || 0, Number(data.revision));
    }

    callbacks.saveState(state, false);
    if (changed) {
      callbacks.renderAllPreservingScroll();
    }
    return { ok: true, changed };
  } catch (err) {
    if (typeof document !== 'undefined' && document.hidden) {
      return { ok: false, aborted: true };
    }
    state.syncStats.lastError = err.message || 'Chyba spojení se serverem.';
    callbacks.saveState(state, false);
    if (!silent) {
      callbacks.showToast('Synchronizace se nezdařila: ' + state.syncStats.lastError, 'error');
    }
    return { ok: false, error: state.syncStats.lastError };
  } finally {
    isPollingInFlight = false;
  }
}

export async function flushSyncQueue(state, manualTrigger, callbacks) {
  if (isSyncInFlight) return;
  if (!state.syncQueue.length) {
    if (manualTrigger) callbacks.showToast('Fronta synchronizace je prázdná.', 'info');
    return;
  }
  if (isDeviceOffline()) {
    if (manualTrigger) callbacks.showToast('Zařízení je offline – změny jsou bezpečně ve frontě.', 'info');
    return;
  }

  isSyncInFlight = true;
  let conflictHandled = false;

  try {
    while (state.syncQueue.length > 0) {
      const targetBandId = state.syncQueue[0].bandId || callbacks.getActiveBandIdSafe();
      const auth = getBandAuthEntry(state, targetBandId) || (state.currentRole === ROLES.KAPELNIK ? getBandAuthEntry(state, callbacks.getActiveBandIdSafe()) : null);

      if (!auth || !auth.token || state.currentRole === ROLES.PLAYER) {
        if (manualTrigger) {
          callbacks.showToast('Pro odeslání změn na server se přepni do ověřené role Frontman nebo Kapelník.', 'error');
        }
        break;
      }

      const batchOps = state.syncQueue.filter((op) => op.bandId === targetBandId);
      if (!batchOps.length) break;

      const data = await safeFetchJson(API_ENDPOINTS.SYNC, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [HTTP_HEADERS.AUTHORIZATION]: `Bearer ${auth.token}`
        },
        body: JSON.stringify({
          bandId: targetBandId,
          operations: batchOps
        })
      });

      if (!data || !data.ok) {
        const code = data ? data.code : 500;
        const errCode = data ? data.errorCode : '';
        const errMsg = (data && data.error) ? data.error : 'Chyba při ukládání změn na server.';
        state.syncStats.lastError = errMsg;

        if (code === 401 || code === 403 || errCode === ERROR_CODES.UNAUTHORIZED || errCode === ERROR_CODES.FORBIDDEN) {
          callbacks.handleServerAuthFailure(errCode || ERROR_CODES.UNAUTHORIZED, errMsg);
        } else if (manualTrigger) {
          callbacks.showToast(errMsg, 'error');
        }
        callbacks.saveState(state, false);
        break;
      }

      const meta = callbacks.getBandSyncMeta(targetBandId);
      const resultsById = {};
      if (Array.isArray(data.results)) {
        for (let r = 0; r < data.results.length; r++) {
          const item = data.results[r];
          if (item && item.id) resultsById[item.id] = item;
        }
      }

      const resolvedIds = {};
      for (let i = 0; i < batchOps.length; i++) {
        const sentOp = batchOps[i];
        const resItem = resultsById[sentOp.id];
        resolvedIds[sentOp.id] = true;

        if (resItem && resItem.ok && sentOp.type === SYNC_OPS.ROTATE_READ_TOKEN && resItem.readToken) {
          state.bandTokens[targetBandId] = String(resItem.readToken);
        }
        if (resItem && resItem.ok && sentOp.type === SYNC_OPS.CREATE_BAND && resItem.bandId && resItem.readToken) {
          state.bandTokens[resItem.bandId] = String(resItem.readToken);
        }

        if (resItem && !resItem.ok && resItem.errorCode === ERROR_CODES.REVISION_CONFLICT) {
          conflictHandled = true;
          const serverRev = Number(resItem.currentRevision || data.revision || 0);
          meta.revision = serverRev;
          if (resItem.currentState) {
            callbacks.applyIncomingLiveState(
              targetBandId,
              serverRev,
              resItem.lastActionId || '',
              resItem.currentState,
              true
            );
          }
          callbacks.showToast(
            'Stav na pódiu mezitím změnil jiný člen kapely – stažena aktuální verze.',
            'info'
          );
        }
      }

      // Odstraníme jen odeslané/vyřešené operace (novější operace vzniklé během odesílání zůstanou)
      state.syncQueue = state.syncQueue.filter((op) => !resolvedIds[op.id]);

      if (typeof data.revision === 'number' && !conflictHandled) {
        meta.revision = Math.max(meta.revision || 0, Number(data.revision));
      }
      if (data.lastActionId && !conflictHandled) {
        meta.lastActionId = String(data.lastActionId);
      }

      // Pokud v queue mezitím přibyla novější LIVE_STATE operace, aktualizujeme jí baseRevision
      for (let q = 0; q < state.syncQueue.length; q++) {
        const queued = state.syncQueue[q];
        if (queued.bandId === targetBandId && queued.type === SYNC_OPS.LIVE_STATE) {
          queued.baseRevision = meta.revision;
        }
      }

      state.syncStats.lastSyncAt = Date.now();
      state.syncStats.lastError = null;
      callbacks.saveState(state, false);
    }

    if (manualTrigger && !state.syncQueue.length && !conflictHandled) {
      callbacks.showToast('Všechny změny byly úspěšně synchronizovány.', 'success');
    }
    callbacks.renderAllPreservingScroll();
  } catch (err) {
    if (typeof document === 'undefined' || !document.hidden) {
      state.syncStats.lastError = err.message || 'Výpadek spojení při odesílání fronty.';
      callbacks.saveState(state, false);
      if (manualTrigger) {
        callbacks.showToast('Odeslání fronty selhalo, změny zůstávají uloženy lokálně.', 'error');
      }
    }
  } finally {
    isSyncInFlight = false;
  }
}

export async function downloadBackupFromServer(state, bandId, callbacks) {
  const auth = getBandAuthEntry(state, bandId);
  if (!auth || !auth.token || auth.role !== ROLES.KAPELNIK) {
    callbacks.showToast('Zálohu může stáhnout pouze přihlášený Kapelník.', 'error');
    return;
  }
  if (isDeviceOffline()) {
    callbacks.showToast('Stažení kompletní zálohy ze serveru vyžaduje připojení k internetu.', 'error');
    return;
  }

  try {
    const res = await fetch(`${API_ENDPOINTS.BACKUP}?bandId=${encodeURIComponent(bandId)}`, {
      method: 'GET',
      headers: {
        [HTTP_HEADERS.AUTHORIZATION]: `Bearer ${auth.token}`
      },
      cache: 'no-store'
    });

    if (!res.ok) {
      let msg = 'Nepodařilo se stáhnout zálohu.';
      try {
        const errJson = await res.json();
        if (errJson && errJson.error) msg = errJson.error;
        if (res.status === 401 || res.status === 403) {
          callbacks.handleServerAuthFailure(errJson.errorCode || ERROR_CODES.UNAUTHORIZED, msg);
        }
      } catch {}
      callbacks.showToast(msg, 'error');
      return;
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeBand = String(bandId || 'band').replace(/[^a-zA-Z0-9_-]/g, '_');
    a.download = `stagelist-backup-${safeBand}-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    callbacks.showToast('Kompletní záloha stažena.', 'success');
  } catch (err) {
    callbacks.showToast('Chyba stahování zálohy: ' + (err.message || ''), 'error');
  }
}
