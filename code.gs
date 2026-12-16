/**
 * StageList Pro - Produkční Backend API (Google Apps Script)
 * Architektura: 3NF oddělené listy ve 2 Google Tabulkách + víceúrovňové zabezpečení (APP_PIN + Read_Token + PIN role)
 * Poznámka: Nepoužívá @OnlyCurrentDoc, protože pracuje se dvěma samostatnými tabulkami.
 */

const CONFIG = {
  REPERTOAR_SHEET_ID: '1-IcUkK0UC-9og5xtvUC-pDiPa0FwLhu0ueFn3R-rgI4',
  HISTORIE_SHEET_ID: '1-oeIFta_YXQqxYaoWRUqlxJuv5fxK-AaFeomQ_y1u-c',
  DEFAULT_BAND_ID: 'TT-band',
  DEFAULT_BAND_NAME: 'TakyTaky',
  // Počáteční seed PINy pouze pro jednorázovou inicializaci prázdného listu _Katalog_Kapel
  // (po inicializaci lze změnit přímo v listu _Katalog_Kapel nebo v aplikaci v roli Kapelník)
  INIT_PIN_KAPELNIK: '1234',
  INIT_PIN_FRONTMAN: '5678',
  MAX_PIN_ATTEMPTS: 5,
  LOCKOUT_SECONDS: 15,
  MAX_JSON_CELL_LENGTH: 49000 
};

const SYSTEM_SHEETS = {
  CATALOG_PLAYLISTS: '_Katalog_Kapel_A_Playlistu',
  CATALOG_BANDS: '_Katalog_Kapel',
  LIVE_SYNC: 'Live_Sync'
};

const HEADERS = {
  CATALOG_PLAYLISTS: [
    'Band_ID', 'Nazev_Kapely', 'Playlist_ID', 'Nazev_Playlistu', 'Nazev_Listu', 'Aktivni', 'Aktualizovano'
  ],
  CATALOG_BANDS: [
    'Band_ID', 'Nazev_Kapely', 'Nazev_Listu_Historie', 'Read_Token', 'PIN_Kapelnik', 'PIN_Frontman', 'Aktivni', 'Aktualizovano'
  ],
  LIVE_SYNC: [
    'Band_ID', 'Version_Timestamp', 'Last_Action_Id', 'Updated_By_Role', 'Updated_At_ISO', 'State_JSON'
  ],
  PLAYLIST: [
    'Band_ID', 'Playlist_ID', 'Song_ID', 'Cislo_Zpevnik', 'Nazev', 'Interpret',
    'Tonina', 'BPM', 'Odhad_Delka_Sek', 'Poznamka', 'Zanr', 'Aktivni', 'Aktualizovano'
  ],
  HISTORY: [
    'Band_ID', 'Session_ID', 'Datum', 'Nazev_Akce', 'Lokace', 'Stav_Session',
    'Playlist_ID', 'Set_ID', 'Set_Cislo', 'Poradi', 'Song_ID', 'Cislo_Zpevnik',
    'Nazev', 'Interpret', 'Custom', 'Stav_Pisen', 'Pozastaveno', 'Skutecna_Delka_Sek',
    'Cas_Zacatku', 'Cas_Konce', 'Delka_Setu_Sek', 'Delka_Pauzy_Pred_Sek', 'Zapsano_ISO'
  ]
};

/**
 * JEDNORÁZOVÁ INICIALIZACE PRÁZDNÝCH TABULEK
 * Spusť tuto funkci ručně v editoru Apps Script po vložení ID obou tabulek.
 */
function inicializovatTabulky() {
  ensureInitialized_();
  const band = getBandCatalogRecord_(CONFIG.DEFAULT_BAND_ID);
  Logger.log('Inicializace obou Google Tabulek pro StageList proběhla úspěšně.');
  if (band) {
    Logger.log('Výchozí Band_ID: ' + band.bandId);
    Logger.log('Vygenerovaný Read_Token: ' + band.readToken);
    Logger.log('PIN Kapelník: ' + band.pinKapelnik + ' | PIN Frontman: ' + band.pinFrontman);
  }
}

/**
 * KOMPLETNÍ VYČIŠTĚNÍ A ZNOVUINICIALIZACE OBOU PŮVODNÍCH TABULEK
 * POZOR: Smaže veškerý obsah obou zadaných tabulek a založí čistou strukturu od nuly!
 * Použij pouze tehdy, když chceš původní soubory kompletně vyčistit při zachování jejich ID.
 */
function resetovatAInicializovatTabulky() {
  validateSheetIdsConfigured_();
  wipeSpreadsheet_(SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID));
  wipeSpreadsheet_(SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID));
  inicializovatTabulky();
}

function wipeSpreadsheet_(ss) {
  const tempName = '__TEMP_INIT_' + Date.now();
  const tempSheet = ss.insertSheet(tempName);
  const allSheets = ss.getSheets();
  for (let i = 0; i < allSheets.length; i++) {
    if (allSheets[i].getSheetId() !== tempSheet.getSheetId()) {
      ss.deleteSheet(allSheets[i]);
    }
  }
  // Nyní zůstává jen tempSheet; ensureInitialized_ vytvoří systémové listy a tempSheet pak smažeme
  tempSheet.setName('List 1');
}

/**
 * OVĚŘENÍ HLAVNÍHO APLIKAČNÍHO PINU (Script Properties -> APP_PIN)
 */
function verifyAppPin_(incomingPin) {
  const props = PropertiesService.getScriptProperties();
  const expectedAppPin = props.getProperty('APP_PIN');

  if (!expectedAppPin || !String(expectedAppPin).trim()) {
    return {
      ok: false,
      code: 500,
      errorCode: 'APP_PIN_NOT_CONFIGURED',
      error: 'V Google Apps Script (Script Properties) není nastaven klíč APP_PIN.'
    };
  }

  const provided = String(incomingPin || '').trim();
  if (!provided || provided !== String(expectedAppPin).trim()) {
    return {
      ok: false,
      code: 401,
      errorCode: 'INVALID_APP_PIN',
      error: 'Neplatný přístupový klíč aplikace (APP_PIN).'
    };
  }

  return { ok: true };
}

/**
 * HTTP GET - Čtení stavu (Polling) a načtení repertoáru/historie
 * Ověřuje APP_PIN ze Script Properties a Read_Token kapely. Nikdy nevrací PINy Kapelníka ani Frontmana.
 */
