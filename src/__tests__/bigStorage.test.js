import { describe, it, expect } from 'vitest';
import { createStore, installBigStorage, isPassthrough } from '../storage/bigStorage';

// Minimal stand-in for the browser's real localStorage, with an optional
// size cap that throws like Chrome's quota error.
function fakeReal(initial = {}, capChars = Infinity) {
  const m = new Map(Object.entries(initial));
  const size = () => [...m].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      const prev = m.get(k);
      m.set(k, String(v));
      if (size() > capChars) {
        if (prev === undefined) m.delete(k); else m.set(k, prev);
        throw new Error(`Failed to execute 'setItem' on 'Storage': Setting the value of '${k}' exceeded the quota.`);
      }
    },
    removeItem: (k) => { m.delete(k); },
    clear: () => m.clear(),
    _m: m,
  };
}

// In-memory stand-in for the IndexedDB backend.
function fakeBackend(initial = {}, { failLoad = false, failWrites = false } = {}) {
  const db = new Map(Object.entries(initial));
  const w = (fn) => (failWrites ? Promise.reject(new Error('disk full')) : (fn(), Promise.resolve()));
  return {
    db,
    loadAll: () => (failLoad ? Promise.reject(new Error('IDB broken')) : Promise.resolve(new Map(db))),
    put: (k, v) => w(() => db.set(k, v)),
    putMany: (es) => w(() => es.forEach(([k, v]) => db.set(k, v))),
    del: (k) => w(() => db.delete(k)),
    clear: () => w(() => db.clear()),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function fakeWin(real) {
  const win = { indexedDB: {}, navigator: {} };
  Object.defineProperty(win, 'localStorage', { configurable: true, enumerable: true, get: () => real });
  return win;
}

describe('createStore (localStorage API over IndexedDB)', () => {
  const make = (data = {}, realInit = {}) => {
    const backend = fakeBackend(data);
    const real = fakeReal(realInit);
    const errors = [];
    const store = createStore({ map: new Map(Object.entries(data)), real, backend, onWriteError: (e) => errors.push(e) });
    return { store, backend, real, errors };
  };

  it('reads, writes and removes like localStorage, writing through to IndexedDB', async () => {
    const { store, backend } = make({ a: '1' });
    expect(store.getItem('a')).toBe('1');
    expect(store.getItem('missing')).toBeNull();
    store.setItem('b', 2);
    expect(store.getItem('b')).toBe('2');           // coerced to string like the real API
    store.removeItem('a');
    expect(store.getItem('a')).toBeNull();
    await flush();
    expect([...backend.db]).toEqual([['b', '2']]);
  });

  it('round-trips values byte for byte (unicode, JSON, empty string)', async () => {
    const { store, backend } = make();
    const v = JSON.stringify({ name: '陈 Chai — RM1,234.56', emoji: '✅', nested: [1, { x: null }] });
    store.setItem('k', v);
    store.setItem('empty', '');
    await flush();
    expect(store.getItem('k')).toBe(v);
    expect(backend.db.get('k')).toBe(v);
    expect(store.getItem('empty')).toBe('');
  });

  it('takes far more than 5 MB without a quota error', async () => {
    const { store, backend } = make();
    const big = 'x'.repeat(12 * 1024 * 1024);
    expect(() => store.setItem('cjk_attendance_2026-12', big)).not.toThrow();
    expect(store.getItem('cjk_attendance_2026-12').length).toBe(big.length);
    await flush();
    expect(backend.db.get('cjk_attendance_2026-12').length).toBe(big.length);
  });

  it('keeps Supabase login keys (sb-*) in the real localStorage only', async () => {
    const { store, backend, real } = make({}, { 'sb-abc-auth-token': 'tok' });
    expect(isPassthrough('sb-abc-auth-token')).toBe(true);
    expect(store.getItem('sb-abc-auth-token')).toBe('tok');
    store.setItem('sb-new', 'v');
    expect(real.getItem('sb-new')).toBe('v');
    await flush();
    expect(backend.db.has('sb-new')).toBe(false);
  });

  it('supports length/key(i) loops, Object.keys and property access (backup.js, InvoicesWorkspace)', () => {
    const { store } = make({ a: '1', b: '2' }, { 'sb-x': 't' });
    expect(store.length).toBe(3);
    const seen = [];
    for (let i = 0; i < store.length; i++) seen.push(store.key(i));
    expect(seen.sort()).toEqual(['a', 'b', 'sb-x']);
    expect(store.key(99)).toBeNull();
    expect(Object.keys(store).sort()).toEqual(['a', 'b', 'sb-x']);
    expect(store.a).toBe('1');
    expect('a' in store).toBe(true);
    expect('zzz' in store).toBe(false);
  });

  it('lets the app patch setItem the way App.jsx and cloud/sync.js do', async () => {
    const { store, backend } = make();
    const mirrored = [];
    const orig = store.setItem.bind(store);
    store.setItem = (k, v) => { orig(k, v); mirrored.push(k); };
    store.setItem('payroll', 'x');
    expect(mirrored).toEqual(['payroll']);
    expect(store.getItem('payroll')).toBe('x');
    store.setItem = orig;                            // App.jsx cleanup restores it
    store.setItem('other', 'y');
    expect(mirrored).toEqual(['payroll']);
    await flush();
    expect(backend.db.get('payroll')).toBe('x');
    expect(Object.keys(store)).not.toContain('setItem');
  });

  it('clear() empties app records and the real localStorage, like the real API', async () => {
    const { store, backend, real } = make({ a: '1' }, { 'sb-x': 't' });
    store.clear();
    await flush();
    expect(store.length).toBe(0);
    expect(backend.db.size).toBe(0);
    expect(real.length).toBe(0);
  });

  it('reports IndexedDB write failures instead of swallowing them', async () => {
    const real = fakeReal();
    const errors = [];
    const store = createStore({ map: new Map(), real, backend: fakeBackend({}, { failWrites: true }), onWriteError: (e) => errors.push(e) });
    store.setItem('a', '1');
    await flush();
    expect(errors).toHaveLength(1);
    expect(store.getItem('a')).toBe('1');            // still readable this session
  });
});

describe('installBigStorage (first-run move and safety)', () => {
  it('moves existing records into IndexedDB, then frees the real localStorage (sb-* stays)', async () => {
    const real = fakeReal({ cjk_payroll_staff_v3: '[{"n":"A"}]', dr_bank_v3: '{"rows":[]}', 'sb-p-auth-token': 'tok' });
    const backend = fakeBackend();
    const win = fakeWin(real);
    const r = await installBigStorage({ win, openBackend: async () => backend });
    expect(r).toMatchObject({ mode: 'idb', moved: 2 });
    expect(backend.db.get('cjk_payroll_staff_v3')).toBe('[{"n":"A"}]');
    expect([...real._m.keys()]).toEqual(['sb-p-auth-token']);
    expect(win.localStorage.getItem('dr_bank_v3')).toBe('{"rows":[]}');
    expect(win.localStorage.getItem('sb-p-auth-token')).toBe('tok');
  });

  it('prefers the real localStorage copy over an older IndexedDB copy', async () => {
    const real = fakeReal({ k: 'new' });
    const backend = fakeBackend({ k: 'old', only_idb: 'kept' });
    const win = fakeWin(real);
    await installBigStorage({ win, openBackend: async () => backend });
    expect(win.localStorage.getItem('k')).toBe('new');
    expect(backend.db.get('k')).toBe('new');
    expect(win.localStorage.getItem('only_idb')).toBe('kept');
  });

  it('second run loads everything from IndexedDB with nothing to move', async () => {
    const backend = fakeBackend({ a: '1', b: '2' });
    const win = fakeWin(fakeReal({ 'sb-x': 't' }));
    const r = await installBigStorage({ win, openBackend: async () => backend });
    expect(r).toMatchObject({ mode: 'idb', records: 2, moved: 0 });
    expect(win.localStorage.length).toBe(3);
  });

  it('removes nothing and stays on localStorage when IndexedDB cannot load', async () => {
    const real = fakeReal({ cjk_payroll_staff_v3: 'data' });
    const win = fakeWin(real);
    const r = await installBigStorage({ win, openBackend: async () => fakeBackend({}, { failLoad: true }) });
    expect(r.mode).toBe('native');
    expect(real.getItem('cjk_payroll_staff_v3')).toBe('data');
    expect(win.localStorage).toBe(real);
  });

  it('removes nothing when the move into IndexedDB fails', async () => {
    const real = fakeReal({ cjk_payroll_staff_v3: 'data' });
    const win = fakeWin(real);
    const r = await installBigStorage({ win, openBackend: async () => fakeBackend({}, { failWrites: true }) });
    expect(r.mode).toBe('native');
    expect(real.getItem('cjk_payroll_staff_v3')).toBe('data');
    expect(win.localStorage).toBe(real);
  });

  it('removes nothing when the browser refuses the swap', async () => {
    const real = fakeReal({ cjk_payroll_staff_v3: 'data' });
    const win = { indexedDB: {}, navigator: {} };
    Object.defineProperty(win, 'localStorage', { configurable: false, enumerable: true, get: () => real });
    const r = await installBigStorage({ win, openBackend: async () => fakeBackend() });
    expect(r.mode).toBe('native');
    expect(real.getItem('cjk_payroll_staff_v3')).toBe('data');
  });

  it('stays on localStorage when the browser has no IndexedDB', async () => {
    const real = fakeReal({ a: '1' });
    const win = fakeWin(real);
    delete win.indexedDB;
    const r = await installBigStorage({ win });
    expect(r.mode).toBe('native');
    expect(real.getItem('a')).toBe('1');
  });

  it('fixes the reported failure: a save that overflows the real 5 MB store now succeeds', async () => {
    const FIVE_MB = 5 * 1024 * 1024;
    const real = fakeReal({ dr_bank_v3: 'b'.repeat(FIVE_MB - 1000) }, FIVE_MB);
    expect(() => real.setItem('cjk_attendance_2026-12', 'a'.repeat(200000))).toThrow(/exceeded the quota/);
    const backend = fakeBackend();
    const win = fakeWin(real);
    await installBigStorage({ win, openBackend: async () => backend });
    expect(() => win.localStorage.setItem('cjk_attendance_2026-12', 'a'.repeat(200000))).not.toThrow();
    await flush();
    expect(backend.db.get('cjk_attendance_2026-12').length).toBe(200000);
    expect(backend.db.get('dr_bank_v3').length).toBe(FIVE_MB - 1000);
  });
});
