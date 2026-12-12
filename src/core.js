// Core: settings, the character book, the translation pipeline and per-message state.
//
// Storage policy
// - The translation of a message lives in message.extra.display_text, SillyTavern's own
//   field. ST renders it with or without this extension, so translations survive even if
//   Prism is removed.
// - message.extra.prism = { h, n, alt?, p? } marks a translation as Prism's: h = hash of the
//   source it belongs to, n = nuance used, alt = older versions kept for comparison,
//   p = 1 when only some paragraphs were translated.
// - A line-level cache in IndexedDB (lib/cache.js) avoids paying twice for the same line.

import { hash, segmentize, assemble, extractBodies, numbered, parseNumbered, tidy, batches, suspicious, acceptLine } from '../lib/segment.js';
import { buildSystem, buildUser, presetMessages, promptFor, splitWords, pairKey, LANG_LABEL, termSources, buildPolishSystem, buildPolishUser } from '../lib/prompt.js';
import { callModel, cancelledError } from '../lib/api.js';
import { isInLanguage, detectLanguage, sameLanguage } from '../lib/lang.js';
import { cacheGet, cacheSet } from '../lib/cache.js';
import { extractNotes, attachNotes, stripMarks, textWithoutNotes, toMarked } from '../lib/notes.js';
import { shortLines, sameSize } from '../lib/check.js';

export const MODULE = 'prism_translator';
export const ctx = () => SillyTavern.getContext();

export const DEFAULTS = Object.freeze({
    enabled: true,
    // when to translate
    autoTranslate: true,
    autoGreeting: false,
    translateUser: false,
    skipSameLang: true,
    retranslateOnEdit: true,
    viewLang: 'Korean',
    storyLang: 'English',
    // style
    nuance: 3,
    contextOn: true,
    contextCount: 2,
    keepWords: '',
    readerNotes: '',
    scanPrompt: '',
    notes: true,                // translator's notes (역주) under the lines that need them
    notePlace: 'end',           // 'end': numbered across the message and listed at its end; 'line': under each line
    classicRead: true,          // classical idioms and verses: read aloud in hanja sound, meaning in a note
    // reading
    tapOriginal: true,
    origMode: 'below',          // below | bubble | replace
    paraActions: true,          // retranslate / edit buttons under a tapped paragraph
    paraTapTranslate: true,     // tap an untranslated paragraph -> "translate this paragraph" chip
    // buttons
    btnPlace: 'menu',           // menu | bar
    btns: { tr: true, redo: true, versions: true, edit: true },
    inputButton: true,
    // model
    apiMode: 'main',
    profileId: '',
    profileTemperature: '',
    proxy: { provider: 'openai', url: '', key: '', model: '', temperature: 0.4 },
    maxTokens: 4000,
    concurrency: 2,
    batchChars: 5000,           // characters per request; 0 = send each message in one request
    // prompt
    promptMode: 'translator',   // translator | preset
    langPrompts: {},
    // book
    useBook: true,
    learnEdits: true,           // lines fixed in the editor are kept and sent as examples of preferred wording
    scan: { chat: true, chatCount: 20, card: false, world: false, worldBooks: [], worldMode: 'all', worldPicked: {} },
    books: {},
    // storage
    keepVersions: 3,
    polish: false,              // 다듬기 단계 (experimental): a second request rewords lines that read as translated
    clearAltOnMerge: true,
    mergePrefer: '',            // how the AI picks between versions: '' | 'natural' | 'literal'
    cacheOn: true,
    cacheMax: 3000,
});

export function S() {
    const all = ctx().extensionSettings;
    if (!all[MODULE]) all[MODULE] = structuredClone(DEFAULTS);
    const s = all[MODULE];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (!Object.hasOwn(s, k)) s[k] = structuredClone(v);
        else if (v && typeof v === 'object' && !Array.isArray(v) && k !== 'books' && k !== 'langPrompts') {
            for (const [k2, v2] of Object.entries(v)) if (!Object.hasOwn(s[k], k2)) s[k][k2] = structuredClone(v2);
        }
    }
    if (Object.hasOwn(s, 'scanMessages')) { s.scan.chatCount = s.scanMessages; delete s.scanMessages; }
    return s;
}
export const save = () => ctx().saveSettingsDebounced();