function doGet(e) {
  try {
    const params = (e && e.parameter) ? e.parameter : {};

    // 1. Povinné ověření APP_PIN hned na začátku
    const appPinCheck = verifyAppPin_(params.appPin);
    if (!appPinCheck.ok) {
      return jsonResponse_(appPinCheck);
    }

    const action = String(params.action || 'poll').trim();
    if (action === 'ping') {
      return jsonResponse_({ ok: true, app: 'StageList API', timestamp: Date.now() });
    }

    const bandId = String(params.bandId || CONFIG.DEFAULT_BAND_ID).trim();
    const readToken = String(params.rt || params.readToken || '').trim();
    const fullLoad = String(params.full || '0') === '1';
    const clientVersion = Number(params.v || 0);

    ensureInitialized_();

    const bandInfo = getBandCatalogRecord_(bandId);
    if (!bandInfo || !bandInfo.aktivni) {
      return jsonResponse_({
        ok: false,
        code: 404,
        errorCode: 'BAND_NOT_FOUND',
        error: 'Kapela nebyla nalezena nebo není aktivní.'
      });
    }

    if (!readToken || bandInfo.readToken !== readToken) {
      return jsonResponse_({
        ok: false,
        code: 403,
        errorCode: 'INVALID_READ_TOKEN',
        error: 'Neplatný přístupový klíč kapely (Read_Token).'
      });
    }

    const liveRecord = getLiveSyncRecord_(bandId);
    const serverVersion = liveRecord ? Number(liveRecord.versionTimestamp || 0) : 0;

    // Rychlá odpověď při nezměněném stavu (šetří přenos i denní kvótu)
    if (!fullLoad && clientVersion > 0 && serverVersion <= clientVersion) {
      return jsonResponse_({
        ok: true,
        changed: false,
        bandId: bandInfo.bandId,
        bandName: bandInfo.nazevKapely,
        historySheetName: bandInfo.nazevListuHistorie,
        serverVersionTimestamp: serverVersion,
        lastActionId: liveRecord ? liveRecord.lastActionId : ''
      });
    }

    const payload = {
      ok: true,
      changed: true,
      bandId: bandInfo.bandId,
      bandName: bandInfo.nazevKapely,
      historySheetName: bandInfo.nazevListuHistorie,
      serverVersionTimestamp: serverVersion,
      lastActionId: liveRecord ? liveRecord.lastActionId : '',
      updatedByRole: liveRecord ? liveRecord.updatedByRole : '',
      liveState: liveRecord ? liveRecord.state : null
    };

    if (fullLoad) {
      payload.bands = getPublicBandsList_();
      payload.playlists = getBandPlaylists_(bandInfo.bandId);
      payload.songs = getBandSongs_(bandInfo.bandId);
      payload.history = getBandHistory_(bandInfo.bandId, bandInfo.nazevListuHistorie);
    }

    return jsonResponse_(payload);
  } catch (err) {
    return jsonResponse_({
      ok: false,
      code: 500,
      errorCode: 'SERVER_ERROR',
      error: 'Chyba serveru (GET): ' + err.message
    });
  }
}

/**
 * HTTP POST - Ověření role PINem a dávková synchronizace změn (batchSync)
 * Očekává Content-Type: text/plain;charset=utf-8 s JSON tělem (bez CORS preflightu).
 */
function doPost(e) {
  try {
    const rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(rawBody);

    // 1. Povinné ověření APP_PIN hned na začátku
    const appPinCheck = verifyAppPin_(body.appPin);
    if (!appPinCheck.ok) {
      return jsonResponse_(appPinCheck);
    }

    const action = String(body.action || 'batchSync').trim();
    const bandId = String(body.bandId || CONFIG.DEFAULT_BAND_ID).trim();
    const readToken = String(body.readToken || body.rt || '').trim();
    const normalizedRole = normalizeRoleName_(body.role);

    ensureInitialized_();

    const bandInfo = getBandCatalogRecord_(bandId);
    if (!bandInfo || !bandInfo.aktivni) {
      return jsonResponse_({
        ok: false,
        code: 404,
        errorCode: 'BAND_NOT_FOUND',
        error: 'Kapela nebyla nalezena nebo není aktivní.'
      });
    }

    // 2. Ověření PINu role (verifyRolePin)
    // Poznámka: Kapelník na zcela čistém zařízení bez QR kódu (prázdný readToken) může
    // bootstrapovat spojení pomocí APP_PIN + PIN_Kapelnik a získat zpět readToken.
    if (action === 'verifyRolePin') {
      if (normalizedRole !== 'kapelnik') {
        if (!readToken || bandInfo.readToken !== readToken) {
          return jsonResponse_({
            ok: false,
            code: 403,
            errorCode: 'INVALID_READ_TOKEN',
            error: 'Neplatný přístupový klíč kapely (Read_Token).'
          });
        }
      } else if (readToken && bandInfo.readToken !== readToken) {
        return jsonResponse_({
          ok: false,
          code: 403,
          errorCode: 'INVALID_READ_TOKEN',
          error: 'Neplatný přístupový klíč kapely (Read_Token).'
        });
      }
      return handleVerifyRolePin_(bandInfo, normalizedRole, body);
    }

    // 3. Všechny ostatní zápisové akce vyžadují platný Read_Token + roli + PIN
    if (!readToken || bandInfo.readToken !== readToken) {
      return jsonResponse_({
        ok: false,
        code: 403,
        errorCode: 'INVALID_READ_TOKEN',
        error: 'Neplatný přístupový klíč kapely (Read_Token).'
      });
    }

    const pin = String(body.pin || '').trim();
    if (!isAuthorizedForRole_(bandInfo, normalizedRole, pin)) {
      return jsonResponse_({
        ok: false,
        code: 403,
        errorCode: 'INVALID_ROLE_PIN',
        error: 'Nedostatečná oprávnění nebo neplatný PIN pro roli ' + normalizedRole + '.'
      });
    }

    if (action === 'batchSync') {
      return handleBatchSync_(bandInfo, normalizedRole, body);
    }

    return jsonResponse_({
      ok: false,
      code: 400,
      errorCode: 'UNKNOWN_ACTION',
      error: 'Neznámá akce: ' + action
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      code: 500,
      errorCode: 'SERVER_ERROR',
      error: 'Chyba serveru (POST): ' + err.message
    });
  }
}

function normalizeRoleName_(rawRole) {
  const r = String(rawRole || '').trim().toLowerCase();
  if (r === 'bandleader' || r === 'kapelnik') return 'kapelnik';
  if (r === 'frontman') return 'frontman';
  return 'player';
}

/**
 * Ověření PINu role s ochranou proti opakovanému hádání (CacheService)
 */
