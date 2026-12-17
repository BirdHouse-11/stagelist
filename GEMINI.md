# StageList Pro – Závazná pravidla projektu

1. **Zákaz mazání a zkracování funkcí:**
   - Zachovej 100 % stávajícího uživatelského rozhraní a funkcí: tmavý pódiový design (`#0A0A0A` / `#141414`), ultra-kompaktní hlavičku (Varianta B), živé stopky setu/písně/pauzy, všechny 3 role (**Hráč**, **Frontman**, **Kapelník**), správu více kapel (`Band_ID`) a playlistů (`Playlist_ID`), úpravu údajů u všech sessions, read-only náhled odehraných setů, chytrý průměr délek (Ø bez pozastavených a extrémů), Wake Lock, bezdiakritické vyhledávání, import `.xlsx`/`.xls`/`.csv` a `Ctrl+V` s validací, offline frontu `syncQueue`, nativní `.xlsx` exporty bez interních ID, dvourežimový A4 tisk (`@media print`) i zálohu `/api/backup`.
   - Nikdy nezkracuj ani neodebírej žádnou existující funkci.

2. **Jediný kontrakt (`public/contract.js`):**
   - Veškeré názvy sync operací (`SYNC_OPS`), rolí (`ROLES`), endpointů (`API_ENDPOINTS`), HTTP hlaviček (`HEADERS`), stavů a kanónických polí historie musí vycházet výhradně z `public/contract.js`.
   - Sdílej kontrakt napříč `worker.js`, `public/api.js` a `public/app.js`.

3. **Architektura Cloudflare Workers Static Assets & bezpečnost:**
   - Veřejné soubory pro prohlížeč patří výhradně do `public/` (`public/index.html`, `public/style.css`, `public/contract.js`, `public/api.js`, `public/app.js`, `public/sw.js`, `public/manifest.webmanifest`, `public/icons/`, `public/vendor/`).
   - Soubory v kořenu (`worker.js`, `schema.sql`, `wrangler.toml`, `seed.local.sql`, `scripts/`) se nesmí nikdy dostat do `public/`.
   - Všechny API endpointy běží na stejné doméně pod `/api/*` (bez ručního zadávání API URL a bez `#api=`).
   - Do UI ani kódu nevkládej vstupy pro Google Tabulky, `APP_PIN`, nápovědy výchozích PINů ani vývojářská/simulační tlačítka.

4. **ES moduly a inline HTML události:**
   - `public/index.html` načítá skripty jako `type="module"`.
   - Každá funkce volaná z inline `onclick`/`oninput`/`onchange`/`onsubmit`/`onfocus`/`onkeydown` musí být explicitně navěšena na `window`.

5. **Limity Cloudflare Workers Free (10 ms CPU) & D1:**
   - PBKDF2 hashování PINů používá 10 000 iterací + 16B náhodnou sůl (~2,3 ms na hash), aby nepřekročilo 10 ms CPU limit na Workers Free.
   - `UPDATE_SECURITY` přepočítává PBKDF2 hash pouze u skutečně vyplněného/změněného PINu.
   - Hromadné zápisy do D1 prováděj atomicky přes `env.DB.batch([...])`, nikdy přes `await` v cyklu po jednom řádku.
   - Mazání skladeb je vždy měkké (`active = 0`).

6. **Kontrola po každé úpravě a poznámka k historii:**
   - Po každé změně ověř syntaxi všech `.js`/`.mjs` souborů (`node --check`) a zkontroluj platnost všech inline handlerů (`window.*`).
   - Původní `code.gs` (Google Apps Script backend) byl z této větve záměrně smazán; jeho záloha zůstává na větvi `main`.