/* ---------------- per-chat auto translation ---------------- */

/** This chat's own auto-translation choice: true / false, or null to follow the setting. */
export function chatAuto() {
    const v = ctx().chatMetadata?.prism_auto;
    return v === true || v === false ? v : null;
}
/** Set (true / false) or clear (null) this chat's own choice. Saved with the chat. */
export function setChatAuto(v) {
    const c = ctx();
    const md = c.chatMetadata;
    if (!md) return false;
    if (v === true || v === false) md.prism_auto = v; else delete md.prism_auto;
    (c.saveMetadataDebounced || c.saveMetadata)?.();
    return true;
}
/** Is a chat open (a place to keep a per-chat choice)? */
export const inChat = () => { const c = ctx(); return !!(c.chatId ?? c.getCurrentChatId?.()); };
/** Does this chat translate new AI messages by itself? */
export const autoOn = () => chatAuto() ?? !!S().autoTranslate;
/** May a changed message be translated again by itself? Never in a chat switched to manual. */
export const editRetranslate = (m) => {
    const s = S();
    return !!(s.enabled && s.retranslateOnEdit && chatAuto() !== false && m && (!m.is_user || s.translateUser));
};
export const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------- concurrency ---------------- */

let running = 0;
const queue = [];
export async function withSlot(fn) {
    const s = S();
    // The 'main' route goes through generateRaw, which keeps global state: one at a time.
    const max = s.apiMode === 'main' ? 1 : Math.max(1, Math.min(6, Number(s.concurrency) || 2));
    while (running >= max) await new Promise(r => queue.push(r));
    running++;
    try { return await fn(); } finally { running--; queue.shift()?.(); }
}

/* ---------------- book (voices + glossary), per character or group ---------------- */

export function bookOwner() {
    const c = ctx();
    if (c.groupId) {
        const g = c.groups?.find(x => x.id === c.groupId);
        return { key: `g:${c.groupId}`, name: g?.name || '그룹' };
    }
    const ch = c.characters?.[c.characterId];
    return ch ? { key: `c:${ch.avatar}`, name: ch.name } : null;
}

export function getBook(create = false) {
    const owner = bookOwner();
    if (!owner) return null;
    const s = S();
    if (!s.books[owner.key] && create) s.books[owner.key] = { name: owner.name, voices: [], glossary: [] };
    const b = s.books[owner.key];
    if (b) { b.voices ??= []; b.glossary ??= []; b.examples ??= []; b.setting ??= ''; b.name = owner.name; }
    return b || null;
}

/* ---------------- message state ---------------- */

/** mesId -> AbortController of the running translation (ctrl.source = the text it translates). */
export const jobs = new Map();

/** Abort reasons that need no "cancelled" message: the work was replaced or its chat closed. */
export const QUIET_ABORT = new Set(['superseded', 'chat-changed']);

/** Cancel the translation running on a message, if any. */
export function cancelMessage(id, reason = 'user') {
    const job = jobs.get(Number(id));
    if (!job) return false;
    job.abort(reason);
    jobs.delete(Number(id));
    // A replaced run hands its progress bar to the new run; after a chat switch the DOM is gone.
    if (!QUIET_ABORT.has(reason)) hooks.onIdle?.(Number(id));
    return true;
}

/** Cancel every running translation (chat switch, "stop all"). */
export function cancelAll(reason = 'user') {
    for (const id of [...jobs.keys()]) cancelMessage(id, reason);
}

/** Prism's marker, only if it still belongs to the message's current text. */
export function prismOf(m) {
    const p = m?.extra?.prism;
    return p && p.h === hash(m.mes) ? p : null;
}
/** Translated by Prism, and still matching the source. */
export const isOurs = (m) => !!(m?.extra?.display_text && prismOf(m));
/** Shows a translation that someone else (another extension) made. Never touched automatically. */
export const isForeign = (m) => !!(m?.extra?.display_text && !m.extra.prism);
/** Prism translated an older version of the text. */
export const isStale = (m) => !!(m?.extra?.prism && !prismOf(m));