function handleVerifyRolePin_(bandInfo, role, body) {
  const pin = String(body.pin || '').trim();
  const cache = CacheService.getScriptCache();
  const lockKey = 'pin_lock_' + bandInfo.bandId + '_' + role;
  const failKey = 'pin_fail_' + bandInfo.bandId + '_' + role;

  if (cache.get(lockKey)) {
    return jsonResponse_({
      ok: false,
      code: 429,
      errorCode: 'PIN_LOCKED',
      locked: true,
      error: 'Příliš mnoho chybných pokusů. Zkus to znovu za ' + CONFIG.LOCKOUT_SECONDS + ' sekund.'
    });
  }

  if (role !== 'frontman' && role !== 'kapelnik') {
    return jsonResponse_({
      ok: false,
      code: 400,
      errorCode: 'INVALID_ROLE',
      error: 'Neplatná role pro ověření PINem.'
    });
  }

  const valid = isAuthorizedForRole_(bandInfo, role, pin);
  if (!valid) {
    const fails = Number(cache.get(failKey) || 0) + 1;
    if (fails >= CONFIG.MAX_PIN_ATTEMPTS) {
      cache.put(lockKey, '1', CONFIG.LOCKOUT_SECONDS);
      cache.remove(failKey);
      return jsonResponse_({
        ok: false,
        code: 429,
        errorCode: 'PIN_LOCKED',
        locked: true,
        error: 'PIN zadán chybně 5×. Zadávání uzamčeno na ' + CONFIG.LOCKOUT_SECONDS + ' sekund.'
      });
    }
    cache.put(failKey, String(fails), 300);
    return jsonResponse_({
      ok: false,
      code: 403,
      errorCode: 'INVALID_ROLE_PIN',
      attemptsLeft: CONFIG.MAX_PIN_ATTEMPTS - fails,
      error: 'Neplatný PIN.'
    });
  }

  cache.remove(failKey);

  const response = {
    ok: true,
    role: role,
    bandId: bandInfo.bandId,
    bandName: bandInfo.nazevKapely
  };

  // Kapelníkovi vrátíme i aktuální bezpečnostní konfiguraci pro správu QR, PINů a bootstrapu
  if (role === 'kapelnik') {
    response.security = {
      readToken: bandInfo.readToken,
      pinKapelnik: bandInfo.pinKapelnik,
      pinFrontman: bandInfo.pinFrontman
    };
    response.bands = getPublicBandsList_();
  }

  return jsonResponse_(response);
}

/**
 * Zpracování dávky změn pod zámkem (LockService) proti souběžnému přepisu
 */
