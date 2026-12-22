// ─── Big storage: the localStorage API, backed by IndexedDB ───
//
// Why: browsers cap localStorage at ~5 MB per site. The app keeps every record
// (payroll, invoices, bank recon, attendance, …) there, and the cloud pull
// rewrites all of it on each load. Once the data outgrew 5 MB, saves failed with
// "Setting the value of '…' exceeded the quota". IndexedDB, the browser's
// built-in database, holds far more (a share of free disk space).
//
// How: before any app code runs, every record is loaded from IndexedDB into
// memory and a drop-in replacement for window.localStorage is put in front of
// it. Reads come from memory, so they stay synchronous and no app code changes.
// Each write updates memory at once and is written through to IndexedDB.
//
// - Supabase's own login keys (sb-*) stay in the real localStorage.
// - Records still in the real localStorage are copied over first. The real
//   copy wins, because it can only be newer. Each one is removed from the real
//   localStorage only after IndexedDB has stored it AND the swap took effect.
// - If IndexedDB or the swap fails in any way, nothing is removed and the app
//   keeps using the real localStorage exactly as before.

const DB_NAME = 'sabrina_os_store';
const STORE = 'kv';

export const isPassthrough = (k) => typeof k === 'string' && k.startsWith('sb-');

const METHODS = ['getItem', 'setItem', 'removeItem', 'clear', 'key'];

// A Storage-compatible object over `map` (app records) + `real` (sb-* only).
// Supports localStorage.x reads, Object.keys(localStorage), and the method
// patching the app does (App.jsx undo, cloud/sync.js mirror):
//   localStorage.setItem = wrapper
export function createStore({ map, real, backend, onWriteError = () => {} }) {
  const fail = (e) => { try { onWriteError(e); } catch { /* never let reporting break a save */ } };

  const passthroughKeys = () => {
    const ks = [];
    for (let i = 0; i < real.length; i++) {
      const k = real.key(i);
      if (isPassthrough(k)) ks.push(k);
    }
    return ks;
  };
  const allKeys = () => [...map.keys(), ...passthroughKeys()];
  const has = (k) => (isPassthrough(k) ? real.getItem(k) !== null : map.has(k));

  const slots = {
    getItem(k) {
      k = String(k);
      if (isPassthrough(k)) return real.getItem(k);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      k = String(k); v = String(v);
      if (isPassthrough(k)) { real.setItem(k, v); return; }
      map.set(k, v);
      backend.put(k, v).catch(fail);
    },
    removeItem(k) {
      k = String(k);
      if (isPassthrough(k)) { real.removeItem(k); return; }
      if (!map.has(k)) return;
      map.delete(k);
      backend.del(k).catch(fail);
    },
    clear() {
      map.clear();
      backend.clear().catch(fail);
      real.clear();
    },
    key(i) {
      const ks = allKeys();
      i = Number(i);
      return i >= 0 && i < ks.length ? ks[i] : null;
    },
  };

  return new Proxy({}, {
    get(_t, p) {
      if (p === 'length') return map.size + passthroughKeys().length;
      if (typeof p !== 'string') return undefined;
      if (METHODS.includes(p)) return slots[p];
      return has(p) ? slots.getItem(p) : undefined;
    },
    set(_t, p, v) {
      if (typeof p !== 'string') return false;
      if (METHODS.includes(p)) { slots[p] = v; return true; }
      slots.setItem(p, v);
      return true;
    },
    has(_t, p) {
      return typeof p === 'string' && (METHODS.includes(p) || p === 'length' || has(p));
    },
    deleteProperty(_t, p) {
      if (typeof p === 'string') slots.removeItem(p);
      return true;
    },
    ownKeys() { return allKeys(); },
    getOwnPropertyDescriptor(_t, p) {
      if (typeof p !== 'string' || !has(p)) return undefined;
      return { value: slots.getItem(p), writable: true, enumerable: true, configurable: true };
    },
  });
}

// ─── IndexedDB backend ───
function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
  });
}

export async function openIdbBackend(idb) {
  const db = await new Promise((resolve, reject) => {
    const req = idb.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.onversionchange = () => db.close();
  const write = (fn) => {
    const tx = db.transaction(STORE, 'readwrite');
    fn(tx.objectStore(STORE));
    return done(tx);
  };
  return {
    loadAll() {
      return new Promise((resolve, reject) => {
        const map = new Map();
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (cur) { map.set(String(cur.key), String(cur.value)); cur.continue(); }
        };
        tx.oncomplete = () => resolve(map);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB read aborted'));
      });
    },
    put: (k, v) => write((s) => s.put(v, k)),
    putMany: (entries) => write((s) => { for (const [k, v] of entries) s.put(v, k); }),
    del: (k) => write((s) => s.delete(k)),
    clear: () => write((s) => s.clear()),
  };
}

let warned = false;
function reportWriteError(e) {
  console.error('[storage] saving to IndexedDB failed:', e);
  if (warned) return;
  warned = true;
  try {
    window.alert(`⚠️ This browser could not save your latest change (${e?.message || e}).\n\nPlease screenshot this and send it to Owen before closing the app.`);
  } catch { /* no alert available */ }
}

// Swap window.localStorage for the IndexedDB-backed store.
// Resolves to { mode: 'idb', … } on success, or { mode: 'native', reason } when
// the app should (and safely can) keep using the real localStorage.
export async function installBigStorage({
  win = globalThis.window,
  openBackend = () => openIdbBackend(win.indexedDB),
  onWriteError = reportWriteError,
} = {}) {
  let real;
  try { real = win.localStorage; } catch (e) { return { mode: 'native', reason: 'localStorage unavailable' }; }
  if (!real || !win.indexedDB) return { mode: 'native', reason: 'IndexedDB unavailable' };

  let moved = [];
  try {
    const backend = await openBackend();
    const map = await backend.loadAll();

    // Copy every app record still in the real localStorage. Real wins: it can
    // only hold something newer than IndexedDB (a session where the swap didn't
    // happen, or the very first run).
    for (let i = 0; i < real.length; i++) {
      const k = real.key(i);
      if (k == null || isPassthrough(k)) continue;
      const v = real.getItem(k);
      if (v === null) continue;
      map.set(k, v);
      moved.push([k, v]);
    }
    if (moved.length) await backend.putMany(moved); // waits until IndexedDB has committed them

    const store = createStore({ map, real, backend, onWriteError });
    Object.defineProperty(win, 'localStorage', { configurable: true, enumerable: true, get: () => store });
    if (win.localStorage !== store) return { mode: 'native', reason: 'browser refused the swap' };

    // Safe now: every moved record is in IndexedDB and all reads go there.
    for (const [k] of moved) { try { real.removeItem(k); } catch { /* left behind is harmless */ } }

    try { win.navigator?.storage?.persist?.(); } catch { /* best effort: ask the browser not to evict */ }
    return { mode: 'idb', records: map.size, moved: moved.length };
  } catch (e) {
    console.warn('[storage] staying on localStorage:', e?.message || e);
    return { mode: 'native', reason: e?.message || String(e) };
  }
}
