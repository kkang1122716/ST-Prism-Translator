// Prism 번역기 — SillyTavern translation extension.
// Storage policy: a message keeps only its translation (extra.display_text) and a tiny
// marker (extra.prism = { h: source hash, n: nuance, alt?: older versions }). There is no
// translation cache database; originals for tap-to-view are re-rendered from message.mes.

import { hash, segmentize, assemble, extractBodies, numbered, parseNumbered, tidy, batches, parseJsonObject, diffWords } from './lib/segment.js';
import { LANGS, LANG_LABEL, NUANCE, DEFAULT_PROMPT, LANG_DEFAULTS, buildSystem, buildUser, buildMergeSystem, buildMergeUser, buildScanSystem } from './lib/prompt.js';
import { callModel, listProfiles, cancelledError } from './lib/api.js';

const MODULE = 'prism_translator';
const ctx = () => SillyTavern.getContext();

const DEFAULTS = Object.freeze({
    enabled: true,
    autoTranslate: true,
    translateUser: false,
    viewLang: 'Korean',
    storyLang: 'English',
    nuance: 3,
    tapOriginal: true,
    inputButton: true,
    readerNotes: '',
    apiMode: 'main',
    profileId: '',
    profileTemperature: '',
    proxy: { provider: 'openai', url: '', key: '', model: '', temperature: 0.4 },
    maxTokens: 4000,
    concurrency: 2,
    langPrompts: {},
    useBook: true,
    scanMessages: 20,
    keepVersions: 3,
    clearAltOnMerge: true,
    books: {},
});

function S() {
    const all = ctx().extensionSettings;
    if (!all[MODULE]) all[MODULE] = structuredClone(DEFAULTS);
    const s = all[MODULE];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (!Object.hasOwn(s, k)) s[k] = structuredClone(v);
    }
    for (const [k, v] of Object.entries(DEFAULTS.proxy)) {
        if (!Object.hasOwn(s.proxy, k)) s.proxy[k] = v;
    }
    return s;
}
const save = () => ctx().saveSettingsDebounced();

const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const langLabel = (l) => (l === 'Auto' ? '자동 감지' : LANG_LABEL[l] || l);

/* ------------------------------------------------------------------ */
/* Concurrency                                                         */
/* ------------------------------------------------------------------ */