function handleBatchSync_(bandInfo, role, body) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonResponse_({
      ok: false,
      code: 503,
      errorCode: 'SERVER_BUSY',
      error: 'Server je zaneprázdněn souběžným zápisem, opakuji.'
    });
  }

  try {
    const operations = Array.isArray(body.operations) ? body.operations : [];
    const results = [];
    let latestVersion = 0;
    let latestActionId = '';
    let activeBandInfo = bandInfo;

    for (let i = 0; i < operations.length; i++) {
      const op = operations[i];
      if (!op || !op.type) continue;

      switch (op.type) {
        case 'LIVE_STATE': {
          const res = upsertLiveSync_(
            activeBandInfo.bandId,
            Number(op.versionTimestamp || Date.now()),
            String(op.lastActionId || ''),
            role,
            op.state || {}
          );
          if (!res.ok) {
            results.push({ id: op.id || '', ok: false, error: res.error });
          } else {
            latestVersion = Math.max(latestVersion, res.versionTimestamp);
            latestActionId = res.lastActionId;
            results.push({ id: op.id || '', ok: true, applied: res.applied });
          }
          break;
        }

        case 'APPEND_HISTORY_SET': {
          const histRes = upsertHistorySetRows_(
            activeBandInfo.bandId,
            activeBandInfo.nazevListuHistorie,
            op.rows || []
          );
          results.push({
            id: op.id || '',
            ok: true,
            appendedCount: histRes.appended,
            updatedCount: histRes.updated
          });
          break;
        }

        case 'UPDATE_SESSION_HISTORY_META': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může upravovat historii sessions.' });
            break;
          }
          const updatedRows = updateSessionHistoryMeta_(
            activeBandInfo.bandId,
            activeBandInfo.nazevListuHistorie,
            String(op.sessionId || ''),
            op.meta || {}
          );
          results.push({ id: op.id || '', ok: true, updatedRows: updatedRows });
          break;
        }

        case 'UPSERT_SONG': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může upravovat repertoár.' });
            break;
          }
          upsertSongInPlaylist_(
            activeBandInfo.bandId,
            activeBandInfo.nazevKapely,
            String(op.playlistId || 'default'),
            String(op.playlistName || ''),
            op.song || {}
          );
          results.push({ id: op.id || '', ok: true });
          break;
        }

        case 'BULK_UPSERT_SONGS': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může hromadně upravovat repertoár.' });
            break;
          }
          const songs = Array.isArray(op.songs) ? op.songs : [];
          const count = bulkUpsertSongsInPlaylist_(
            activeBandInfo.bandId,
            activeBandInfo.nazevKapely,
            String(op.playlistId || 'default'),
            String(op.playlistName || ''),
            songs
          );
          results.push({ id: op.id || '', ok: true, count: count });
          break;
        }

        case 'REPLACE_PLAYLIST_SONGS': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může nahrazovat playlist.' });
            break;
          }
          const newSongs = Array.isArray(op.songs) ? op.songs : [];
          const replacedCount = replacePlaylistSongs_(
            activeBandInfo.bandId,
            activeBandInfo.nazevKapely,
            String(op.playlistId || 'default'),
            String(op.playlistName || ''),
            newSongs
          );
          results.push({ id: op.id || '', ok: true, count: replacedCount });
          break;
        }

        case 'SOFT_DELETE_SONG': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může mazat skladby.' });
            break;
          }
          softDeleteSongsInPlaylist_(
            activeBandInfo.bandId,
            String(op.playlistId || ''),
            [String(op.songId || '')]
          );
          results.push({ id: op.id || '', ok: true });
          break;
        }

        case 'BULK_SOFT_DELETE_SONGS': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může hromadně mazat skladby.' });
            break;
          }
          const ids = Array.isArray(op.songIds) ? op.songIds.map(String) : [];
          const archivedCount = softDeleteSongsInPlaylist_(
            activeBandInfo.bandId,
            String(op.playlistId || ''),
            ids
          );
          results.push({ id: op.id || '', ok: true, count: archivedCount });
          break;
        }

        case 'CREATE_PLAYLIST': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může zakládat playlisty.' });
            break;
          }
          ensurePlaylistRegistered_(
            activeBandInfo.bandId,
            activeBandInfo.nazevKapely,
            String(op.playlistId || ('pl-' + Date.now())),
            String(op.playlistName || op.nazevPlaylistu || 'Nový playlist')
          );
          results.push({ id: op.id || '', ok: true });
          break;
        }

        case 'RENAME_PLAYLIST': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může přejmenovat playlist.' });
            break;
          }
          const renamed = renamePlaylist_(
            activeBandInfo.bandId,
            String(op.playlistId || ''),
            String(op.playlistName || '')
          );
          results.push({ id: op.id || '', ok: renamed });
          break;
        }

        case 'DELETE_PLAYLIST': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může mazat playlisty.' });
            break;
          }
          const deletedPl = softDeletePlaylist_(activeBandInfo.bandId, String(op.playlistId || ''));
          results.push({ id: op.id || '', ok: deletedPl });
          break;
        }

        case 'CREATE_BAND': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může zakládat profily kapel.' });
            break;
          }
          const createdBand = ensureBandRegistered_(
            String(op.newBandId || ('band-' + Date.now())),
            String(op.newBandName || 'Nová kapela'),
            String(op.readToken || generateToken_()),
            String(op.pinKapelnik || activeBandInfo.pinKapelnik),
            String(op.pinFrontman || activeBandInfo.pinFrontman),
            String(op.defaultPlaylistId || 'default'),
            String(op.defaultPlaylistName || 'Hlavní repertoár')
          );
          results.push({ id: op.id || '', ok: Boolean(createdBand) });
          break;
        }

        case 'RENAME_BAND': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může přejmenovat kapelu.' });
            break;
          }
          const targetBandId = String(op.targetBandId || activeBandInfo.bandId);
          const okRename = renameBand_(targetBandId, String(op.newBandName || ''));
          if (okRename && targetBandId === activeBandInfo.bandId) {
            activeBandInfo = getBandCatalogRecord_(activeBandInfo.bandId) || activeBandInfo;
          }
          results.push({ id: op.id || '', ok: okRename });
          break;
        }

        case 'DELETE_BAND': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může mazat profily kapel.' });
            break;
          }
          const delBandRes = softDeleteBand_(String(op.targetBandId || activeBandInfo.bandId));
          results.push({ id: op.id || '', ok: delBandRes.ok, error: delBandRes.error || '' });
          break;
        }

        case 'UPDATE_SECURITY': {
          if (role !== 'kapelnik') {
            results.push({ id: op.id || '', ok: false, error: 'Pouze Kapelník může měnit bezpečnostní klíče.' });
            break;
          }
          const secRes = updateBandSecurity_(activeBandInfo.bandId, op.security || {});
          if (secRes.ok) {
            activeBandInfo = getBandCatalogRecord_(activeBandInfo.bandId) || activeBandInfo;
          }
          results.push({ id: op.id || '', ok: secRes.ok, error: secRes.error || '' });
          break;
        }

        default:
          results.push({ id: op.id || '', ok: false, error: 'Nepodporovaná operace: ' + op.type });
      }
    }

    const currentLive = getLiveSyncRecord_(activeBandInfo.bandId);
    return jsonResponse_({
      ok: true,
      bandId: activeBandInfo.bandId,
      serverVersionTimestamp: currentLive ? Number(currentLive.versionTimestamp || 0) : latestVersion,
      lastActionId: currentLive ? currentLive.lastActionId : latestActionId,
      results: results
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * Kontrola oprávnění pro danou roli
 */
function isAuthorizedForRole_(bandInfo, role, pin) {
  if (!pin) return false;
  if (role === 'kapelnik') {
    return String(bandInfo.pinKapelnik) === String(pin);
  }
  if (role === 'frontman') {
    return String(bandInfo.pinFrontman) === String(pin);
  }
  return false;
}

function validateSheetIdsConfigured_() {
  if (!CONFIG.REPERTOAR_SHEET_ID || CONFIG.REPERTOAR_SHEET_ID.indexOf('SEM_VLOZ') === 0) {
    throw new Error('V Code.gs není vyplněno CONFIG.REPERTOAR_SHEET_ID.');
  }
  if (!CONFIG.HISTORIE_SHEET_ID || CONFIG.HISTORIE_SHEET_ID.indexOf('SEM_VLOZ') === 0) {
    throw new Error('V Code.gs není vyplněno CONFIG.HISTORIE_SHEET_ID.');
  }
}

/**
 * Automatická inicializace obou tabulek a výchozí kapely
 */
function ensureInitialized_() {
  validateSheetIdsConfigured_();
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);

  // 1. Katalog kapel a playlistů v tabulce Repertoár
  let catPlSheet = repSs.getSheetByName(SYSTEM_SHEETS.CATALOG_PLAYLISTS);
  if (!catPlSheet) {
    catPlSheet = repSs.insertSheet(SYSTEM_SHEETS.CATALOG_PLAYLISTS);
    catPlSheet.appendRow(HEADERS.CATALOG_PLAYLISTS);
    catPlSheet.getRange(1, 1, 1, HEADERS.CATALOG_PLAYLISTS.length).setFontWeight('bold');
    catPlSheet.setFrozenRows(1);
  }

  // 2. Katalog kapel v tabulce Historie a Live
  let catBandSheet = histSs.getSheetByName(SYSTEM_SHEETS.CATALOG_BANDS);
  if (!catBandSheet) {
    catBandSheet = histSs.insertSheet(SYSTEM_SHEETS.CATALOG_BANDS);
    catBandSheet.appendRow(HEADERS.CATALOG_BANDS);
    catBandSheet.getRange(1, 1, 1, HEADERS.CATALOG_BANDS.length).setFontWeight('bold');
    catBandSheet.setFrozenRows(1);
  }

  // 3. List Live_Sync v tabulce Historie a Live
  let liveSheet = histSs.getSheetByName(SYSTEM_SHEETS.LIVE_SYNC);
  if (!liveSheet) {
    liveSheet = histSs.insertSheet(SYSTEM_SHEETS.LIVE_SYNC);
    liveSheet.appendRow(HEADERS.LIVE_SYNC);
    liveSheet.getRange(1, 1, 1, HEADERS.LIVE_SYNC.length).setFontWeight('bold');
    liveSheet.setFrozenRows(1);
  }

  // 4. Založení výchozí kapely, pokud je katalog prázdný
  if (catBandSheet.getLastRow() < 2) {
    const props = PropertiesService.getScriptProperties();
    const initRt = props.getProperty('INIT_READ_TOKEN') || generateToken_();
    const initPinKap = props.getProperty('INIT_PIN_KAPELNIK') || CONFIG.INIT_PIN_KAPELNIK;
    const initPinFront = props.getProperty('INIT_PIN_FRONTMAN') || CONFIG.INIT_PIN_FRONTMAN;

    ensureBandRegistered_(
      CONFIG.DEFAULT_BAND_ID,
      CONFIG.DEFAULT_BAND_NAME,
      initRt,
      initPinKap,
      initPinFront,
      'default',
      'Hlavní repertoár'
    );
  }

  // Úklid výchozího prázdného listu ("List 1" / "Sheet1" / "Hárok1")
  cleanupDefaultSheet_(repSs);
  cleanupDefaultSheet_(histSs);
}

function cleanupDefaultSheet_(ss) {
  const sheets = ss.getSheets();
  if (sheets.length <= 1) return;
  const defaultNames = ['List 1', 'Sheet1', 'Hárok1'];
  for (let i = 0; i < defaultNames.length; i++) {
    const s = ss.getSheetByName(defaultNames[i]);
    if (s && s.getLastRow() === 0) {
      ss.deleteSheet(s);
    }
  }
}

/**
 * Registrace nové kapely do obou katalogů + založení jejích listů
 */
function ensureBandRegistered_(bandId, bandName, readToken, pinKapelnik, pinFrontman, defaultPlId, defaultPlName) {
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const catBandSheet = histSs.getSheetByName(SYSTEM_SHEETS.CATALOG_BANDS);
  const existing = getBandCatalogRecord_(bandId);
  if (existing) {
    if (!existing.aktivni) {
      catBandSheet.getRange(existing.rowIndex, 7, 1, 2).setValues([[true, new Date().toISOString()]]);
      existing.aktivni = true;
    }
    return existing;
  }

  const histSheetName = sanitizeSheetName_('Hist_' + bandId);
  let histSheet = histSs.getSheetByName(histSheetName);
  if (!histSheet) {
    histSheet = histSs.insertSheet(histSheetName);
    histSheet.appendRow(HEADERS.HISTORY);
    histSheet.getRange(1, 1, 1, HEADERS.HISTORY.length).setFontWeight('bold');
    histSheet.setFrozenRows(1);
  }

  const nowIso = new Date().toISOString();
  const safeKapPin = String(pinKapelnik || CONFIG.INIT_PIN_KAPELNIK);
  let safeFrontPin = String(pinFrontman || CONFIG.INIT_PIN_FRONTMAN);
  if (safeFrontPin === safeKapPin) {
    safeFrontPin = safeKapPin === '5678' ? '5679' : '5678';
  }

  catBandSheet.appendRow([
    bandId,
    bandName,
    histSheetName,
    readToken || generateToken_(),
    safeKapPin,
    safeFrontPin,
    true,
    nowIso
  ]);

  ensurePlaylistRegistered_(
    bandId,
    bandName,
    defaultPlId || 'default',
    defaultPlName || 'Hlavní repertoár'
  );

  return getBandCatalogRecord_(bandId);
}

function renameBand_(bandId, newName) {
  const cleanName = String(newName || '').trim();
  if (!cleanName) return false;
  const record = getBandCatalogRecord_(bandId);
  if (!record) return false;

  const nowIso = new Date().toISOString();
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const catBandSheet = histSs.getSheetByName(SYSTEM_SHEETS.CATALOG_BANDS);
  catBandSheet.getRange(record.rowIndex, 2).setValue(cleanName);
  catBandSheet.getRange(record.rowIndex, 8).setValue(nowIso);

  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const catPlSheet = repSs.getSheetByName(SYSTEM_SHEETS.CATALOG_PLAYLISTS);
  if (catPlSheet && catPlSheet.getLastRow() >= 2) {
    const rows = catPlSheet.getDataRange().getValues();
    for (let i = 1; i < rows.length; i++) {
      if (String(rows[i][0]) === String(bandId)) {
        catPlSheet.getRange(i + 1, 2).setValue(cleanName);
        catPlSheet.getRange(i + 1, 7).setValue(nowIso);
      }
    }
  }
  return true;
}

function softDeleteBand_(bandId) {
  const activeBands = getPublicBandsList_();
  if (activeBands.length <= 1) {
    return { ok: false, error: 'Nelze odstranit poslední aktivní kapelu.' };
  }
  const record = getBandCatalogRecord_(bandId);
  if (!record) return { ok: false, error: 'Kapela nenalezena.' };

  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const catBandSheet = histSs.getSheetByName(SYSTEM_SHEETS.CATALOG_BANDS);
  catBandSheet.getRange(record.rowIndex, 7, 1, 2).setValues([[false, new Date().toISOString()]]);
  return { ok: true };
}

/**
 * Registrace playlistu kapely v tabulce Repertoár
 */
function ensurePlaylistRegistered_(bandId, bandName, playlistId, playlistName) {
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const catPlSheet = repSs.getSheetByName(SYSTEM_SHEETS.CATALOG_PLAYLISTS);
  const data = catPlSheet.getDataRange().getValues();

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) === String(bandId) && String(data[i][2]) === String(playlistId)) {
      if (data[i][5] === false || String(data[i][5]).toUpperCase() === 'FALSE') {
        catPlSheet.getRange(i + 1, 6, 1, 2).setValues([[true, new Date().toISOString()]]);
      }
      return String(data[i][4]);
    }
  }

  const sheetName = sanitizeSheetName_('PL_' + bandId + '_' + playlistId);
  let plSheet = repSs.getSheetByName(sheetName);
  if (!plSheet) {
    plSheet = repSs.insertSheet(sheetName);
    plSheet.appendRow(HEADERS.PLAYLIST);
    plSheet.getRange(1, 1, 1, HEADERS.PLAYLIST.length).setFontWeight('bold');
    plSheet.setFrozenRows(1);
  }

  catPlSheet.appendRow([
    bandId,
    bandName,
    playlistId,
    playlistName || 'Playlist',
    sheetName,
    true,
    new Date().toISOString()
  ]);

  return sheetName;
}

