// Line-level translation cache in the browser's IndexedDB (via SillyTavern's localforage).
// It is not stored in chat files or settings, holds at most `max` lines, and drops the
// least recently used lines first. Translations shown in chat never depend on it.

let store = null;
let index = null;          // Map key -> last used (ms)
let saveTimer = null;
const INDEX_KEY = '__index';

function db() {
    const lf = SillyTavern.libs?.localforage || globalThis.localforage;
    if (!lf) return null;
    store ??= lf.createInstance({ name: 'PrismTranslator', storeName: 'lines' });
    return store;
}

async function loadIndex() {
    if (index) return index;
    const d = db();
    const raw = d ? await d.getItem(INDEX_KEY).catch(() => null) : null;
    index = new Map(Object.entries(raw || {}));
    return index;
}

function persistIndex() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { db()?.setItem(INDEX_KEY, Object.fromEntries(index)).catch(() => {}); }, 1500);
}

export async function cacheGet(key) {
    const d = db();
    if (!d) return null;
    const idx = await loadIndex();
    if (!idx.has(key)) return null;
    const v = await d.getItem(key).catch(() => null);
    if (typeof v !== 'string') { idx.delete(key); return null; }
    idx.set(key, Date.now());
    persistIndex();
    return v;
}

export async function cacheSet(key, value, max = 3000) {
    const d = db();
    if (!d || typeof value !== 'string' || !value) return;
    const idx = await loadIndex();
    await d.setItem(key, value).catch(() => {});
    idx.set(key, Date.now());
    if (idx.size > max) {
        const drop = [...idx.entries()].sort((a, b) => a[1] - b[1]).slice(0, idx.size - Math.floor(max * 0.9));
        for (const [k] of drop) { idx.delete(k); d.removeItem(k).catch(() => {}); }
    }
    persistIndex();
}

export async function cacheCount() {
    return (await loadIndex()).size;
}

export async function cacheClear() {
    const d = db();
    if (!d) return;
    await d.clear().catch(() => {});
    index = new Map();
}