let active = 0;
const waiting = [];
async function withSlot(fn) {
    // The main API route (generateRaw) shares global state in ST, so it runs one at a time.
    const max = S().apiMode === 'main' ? 1 : Math.max(1, Math.min(6, Number(S().concurrency) || 2));
    while (active >= max) await new Promise(r => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

/* ------------------------------------------------------------------ */
/* Glossary & voice book (per character, or per group)                 */
/* ------------------------------------------------------------------ */

function bookOwner() {
    const c = ctx();
    if (c.groupId) {
        const g = c.groups?.find(x => x.id === c.groupId);
        return { key: `g:${c.groupId}`, name: g?.name || '그룹' };
    }
    const ch = c.characters?.[c.characterId];
    return ch ? { key: `c:${ch.avatar}`, name: ch.name } : null;
}

function getBook(create = false) {
    const owner = bookOwner();
    if (!owner) return null;
    const s = S();
    if (!s.books[owner.key] && create) s.books[owner.key] = { name: owner.name, voices: [], glossary: [] };
    const b = s.books[owner.key];
    if (b) { b.voices ??= []; b.glossary ??= []; b.name = owner.name; }
    return b || null;
}

/* ------------------------------------------------------------------ */
/* Core translation                                                    */
/* ------------------------------------------------------------------ */

/**
 * Translate a text slot by slot. Each call is independent: previous translations of the
 * same text are never sent to the model, so a retranslation starts from a clean slate.
 */
async function translateText(source, { from, to, nuance, speaker, signal, onStep } = {}) {
    const s = S();
    const seg = segmentize(source);
    if (!seg.slots.length) return null;
    const bodies = seg.slots.map(x => x.body);
    const system = buildSystem({ settings: s, sourceLang: from, targetLang: to, nuance, book: getBook(), text: source, speaker });
    const groups = batches(bodies);
    const out = new Array(bodies.length).fill(null);
    let done = 0;
    onStep?.(0, groups.length);

    await Promise.all(groups.map(idx => withSlot(async () => {
        if (signal?.aborted) throw cancelledError();
        const sub = idx.map(k => bodies[k]);
        const reply = tidy(await callModel(s, system, buildUser(numbered(sub), speaker), { signal }));
        const map = parseNumbered(reply);
        // A single segment answered without its tag is still usable.
        if (!map.size && sub.length === 1 && reply && !reply.includes('\n')) map.set(1, reply);
        const missing = sub.map((_, j) => j + 1).filter(id => !map.get(id));
        if (missing.length && missing.length < sub.length) {
            const retry = parseNumbered(tidy(await callModel(s, system, buildUser(numbered(missing.map(id => sub[id - 1])), speaker), { signal })));
            missing.forEach((id, j) => { const v = retry.get(j + 1); if (v) map.set(id, v); });
        }
        idx.forEach((k, j) => { out[k] = map.get(j + 1) || null; });
        onStep?.(++done, groups.length);
    })));

    return { text: assemble(seg, out), missing: out.filter(x => !x).length, total: bodies.length };
}

/* ------------------------------------------------------------------ */
/* Message state                                                       */
/* ------------------------------------------------------------------ */

const jobs = new Map(); // mesId -> AbortController

/** Our marker, only if it still belongs to the current text of the message. */
function prismOf(m) {
    const p = m?.extra?.prism;
    return p && p.h === hash(m.mes) ? p : null;
}
const isTranslated = (m) => !!(m?.extra?.display_text && prismOf(m));

function versionsOf(m) {
    const p = prismOf(m);
    if (!p || !m.extra.display_text) return [];
    return [{ t: m.extra.display_text, n: p.n, label: '현재' },
        ...(p.alt || []).map((a, i) => ({ t: a.t, n: a.n, label: `이전 ${i + 1}` }))];
}

function mesEl(id) { return $(`#chat .mes[mesid="${id}"]`); }

function decorate(id) {
    const m = ctx().chat[id];
    const el = mesEl(id);
    if (!m || !el.length) return;
    el.toggleClass('prism-tr', isTranslated(m));
    el.toggleClass('prism-alt', (prismOf(m)?.alt?.length || 0) > 0);
    el.toggleClass('prism-busy', jobs.has(Number(id)));
    if (!el.find('.prism_btn_tr').length) addButtons(el);
}
function decorateAll() { $('#chat .mes').each((_, e) => decorate(Number(e.getAttribute('mesid')))); }

function rerender(id) {
    const c = ctx();
    const m = c.chat[id];
    if (!m) return;
    c.updateMessageBlock(id, m);
    mesEl(id).removeClass('prism-orig-view');
    decorate(id);
}

function setProgress(id, done, total) {
    const el = mesEl(id);
    let bar = el.find('.prism-progress');
    if (!bar.length) {
        bar = $('<div class="prism-progress"><span></span></div>');
        el.find('.mes_block .mes_text').before(bar);
    }
    bar.find('span').css('width', `${Math.max(8, total ? (done / total) * 100 : 0)}%`);
}
function clearProgress(id) { mesEl(id).find('.prism-progress').remove(); }

/**
 * Translate (or retranslate) one chat message.
 * @param {number} id
 * @param {{ redo?: boolean, nuance?: number, quiet?: boolean }} [opt]
 */
async function translateMessage(id, { redo = false, nuance, quiet = false } = {}) {
    id = Number(id);
    const c = ctx();
    const s = S();
    const m = c.chat[id];
    if (!m || m.is_system || !String(m.mes || '').trim()) return false;
    if (jobs.has(id)) { jobs.get(id).abort(); return false; }

    const source = m.mes;
    const used = Number(nuance) || Number(s.nuance) || 3;
    const prev = isTranslated(m) ? { t: m.extra.display_text, n: prismOf(m).n } : null;
    const ctrl = new AbortController();
    jobs.set(id, ctrl);
    decorate(id);
    try {
        const res = await translateText(source, {
            from: s.storyLang, to: s.viewLang, nuance: used, speaker: m.name, signal: ctrl.signal,
            onStep: (d, t) => setProgress(id, d, t),
        });
        if (!res) { if (!quiet) toastr.info('번역할 문장이 없어요.'); return false; }
        if (c.chat[id] !== m || m.mes !== source) return false; // the message changed meanwhile

        const keep = Math.max(0, (Number(s.keepVersions) || 1) - 1);
        let alt = redo ? (prismOf(m)?.alt || []) : [];
        if (redo && prev && prev.t !== res.text) alt = [prev, ...alt];
        alt = alt.filter((a, i, arr) => a.t !== res.text && arr.findIndex(b => b.t === a.t) === i).slice(0, keep);

        m.extra ??= {};
        m.extra.display_text = res.text;
        m.extra.prism = alt.length ? { h: hash(source), n: used, alt } : { h: hash(source), n: used };
        rerender(id);
        await c.saveChat();
        if (res.missing) toastr.warning(`${res.missing}개 문단은 번역 결과가 없어 원문을 그대로 두었어요.`, 'Prism');
        return true;
    } catch (e) {
        if (e?.name === 'AbortError') { if (!quiet) toastr.info('번역을 취소했어요.', 'Prism'); }
        else { console.error('[Prism]', e); toastr.error(String(e.message || e), 'Prism 번역 실패'); }
        return false;
    } finally {
        jobs.delete(id);
        clearProgress(id);
        decorate(id);
    }
}

/** Show the original or the translation of a message on screen only (nothing is saved). */
function toggleOriginal(id) {
    const c = ctx();
    const m = c.chat[id];
    const el = mesEl(id);
    if (el.hasClass('prism-orig-view')) { rerender(id); return; }
    el.find('.mes_text').html(c.messageFormatting(m.mes, m.name, m.is_system, m.is_user, id));
    el.addClass('prism-orig-view');
}

function dropTranslation(m) {
    if (!m?.extra) return;
    delete m.extra.display_text;
    delete m.extra.prism;
}

/* ------------------------------------------------------------------ */
/* Tap a paragraph to see its original                                 */
/* ------------------------------------------------------------------ */

const BLOCK = /^(P|LI|H[1-6]|BLOCKQUOTE|PRE|TD|TH|DT|DD)$/;
const childIndex = (el) => [...el.parentElement.children].filter(x => !x.classList.contains('prism-orig')).indexOf(el);

function onTextTap(ev) {
    const s = S();
    if (!s.enabled || !s.tapOriginal) return;
    const t = ev.target;
    const open = t.closest('.prism-orig');
    if (open) { open.remove(); return; }
    if (t.closest('a, button, img, video, audio, input, textarea, summary, details, code, .prism-progress')) return;
    if (String(window.getSelection?.() || '').length) return;
    const mesNode = t.closest('.mes');
    const root = t.closest('.mes_text');
    if (!mesNode || !root || mesNode.classList.contains('prism-orig-view')) return;
    const id = Number(mesNode.getAttribute('mesid'));
    const c = ctx();
    const m = c.chat[id];
    if (!isTranslated(m)) return;

    let block = t;
    while (block && block !== root && !BLOCK.test(block.tagName)) block = block.parentElement;
    if (!block || block === root) return;
    const existing = [...block.children].find(x => x.classList.contains('prism-orig'));
    if (existing) { existing.remove(); return; }

    const path = [];
    for (let n = block; n !== root; n = n.parentElement) path.unshift(childIndex(n));
    const ghost = document.createElement('div');
    ghost.innerHTML = c.messageFormatting(m.mes, m.name, m.is_system, m.is_user, id);
    let node = ghost;
    for (const i of path) {
        node = node?.children?.[i];
        if (!node) break;
    }
    const box = document.createElement('div');
    box.className = 'prism-orig';
    if (node && node.tagName === block.tagName) {
        box.innerHTML = node.innerHTML;
    } else {
        box.innerHTML = '<i>이 문단의 원문 위치를 찾지 못했어요. 메시지의 🌐 버튼으로 전체 원문을 볼 수 있어요.</i>';
    }
    block.appendChild(box);
}

/* ------------------------------------------------------------------ */
/* Compare & merge versions                                            */
/* ------------------------------------------------------------------ */

const LETTER = (i) => String.fromCharCode(65 + i);
/** Escape `text`, highlighting words that differ from `base`. */
const marked = (base, text) => diffWords(base, text).map(w => (w.changed ? `<mark class="prism-diff">${esc(w.t)}</mark>` : esc(w.t))).join('');
const nuanceName = (n) => (n ? NUANCE[n]?.label : '병합');

async function openCompare(id) {
    id = Number(id);
    const c = ctx();
    const m = c.chat[id];
    if (!isTranslated(m)) { toastr.info('먼저 번역해 주세요.', 'Prism'); return; }

    const seg = segmentize(m.mes);
    const st = { chosen: null, ai: null, showSame: false, editing: new Set(), busy: false, newNuance: S().nuance };
    let versions = [];

    const load = () => {
        versions = versionsOf(c.chat[id]).map(v => ({ ...v, b: extractBodies(seg, v.t) })).filter(v => v.b);
        if (!st.chosen) st.chosen = versions[0]?.b.slice() || seg.slots.map(x => x.body);
    };
    load();

    const root = document.createElement('div');
    root.className = 'prism-cmp';

    const candidatesFor = (k) => {
        const list = [];
        const add = (text, tag) => {
            if (!text) return;
            const hit = list.find(x => x.text === text);
            if (hit) hit.tags.push(tag); else list.push({ text, tags: [tag] });
        };
        versions.forEach((v, i) => add(v.b[k], LETTER(i)));
        if (st.ai?.[k]) add(st.ai[k], 'AI');
        return list;
    };

    const render = () => {
        const diffCount = seg.slots.filter((_, k) => candidatesFor(k).length > 1).length;
        const legend = versions.map((v, i) =>
            `<button class="prism-chip" data-all="${i}" title="모든 문단을 이 버전으로"><b>${LETTER(i)}</b> ${esc(v.label)} · ${esc(nuanceName(v.n))}</button>`).join('')
            + (st.ai ? '<button class="prism-chip" data-all="ai"><b>AI</b> 추천</button>' : '');
        const nuanceOpts = [1, 2, 3, 4, 5].map(n => `<option value="${n}" ${n === Number(st.newNuance) ? 'selected' : ''}>${NUANCE[n].label}</option>`).join('');

        const rows = seg.slots.map((slot, k) => {
            const cands = candidatesFor(k);
            if (!st.showSame && cands.length < 2 && !st.editing.has(k)) return '';
            const chosen = st.chosen[k];
            const custom = !cands.some(x => x.text === chosen);
            const body = st.editing.has(k)
                ? `<textarea class="text_pole prism-edit" data-k="${k}" rows="3">${esc(chosen)}</textarea>`
                : cands.map((x, ci) => `<button class="prism-opt ${x.text === chosen ? 'on' : ''}" data-k="${k}" data-text="${esc(x.text)}">
                        <span class="prism-tag">${x.tags.join('·')}</span><span class="prism-txt">${ci === 0 ? esc(x.text) : marked(cands[0].text, x.text)}</span></button>`).join('')
                  + (custom ? `<div class="prism-opt on prism-custom"><span class="prism-tag">수정</span><span class="prism-txt">${esc(chosen)}</span></div>` : '');
            return `<div class="prism-row">
                <div class="prism-src"><span class="prism-num">${k + 1}</span>${esc(slot.body)}</div>
                <div class="prism-opts">${body}</div>
                <div class="prism-row-tools"><button class="prism-mini" data-edit="${k}">${st.editing.has(k) ? '완료' : '✏️ 직접 고치기'}</button></div>
            </div>`;
        }).join('');

        root.innerHTML = `
            <h3 class="prism-cmp-title">번역 비교 · 고르기</h3>
            <div class="prism-cmp-help">문단마다 마음에 드는 번역을 눌러 고른 뒤 <b>적용</b>을 누르세요. <mark class="prism-diff">강조</mark>는 첫 번째 후보와 달라진 부분이에요. 위의 버전 이름을 누르면 전체를 그 버전으로 바꿔요.</div>
            <div class="prism-chips">${legend}</div>
            <div class="prism-cmp-tools">
                <button class="menu_button prism-ai" ${versions.length < 2 || st.busy ? 'disabled' : ''}>✨ AI가 좋은 부분 고르기</button>
                <span class="prism-newver">
                    <select class="text_pole prism-nuance">${nuanceOpts}</select>
                    <button class="menu_button prism-add" ${st.busy ? 'disabled' : ''}>＋ 새 버전 번역</button>
                </span>
            </div>
            <label class="checkbox_label prism-same"><input type="checkbox" ${st.showSame ? 'checked' : ''}> 같은 문단도 보기 <small>(다른 문단 ${diffCount}개 / 전체 ${seg.slots.length}개)</small></label>
            ${st.busy ? '<div class="prism-cmp-busy"><i class="fa-solid fa-spinner fa-spin"></i> 작업 중…</div>' : ''}
            <div class="prism-rows">${rows || '<div class="prism-empty">모든 버전이 같아요. 아래에서 새 버전을 번역해 비교해 보세요.</div>'}</div>`;
    };

    root.addEventListener('click', async (ev) => {
        const t = ev.target.closest('button, input');
        if (!t) return;
        if (t.matches('.prism-opt')) {
            st.chosen[Number(t.dataset.k)] = t.dataset.text;
        } else if (t.matches('.prism-chip')) {
            const v = t.dataset.all;
            seg.slots.forEach((_, k) => {
                const pick = v === 'ai' ? st.ai?.[k] : versions[Number(v)]?.b[k];
                if (pick) st.chosen[k] = pick;
            });
        } else if (t.matches('[data-edit]')) {
            const k = Number(t.dataset.edit);
            if (st.editing.has(k)) st.editing.delete(k); else st.editing.add(k);
        } else if (t.matches('.prism-same input')) {
            st.showSame = t.checked;
        } else if (t.matches('.prism-ai')) {
            st.busy = true; render();
            try { st.ai = await aiPick(seg, versions); seg.slots.forEach((_, k) => { if (st.ai[k]) st.chosen[k] = st.ai[k]; }); toastr.success('AI 추천을 골라 두었어요. 확인 후 적용하세요.', 'Prism'); }
            catch (e) { toastr.error(String(e.message || e), 'AI 고르기 실패'); }
            st.busy = false;
        } else if (t.matches('.prism-add')) {
            if ((Number(S().keepVersions) || 1) < 2) { toastr.warning('설정의 “보관할 버전 수”를 2 이상으로 올려 주세요.', 'Prism'); return; }
            st.busy = true; render();
            await translateMessage(id, { redo: true, nuance: Number(st.newNuance) });
            st.busy = false;
            load();
        } else {
            return;
        }
        render();
    });
    root.addEventListener('input', (ev) => {
        const t = ev.target;
        if (t.matches('.prism-edit')) st.chosen[Number(t.dataset.k)] = t.value.replace(/\s*\n+\s*/g, ' ');
        if (t.matches('.prism-nuance')) st.newNuance = Number(t.value);
    });
    root.addEventListener('change', (ev) => { if (ev.target.matches('.prism-nuance')) st.newNuance = Number(ev.target.value); });

    render();
    const popup = new c.Popup(root, c.POPUP_TYPE.TEXT, '', {
        okButton: '적용', cancelButton: '닫기', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true,
    });
    const result = await popup.show();
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) return;

    const msg = c.chat[id];
    if (!isTranslated(msg)) return;
    const final = assemble(seg, st.chosen);
    const p = prismOf(msg);
    if (final === msg.extra.display_text && !(S().clearAltOnMerge && p.alt?.length)) return;
    const keep = Math.max(0, (Number(S().keepVersions) || 1) - 1);
    let alt = [];
    if (!S().clearAltOnMerge) {
        alt = [{ t: msg.extra.display_text, n: p.n }, ...(p.alt || [])]
            .filter((a, i, arr) => a.t !== final && arr.findIndex(b => b.t === a.t) === i).slice(0, keep);
    }
    msg.extra.display_text = final;
    msg.extra.prism = alt.length ? { h: p.h, n: 0, alt } : { h: p.h, n: 0 };
    rerender(id);
    await c.saveChat();
    toastr.success('고른 번역을 적용했어요.', 'Prism');
}

/** Ask the model to pick or blend the best rendering of every differing slot. */
async function aiPick(seg, versions) {
    const s = S();
    const items = [];
    seg.slots.forEach((slot, k) => {
        const cands = [...new Set(versions.map(v => v.b[k]).filter(Boolean))];
        if (cands.length > 1) items.push({ k, source: slot.body, candidates: cands });
    });
    if (!items.length) throw new Error('버전끼리 다른 문단이 없어요.');
    const system = buildMergeSystem(s.viewLang);
    const result = {};
    const groups = batches(items.map(it => it.source + it.candidates.join('')), 6000, 30);
    await Promise.all(groups.map(idx => withSlot(async () => {
        const sub = idx.map(i => items[i]);
        const user = buildMergeUser(sub.map((it, j) => ({ id: j + 1, source: it.source, candidates: it.candidates })));
        const map = parseNumbered(tidy(await callModel(s, system, user)));
        sub.forEach((it, j) => {
            const v = map.get(j + 1);
            if (v) result[it.k] = v.replace(/^\(([A-Z])\)\s*/, '');
        });
    })));
    return result;
}

/* ------------------------------------------------------------------ */
/* Input box translation                                               */
/* ------------------------------------------------------------------ */

let inputMemo = null; // { before, after } to undo with a second tap
async function translateInput() {
    const s = S();
    const box = document.getElementById('send_textarea');
    const btn = $('#prism_input_btn');
    if (!box || btn.hasClass('prism-spin')) return;
    const text = box.value;
    if (inputMemo && text === inputMemo.after) {
        box.value = inputMemo.before; inputMemo = null;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        toastr.info('번역 전 문장으로 되돌렸어요.', 'Prism');
        return;
    }
    if (!text.trim()) return;
    const to = s.storyLang === 'Auto' ? 'English' : s.storyLang;
    btn.addClass('prism-spin fa-spin');
    try {
        const res = await translateText(text, { from: s.viewLang, to, nuance: 3, speaker: ctx().name1 });
        if (!res) return;
        box.value = res.text;
        inputMemo = { before: text, after: res.text };
        box.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (e) {
        toastr.error(String(e.message || e), 'Prism 입력 번역 실패');
    } finally {
        btn.removeClass('prism-spin fa-spin');
    }
}

/* ------------------------------------------------------------------ */
/* Voice & glossary collection                                         */
/* ------------------------------------------------------------------ */

function scanMaterial() {
    const c = ctx();
    const s = S();
    let chars = [];
    if (c.groupId) {
        const g = c.groups?.find(x => x.id === c.groupId);
        chars = (g?.members || []).map(a => c.characters.find(ch => ch.avatar === a)).filter(Boolean);
    } else if (c.characters?.[c.characterId]) {
        chars = [c.characters[c.characterId]];
    }
    const sub = (t) => { try { return c.substituteParams(String(t || '')); } catch { return String(t || ''); } };
    const cards = chars.map(ch => {
        const body = [ch.description, ch.personality, ch.scenario, ch.first_mes, ch.mes_example].map(sub).filter(x => x.trim()).join('\n\n');
        return `### Character card: ${ch.name}\n${body.slice(0, 8000)}`;
    });
    const n = Math.max(0, Number(s.scanMessages) || 0);
    const recent = n ? c.chat.filter(m => !m.is_system && m.mes).slice(-n).map(m => `${m.name}: ${m.mes}`).join('\n\n') : '';
    const text = [...cards, recent && `### Recent story\n${recent.slice(-12000)}`].filter(Boolean).join('\n\n');
    return text.slice(0, 30000);
}

function mergeBook(book, data, overwrite) {
    let added = 0, updated = 0;
    const norm = (x) => String(x ?? '').trim();
    for (const v of data.voices || []) {
        const name = norm(v.name);
        if (!name) continue;
        const hit = book.voices.find(x => x.name.trim().toLowerCase() === name.toLowerCase());
        const item = { name, style: norm(v.style), words: norm(v.words) };
        if (!hit) { book.voices.push(item); added++; }
        else if (overwrite) { Object.assign(hit, { style: item.style || hit.style, words: item.words || hit.words }); updated++; }
    }
    for (const g of data.glossary || []) {
        const src = norm(g.src), dst = norm(g.dst);
        if (!src || !dst) continue;
        const hit = book.glossary.find(x => x.src.trim() === src);
        if (!hit) { book.glossary.push({ src, dst }); added++; }
        else if (overwrite && hit.dst !== dst) { hit.dst = dst; updated++; }
    }
    return { added, updated };
}

async function scanBook() {
    const s = S();
    const owner = bookOwner();
    if (!owner) { toastr.info('캐릭터와 대화 중일 때 쓸 수 있어요.', 'Prism'); return; }
    const material = scanMaterial();
    if (!material.trim()) { toastr.info('수집할 내용이 없어요.', 'Prism'); return; }
    const btn = $('#prism_scan');
    btn.prop('disabled', true).find('i').addClass('fa-spin');
    try {
        const reply = await callModel(s, buildScanSystem(s.viewLang), material, { maxTokens: Math.max(3000, Number(s.maxTokens) || 0) });
        const data = parseJsonObject(reply);
        const book = getBook(true);
        const { added } = mergeBook(book, data, false);
        save();
        renderBook();
        toastr.success(`새 항목 ${added}개를 모았어요. 필요하면 직접 다듬어 주세요.`, 'Prism');
    } catch (e) {
        toastr.error(String(e.message || e), '말투·용어 수집 실패');
    } finally {
        btn.prop('disabled', false).find('i').removeClass('fa-spin');
    }
}

function exportBook() {
    const book = getBook();
    if (!book || (!book.voices.length && !book.glossary.length)) { toastr.info('내보낼 항목이 없어요.', 'Prism'); return; }
    const data = {
        format: 'prism-book', version: 1, name: book.name, exportedAt: new Date().toISOString(),
        voices: book.voices.filter(v => v.name?.trim()).map(v => ({ name: v.name.trim(), style: v.style || '', words: v.words || '' })),
        glossary: book.glossary.filter(g => g.src?.trim() && g.dst?.trim()).map(g => ({ src: g.src.trim(), dst: g.dst.trim() })),
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `prism-book-${(book.name || 'book').replace(/[\\/:*?"<>|]+/g, '_')}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function parseBookFile(text) {
    const d = JSON.parse(String(text).replace(/^﻿/, ''));
    const str = (x, max = 4000) => typeof x === 'string' ? x.slice(0, max) : '';
    let voices, glossary;
    if (d?.format === 'prism-book') {
        voices = d.voices; glossary = d.glossary;
    } else if (d?.format === 'interpres-book') {
        voices = (d.voiceCards || []).map(v => ({ name: v.name, style: v.style })); glossary = d.glossary;
    } else {
        throw new Error('Prism(또는 Interpres) 용어·말투 파일이 아니에요.');
    }
    if (!Array.isArray(voices ?? []) || !Array.isArray(glossary ?? [])) throw new Error('파일 형식이 잘못되었어요.');
    return {
        voices: (voices || []).slice(0, 2000).map(v => ({ name: str(v?.name, 200), style: str(v?.style), words: str(v?.words, 1000) })),
        glossary: (glossary || []).slice(0, 20000).map(g => ({ src: str(g?.src, 500), dst: str(g?.dst, 500) })),
    };
}

async function importBook(file) {
    if (!file) return;
    if (!bookOwner()) { toastr.info('캐릭터와 대화 중일 때 가져올 수 있어요.', 'Prism'); return; }
    if (file.size > 5 * 1024 * 1024) { toastr.error('5MB 이하 파일만 가져올 수 있어요.', 'Prism'); return; }
    try {
        const data = parseBookFile(await file.text());
        const c = ctx();
        const overwrite = await c.Popup.show.confirm('같은 항목이 이미 있으면?',
            '파일의 내용으로 <b>갱신</b>할까요?<br><small>“아니오”를 누르면 기존 항목은 그대로 두고 새 항목만 추가해요.</small>',
            { okButton: '갱신', cancelButton: '새 항목만', allowEscapeClose: true });
        if (overwrite === null || overwrite === undefined) return; // closed without choosing
        const book = getBook(true);
        const { added, updated } = mergeBook(book, data, overwrite === c.POPUP_RESULT.AFFIRMATIVE);
        save();
        renderBook();
        toastr.success(`추가 ${added}개 · 갱신 ${updated}개`, '가져오기 완료');
    } catch (e) {
        toastr.error(String(e.message || e), '가져오기 실패');
    }
}

/* ------------------------------------------------------------------ */
/* Storage tools                                                       */
/* ------------------------------------------------------------------ */

function forEachExtra(fn) {
    for (const m of ctx().chat) {
        if (m.extra) fn(m.extra);
        for (const sw of m.swipe_info || []) if (sw?.extra) fn(sw.extra);
    }
}

function storageStats() {
    let tr = 0, alt = 0, count = 0;
    forEachExtra(x => {
        if (x.prism && x.display_text) { tr += x.display_text.length; count++; }
        for (const a of x.prism?.alt || []) alt += a.t.length;
    });
    const kb = (n) => `${(n * 2 / 1024).toFixed(1)}KB`; // rough UTF-16 estimate
    return `이 채팅: 번역 ${count}개 · 약 ${kb(tr)} / 이전 버전 약 ${kb(alt)}`;
}

async function cleanAlts() {
    forEachExtra(x => { if (x.prism?.alt) delete x.prism.alt; });
    await ctx().saveChat();
    decorateAll();
    $('#prism_stats').text(storageStats());
    toastr.success('이전 버전 기록을 정리했어요.', 'Prism');
}

async function removeAll() {
    const ok = await ctx().Popup.show.confirm('이 채팅의 번역을 모두 지울까요?', '원문은 그대로 남아요. 되돌릴 수 없어요.');
    if (!ok) return;
    forEachExtra(x => { if (x.prism) { delete x.display_text; delete x.prism; } });
    await ctx().saveChat();
    ctx().chat.forEach((_, i) => { if (mesEl(i).length) rerender(i); });
    $('#prism_stats').text(storageStats());
    toastr.success('번역을 모두 지웠어요.', 'Prism');
}

async function translateChat() {
    const c = ctx();
    const s = S();
    const ids = c.chat.map((m, i) => i).filter(i => {
        const m = c.chat[i];
        return !m.is_system && (s.translateUser || !m.is_user) && !isTranslated(m) && mesEl(i).length;
    });
    if (!ids.length) { toastr.info('번역할 메시지가 없어요.', 'Prism'); return; }
    toastr.info(`${ids.length}개 메시지를 번역할게요.`, 'Prism');
    await Promise.all(ids.map(i => translateMessage(i, { quiet: true })));
}

/* ------------------------------------------------------------------ */
/* Message buttons                                                     */
/* ------------------------------------------------------------------ */

const BUTTONS = `
    <div title="번역 / 원문 보기 (Prism)" class="mes_button prism_btn_tr fa-solid fa-language interactable" tabindex="0"></div>
    <div title="재번역 — 새 버전 만들기 (Prism)" class="mes_button prism_btn_redo fa-solid fa-rotate interactable" tabindex="0"></div>
    <div title="번역 비교·고르기·고치기 (Prism)" class="mes_button prism_btn_cmp fa-solid fa-code-compare interactable" tabindex="0"></div>`;

function addButtons(el) {
    const extra = el.find('.extraMesButtons');
    if (extra.length && !extra.find('.prism_btn_tr').length) extra.prepend(BUTTONS);
}

function bindChat() {
    $('#message_template .extraMesButtons').prepend(BUTTONS);
    $('#chat')
        .on('click', '.prism_btn_tr', function () {
            if (!S().enabled) return;
            const id = Number($(this).closest('.mes').attr('mesid'));
            const m = ctx().chat[id];
            if (jobs.has(id)) jobs.get(id).abort();
            else if (isTranslated(m)) toggleOriginal(id);
            else translateMessage(id);
        })
        .on('click', '.prism_btn_redo', function () {
            if (!S().enabled) return;
            translateMessage(Number($(this).closest('.mes').attr('mesid')), { redo: true });
        })
        .on('click', '.prism_btn_cmp', function () {
            if (!S().enabled) return;
            openCompare(Number($(this).closest('.mes').attr('mesid')));
        })
        .on('click', '.mes_text', onTextTap);
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function shouldAuto(m) {
    const s = S();
    return s.enabled && s.autoTranslate && m && !m.is_system && (s.translateUser || !m.is_user);
}

function onRendered(id) {
    id = Number(id);
    const m = ctx().chat[id];
    decorate(id);
    if (!m || isTranslated(m)) return;
    if (m.extra?.prism) delete m.extra.prism; // stale marker carried over from an older text
    if (shouldAuto(m)) translateMessage(id, { quiet: true });
}

function onUpdated(id) {
    id = Number(id);
    const m = ctx().chat[id];
    if (!m?.extra?.prism) { decorate(id); return; }
    if (isTranslated(m)) { rerender(id); return; } // e.g. an edit that changed nothing
    dropTranslation(m); // the source changed: the old translation no longer matches
    rerender(id);
    if (shouldAuto(m)) translateMessage(id, { quiet: true });
}

function registerEvents() {
    const { eventSource, event_types: E } = ctx();
    eventSource.on(E.CHARACTER_MESSAGE_RENDERED, onRendered);
    eventSource.on(E.USER_MESSAGE_RENDERED, onRendered);
    eventSource.on(E.MESSAGE_UPDATED, onUpdated);
    eventSource.on(E.MESSAGE_SWIPED, (id) => setTimeout(() => decorate(Number(id)), 0));
    eventSource.on(E.MORE_MESSAGES_LOADED, () => decorateAll());
    eventSource.on(E.CHAT_CHANGED, () => {
        for (const j of jobs.values()) j.abort();
        setTimeout(decorateAll, 0);
        renderBook();
        $('#prism_stats').text(storageStats());
    });
}

function registerCommands() {
    const c = ctx();
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = c;
    if (!SlashCommandParser || !SlashCommand) return;
    const idArg = [SlashCommandArgument.fromProps({ description: '메시지 번호 (생략하면 마지막 메시지)', typeList: [ARGUMENT_TYPE.NUMBER], isRequired: false })];
    const pickId = (v) => { const n = Number(v); return Number.isInteger(n) && String(v).trim() !== '' ? n : ctx().chat.length - 1; };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'prism', callback: async (_a, v) => { await translateMessage(pickId(v)); return ''; },
        unnamedArgumentList: idArg, helpString: 'Prism: 메시지를 번역해요. 예) /prism 12',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'prism-redo', callback: async (_a, v) => { await translateMessage(pickId(v), { redo: true }); return ''; },
        unnamedArgumentList: idArg, helpString: 'Prism: 새 버전으로 재번역해요 (이전 번역은 비교용으로 보관).',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'prism-compare', callback: async (_a, v) => { await openCompare(pickId(v)); return ''; },
        unnamedArgumentList: idArg, helpString: 'Prism: 번역 버전을 비교하고 좋은 부분을 골라요.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'prism-chat', callback: async () => { await translateChat(); return ''; },
        helpString: 'Prism: 화면에 있는 메시지 중 번역 안 된 것을 모두 번역해요.',
    }));
}

/* ------------------------------------------------------------------ */
/* Settings panel                                                      */
/* ------------------------------------------------------------------ */

const langOptions = (withAuto) => (withAuto ? ['Auto', ...LANGS] : LANGS).map(l => `<option value="${esc(l)}">${esc(langLabel(l))}</option>`).join('');

function settingsHtml() {
    return `
<div id="prism_settings" class="prism-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b><i class="fa-solid fa-language"></i> Prism 번역기</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <nav class="prism-tabs">
        <button data-tab="basic" class="on">기본</button>
        <button data-tab="model">모델</button>
        <button data-tab="prompt">프롬프트</button>
        <button data-tab="book">말투·용어</button>
        <button data-tab="store">버전·용량</button>
      </nav>

      <section data-pane="basic" class="on">
        <label class="prism-switch"><input type="checkbox" data-k="enabled"><span>Prism 켜기</span></label>
        <label class="prism-switch"><input type="checkbox" data-k="autoTranslate"><span>AI 응답 자동 번역</span></label>
        <label class="prism-switch"><input type="checkbox" data-k="translateUser"><span>내 메시지도 번역</span></label>
        <div class="prism-grid2">
          <label>보는 언어<select class="text_pole" data-k="viewLang">${langOptions(false)}</select></label>
          <label>이야기 언어<select class="text_pole" data-k="storyLang">${langOptions(true)}</select></label>
        </div>
        <div class="prism-field">
          <div class="prism-label">번역 결 <b id="prism_nuance_label"></b></div>
          <input type="range" min="1" max="5" step="1" data-k="nuance" data-type="number">
          <div class="prism-scale"><span>완전 직역</span><span>균형</span><span>완전 의역</span></div>
        </div>
        <label class="prism-switch"><input type="checkbox" data-k="tapOriginal"><span>문단을 누르면 원문 보기</span></label>
        <label class="prism-switch"><input type="checkbox" data-k="inputButton"><span>입력창 번역 버튼 보이기</span></label>
        <label class="prism-field">독자 요청 <small>(항상 지킬 요구사항)</small>
          <textarea class="text_pole" rows="2" data-k="readerNotes" placeholder="예: 대사는 반말 유지, 효과음은 한국식으로"></textarea></label>
        <div class="prism-row-btns"><button class="menu_button" id="prism_chat_all"><i class="fa-solid fa-list-check"></i> 화면의 메시지 모두 번역</button></div>
        <div class="prism-hint">메시지의 <i class="fa-solid fa-ellipsis"></i> 메뉴에 <i class="fa-solid fa-language"></i> 번역/원문 · <i class="fa-solid fa-rotate"></i> 재번역 · <i class="fa-solid fa-code-compare"></i> 비교·고르기 버튼이 생겨요.</div>
      </section>

      <section data-pane="model">
        <div class="prism-label">번역에 쓸 모델</div>
        <div class="prism-seg">
          <label><input type="radio" name="prism_api" value="main" data-k="apiMode"><span>지금 연결된 API</span></label>
          <label><input type="radio" name="prism_api" value="profile" data-k="apiMode"><span>연결 프로필</span></label>
          <label><input type="radio" name="prism_api" value="proxy" data-k="apiMode"><span>프록시 / 직접 입력</span></label>
        </div>
        <div data-show="profile">
          <label class="prism-field">연결 프로필 <small>(Connection Manager에 저장한 API·모델)</small>
            <div class="prism-inline"><select class="text_pole" id="prism_profile" data-k="profileId"></select>
            <button class="menu_button prism-icon" id="prism_profile_reload" title="목록 새로고침"><i class="fa-solid fa-arrows-rotate"></i></button></div></label>
          <label class="prism-field">온도 <small>(비우면 프로필 기본값)</small><input class="text_pole" type="number" step="0.1" min="0" max="2" data-k="profileTemperature"></label>
        </div>
        <div data-show="proxy">
          <label class="prism-field">API 형식<select class="text_pole" data-k="proxy.provider">
            <option value="openai">OpenAI 호환</option><option value="claude">Claude (Anthropic)</option><option value="makersuite">Gemini (Google AI Studio)</option></select></label>
          <label class="prism-field">주소 (Base URL)<input class="text_pole" data-k="proxy.url" placeholder="https://example.com/v1"></label>
          <label class="prism-field">키 / 비밀번호<input class="text_pole" type="password" data-k="proxy.key" autocomplete="off"></label>
          <label class="prism-field">모델명<input class="text_pole" data-k="proxy.model" placeholder="예: gpt-4.1-mini"></label>
          <label class="prism-field">온도<input class="text_pole" type="number" step="0.1" min="0" max="2" data-k="proxy.temperature" data-type="number"></label>
          <div class="prism-hint warn">키는 SillyTavern 설정 파일에 그대로 저장돼요. 가능하면 “연결 프로필”을 쓰는 게 더 안전해요.</div>
        </div>
        <div class="prism-grid2">
          <label>최대 응답 토큰<input class="text_pole" type="number" min="256" step="256" data-k="maxTokens" data-type="number"></label>
          <label>동시 요청 수<input class="text_pole" type="number" min="1" max="6" data-k="concurrency" data-type="number"></label>
        </div>
        <div class="prism-row-btns"><button class="menu_button" id="prism_test"><i class="fa-solid fa-plug"></i> 연결 테스트</button></div>
      </section>

      <section data-pane="prompt">
        <div class="prism-hint">번역할 <b>대상 언어</b>마다 다른 프롬프트를 쓸 수 있어요. 출력 형식 규칙은 자동으로 덧붙으니 문체 지시에만 집중하세요.<br>
          매크로: <code>{{source_lang}}</code> <code>{{target_lang}}</code> <code>{{nuance}}</code>(번역 결) <code>{{speaker}}</code></div>
        <div class="prism-inline">
          <select class="text_pole" id="prism_prompt_lang">${langOptions(false)}</select>
          <span class="prism-badge" id="prism_prompt_badge"></span>
        </div>
        <textarea class="text_pole prism-prompt" id="prism_prompt_text" rows="12"></textarea>
        <div class="prism-row-btns"><button class="menu_button" id="prism_prompt_reset"><i class="fa-solid fa-rotate-left"></i> 기본값으로</button></div>
      </section>

      <section data-pane="book">
        <div class="prism-book-owner" id="prism_book_owner"></div>
        <label class="prism-switch"><input type="checkbox" data-k="useBook"><span>번역할 때 말투·용어 사용</span></label>
        <div class="prism-row-btns">
          <button class="menu_button" id="prism_scan"><i class="fa-solid fa-wand-magic-sparkles"></i> 자동 수집</button>
          <button class="menu_button" id="prism_export"><i class="fa-solid fa-file-export"></i> 내보내기</button>
          <button class="menu_button" id="prism_import"><i class="fa-solid fa-file-import"></i> 가져오기</button>
          <input type="file" id="prism_import_file" accept=".json,application/json" hidden>
        </div>
        <label class="prism-inline prism-small">자동 수집 때 읽을 최근 메시지<input class="text_pole" type="number" min="0" max="200" data-k="scanMessages" data-type="number"></label>
        <div class="prism-book-head"><b>캐릭터 말투</b><button class="menu_button prism-icon" id="prism_add_voice" title="추가"><i class="fa-solid fa-plus"></i></button></div>
        <div id="prism_voices"></div>
        <div class="prism-book-head"><b>용어집</b><input class="text_pole" id="prism_gloss_filter" placeholder="검색"><button class="menu_button prism-icon" id="prism_add_term" title="추가"><i class="fa-solid fa-plus"></i></button></div>
        <div id="prism_glossary"></div>
      </section>

      <section data-pane="store">
        <label class="prism-field">보관할 버전 수 <small>(현재 번역 포함. 1이면 재번역 시 이전 번역을 남기지 않아요)</small>
          <input class="text_pole" type="number" min="1" max="5" data-k="keepVersions" data-type="number"></label>
        <label class="prism-switch"><input type="checkbox" data-k="clearAltOnMerge"><span>비교 후 적용하면 이전 버전 지우기</span></label>
        <div class="prism-stats" id="prism_stats"></div>
        <div class="prism-row-btns">
          <button class="menu_button" id="prism_clean"><i class="fa-solid fa-broom"></i> 이전 버전 정리</button>
          <button class="menu_button" id="prism_remove"><i class="fa-solid fa-trash"></i> 이 채팅 번역 모두 지우기</button>
        </div>
        <div class="prism-hint">Prism은 따로 번역 캐시를 만들지 않아요. 메시지마다 번역문 하나(와 보관 중인 이전 버전)만 채팅 파일에 저장돼요.</div>
      </section>
    </div>
  </div>
</div>`;
}

const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
function setPath(o, p, v) {
    const ks = p.split('.');
    const last = ks.pop();
    ks.reduce((a, k) => (a[k] ??= {}), o)[last] = v;
}

function syncForm() {
    const s = S();
    $('#prism_settings [data-k]').each(function () {
        const v = getPath(s, this.dataset.k);
        if (this.type === 'checkbox') this.checked = !!v;
        else if (this.type === 'radio') this.checked = this.value === v;
        else $(this).val(v ?? '');
    });
    updateDerived();
}

function updateDerived() {
    const s = S();
    $('#prism_nuance_label').text(NUANCE[s.nuance]?.label || '');
    $('#prism_settings [data-show]').each(function () { $(this).toggle(this.dataset.show === s.apiMode); });
    $('#prism_input_btn').toggle(!!(s.enabled && s.inputButton));
    $('body').toggleClass('prism-off', !s.enabled);
}

function fillProfiles() {
    const s = S();
    const sel = $('#prism_profile');
    const list = listProfiles();
    sel.html('<option value="">— 프로필 선택 —</option>' + list.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.model ? ` · ${esc(p.model)}` : ''}</option>`).join(''));
    sel.val(s.profileId || '');
    if (!list.length) sel.append('<option disabled>저장된 프로필이 없어요 (Connection Manager에서 만들어 주세요)</option>');
}

function loadPromptEditor() {
    const s = S();
    const lang = $('#prism_prompt_lang').val();
    const custom = s.langPrompts[lang];
    const has = typeof custom === 'string' && custom.trim();
    $('#prism_prompt_text').val(has ? custom : (LANG_DEFAULTS[lang] ?? DEFAULT_PROMPT));
    $('#prism_prompt_badge').text(has ? '직접 쓴 프롬프트' : (LANG_DEFAULTS[lang] ? '언어 전용 기본값' : '공통 기본값')).toggleClass('on', !!has);
}

function renderBook() {
    const owner = bookOwner();
    const book = getBook();
    $('#prism_book_owner').html(owner
        ? `<i class="fa-solid fa-user-pen"></i> <b>${esc(owner.name)}</b>의 말투·용어 <small>(이 캐릭터의 모든 채팅에서 함께 써요)</small>`
        : '<i class="fa-solid fa-circle-info"></i> 캐릭터 채팅을 열면 여기서 관리할 수 있어요.');
    $('#prism_settings [data-pane="book"] .prism-book-head, #prism_voices, #prism_glossary').toggle(!!owner);

    const voices = book?.voices || [];
    $('#prism_voices').html(voices.length ? voices.map((v, i) => `
        <div class="prism-card" data-i="${i}">
          <div class="prism-inline"><input class="text_pole" data-v="name" placeholder="이름" value="${esc(v.name)}">
          <button class="menu_button prism-icon prism-del" data-del-voice="${i}" title="삭제"><i class="fa-solid fa-xmark"></i></button></div>
          <textarea class="text_pole" rows="2" data-v="style" placeholder="말투 (예: 반말, ~거든 어미, 자기를 '나'라고 부름)">${esc(v.style)}</textarea>
          <input class="text_pole" data-v="words" placeholder="자주 쓰는 말 (예: 흥, 바보)" value="${esc(v.words || '')}">
        </div>`).join('') : '<div class="prism-empty">아직 없어요. “자동 수집”을 누르거나 ＋로 추가하세요.</div>');

    const filter = String($('#prism_gloss_filter').val() || '').trim().toLowerCase();
    const terms = (book?.glossary || []).map((g, i) => ({ g, i }))
        .filter(({ g }) => !filter || g.src.toLowerCase().includes(filter) || g.dst.toLowerCase().includes(filter));
    $('#prism_glossary').html(terms.length ? terms.map(({ g, i }) => `
        <div class="prism-term" data-i="${i}">
          <input class="text_pole" data-g="src" placeholder="원문" value="${esc(g.src)}">
          <span class="prism-arrow">→</span>
          <input class="text_pole" data-g="dst" placeholder="번역" value="${esc(g.dst)}">
          <button class="menu_button prism-icon prism-del" data-del-term="${i}" title="삭제"><i class="fa-solid fa-xmark"></i></button>
        </div>`).join('') : `<div class="prism-empty">${filter ? '검색 결과가 없어요.' : '아직 없어요.'}</div>`);
}

function bindSettings() {
    const root = $('#prism_settings');

    root.on('click', '.prism-tabs button', function () {
        root.find('.prism-tabs button').removeClass('on');
        $(this).addClass('on');
        root.find('section[data-pane]').removeClass('on').filter(`[data-pane="${this.dataset.tab}"]`).addClass('on');
        if (this.dataset.tab === 'store') $('#prism_stats').text(storageStats());
        if (this.dataset.tab === 'model') fillProfiles();
    });

    root.on('input change', '[data-k]', function () {
        const s = S();
        let v;
        if (this.type === 'checkbox') v = this.checked;
        else if (this.type === 'radio') { if (!this.checked) return; v = this.value; }
        else if (this.dataset.type === 'number') { v = Number(this.value); if (!Number.isFinite(v)) return; }
        else v = this.value;
        setPath(s, this.dataset.k, v);
        save();
        updateDerived();
        if (this.dataset.k === 'viewLang') { $('#prism_prompt_lang').val(v); loadPromptEditor(); }
    });

    $('#prism_profile_reload').on('click', fillProfiles);
    $('#prism_test').on('click', async function () {
        const btn = $(this).prop('disabled', true);
        try {
            const out = await callModel(S(), 'Reply with exactly: OK', 'Say OK.', { maxTokens: 50 });
            toastr.success(`응답: ${tidy(out).slice(0, 60)}`, '연결 성공');
        } catch (e) {
            toastr.error(String(e.message || e), '연결 실패');
        } finally { btn.prop('disabled', false); }
    });
    $('#prism_chat_all').on('click', translateChat);

    $('#prism_prompt_lang').on('change', loadPromptEditor);
    $('#prism_prompt_text').on('input', function () {
        const lang = $('#prism_prompt_lang').val();
        const v = this.value;
        const base = LANG_DEFAULTS[lang] ?? DEFAULT_PROMPT;
        if (!v.trim() || v === base) delete S().langPrompts[lang]; else S().langPrompts[lang] = v;
        save();
        const has = !!S().langPrompts[lang];
        $('#prism_prompt_badge').text(has ? '직접 쓴 프롬프트' : (LANG_DEFAULTS[lang] ? '언어 전용 기본값' : '공통 기본값')).toggleClass('on', has);
    });
    $('#prism_prompt_reset').on('click', () => { delete S().langPrompts[$('#prism_prompt_lang').val()]; save(); loadPromptEditor(); });

    $('#prism_scan').on('click', scanBook);
    $('#prism_export').on('click', exportBook);
    $('#prism_import').on('click', () => $('#prism_import_file').trigger('click'));
    $('#prism_import_file').on('change', function () { importBook(this.files?.[0]); this.value = ''; });
    $('#prism_add_voice').on('click', () => { getBook(true).voices.unshift({ name: '', style: '', words: '' }); save(); renderBook(); });
    $('#prism_add_term').on('click', () => { $('#prism_gloss_filter').val(''); getBook(true).glossary.unshift({ src: '', dst: '' }); save(); renderBook(); });
    $('#prism_gloss_filter').on('input', renderBook);

    root.on('input', '#prism_voices [data-v]', function () {
        const b = getBook(true);
        const i = Number($(this).closest('.prism-card').data('i'));
        if (b.voices[i]) { b.voices[i][this.dataset.v] = this.value; save(); }
    });
    root.on('input', '#prism_glossary [data-g]', function () {
        const b = getBook(true);
        const i = Number($(this).closest('.prism-term').data('i'));
        if (b.glossary[i]) { b.glossary[i][this.dataset.g] = this.value; save(); }
    });
    root.on('click', '[data-del-voice]', function () { getBook(true).voices.splice(Number(this.dataset.delVoice), 1); save(); renderBook(); });
    root.on('click', '[data-del-term]', function () { getBook(true).glossary.splice(Number(this.dataset.delTerm), 1); save(); renderBook(); });

    $('#prism_clean').on('click', cleanAlts);
    $('#prism_remove').on('click', removeAll);
}

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

function init() {
    S();
    $('#extensions_settings2').append(settingsHtml());
    $('#prism_prompt_lang').val(S().viewLang);
    syncForm();
    loadPromptEditor();
    renderBook();
    bindSettings();

    $('#leftSendForm').append('<div id="prism_input_btn" class="fa-solid fa-language interactable" title="입력한 문장을 이야기 언어로 번역 (다시 누르면 되돌리기) — Prism" tabindex="0"></div>');
    $('#prism_input_btn').on('click', translateInput);
    updateDerived();

    bindChat();
    registerEvents();
    registerCommands();
    decorateAll();
}

jQuery(() => {
    try { init(); } catch (e) { console.error('[Prism] init failed', e); }
});