function renamePlaylist_(bandId, playlistId, newName) {
  const cleanName = String(newName || '').trim();
  if (!cleanName) return false;
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const sheet = repSs.getSheetByName(SYSTEM_SHEETS.CATALOG_PLAYLISTS);
  if (!sheet || sheet.getLastRow() < 2) return false;

  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(bandId) && String(rows[i][2]) === String(playlistId)) {
      sheet.getRange(i + 1, 4).setValue(cleanName);
      sheet.getRange(i + 1, 7).setValue(new Date().toISOString());
      return true;
    }
  }
  return false;
}

function softDeletePlaylist_(bandId, playlistId) {
  const activePls = getBandPlaylists_(bandId);
  if (activePls.length <= 1) return false;

  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const sheet = repSs.getSheetByName(SYSTEM_SHEETS.CATALOG_PLAYLISTS);
  if (!sheet || sheet.getLastRow() < 2) return false;

  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(bandId) && String(rows[i][2]) === String(playlistId)) {
      sheet.getRange(i + 1, 6, 1, 2).setValues([[false, new Date().toISOString()]]);
      return true;
    }
  }
  return false;
}

function getBandCatalogRecord_(bandId) {
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(SYSTEM_SHEETS.CATALOG_BANDS);
  if (!sheet || sheet.getLastRow() < 2) return null;

  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(bandId)) {
      return {
        rowIndex: i + 1,
        bandId: String(rows[i][0]),
        nazevKapely: String(rows[i][1]),
        nazevListuHistorie: String(rows[i][2]),
        readToken: String(rows[i][3]),
        pinKapelnik: String(rows[i][4]),
        pinFrontman: String(rows[i][5]),
        aktivni: rows[i][6] !== false && String(rows[i][6]).toUpperCase() !== 'FALSE'
      };
    }
  }
  return null;
}

