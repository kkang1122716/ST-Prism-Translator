// Smoke test for core.js with a fake SillyTavern.
import assert from 'node:assert/strict';
const toasts = [];
globalThis.toastr = { info: (m, t, o) => toasts.push(['info', m, o]), warning: (m) => toasts.push(['warn', m]), error: (m) => toasts.push(['error', m]), success: () => {} };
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
  globalThis.lastSystem = msgs.find(m => m.role === 'system')?.content || '';
  const tags = globalThis.replyFor ? globalThis.replyFor(user) : [...user.matchAll(/\[#(\d+)\] (.*)/g)].map(m => `[#${m[1]}] KO:${m[2]}`).join('\n');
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

// Notes: marker in the line, note lines after the segments, shown under that line only.
chat.push({ name: 'Ann', mes: 'He gathered qi in his dantian.\n\nShe laughed.', is_user: false, extra: {} });
globalThis.replyFor = () => '[#1] 그는 단전[^1]에 기를 모았다.\n[#2] 그녀가 웃었다.\n\n역주:\n[^1] 단전: 배꼽 아래, 기를 모으는 자리.';
assert.equal(await core.translateMessage(1), true);
assert.ok(globalThis.lastSystem.includes("Translator's notes"), 'notes rules sent');
assert.equal(chat[1].extra.display_text,
  '그는 단전<sup>[1]</sup>에 기를 모았다.<br><small>[1] 단전: 배꼽 아래, 기를 모으는 자리.</small>\n\n그녀가 웃었다.');

// Notes off: no rules sent, stray markers removed, cache kept apart.
s.notes = false;
globalThis.replyFor = () => '[#1] 그는 단전[^1]에 기를 모았다.\n[#2] 그녀가 웃었다.\n[^1] 단전: 설명';
calls = 0;
assert.equal(await core.translateMessage(1), true);
assert.equal(calls, 1, 'notes setting is part of the cache key');
assert.ok(!globalThis.lastSystem.includes("Translator's notes"));
assert.equal(chat[1].extra.display_text, '그는 단전에 기를 모았다.\n\n그녀가 웃었다.');
s.notes = true;

// Reference passages go without notes.
s.contextOn = true;
chat.push({ name: 'Ann', mes: 'Then she left.', is_user: false, extra: {} });
await core.translateMessage(1, { redo: true });
globalThis.replyFor = (u) => '[#1] 그리고 그녀는 떠났다.';
await core.translateMessage(2);
assert.ok(globalThis.lastSystem.includes('<translation>'), 'context sent');
assert.ok(!/<small>|<sup>/.test(globalThis.lastSystem), 'no notes in the context');
s.contextOn = false;

// Batch size: 0 = one request per message, otherwise split by characters.
s.batchChars = 0;
assert.deepEqual(core.batchLimits(), { chars: Infinity, count: Infinity });
s.batchChars = 2000;
assert.equal(core.batchLimits().chars, 2000);
s.batchChars = 5000;

// 자동 감지: each message uses the prompt of its own language pair.
s.storyLang = 'Auto';
s.langPrompts = { 'Chinese (Simplified)>Korean': 'ZH PROMPT', 'English>Korean': 'EN PROMPT' };
chat.push({ name: 'Ann', mes: '他看着她笑了。她不知道该对他说什么，但这个夜晚很冷。', is_user: false, extra: {} });
globalThis.replyFor = () => '[#1] 그는 그녀를 보며 웃었다.';
await core.translateMessage(chat.length - 1);
assert.ok(globalThis.lastSystem.startsWith('ZH PROMPT'), 'Chinese pair prompt');
chat.push({ name: 'Ann', mes: 'He looked at her and smiled. She was not sure what to say to him.', is_user: false, extra: {} });
await core.translateMessage(chat.length - 1);
assert.ok(globalThis.lastSystem.startsWith('EN PROMPT'), 'English pair prompt');
assert.equal(core.storyLangOf('짧은 한국어 문장이에요. 이건 보는 언어라서 자동으로 둬요.'), 'Auto');

// Fixed story language, message in another language: one notice per chat and language.
s.storyLang = 'Chinese (Simplified)';
toasts.length = 0;
chat.push({ name: 'Ann', mes: 'He looked at her and smiled. She was not sure what to say to him, but the night was cold and long.', is_user: false, extra: {} });
await core.translateMessage(chat.length - 1);
await core.translateMessage(chat.length - 1, { redo: true });
const notice = toasts.filter(t => t[1].includes('이야기 언어'));
assert.equal(notice.length, 1, 'notice once');
assert.ok(notice[0][1].includes('영어'));
let changed = 0;
core.hooks.onSettingsChanged = () => changed++;
notice[0][2].onclick();
assert.equal(s.storyLang, 'English');
assert.equal(changed, 1);
await new Promise(r => setTimeout(r, 150));
s.storyLang = 'English';
s.langPrompts = {};
console.log('core smoke tests passed');

// Already in the reading language: a line too short to judge follows the whole message.
{
  s.skipSameLang = true; s.cacheOn = false; s.viewLang = 'Korean'; s.storyLang = 'Auto';
  const sent = [];
  globalThis.replyFor = (user) => { sent.push(user); return [...user.matchAll(/\[#(\d+)\] (.*)/g)].map(m => `[#${m[1]}] KO:${m[2]}`).join('\n'); };
  const src = '아까 점심에 미카엘이 고기를 산더미처럼 얹어 주었다.\n\n<img src="x.png">\n\n응.\n\n그는 사과 스티커를 떼어 내고 웃었다.';
  const r = await core.translateSlots(src, { from: 'Korean', to: 'Korean', nuance: 3, mesId: 0 });
  assert.equal(r.sent, 0, 'nothing sent for a Korean message');
  assert.equal(sent.length, 0);
  // a Japanese line inside a Korean message is still sent
  const r2 = await core.translateSlots(src + '\n\n「そのリンゴ、バラキエルの仕業だろ。」', { from: 'Japanese', to: 'Korean', nuance: 3, mesId: 0 });
  assert.equal(r2.sent, 1, 'only the Japanese line');
  globalThis.replyFor = null; s.skipSameLang = false;
}

// Per-chat auto translation.
{
  context.chatMetadata = {}; context.chatId = 'chat-1';
  let metaSaves = 0; context.saveMetadataDebounced = () => { metaSaves++; };
  s.autoTranslate = true; s.retranslateOnEdit = true; s.enabled = true;
  assert.equal(core.chatAuto(), null);
  assert.equal(core.autoOn(), true);
  assert.equal(core.editRetranslate({ is_user: false }), true);
  core.setChatAuto(false);
  assert.equal(context.chatMetadata.prism_auto, false);
  assert.equal(core.autoOn(), false, 'this chat is manual');
  assert.equal(core.editRetranslate({ is_user: false }), false, 'no retranslation after an edit either');
  s.autoTranslate = false; core.setChatAuto(true);
  assert.equal(core.autoOn(), true, 'this chat is automatic despite the default');
  core.setChatAuto(null);
  assert.ok(!('prism_auto' in context.chatMetadata));
  assert.equal(core.autoOn(), false);
  assert.equal(metaSaves, 3);
  context.chatMetadata = {}; // another chat follows the default
  assert.equal(core.chatAuto(), null);
}
console.log('per-chat auto and same-language tests passed');