export function versionsOf(m) {
    const p = prismOf(m);
    if (!p || !m.extra.display_text) return [];
    const kind = (k) => ({ draft: ' · 초벌', polished: ' · 다듬음' }[k] || '');
    return [{ t: m.extra.display_text, n: p.n, label: `현재${kind(p.k)}` },
        ...(p.alt || []).map((a, i) => ({ t: a.t, n: a.n, label: `이전 ${i + 1}${kind(a.k)}` }))];
}

/** Translated bodies of the current translation, aligned with segmentize(m.mes). */
export function currentBodies(m, seg = segmentize(m.mes)) {
    return (isOurs(m) && extractBodies(seg, m.extra.display_text)) || seg.slots.map(x => x.body);
}

/**
 * Store a new translation, keeping the previous one as an older version when asked.
 * @param {object} m chat message
 * @param {string} text new display text
 * @param {{ n?: number, keepPrev?: boolean, partial?: boolean, kind?: ''|'draft'|'polished', minKeep?: number }} opt
 *   kind marks a draft and its polished version (다듬기 단계); minKeep keeps at least that many
 *   older versions whatever the setting, so a draft is never dropped by its own polishing.
 */
export function storeTranslation(m, text, { n = 0, keepPrev = false, partial = false, kind = '', minKeep = 0 } = {}) {
    const s = S();
    const old = prismOf(m);
    const prev = old && m.extra.display_text ? { t: m.extra.display_text, n: old.n, ...(old.k ? { k: old.k } : {}) } : null;
    const keep = Math.max(minKeep, (Number(s.keepVersions) || 1) - 1);
    let alt = keepPrev ? [...(prev ? [prev] : []), ...(old?.alt || [])] : (old?.alt || []);
    alt = alt.filter((a, i, arr) => a.t !== text && arr.findIndex(b => b.t === a.t) === i).slice(0, keep);
    m.extra ??= {};
    m.extra.display_text = text;
    const p = { h: hash(m.mes), n };
    if (alt.length) p.alt = alt;
    if (partial) p.p = 1;
    if (kind) p.k = kind;
    // Lines that look too short for their source (something may be missing): shown with a mark.
    const seg = segmentize(m.mes);
    const short = shortLines(seg.slots.map(x => x.body), extractBodies(seg, text) || []);
    if (short.length) p.s = short;
    m.extra.prism = p;
}

export function dropTranslation(m) {
    if (!m?.extra) return;
    delete m.extra.display_text;
    delete m.extra.prism;
}

/* ---------------- request building ---------------- */

/**
 * Hash of the instructions that can change how this line is translated: glossary terms it
 * mentions, the character voices, words to keep and reader requests. Part of the cache key,
 * so editing the book or those fields is not hidden by cached lines.
 */
function instructionTag(body) {
    const s = S();
    const low = String(body).toLowerCase();
    const has = (w) => { const n = String(w || '').trim().toLowerCase(); return !!n && low.includes(n); };
    const b = s.useBook !== false ? getBook() : null;
    const terms = (b?.glossary || []).filter(g => g.dst).flatMap(g => termSources(g).filter(has).map(x => `${x}=${g.dst.trim()}`));
    const voices = (b?.voices || []).filter(v => v.name).map(v => `${v.name}:${v.aliases || ''}:${v.style || ''}:${v.words || ''}`);
    const keep = splitWords(s.keepWords).filter(has);
    return hash([terms.join('\n'), voices.join('\n'), keep.join('\n'), String(s.readerNotes || '').trim(), String(b?.setting || '').trim()].join('\u0001'));
}

/** Translator's notes are on unless turned off in settings. */
export const notesOn = () => S().notes !== false;

function cacheKey(from, to, nuance, body, notes = notesOn()) {
    const s = S();
    return hash(`${from}|${to}|${nuance}|${notes ? 'n' : ''}${s.classicRead ? 'c' : ''}|${hash(promptFor(s, to, from))}|${instructionTag(body)}|${body}`);
}

export async function rememberBodies(from, to, nuance, sources, bodies, notes = notesOn()) {
    const s = S();
    if (!s.cacheOn) return;
    for (let k = 0; k < sources.length; k++) {
        if (bodies[k] && bodies[k] !== sources[k]) await cacheSet(cacheKey(from, to, nuance, sources[k], notes), bodies[k], Number(s.cacheMax) || 3000);
    }
}