function getPublicBandsList_() {
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(SYSTEM_SHEETS.CATALOG_BANDS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const rows = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < rows.length; i++) {
    const active = rows[i][6] !== false && String(rows[i][6]).toUpperCase() !== 'FALSE';
    if (active) {
      list.push({
        id: String(rows[i][0]),
        name: String(rows[i][1]),
        historySheetName: String(rows[i][2]),
        active: true
      });
    }
  }
  return list;
}

function updateBandSecurity_(bandId, sec) {
  const record = getBandCatalogRecord_(bandId);
  if (!record) return { ok: false, error: 'Kapela nenalezena.' };

  const newRt = String(sec.readToken || record.readToken).trim();
  const newPinKap = String(sec.pinKapelnik || record.pinKapelnik).trim();
  const newPinFront = String(sec.pinFrontman || record.pinFrontman).trim();

  if (newPinKap.length < 4 || newPinFront.length < 4) {
    return { ok: false, error: 'PINy musí mít alespoň 4 znaky.' };
  }
  if (newPinKap === newPinFront) {
    return { ok: false, error: 'PIN Kapelníka a PIN Frontmana nesmí být shodné.' };
  }

  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(SYSTEM_SHEETS.CATALOG_BANDS);
  sheet.getRange(record.rowIndex, 4, 1, 3).setValues([[newRt, newPinKap, newPinFront]]);
  sheet.getRange(record.rowIndex, 8).setValue(new Date().toISOString());
  return { ok: true };
}

function getLiveSyncRecord_(bandId) {
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(SYSTEM_SHEETS.LIVE_SYNC);
  if (!sheet || sheet.getLastRow() < 2) return null;

  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(bandId)) {
      let parsedState = null;
      try {
        parsedState = rows[i][5] ? JSON.parse(String(rows[i][5])) : null;
      } catch (e) {
        parsedState = null;
      }
      return {
        rowIndex: i + 1,
        bandId: String(rows[i][0]),
        versionTimestamp: Number(rows[i][1] || 0),
        lastActionId: String(rows[i][2] || ''),
        updatedByRole: String(rows[i][3] || ''),
        updatedAtIso: String(rows[i][4] || ''),
        state: parsedState
      };
    }
  }
  return null;
}

function upsertLiveSync_(bandId, versionTimestamp, lastActionId, role, stateObj) {
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(SYSTEM_SHEETS.LIVE_SYNC);
  const existing = getLiveSyncRecord_(bandId);
  const nowIso = new Date().toISOString();

  // Ochrana proti překročení limitu 50 000 znaků na buňku v Google Sheets:
  // v Live_Sync držíme pouze aktivní/naplánované sessions (uzavřené jsou v Hist_<Band_ID>)
  let stateToSave = stateObj || {};
  let stateJson = JSON.stringify(stateToSave);
  if (stateJson.length > CONFIG.MAX_JSON_CELL_LENGTH && Array.isArray(stateToSave.sessions)) {
    const trimmed = Object.assign({}, stateToSave, {
      sessions: stateToSave.sessions.filter(function (s) {
        return s && (s.status !== 'closed' || s.id === stateToSave.activeSessionId);
      })
    });
    stateJson = JSON.stringify(trimmed);
  }
  if (stateJson.length > CONFIG.MAX_JSON_CELL_LENGTH) {
    return { ok: false, error: 'Stav překročil maximální velikost buňky Google Sheets.' };
  }

  if (existing) {
    if (lastActionId && existing.lastActionId === lastActionId) {
      return { ok: true, applied: false, versionTimestamp: existing.versionTimestamp, lastActionId: existing.lastActionId };
    }
    if (versionTimestamp < existing.versionTimestamp) {
      return { ok: true, applied: false, versionTimestamp: existing.versionTimestamp, lastActionId: existing.lastActionId };
    }
    sheet.getRange(existing.rowIndex, 2, 1, 5).setValues([[
      versionTimestamp, lastActionId, role, nowIso, stateJson
    ]]);
    return { ok: true, applied: true, versionTimestamp: versionTimestamp, lastActionId: lastActionId };
  } else {
    sheet.appendRow([bandId, versionTimestamp, lastActionId, role, nowIso, stateJson]);
    return { ok: true, applied: true, versionTimestamp: versionTimestamp, lastActionId: lastActionId };
  }
}

function getBandPlaylists_(bandId) {
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const sheet = repSs.getSheetByName(SYSTEM_SHEETS.CATALOG_PLAYLISTS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const rows = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < rows.length; i++) {
    const active = rows[i][5] !== false && String(rows[i][5]).toUpperCase() !== 'FALSE';
    if (String(rows[i][0]) === String(bandId) && active) {
      list.push({
        bandId: String(rows[i][0]),
        id: String(rows[i][2]),
        name: String(rows[i][3]),
        sheetName: String(rows[i][4])
      });
    }
  }
  return list;
}

