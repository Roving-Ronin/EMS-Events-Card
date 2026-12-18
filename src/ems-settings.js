// EMS cards — shared settings store
// https://github.com/Roving-Ronin/EMS-Events-Card
//
// Keeps every card's settings in Home Assistant's per-user frontend storage
// (websocket frontend/get_user_data + frontend/set_user_data), so they follow the
// signed-in HA user to any browser or the companion app. localStorage stays as a
// local mirror, so settings still work offline and while HA is connecting.
//
// Cards use `emsStore` exactly like localStorage (getItem / setItem / removeItem).
//
// Load order: this module waits (briefly, see _EMS_WAIT_MS) for the HA connection and
// reads the stored settings BEFORE the card modules that import it run. Cards read
// their settings synchronously in constructor / setConfig, so this way they see the
// HA values on the first render with no reload logic in each card.
//
// Sync rules:
//   - HA has settings  → HA's values replace this browser's for every setting HA holds;
//                        settings only this browser has are kept and uploaded.
//   - HA has none yet  → this browser's existing settings are uploaded (one-off migration).
//   - setItem / removeItem → saved locally at once, and to HA shortly after (debounced).
//   - HA unreachable   → everything keeps working from localStorage; synced on the next load.
// Settings are per HA user. Last write wins between two browsers editing at the same time.

const _EMS_HA_KEY = 'ems-cards-settings';   // frontend user-data key in HA
const _EMS_SCHEMA = 1;
const _EMS_WAIT_MS = 2500;                  // max wait for the HA connection before cards load
const _EMS_SAVE_DELAY_MS = 800;             // debounce for saves to HA

// localStorage keys owned by the EMS cards (anything else passes straight through)
const _EMS_PREFIXES = [
  'em-events-card-', 'em_events_card_',      // EM Events Card
  'em_forecast_card_',                       // EM Forecast Card
  'haeo-events-card-',                       // HAEO Events Card
  'emhass-events-card-',                     // EMHASS Events Card
];

function _ems_managed(key) {
  return typeof key === 'string' && _EMS_PREFIXES.some((p) => key.startsWith(p));
}

function _ems_lsGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function _ems_lsSet(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* private mode / quota */ } }
function _ems_lsDel(key) { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } }

function _ems_lsManagedKeys() {
  const keys = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (_ems_managed(k)) keys.push(k);
    }
  } catch (e) { /* ignore */ }
  return keys;
}

class _EmsStore {
  constructor() {
    this._mem = new Map();          // managed keys → string values (works even without localStorage)
    for (const k of _ems_lsManagedKeys()) this._mem.set(k, _ems_lsGet(k));
    this._conn = null;
    this._loaded = false;           // HA values read (or HA had none and we uploaded)
    this._loading = null;
    this._saveTimer = null;
  }

  // ── localStorage-compatible API ──────────────────────────────────────────────
  getItem(key) {
    if (!_ems_managed(key)) return _ems_lsGet(key);
    return this._mem.has(key) ? this._mem.get(key) : null;
  }

  setItem(key, value) {
    if (!_ems_managed(key)) { _ems_lsSet(key, value); return; }
    const v = String(value);
    this._mem.set(key, v);
    _ems_lsSet(key, v);
    this._queueSave();
  }

  removeItem(key) {
    if (!_ems_managed(key)) { _ems_lsDel(key); return; }
    this._mem.delete(key);
    _ems_lsDel(key);
    this._queueSave();
  }

  // ── HA connection ────────────────────────────────────────────────────────────
  // Cards call this from `set hass`, so a connection that wasn't ready at load time
  // is still used for saving and for the first sync.
  attach(hass) {
    const conn = hass && hass.connection;
    if (!conn || conn === this._conn) return;
    this._conn = conn;
    if (!this._loaded) this.load().catch(() => {});
  }

  // Read the stored settings from HA once; mirror them into this browser.
  load() {
    if (this._loaded) return Promise.resolve();
    if (this._loading) return this._loading;
    if (!this._conn) return Promise.resolve();
    this._loading = (async () => {
      try {
        const res = await this._conn.sendMessagePromise({ type: 'frontend/get_user_data', key: _EMS_HA_KEY });
        const stored = res && res.value;
        if (stored && typeof stored === 'object' && stored.items && typeof stored.items === 'object') {
          // HA wins for every setting it holds. Settings only this browser has (e.g. a card
          // only ever set up here) are kept and uploaded, so nothing is lost.
          const items = stored.items;
          const localOnly = [...this._mem.keys()].some((k) => !(k in items));
          for (const [k, v] of Object.entries(items)) {
            if (!_ems_managed(k) || typeof v !== 'string') continue;
            this._mem.set(k, v);
            _ems_lsSet(k, v);
          }
          this._loaded = true;
          if (localOnly) await this._save();
        } else {
          // Nothing in HA yet: upload this browser's settings (one-off migration)
          this._loaded = true;
          if (this._mem.size) await this._save();
        }
      } catch (e) {
        console.warn('EMS cards: could not read settings from Home Assistant, using this browser\'s copy.', e);
      } finally {
        this._loading = null;
      }
    })();
    return this._loading;
  }

  _queueSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => { this._save().catch(() => {}); }, _EMS_SAVE_DELAY_MS);
  }

  async _save() {
    // Don't overwrite HA with this browser's (possibly stale) copy before HA has been read
    if (!this._conn || !this._loaded) return;
    const items = {};
    for (const [k, v] of this._mem) if (typeof v === 'string') items[k] = v;
    try {
      await this._conn.sendMessagePromise({
        type: 'frontend/set_user_data',
        key: _EMS_HA_KEY,
        value: { schema: _EMS_SCHEMA, saved: new Date().toISOString(), items },
      });
    } catch (e) {
      console.warn('EMS cards: could not save settings to Home Assistant (kept in this browser).', e);
    }
  }
}

// One store per page, shared by every EMS card (also if this file is loaded twice)
export const emsStore = window.__emsStore || (window.__emsStore = new _EmsStore());

// Before the cards register: wait briefly for HA's connection and read the settings.
// Top-level await delays only the modules that import this one (the EMS cards).
async function _ems_waitForHass(ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const ha = document.querySelector('home-assistant');
    if (ha && ha.hass && ha.hass.connection) return ha.hass;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

if (!emsStore._loaded) {
  try {
    const hass = await _ems_waitForHass(_EMS_WAIT_MS);
    if (hass) {
      emsStore.attach(hass);
      // Don't hold the cards back for long if HA is slow to answer
      await Promise.race([emsStore.load(), new Promise((r) => setTimeout(r, _EMS_WAIT_MS))]);
    }
  } catch (e) { /* cards fall back to localStorage */ }
}