/** Size of one request: characters and lines per batch. 0 characters = no splitting. */
export function batchLimits() {
    const n = Number(S().batchChars);
    if (n === 0) return { chars: Infinity, count: Infinity };
    const chars = Number.isFinite(n) && n > 0 ? Math.max(1000, n) : 5000;
    return { chars, count: Math.max(60, Math.round(chars / 80)) };
}

/** Earlier Prism translations in this chat, sent as reference for a consistent voice. */
function contextFor(id) {
    const s = S();
    if (!s.contextOn || !(Number(s.contextCount) > 0) || !Number.isInteger(id)) return [];
    const out = [];
    const chat = ctx().chat;
    for (let i = id - 1; i >= 0 && out.length < Number(s.contextCount); i--) {
        const m = chat[i];
        if (!m || m.is_system || !isOurs(m)) continue;
        // Notes are for the reader only: the reference passages go without them.
        out.unshift({ src: String(m.mes).slice(-1500), dst: textWithoutNotes(m.extra.display_text).slice(-1500) });
    }
    return out;
}

/**
 * The exact messages sent to the model for one batch.
 * @returns {{role:string, content:string}[]}
 */
export function buildMessages({ source, from, to, nuance, speaker, mesId, batchBodies, notes = notesOn() }) {
    const s = S();
    const system = buildSystem({
        settings: s, sourceLang: from, targetLang: to, nuance, book: getBook(), text: source, speaker,
        context: contextFor(mesId), notes,
    });
    const msgs = s.promptMode === 'preset' ? presetMessages(ctx()) : [];
    msgs.push({ role: 'system', content: system });
    msgs.push({ role: 'user', content: buildUser(numbered(batchBodies), speaker) });
    return msgs;
}

/* ---------------- story language ---------------- */

const label = (l) => LANG_LABEL[l] || l;

/**
 * The story language to translate a text from: the setting, or under 자동 감지 the language
 * the text is written in, so the prompt of that language pair is used. 'Auto' when unclear.
 */
export function storyLangOf(text) {
    const s = S();
    if (s.storyLang !== 'Auto') return s.storyLang;
    let d = detectLanguage(text);
    if (d && d.startsWith('Chinese')) {
        // Simplified and traditional are hard to tell apart: use the one that has a prompt.
        const has = (l) => !!String(s.langPrompts?.[pairKey(l, s.viewLang)] || '').trim();
        const simp = has('Chinese (Simplified)'), trad = has('Chinese (Traditional)');
        if (simp !== trad) d = simp ? 'Chinese (Simplified)' : 'Chinese (Traditional)';
        else if (d === 'Chinese') d = 'Chinese (Simplified)';
    }
    return d && !sameLanguage(d, s.viewLang) ? d : 'Auto';
}

const warnedLang = new Set();
/**
 * The story language is fixed but this message reads like another language: say so once per
 * chat and language. Clicking the notice switches the story language and retranslates.
 */
function checkStoryLang(id, text) {
    const s = S();
    if (s.storyLang === 'Auto') return;
    const d = detectLanguage(text, 40);
    if (!d || sameLanguage(d, s.storyLang) || sameLanguage(d, s.viewLang)) return;
    const c = ctx();
    const key = `${c.chatId ?? c.getCurrentChatId?.() ?? ''}|${s.storyLang}|${d}`;
    if (warnedLang.has(key)) return;
    warnedLang.add(key);
    const target = d === 'Chinese' ? 'Chinese (Simplified)' : d;
    toastr.info(`이 메시지는 ${label(target)}로 보이는데, 이야기 언어는 ${label(s.storyLang)}로 되어 있어요. `
        + `이 알림을 누르면 이야기 언어를 ${label(target)}로 바꾸고 이 메시지를 다시 번역해요. `
        + '이야기 언어를 “자동 감지”로 두면 메시지마다 맞는 프롬프트를 골라요.', 'Prism', {
        timeOut: 15000, extendedTimeOut: 5000, closeButton: true,
        onclick: () => {
            S().storyLang = target;
            save();
            hooks.onSettingsChanged?.();
            translateMessage(id, { redo: true });
        },
    });
}

/* ---------------- translation pipeline ---------------- */