function getBandSongs_(bandId) {
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const playlists = getBandPlaylists_(bandId);
  const allSongs = [];

  for (let p = 0; p < playlists.length; p++) {
    const pl = playlists[p];
    const sheet = repSs.getSheetByName(pl.sheetName);
    if (!sheet || sheet.getLastRow() < 2) continue;

    const rows = sheet.getDataRange().getValues();
    for (let i = 1; i < rows.length; i++) {
      const active = rows[i][11] !== false && String(rows[i][11]).toUpperCase() !== 'FALSE';
      if (!active) continue;
      allSongs.push({
        bandId: String(rows[i][0]),
        playlistId: String(rows[i][1]),
        id: String(rows[i][2]),
        number: String(rows[i][3]),
        title: String(rows[i][4]),
        artist: String(rows[i][5]),
        key: String(rows[i][6] || ''),
        bpm: rows[i][7] ? Number(rows[i][7]) : null,
        durationSec: rows[i][8] ? Number(rows[i][8]) : 210,
        note: String(rows[i][9] || ''),
        genre: String(rows[i][10] || ''),
        active: true
      });
    }
  }
  return allSongs;
}

function buildSongRow_(bandId, playlistId, song, nowIso) {
  const songId = String(song.id || ('song-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)));
  return [
    bandId,
    playlistId,
    songId,
    String(song.number || ''),
    String(song.title || ''),
    String(song.artist || ''),
    String(song.key || ''),
    song.bpm ? Number(song.bpm) : '',
    song.durationSec ? Number(song.durationSec) : 210,
    String(song.note || ''),
    String(song.genre || ''),
    song.active === false ? false : true,
    nowIso
  ];
}

function upsertSongInPlaylist_(bandId, bandName, playlistId, playlistName, song) {
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const sheetName = ensurePlaylistRegistered_(
    bandId,
    bandName || bandId,
    playlistId,
    playlistName || (playlistId === 'default' ? 'Hlavní repertoár' : playlistId)
  );
  const sheet = repSs.getSheetByName(sheetName);
  const nowIso = new Date().toISOString();
  const rowValues = buildSongRow_(bandId, playlistId, song, nowIso);
  const songId = String(rowValues[2]);

  if (sheet.getLastRow() >= 2) {
    const rows = sheet.getDataRange().getValues();
    for (let i = 1; i < rows.length; i++) {
      if (String(rows[i][2]) === songId) {
        sheet.getRange(i + 1, 1, 1, HEADERS.PLAYLIST.length).setValues([rowValues]);
        return;
      }
    }
  }
  sheet.appendRow(rowValues);
}

function bulkUpsertSongsInPlaylist_(bandId, bandName, playlistId, playlistName, songs) {
  if (!Array.isArray(songs) || songs.length === 0) return 0;
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const sheetName = ensurePlaylistRegistered_(
    bandId,
    bandName || bandId,
    playlistId,
    playlistName || (playlistId === 'default' ? 'Hlavní repertoár' : playlistId)
  );
  const sheet = repSs.getSheetByName(sheetName);
  const nowIso = new Date().toISOString();

  const existingRowById = {};
  if (sheet.getLastRow() >= 2) {
    const rows = sheet.getDataRange().getValues();
    for (let i = 1; i < rows.length; i++) {
      existingRowById[String(rows[i][2])] = i + 1;
    }
  }

  const toAppend = [];
  for (let s = 0; s < songs.length; s++) {
    const rowValues = buildSongRow_(bandId, playlistId, songs[s], nowIso);
    const sid = String(rowValues[2]);
    if (existingRowById[sid]) {
      sheet.getRange(existingRowById[sid], 1, 1, HEADERS.PLAYLIST.length).setValues([rowValues]);
    } else {
      toAppend.push(rowValues);
    }
  }

  if (toAppend.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, toAppend.length, HEADERS.PLAYLIST.length).setValues(toAppend);
  }
  return songs.length;
}

function replacePlaylistSongs_(bandId, bandName, playlistId, playlistName, newSongs) {
  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const sheetName = ensurePlaylistRegistered_(
    bandId,
    bandName || bandId,
    playlistId,
    playlistName || (playlistId === 'default' ? 'Hlavní repertoár' : playlistId)
  );
  const sheet = repSs.getSheetByName(sheetName);
  const nowIso = new Date().toISOString();

  // Měkké smazání stávajících skladeb v playlistu (zachování integrity historie)
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const numRows = lastRow - 1;
    const statusBlock = [];
    for (let i = 0; i < numRows; i++) {
      statusBlock.push([false, nowIso]);
    }
    sheet.getRange(2, 12, numRows, 2).setValues(statusBlock);
  }

  if (!Array.isArray(newSongs) || newSongs.length === 0) return 0;

  const toAppend = [];
  for (let s = 0; s < newSongs.length; s++) {
    toAppend.push(buildSongRow_(bandId, playlistId, newSongs[s], nowIso));
  }
  sheet.getRange(sheet.getLastRow() + 1, 1, toAppend.length, HEADERS.PLAYLIST.length).setValues(toAppend);
  return toAppend.length;
}

function softDeleteSongsInPlaylist_(bandId, playlistId, songIds) {
  if (!Array.isArray(songIds) || songIds.length === 0) return 0;
  const idSet = {};
  for (let k = 0; k < songIds.length; k++) {
    if (songIds[k]) idSet[String(songIds[k])] = true;
  }

  const repSs = SpreadsheetApp.openById(CONFIG.REPERTOAR_SHEET_ID);
  const playlists = getBandPlaylists_(bandId);
  const nowIso = new Date().toISOString();
  let archivedCount = 0;

  for (let p = 0; p < playlists.length; p++) {
    if (playlistId && playlists[p].id !== playlistId) continue;
    const sheet = repSs.getSheetByName(playlists[p].sheetName);
    if (!sheet || sheet.getLastRow() < 2) continue;

    const range = sheet.getDataRange();
    const rows = range.getValues();
    let changed = false;

    for (let i = 1; i < rows.length; i++) {
      if (idSet[String(rows[i][2])] && rows[i][11] !== false) {
        rows[i][11] = false;
        rows[i][12] = nowIso;
        archivedCount++;
        changed = true;
      }
    }
    if (changed) {
      range.setValues(rows);
    }
  }
  return archivedCount;
}

