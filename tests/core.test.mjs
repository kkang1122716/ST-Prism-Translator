// Smoke test for core.js with a fake SillyTavern.
import assert from 'node:assert/strict';
const toasts = [];
globalThis.toastr = { info: (m) => toasts.push(['info', m]), warning: (m) => toasts.push(['warn', m]), error: (m) => toasts.push(['error', m]), success: () => {} };
const store = new Map();
const lf = { createInstance: () => ({ getItem: async k => store.get(k) ?? null, setItem: async (k, v) => store.set(k, v), removeItem: async k => store.delete(k), clear: async () => store.clear() }) };
let saves = 0;
const chat = [{ name: 'Ann', mes: 'Hello there.\n\nShe waves.', is_user: false, extra: {} }];
const context = {
  extensionSettings: {}, saveSettingsDebounced() {}, chat, characters: [{ avatar: 'a.png', name: 'Ann' }], characterId: 0,
  saveChat: async () => { saves++; await new Promise(r => setTimeout(r, 20)); }, getRequestHeaders: () => ({}),
};
globalThis.SillyTavern = { getContext: () => context, libs: { localforage: lf } };
let calls = 0;
globalThis.fetch = async (url, { body, signal }) => {
  calls++;
  const msgs = JSON.parse(body).messages;
  const user = msgs[msgs.length - 1].content;
  const tags = [...user.matchAll(/\[#(\d+)\] (.*)/g)].map(m => `[#${m[1]}] KO:${m[2]}`).join('\n');
  await new Promise((ok, fail) => { const t = setTimeout(ok, 50); signal?.addEventListener('abort', () => { clearTimeout(t); fail(Object.assign(new Error('aborted'), { name: 'AbortError' })); }); });
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: tags } }] }) };
};
const core = await import('../src/core.js');
const s = core.S();
Object.assign(s, { apiMode: 'proxy', skipSameLang: false, contextOn: false });
s.proxy = { provider: 'openai', url: 'https://x.example/v1', key: '', model: 'm' };

// H1: a second request supersedes the first instead of cancelling it.
const p1 = core.translateMessage(0);
const p2 = core.translateMessage(0);
assert.equal(await p1, false);
assert.equal(await p2, true, 'second run translates');
assert.ok(chat[0].extra.display_text.startsWith('KO:Hello there.'));
assert.ok(!toasts.some(t => t[1].includes('취소')), 'no cancel toast for superseded run');
assert.equal(core.jobs.size, 0);

// cancelMessage cancels.
const p3 = core.translateMessage(0, { redo: true });
core.cancelMessage(0);
assert.equal(await p3, false);
assert.ok(toasts.some(t => t[1].includes('취소')));

// H2: cache hit normally, miss after the glossary changes.
calls = 0;
await core.translateMessage(0); // cached
assert.equal(calls, 0, 'cache hit');
core.getBook(true).glossary.push({ src: 'Hello', dst: '안녕' });
await core.translateMessage(0);
assert.equal(calls, 1, 'line with the new term goes to the model again');

// M3: bursts of saves are folded.
saves = 0;
await Promise.all([core.saveChatSoon(), core.saveChatSoon(), core.saveChatSoon(), core.saveChatSoon()]);
assert.ok(saves <= 2, `folded saves: ${saves}`);
console.log('core smoke tests passed');