/** A reply with no segment tags that reads like a refusal or an apology. */
export function looksLikeRefusal(text) {
    return /\b(I can(?:not|'t)|I'm (?:sorry|unable)|I am (?:sorry|unable)|I won't|cannot (?:assist|help|translate)|as an AI)\b|죄송|도와드릴 수 없|번역할 수 없|申し訳|できません|抱歉|无法/i.test(String(text));
}

/**
 * Translate the slots of a text. Earlier translations of the same text are never sent, so
 * every run is independent.
 * @param {string} source
 * @param {object} o
 * @param {number[]} [o.only] slot indices to translate (default: all)
 * @param {boolean} [o.fresh] ignore the cache (retranslation)
 * @param {boolean} [o.notes] ask for translator's notes (default: the setting)
 * @returns {Promise<{ seg, out: (string|null)[], sent: number, same: number, missing: number }>}
 */
export async function translateSlots(source, { from, to, nuance, speaker, mesId, signal, onStep, only, fresh = false, notes = notesOn() } = {}) {
    const s = S();
    const seg = segmentize(source);
    const bodies = seg.slots.map(x => x.body);
    const out = new Array(bodies.length).fill(null);
    let targets = (only ?? bodies.map((_, k) => k)).filter(k => k >= 0 && k < bodies.length);
    let same = 0;

    if (s.skipSameLang) {
        // A line too short to judge (an image, a name, "응.") follows the whole message.
        const whole = isInLanguage(source, to);
        targets = targets.filter(k => {
            const v = isInLanguage(bodies[k], to);
            if (v === true || (v === null && whole === true)) { same++; return false; }
            return true;
        });
    }
    if (s.cacheOn && !fresh) {
        const left = [];
        for (const k of targets) {
            const hit = await cacheGet(cacheKey(from, to, nuance, bodies[k], notes));
            if (hit) out[k] = hit; else left.push(k);
        }
        targets = left;
    }

    const lim = batchLimits();
    const groups = batches(targets.map(k => bodies[k]), lim.chars, lim.count).map(g => g.map(j => targets[j]));
    let done = 0;
    let refusal = '';
    onStep?.(0, groups.length);
    await Promise.all(groups.map(idx => withSlot(async () => {
        if (signal?.aborted) throw cancelledError();
        const ask = async (list) => {
            const sub = list.map(k => bodies[k]);
            const raw = tidy(await callModel(s, buildMessages({ source, from, to, nuance, speaker, mesId, batchBodies: sub, notes }), { signal, withPreset: s.promptMode === 'preset' }));
            // Note lines ("[^1] ...") come after the segments; take them out before reading the tags.
            const { text: reply, notes: noteMap } = extractNotes(raw);
            const map = parseNumbered(reply, sub.length);
            if (!map.size && sub.length === 1 && reply && !reply.includes('\n') && !looksLikeRefusal(reply)) map.set(1, reply);
            if (!map.size) refusal = reply;
            list.forEach((k, j) => {
                const v = map.get(j + 1);
                // Lines that lost a {{macro}} or an HTML tag are retried once, then left as the source.
                // ('main' goes through generateRaw, which turns {{user}} etc. into names before sending.)
                const ok = v && !suspicious(bodies[k], stripMarks(v)) ? acceptLine(bodies[k], v, { macros: s.apiMode !== 'main' }) : null;
                if (ok) out[k] = notes ? attachNotes(ok, noteMap) : stripMarks(ok);
            });
        };
        await ask(idx);
        const missing = idx.filter(k => !out[k]);
        if (missing.length) await ask(missing);
        onStep?.(++done, groups.length);
    })));

    const sent = groups.flat();
    if (sent.length && sent.every(k => !out[k]) && refusal) {
        throw new Error(`모델이 번역 대신 다른 답을 보냈어요: “${refusal.replace(/\s+/g, ' ').slice(0, 80)}…” `
            + '거절이라면 설정 → 프롬프트에서 “내 프리셋도 함께”를 켜거나 다른 모델을 써 보세요.');
    }
    await rememberBodies(from, to, nuance, sent.map(k => bodies[k]), sent.map(k => out[k]), notes);
    return { seg, out, sent: sent.length, same, missing: sent.filter(k => !out[k]).length };
}

/**
 * 다듬기 단계: send the source and draft of the given lines and take back only the lines the
 * model reworded. A revised line is kept only when its tags, macros and note markers match and
 * its length stays close to the draft, so the pass cannot add or drop content unnoticed.
 * @param {object} seg segmentize() of the source
 * @param {string[]} bodies shown draft lines (notes included)
 * @param {boolean[]} pick which lines to polish
 * @returns {Promise<{ bodies: string[], changed: number }>}
 */
async function polishSlots(seg, bodies, pick, { from, to, signal }) {
    const s = S();
    const out = bodies.slice();
    const items = seg.slots.map((slot, k) => ({ k, source: slot.body, ...toMarked(bodies[k]) })).filter(x => pick[x.k]);
    if (!items.length) return { bodies: out, changed: 0 };
    const lim = batchLimits();
    const groups = batches(items.map(it => it.source + it.text), Math.min(lim.chars, 8000), Math.min(lim.count, 40));
    const system = buildPolishSystem(to, from, s.readerNotes);
    let changed = 0;
    await Promise.all(groups.map(idx => withSlot(async () => {
        if (signal?.aborted) throw cancelledError();
        const sub = idx.map(i => items[i]);
        const user = buildPolishUser(sub.map((it, j) => ({ id: j + 1, source: it.source, draft: it.text })));
        const reply = tidy(await callModel(s, [{ role: 'system', content: system }, { role: 'user', content: user }], { signal }));
        const map = parseNumbered(reply, 0);
        sub.forEach((it, j) => {
            let v = map.get(j + 1);
            if (!v) return;
            v = v.replace(/^\s*(?:REVISED|DRAFT|FINAL)\s*[:：]\s*/i, '');
            if (/^\s*SOURCE\s*[:：]/i.test(v)) return;
            const marks = (t) => [...String(t).matchAll(/\[\^\s*(\d+)\s*\]/g)].map(x => x[1]).sort().join(',');
            if (marks(v) !== marks(it.text)) return;                       // a note would be lost or invented
            if (suspicious(it.source, stripMarks(v))) return;
            const ok = acceptLine(it.source, v, { macros: s.apiMode !== 'main' });
            if (!ok || stripMarks(ok) === stripMarks(it.text) || !sameSize(it.text, ok)) return;
            out[it.k] = it.notes.size ? attachNotes(ok, it.notes) : ok;
            changed++;
        });
    })));
    return { bodies: out, changed };
}

/**
 * Translate one chat message, or some of its paragraphs.
 * @param {number} id
 * @param {{ redo?: boolean, nuance?: number, quiet?: boolean, only?: number[] }} [opt]
 * @returns {Promise<boolean>}
 */
export async function translateMessage(id, { redo = false, nuance, quiet = false, only } = {}) {
    id = Number(id);
    const c = ctx();
    const s = S();
    const m = c.chat[id];
    if (!m || m.is_system || !String(m.mes || '').trim()) return false;
    // A newer request replaces the running one (to cancel, use cancelMessage).
    cancelMessage(id, 'superseded');

    const source = m.mes;
    const used = Number(nuance) || Number(s.nuance) || 3;
    const ctrl = new AbortController();
    ctrl.source = source;
    jobs.set(id, ctrl);
    const mine = () => jobs.get(id) === ctrl;
    hooks.onBusy?.(id);
    checkStoryLang(id, source);
    try {
        const res = await translateSlots(source, {
            from: storyLangOf(source), to: s.viewLang, nuance: used, speaker: m.name, mesId: id, signal: ctrl.signal,
            onStep: (d, t) => hooks.onProgress?.(id, d, t), only, fresh: redo,
        });
        if (!mine() || c.chat[id] !== m || m.mes !== source) return false; // replaced or changed meanwhile
        if (!res.seg.slots.length || res.out.every(x => !x)) {
            if (!quiet) {
                if (res.same) toastr.info('이미 보는 언어로 쓰여 있어서 번역하지 않았어요.', 'Prism');
                else if (!res.seg.slots.length) toastr.info('번역할 문장이 없어요.', 'Prism');
                else toastr.warning('번역 결과를 받지 못했어요. 다시 시도해 주세요.', 'Prism');
            }
            return false;
        }
        const base = only && isOurs(m) ? currentBodies(m, res.seg) : res.seg.slots.map(x => x.body);
        const merged = base.map((b, k) => res.out[k] ?? b);
        const partial = !!only && (!isOurs(m) || !!prismOf(m)?.p);
        const polish = !!s.polish;
        storeTranslation(m, assemble(res.seg, merged), { n: used, keepPrev: redo || (!!only && isOurs(m)), partial, kind: polish ? 'draft' : '' });
        if (polish) {
            // Show the draft at once, then polish it; the draft stays as an older version to compare.
            hooks.onDraft?.(id);
            await saveChatSoon();
            const fixed = await polishSlots(res.seg, merged, res.out.map((x, k) => !!x && x !== res.seg.slots[k].body), {
                from: storyLangOf(source), to: s.viewLang, signal: ctrl.signal,
            }).catch(e => { if (e?.name === 'AbortError') throw e; console.warn('[Prism] polish', e); return null; });
            if (!mine() || c.chat[id] !== m || m.mes !== source) return false;
            if (fixed?.changed) storeTranslation(m, assemble(res.seg, fixed.bodies), { n: used, keepPrev: true, partial, kind: 'polished', minKeep: 1 });
            if (!quiet && fixed) toastr.info(fixed.changed ? `${fixed.changed}개 문단을 다듬었어요. 번역본 모아보기에서 초벌과 비교할 수 있어요.` : '다듬을 곳이 없었어요.', 'Prism', { timeOut: 4000 });
            if (!fixed && !quiet) toastr.warning('다듬기 요청이 실패해서 초벌을 그대로 두었어요.', 'Prism');
        }
        hooks.onDone?.(id);
        await saveChatSoon();
        if (res.missing) toastr.warning(`${res.missing}개 문단은 번역 결과가 없어 원문을 그대로 두었어요.`, 'Prism');
        // Only lines translated in this run: an older mark was already shown.
        const short = (prismOf(m)?.s || []).filter(k => res.out[k]);
        if (short.length) toastr.info(`${short.length}개 문단이 원문보다 많이 짧아요. 왼쪽에 줄이 그어진 문단을 눌러 원문과 비교해 보세요.`, 'Prism', { timeOut: 7000 });
        return true;
    } catch (e) {
        if (e?.name === 'AbortError') {
            if (!quiet && !QUIET_ABORT.has(ctrl.signal.reason)) toastr.info('번역을 취소했어요.', 'Prism');
        } else if (!ctrl.signal.aborted) { console.error('[Prism]', e); toastr.error(String(e.message || e), 'Prism 번역 실패'); }
        return false;
    } finally {
        // Only clean up if this run still owns the slot: a newer run (or a new chat) may own it now.
        if (mine()) { jobs.delete(id); hooks.onIdle?.(id); }
    }
}

/* ---------------- saving ---------------- */

let saving = null;
let saveAgain = false;
/**
 * Save the chat, folding bursts into as few saves as possible: while a save runs, further
 * requests just ask for one more save after it. Used when many messages finish at once.
 */
export function saveChatSoon() {
    if (saving) { saveAgain = true; return saving; }
    saving = (async () => {
        try {
            do { saveAgain = false; await ctx().saveChat(); } while (saveAgain);
        } finally { saving = null; }
    })();
    return saving;
}

/** UI callbacks, filled in by the chat UI module. */
export const hooks = { onBusy: null, onProgress: null, onDraft: null, onDone: null, onIdle: null, onSettingsChanged: null, onChatAuto: null };

/* ---------------- storage helpers ---------------- */

export function forEachExtra(fn) {
    for (const m of ctx().chat) {
        if (m.extra) fn(m.extra);
        for (const sw of m.swipe_info || []) if (sw?.extra) fn(sw.extra);
    }
}

export function storageStats() {
    let tr = 0, alt = 0, count = 0;
    forEachExtra(x => {
        if (x.prism && x.display_text) { tr += x.display_text.length; count++; }
        for (const a of x.prism?.alt || []) alt += a.t.length;
    });
    const kb = (n) => `${(n * 2 / 1024).toFixed(1)}KB`;
    return { count, text: kb(tr), alt: kb(alt) };
}