function upsertHistorySetRows_(bandId, histSheetName, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { appended: 0, updated: 0 };
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(histSheetName);
  if (!sheet) return { appended: 0, updated: 0 };

  // Deduplikace a případná aktualizace existujícího záznamu podle klíče Session_ID + Set_Cislo + Poradi
  const existingRowMap = {};
  if (sheet.getLastRow() >= 2) {
    const existingData = sheet.getDataRange().getValues();
    for (let i = 1; i < existingData.length; i++) {
      const key = String(existingData[i][1]) + '|' + String(existingData[i][8]) + '|' + String(existingData[i][9]);
      existingRowMap[key] = i + 1;
    }
  }

  const nowIso = new Date().toISOString();
  const toInsert = [];
  let updatedCount = 0;

  for (let r = 0; r < rows.length; r++) {
    const item = rows[r];
    const setCislo = Number(item.Set_Cislo || 1);
    const poradi = Number(item.Poradi || (r + 1));
    const dedupKey = String(item.Session_ID || '') + '|' + String(setCislo) + '|' + String(poradi);

    const rowValues = [
      bandId,
      String(item.Session_ID || ''),
      String(item.Datum || ''),
      String(item.Nazev_Akce || ''),
      String(item.Lokace || ''),
      String(item.Stav_Session || 'UKONČENO'),
      String(item.Playlist_ID || ''),
      String(item.Set_ID || ''),
      setCislo,
      poradi,
      String(item.Song_ID || (item.Custom ? 'CUSTOM' : '')),
      String(item.Cislo_Zpevnik || ''),
      String(item.Nazev || ''),
      String(item.Interpret || ''),
      item.Custom ? 'ANO' : 'NE',
      String(item.Stav_Pisen || 'played'),
      item.Pozastaveno ? 'ANO' : 'NE',
      item.Skutecna_Delka_Sek !== null && item.Skutecna_Delka_Sek !== undefined && item.Skutecna_Delka_Sek !== ''
        ? Number(item.Skutecna_Delka_Sek)
        : '',
      String(item.Cas_Zacatku || ''),
      String(item.Cas_Konce || ''),
      Number(item.Delka_Setu_Sek || 0),
      Number(item.Delka_Pauzy_Pred_Sek || 0),
      nowIso
    ];

    if (existingRowMap[dedupKey]) {
      sheet.getRange(existingRowMap[dedupKey], 1, 1, HEADERS.HISTORY.length).setValues([rowValues]);
      updatedCount++;
    } else {
      existingRowMap[dedupKey] = -1; // Zabrání duplicitě v rámci jedné dávky
      toInsert.push(rowValues);
    }
  }

  if (toInsert.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, toInsert.length, HEADERS.HISTORY.length).setValues(toInsert);
  }
  return { appended: toInsert.length, updated: updatedCount };
}

function updateSessionHistoryMeta_(bandId, histSheetName, sessionId, meta) {
  if (!sessionId) return 0;
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(histSheetName);
  if (!sheet || sheet.getLastRow() < 2) return 0;

  const range = sheet.getDataRange();
  const rows = range.getValues();
  const nowIso = new Date().toISOString();
  let updated = 0;

  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(bandId) && String(rows[i][1]) === String(sessionId)) {
      if (meta.date !== undefined) rows[i][2] = String(meta.date);
      if (meta.name !== undefined) rows[i][3] = String(meta.name);
      if (meta.location !== undefined) rows[i][4] = String(meta.location);
      if (meta.status !== undefined) rows[i][5] = String(meta.status);
      rows[i][22] = nowIso;
      updated++;
    }
  }

  if (updated > 0) {
    range.setValues(rows);
  }
  return updated;
}

function getBandHistory_(bandId, histSheetName) {
  const histSs = SpreadsheetApp.openById(CONFIG.HISTORIE_SHEET_ID);
  const sheet = histSs.getSheetByName(histSheetName);
  if (!sheet || sheet.getLastRow() < 2) return [];

  const rows = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < rows.length; i++) {
    list.push({
      Band_ID: String(rows[i][0]),
      Session_ID: String(rows[i][1]),
      Datum: String(rows[i][2]),
      Nazev_Akce: String(rows[i][3]),
      Lokace: String(rows[i][4]),
      Stav_Session: String(rows[i][5]),
      Playlist_ID: String(rows[i][6] || ''),
      Set_ID: String(rows[i][7] || ''),
      Set_Cislo: Number(rows[i][8] || 1),
      Poradi: Number(rows[i][9] || 1),
      Song_ID: String(rows[i][10] || ''),
      Cislo_Zpevnik: String(rows[i][11] || ''),
      Nazev: String(rows[i][12] || ''),
      Interpret: String(rows[i][13] || ''),
      Custom: String(rows[i][14]) === 'ANO',
      Stav_Pisen: String(rows[i][15] || 'played'),
      Pozastaveno: String(rows[i][16]) === 'ANO',
      Skutecna_Delka_Sek: rows[i][17] !== '' && rows[i][17] !== null ? Number(rows[i][17]) : null,
      Cas_Zacatku: String(rows[i][18] || ''),
      Cas_Konce: String(rows[i][19] || ''),
      Delka_Setu_Sek: Number(rows[i][20] || 0),
      Delka_Pauzy_Pred_Sek: Number(rows[i][21] || 0)
    });
  }
  return list;
}

function sanitizeSheetName_(raw) {
  return String(raw || 'List')
    .replace(/[\/\\\?\*\[\]\:]/g, '_')
    .substring(0, 95);
}

function generateToken_() {
  return 'rt-' + Utilities.getUuid().replace(/-/g, '').substring(0, 20);
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}











function diagnostikaFullLoad() {
  ensureInitialized_();
  const bandInfo = getBandCatalogRecord_(CONFIG.DEFAULT_BAND_ID);
  const live = getLiveSyncRecord_(bandInfo.bandId);
  const pls = getBandPlaylists_(bandInfo.bandId);
  const songs = getBandSongs_(bandInfo.bandId);
  const hist = getBandHistory_(bandInfo.bandId, bandInfo.nazevListuHistorie);
  Logger.log('Band: ' + bandInfo.bandId);
  Logger.log('Playlists: ' + pls.length + ' (' + JSON.stringify(pls).length + ' B)');
  Logger.log('Songs: ' + songs.length + ' (' + JSON.stringify(songs).length + ' B)');
  Logger.log('History rows: ' + hist.length + ' (' + JSON.stringify(hist).length + ' B)');
  Logger.log('LiveState bytes: ' + JSON.stringify(live).length + ' B');
}






function testDoGetFull() {
  const bandInfo = getBandCatalogRecord_(CONFIG.DEFAULT_BAND_ID);
  const props = PropertiesService.getScriptProperties();
  const out = doGet({
    parameter: {
      action: 'poll',
      bandId: bandInfo.bandId,
      rt: bandInfo.readToken,
      appPin: props.getProperty('APP_PIN'),
      v: '0',
      full: '1'
    }
  });
  Logger.log(out.getContent());
}
