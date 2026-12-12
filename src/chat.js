// Everything that happens inside the chat: message buttons, paragraph taps, the version
// picker, the manual editor, input-box translation and SillyTavern event handling.

import { segmentize, assemble, extractBodies, diffWords, plain, tokenize, repairEdit, parseNumbered, tidy, batches } from '../lib/segment.js';
import { NUANCE, buildMergeSystem, buildMergeUser } from '../lib/prompt.js';
import { withoutNotes, gatherFootnotes } from '../lib/notes.js';
import { callModel } from '../lib/api.js';
import {
    ctx, S, esc, jobs, hooks, isOurs, isForeign, isStale, prismOf, versionsOf, currentBodies,
    storeTranslation, dropTranslation, translateMessage, translateSlots, rememberBodies, withSlot,
    cancelMessage, cancelAll, storyLangOf, getBook, save, autoOn, editRetranslate, chatAuto, setChatAuto, inChat,
} from './core.js';

/* ------------------------------------------------------------------ */
/* Rendering helpers                                                   */
/* ------------------------------------------------------------------ */

const mesEl = (id) => $(`#chat .mes[mesid="${id}"]`);

export function decorate(id, node = null) {
    const m = ctx().chat[id];
    const el = node ? $(node) : mesEl(id);
    if (!m || !el.length) return;
    const p = prismOf(m);
    const ours = !!(m.extra?.display_text && p);
    el.toggleClass('pz-ours', ours);
    el.toggleClass('pz-partial', !!p?.p);
    el.toggleClass('pz-foreign', isForeign(m));
    el.toggleClass('pz-has-alt', (p?.alt?.length || 0) > 0);
    el.toggleClass('pz-busy', jobs.has(Number(id)));
    if (!el.find('.pz-btn').length) placeButtons(el);
    if (!ours || el.hasClass('pz-orig-view')) return;
    const box = el.find('.mes_text')[0];
    if (S().notePlace !== 'line') gatherFootnotes(box);
    markShort(m, p, box);
}

/** Mark the paragraphs whose translation looks too short for the source (prism.s). */
function markShort(m, p, box) {
    const short = (p?.s || []).filter(Number.isInteger);
    if (!box || !short.length || box.querySelector('.pz-short')) return;
    // Only the short lines are looked for, and each paragraph's text is read once.
    const seg = segmentize(m.mes);
    const now = currentBodies(m, seg);
    const keys = short.filter(k => seg.slots[k]).map(k => slotKeys(seg, now, k)).filter(x => x.a || x.b);
    if (!keys.length) return;
    for (const block of leafBlocks(box)) {
        const shown = blockText(block);
        if (!shown || !keys.some(({ a, b }) => (a && shown.includes(a)) || (b && shown.includes(b)))) continue;
        block.classList.add('pz-short');
        block.title = '원문보다 많이 짧아요. 빠진 내용이 있을 수 있어요. 눌러서 원문과 비교해 보세요.';
    }
}

/**
 * Draw the Prism parts of every message on screen. The newest messages (the ones in view
 * when a chat opens) are done at once and the rest a few at a time, so a long chat opens
 * without waiting for Prism. A later call takes over from an unfinished one.
 */
let drawRun = 0;
export function decorateAll() {
    const run = ++drawRun;
    const els = [...document.querySelectorAll('#chat .mes')].reverse();
    const step = (from, count) => {
        if (run !== drawRun) return;
        const end = Math.min(els.length, from + count);
        for (let i = from; i < end; i++) {
            const e = els[i];
            if (e.isConnected) decorate(Number(e.getAttribute('mesid')), e);
        }
        if (end < els.length) setTimeout(() => step(end, 15), 0);
    };
    step(0, 10);
}
export function rerender(id) {
    const c = ctx();
    const m = c.chat[id];
    if (!m) return;
    c.updateMessageBlock(id, m);
    mesEl(id).removeClass('pz-orig-view');
    decorate(id);
    announceRendered(id, m);
}

/**
 * Tell other extensions that the message was drawn again. Scripts that turn a card's HTML
 * code block into a live panel (such as JS-Slash-Runner) do their work on this event; without
 * it the panel stays as raw code after a translation. Prism's own handler leaves a translated
 * message alone, so this does not start another translation.
 */
function announceRendered(id, m) {
    const { eventSource, event_types: E } = ctx();
    const type = m.is_user ? E?.USER_MESSAGE_RENDERED : E?.CHARACTER_MESSAGE_RENDERED;
    if (!eventSource?.emit || !type) return;
    setTimeout(() => { try { void eventSource.emit(type, id); } catch { /* another extension failed */ } }, 0);
}

function setProgress(id, done, total) {
    const el = mesEl(id);
    let bar = el.find('.pz-progress');
    if (!bar.length) {
        bar = $('<div class="pz-progress"><span></span></div>');
        el.find('.mes_block .mes_text').before(bar);
    }
    bar.find('span').css('width', `${Math.max(8, total ? (done / total) * 100 : 0)}%`);
}

hooks.onBusy = (id) => decorate(id);
hooks.onProgress = setProgress;
hooks.onDraft = (id) => rerender(id);
hooks.onDone = (id) => rerender(id);
hooks.onIdle = (id) => { mesEl(id).find('.pz-progress').remove(); decorate(id); };

/* ------------------------------------------------------------------ */
/* Message buttons                                                     */
/* ------------------------------------------------------------------ */

const BUTTONS = [
    { key: 'tr', icon: 'fa-language', title: '번역 / 원문 보기' },
    { key: 'redo', icon: 'fa-repeat', title: '재번역 (새 버전 만들기)' },
    { key: 'versions', icon: 'fa-layer-group', title: '번역본 모아보기 · 좋은 부분 고르기' },
    { key: 'edit', icon: 'fa-pen-nib', title: '번역 손수정' },
];

function buttonsHtml() {
    const s = S();
    return BUTTONS.filter(b => s.btns?.[b.key] !== false)
        .map(b => `<div title="${b.title} — Prism" data-pz="${b.key}" class="mes_button pz-btn pz-btn-${b.key} fa-solid ${b.icon} interactable" tabindex="0"></div>`)
        .join('');
}

function placeButtons(el) {
    el.find('.pz-btn').remove();
    if (!S().enabled) return;
    const html = buttonsHtml();
    if (!html) return;
    if (S().btnPlace === 'bar') el.find('.mes_buttons').first().prepend(html);
    else el.find('.extraMesButtons').first().prepend(html);
}

export function refreshButtons() {
    placeButtons($('#message_template .mes'));
    $('#chat .mes').each((_, e) => placeButtons($(e)));
}

async function onButton(ev) {
    ev.stopPropagation();
    if (!S().enabled) return;
    const act = this.dataset.pz;
    const id = Number($(this).closest('.mes').attr('mesid'));
    const m = ctx().chat[id];
    if (!m) return;
    closeFloating();
    if (act === 'tr') {
        if (jobs.has(id)) cancelMessage(id);
        else if (prismOf(m)?.p) translateMessage(id);              // finish a partial translation
        else if (isOurs(m) || isForeign(m)) toggleOriginal(id);
        else translateMessage(id);
    } else if (act === 'redo') {
        if (isForeign(m) && !await ctx().Popup.show.confirm('다른 확장이 번역한 메시지예요', 'Prism으로 다시 번역할까요? 기존 번역은 바뀌어요.')) return;
        if (isForeign(m)) dropTranslation(m);
        translateMessage(id, { redo: true });
    } else if (act === 'versions') {
        openVersions(id);
    } else if (act === 'edit') {
        openEditor(id);
    }
}

/** Show the original or the translation of a whole message on screen only (nothing saved). */
function toggleOriginal(id) {
    const c = ctx();
    const m = c.chat[id];
    const el = mesEl(id);
    if (el.hasClass('pz-orig-view')) { rerender(id); return; }
    el.find('.mes_text').html(c.messageFormatting(m.mes, m.name, m.is_system, m.is_user, id));
    el.addClass('pz-orig-view');
    announceRendered(id, m);
}

/* ------------------------------------------------------------------ */
/* Paragraph taps                                                      */
/* ------------------------------------------------------------------ */

const BLOCK = /^(P|LI|H[1-6]|BLOCKQUOTE|TD|TH|DT|DD)$/;
const OURS = 'pz-orig pz-acts';
const isOurNode = (n) => n.classList && OURS.split(' ').some(c => n.classList.contains(c));
const childIndex = (el) => [...el.parentElement.children].filter(x => !isOurNode(x)).indexOf(el);
const swapped = new WeakMap(); // block -> translated innerHTML (replace mode)

function blockOf(target, root) {
    let b = target;
    while (b && b !== root && !BLOCK.test(b.tagName)) b = b.parentElement;
    return b && b !== root ? b : null;
}

/** The rendered original of a translated block, found by its position in the message. */
function originalHtml(m, id, block, root) {
    const path = [];
    for (let n = block; n !== root; n = n.parentElement) path.unshift(childIndex(n));
    const ghost = document.createElement('div');
    ghost.innerHTML = ctx().messageFormatting(m.mes, m.name, m.is_system, m.is_user, id);
    let node = ghost;
    for (const i of path) { node = node?.children?.[i]; if (!node) break; }
    if (node && node.tagName !== block.tagName) node = null;

    // The translated page and the original can differ in shape (a card whose markup the
    // model changed, a code block that only one of them has), so the same position may be
    // another paragraph or the whole card. Check the found block against the source lines
    // shown here, and if it does not hold them, take the smallest block that does.
    const seg = segmentize(m.mes);
    const want = slotsOfBlock(m, block).map(k => norm(plain(seg.slots[k].body)).slice(0, 60)).filter(Boolean);
    if (!want.length) return node ? node.innerHTML : null;
    const holds = (el) => { const t = norm(el.textContent); return want.every(w => t.includes(w)); };
    if (node && holds(node) && !node.querySelector(BLOCK_SELECTOR)) return node.innerHTML;
    const fits = [...ghost.querySelectorAll(BLOCK_SELECTOR)].filter(holds);
    const best = fits.find(el => !fits.some(o => o !== el && el.contains(o)));
    if (best) return best.innerHTML;
    // No one block of the original holds these lines (a card's script laid the two out
    // differently): show the source lines themselves, as plain text.
    return slotsOfBlock(m, block).map(k => esc(plain(seg.slots[k].body))).join('<br>');
}

const norm = (t) => String(t ?? '').replace(/["“”「」『』'‘’*_~`]/g, '').replace(/\s+/g, ' ').trim();

/** Paragraph-like blocks with no block inside them, outside Prism's own parts. */
function leafBlocks(box) {
    const all = box.querySelectorAll(BLOCK_SELECTOR);
    const skip = [...box.querySelectorAll('.pz-orig, .pz-acts, .pz-footnotes')];
    const out = [];
    for (let i = 0; i < all.length; i++) {
        const b = all[i];
        if (i + 1 < all.length && b.contains(all[i + 1])) continue;   // holds another block (document order)
        if (skip.length && skip.some(x => x.contains(b))) continue;
        out.push(b);
    }
    return out;
}

/**
 * The text a reader sees in a block, without Prism's own parts and without note markers
 * and notes (withoutNotes drops them from the stored text too), in either note layout.
 */
function blockText(block) {
    let out = '';
    const walk = (n) => {
        for (let c = n.firstChild; c; c = c.nextSibling) {
            if (c.nodeType === 3) { out += c.data; continue; }
            if (c.nodeType !== 1) continue;
            if (c.classList.contains('pz-orig') || c.classList.contains('pz-acts') || c.classList.contains('pz-footnotes')) continue;
            if (c.tagName === 'SUP' || c.tagName === 'SMALL') {
                const t = c.textContent.trim();
                if ((c.tagName === 'SUP' && /^\[\d+\]$/.test(t)) || (c.tagName === 'SMALL' && /^\[\d+\]\s/.test(t))) continue;
            }
            walk(c);
        }
    };
    walk(block);
    return norm(out);
}

/** What a slot looks like on screen: its translation (a) and its source (b), first 60 letters. */
function slotKeys(seg, now, k) {
    return { a: norm(plain(withoutNotes(now[k]))).slice(0, 60), b: norm(plain(seg.slots[k].body)).slice(0, 60) };
}

/** Which slots of the message are shown inside this block. */
function slotsOfBlock(m, block, seg = segmentize(m.mes), now = currentBodies(m, seg)) {
    const shown = blockText(block);
    const hits = [];
    if (!shown) return hits;
    seg.slots.forEach((slot, k) => {
        const { a, b } = slotKeys(seg, now, k);
        if ((a && shown.includes(a)) || (b && shown.includes(b))) hits.push(k);
    });
    return hits;
}

function actsHtml(ours) {
    if (!ours || !S().paraActions) return '';
    return `<div class="pz-acts">
        <button class="pz-act" data-act="redo"><i class="fa-solid fa-repeat"></i> 이 문단 재번역</button>
        <button class="pz-act" data-act="edit"><i class="fa-solid fa-pen-nib"></i> 고치기</button>
    </div>`;
}

let floating = null; // { el, block, id }
export function closeFloating() {
    floating?.el.remove();
    floating = null;
}

function placeFloating(el, block) {
    document.body.appendChild(el);
    const r = block.getBoundingClientRect();
    const w = Math.min(440, window.innerWidth - 16);
    el.style.width = el.classList.contains('pz-chip') ? 'auto' : `${w}px`;
    const h = el.offsetHeight;
    const ew = el.offsetWidth;
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - ew - 8);
    el.style.top = `${top}px`;
    el.style.left = `${left}px`;
}

function showOriginal(block, root, id, m) {
    const s = S();
    const ours = isOurs(m);
    // toggle off whatever is open on this block
    const inline = [...block.children].find(x => x.classList.contains('pz-orig'));
    if (inline) { inline.remove(); return; }
    if (swapped.has(block)) { block.innerHTML = swapped.get(block); swapped.delete(block); block.classList.remove('pz-swapped'); return; }
    if (floating?.block === block) { closeFloating(); return; }
    closeFloating();

    const html = originalHtml(m, id, block, root);
    const body = html ?? '<i>이 문단의 원문 위치를 찾지 못했어요. 메시지 버튼으로 전체 원문을 볼 수 있어요.</i>';
    if (s.origMode === 'replace' && html) {
        swapped.set(block, block.innerHTML);
        block.innerHTML = html + actsHtml(ours);
        block.classList.add('pz-swapped');
    } else if (s.origMode === 'bubble') {
        const el = document.createElement('div');
        el.className = 'pz-bubble';
        el.innerHTML = `<div class="pz-bubble-label">원문</div><div class="pz-orig-text">${body}</div>${actsHtml(ours)}`;
        floating = { el, block, id };
        placeFloating(el, block);
    } else {
        const box = document.createElement('div');
        box.className = 'pz-orig';
        box.innerHTML = `<div class="pz-orig-text">${body}</div>${actsHtml(ours)}`;
        block.appendChild(box);
    }
}

function showChip(block, id) {
    if (floating?.block === block) { closeFloating(); return; }
    closeFloating();
    const el = document.createElement('div');
    el.className = 'pz-chip';
    el.innerHTML = `<button class="pz-act" data-act="para"><i class="fa-solid fa-language"></i> 이 문단만 번역</button>
        <button class="pz-act" data-act="all">전체 번역</button>`;
    floating = { el, block, id };
    placeFloating(el, block);
    const mine = floating;
    setTimeout(() => { if (floating === mine) closeFloating(); }, 5000);
}

function runAct(act, id, block) {
    const m = ctx().chat[id];
    if (!m) return;
    const hits = block ? slotsOfBlock(m, block) : [];
    closeFloating();
    if (act === 'all') { translateMessage(id); return; }
    if (!hits.length) { toastr.info('이 문단은 번역할 문장을 찾지 못했어요.', 'Prism'); return; }
    if (act === 'para') translateMessage(id, { only: hits });
    else if (act === 'redo') translateMessage(id, { only: hits, redo: true });
    else if (act === 'edit') openEditor(id, hits);
}

function onTextTap(ev) {
    const s = S();
    if (!s.enabled) return;
    const t = ev.target;
    // a tap inside our own controls
    const act = t.closest('.pz-act');
    if (act) {
        ev.stopPropagation();
        const blockEl = t.closest('.pz-orig, .pz-swapped')?.closest(BLOCK_SELECTOR) || t.closest('.pz-swapped');
        const id = Number(t.closest('.mes')?.getAttribute('mesid'));
        runAct(act.dataset.act, id, blockEl);
        return;
    }
    // A double or triple click belongs to someone else (selecting a word, another
    // extension's "triple-click to edit"): take back what the first click opened.
    if (ev.detail > 1) {
        const tapped = t.closest('.mes_text') && blockOf(t, t.closest('.mes_text'));
        if (tapped) {
            tapped.querySelectorAll(':scope > .pz-orig').forEach(e => e.remove());
            if (swapped.has(tapped)) { tapped.innerHTML = swapped.get(tapped); swapped.delete(tapped); tapped.classList.remove('pz-swapped'); }
            if (floating?.block === tapped) closeFloating();
        }
        return;
    }
    if (t.closest('.pz-orig')) { t.closest('.pz-orig').remove(); return; }
    if (t.closest('.pz-footnotes')) return;
    if (t.closest('a, button, img, video, audio, input, textarea, select, summary, details, code, pre, .pz-progress, .mes_reasoning_details')) return;
    if (String(window.getSelection?.() || '').length) return; // the user is selecting text
    const mesNode = t.closest('.mes');
    const root = t.closest('.mes_text');
    if (!mesNode || !root || mesNode.classList.contains('pz-orig-view') || root.querySelector('.edit_textarea')) return;
    const id = Number(mesNode.getAttribute('mesid'));
    const m = ctx().chat[id];
    if (!m || m.is_system) return;
    const block = blockOf(t, root);
    if (!block) return;

    if (isOurs(m) || isForeign(m)) {
        if (s.tapOriginal) showOriginal(block, root, id, m);
    } else if (s.paraTapTranslate && !jobs.has(id)) {
        showChip(block, id);
    }
}
const BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, dt, dd';

function onFloatingClick(ev) {
    const act = ev.target.closest('.pz-act');
    if (!floating || !act) return;
    ev.stopPropagation();
    runAct(act.dataset.act, floating.id, floating.block);
}

/* ------------------------------------------------------------------ */
/* Versions: compare & pick the best parts                             */
/* ------------------------------------------------------------------ */

const LETTER = (i) => String.fromCharCode(65 + i);
const nuanceName = (n) => (n ? NUANCE[n]?.label : '골라 합침');
/** Notes shown as plain text in the compare view: "단전[1] … [1] 설명". */
const pretty = (t) => String(t ?? '').replace(/<sup>(\[\d+\])<\/sup>/g, '$1').replace(/<br>\s*<small>/g, '  ').replace(/<\/small>/g, '');
const marked = (base, text) => diffWords(pretty(base), pretty(text)).map(w => (w.changed ? `<mark class="pz-diff">${esc(w.t)}</mark>` : esc(w.t))).join('');

export async function openVersions(id) {
    id = Number(id);
    const c = ctx();
    const m = c.chat[id];
    if (!isOurs(m)) { toastr.info('Prism으로 번역한 메시지에서 쓸 수 있어요.', 'Prism'); return; }

    const source = m.mes;
    const seg = segmentize(source);
    const st = { chosen: null, ai: null, showSame: false, editing: new Map(), busy: false, newNuance: S().nuance };
    let versions = [];
    const load = () => {
        versions = versionsOf(c.chat[id]).map(v => ({ ...v, b: extractBodies(seg, v.t) })).filter(v => v.b);
        if (!st.chosen) st.chosen = versions[0]?.b.slice() || seg.slots.map(x => x.body);
    };
    load();

    const root = document.createElement('div');
    root.className = 'pz-pop pz-versions';

    const candidates = (k) => {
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
        const diff = seg.slots.filter((_, k) => candidates(k).length > 1).length;
        const legend = versions.map((v, i) => `<button class="pz-pill" data-all="${i}"><b>${LETTER(i)}</b>${esc(v.label)} · ${esc(nuanceName(v.n))}</button>`).join('')
            + (st.ai ? '<button class="pz-pill" data-all="ai"><b>AI</b>추천</button>' : '');
        const opts = [1, 2, 3, 4, 5].map(n => `<option value="${n}" ${n === Number(st.newNuance) ? 'selected' : ''}>${NUANCE[n].label}</option>`).join('');
        const rows = seg.slots.map((slot, k) => {
            const cands = candidates(k);
            if (!st.showSame && cands.length < 2 && !st.editing.has(k)) return '';
            const chosen = st.chosen[k];
            const custom = !cands.some(x => x.text === chosen);
            const body = st.editing.has(k)
                ? `<textarea class="text_pole pz-edit-area" data-k="${k}" rows="3">${esc(chosen)}</textarea>`
                : cands.map((x, ci) => `<button class="pz-cand ${x.text === chosen ? 'on' : ''}" data-k="${k}" data-text="${esc(x.text)}">
                    <span class="pz-tag">${x.tags.join('·')}</span><span class="pz-txt">${ci === 0 ? esc(pretty(x.text)) : marked(cands[0].text, x.text)}</span></button>`).join('')
                  + (custom ? `<div class="pz-cand on pz-custom"><span class="pz-tag">수정</span><span class="pz-txt">${esc(pretty(chosen))}</span></div>` : '');
            return `<div class="pz-row">
                <div class="pz-src"><span class="pz-num">${k + 1}</span>${esc(slot.body)}</div>
                <div class="pz-cands">${body}</div>
                <div class="pz-row-foot"><button class="pz-link" data-edit="${k}">${st.editing.has(k) ? '완료' : '직접 고치기'}</button></div>
            </div>`;
        }).join('');
        root.innerHTML = `
            <div class="pz-pop-head"><i class="fa-solid fa-layer-group"></i><div><b>번역본 모아보기</b><small>문단마다 마음에 드는 번역을 누른 뒤 “적용”. <mark class="pz-diff">표시</mark>는 첫 후보와 달라진 곳</small></div></div>
            <div class="pz-pills">${legend}</div>
            <div class="pz-toolbar">
                <button class="menu_button pz-ai" ${versions.length < 2 || st.busy ? 'disabled' : ''}><i class="fa-solid fa-wand-magic-sparkles"></i> AI가 좋은 부분 고르기</button>
                <span class="pz-newver"><select class="text_pole pz-nuance">${opts}</select>
                <button class="menu_button pz-add" ${st.busy ? 'disabled' : ''}><i class="fa-solid fa-plus"></i> 이 결로 새 버전</button></span>
            </div>
            <label class="pz-check"><input type="checkbox" class="pz-same" ${st.showSame ? 'checked' : ''}> 같은 문단도 보기 <small>(다른 문단 ${diff} / 전체 ${seg.slots.length})</small></label>
            ${st.busy ? '<div class="pz-busy-line"><i class="fa-solid fa-spinner fa-spin"></i> 작업 중…</div>' : ''}
            <div class="pz-rows">${rows || '<div class="pz-empty">모든 버전이 같아요. 위에서 새 버전을 만들어 비교해 보세요.</div>'}</div>`;
    };

    root.addEventListener('click', async (ev) => {
        const t = ev.target.closest('button, input');
        if (!t) return;
        if (t.matches('.pz-cand')) st.chosen[Number(t.dataset.k)] = t.dataset.text;
        else if (t.matches('.pz-pill')) {
            seg.slots.forEach((_, k) => {
                const pick = t.dataset.all === 'ai' ? st.ai?.[k] : versions[Number(t.dataset.all)]?.b[k];
                if (pick) st.chosen[k] = pick;
            });
        } else if (t.matches('[data-edit]')) {
            const k = Number(t.dataset.edit);
            if (st.editing.has(k)) { st.chosen[k] = repairEdit(st.editing.get(k), st.chosen[k]); st.editing.delete(k); }
            else st.editing.set(k, st.chosen[k]);
        } else if (t.matches('.pz-same')) st.showSame = t.checked;
        else if (t.matches('.pz-ai')) {
            st.busy = true; render();
            try {
                st.ai = await aiPick(seg, versions);
                seg.slots.forEach((_, k) => { if (st.ai[k]) st.chosen[k] = st.ai[k]; });
                toastr.success('AI 추천을 골라 두었어요. 확인하고 적용하세요.', 'Prism');
            } catch (e) { toastr.error(String(e.message || e), 'AI 고르기 실패'); }
            st.busy = false;
        } else if (t.matches('.pz-add')) {
            if ((Number(S().keepVersions) || 1) < 2) { toastr.warning('저장 설정의 “보관할 번역본 수”를 2 이상으로 올려 주세요.', 'Prism'); return; }
            st.busy = true; render();
            await translateMessage(id, { redo: true, nuance: Number(st.newNuance) });
            st.busy = false;
            load();
        } else return;
        render();
    });
    root.addEventListener('input', (ev) => {
        if (ev.target.matches('.pz-edit-area')) st.chosen[Number(ev.target.dataset.k)] = ev.target.value;
    });
    root.addEventListener('change', (ev) => { if (ev.target.matches('.pz-nuance')) st.newNuance = Number(ev.target.value); });

    render();
    const res = await new c.Popup(root, c.POPUP_TYPE.TEXT, '', { okButton: '적용', cancelButton: '닫기', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true }).show();
    if (res !== c.POPUP_RESULT.AFFIRMATIVE) return;
    for (const [k, before] of st.editing) st.chosen[k] = repairEdit(before, st.chosen[k]);

    const msg = c.chat[id];
    if (!isOurs(msg) || msg.mes !== source) { toastr.warning('그 사이 메시지가 바뀌어서 적용하지 않았어요.', 'Prism'); return; }
    const final = assemble(seg, st.chosen);
    const s = S();
    const p = prismOf(msg);
    if (final === msg.extra.display_text && !(s.clearAltOnMerge && p.alt?.length)) return;
    storeTranslation(msg, final, { n: 0, keepPrev: !s.clearAltOnMerge });
    if (s.clearAltOnMerge) delete msg.extra.prism.alt;
    await rememberBodies(storyLangOf(source), s.viewLang, s.nuance, seg.slots.map(x => x.body), st.chosen);
    rerender(id);
    await c.saveChat();
    toastr.success('고른 번역을 적용했어요.', 'Prism');
}

async function aiPick(seg, versions) {
    const s = S();
    const items = [];
    seg.slots.forEach((slot, k) => {
        const full = [...new Set(versions.map(v => v.b[k]).filter(Boolean))];
        // The editor model sees the lines without notes; a pick that matches one is mapped back to it.
        const cands = [...new Set(full.map(withoutNotes))];
        if (cands.length > 1) items.push({ k, source: slot.body, candidates: cands, full });
    });
    if (!items.length) throw new Error('버전끼리 다른 문단이 없어요.');
    const result = {};
    const groups = batches(items.map(it => it.source + it.candidates.join('')), 6000, 30);
    await Promise.all(groups.map(idx => withSlot(async () => {
        const sub = idx.map(i => items[i]);
        const user = buildMergeUser(sub.map((it, j) => ({ id: j + 1, source: it.source, candidates: it.candidates })));
        const map = parseNumbered(tidy(await callModel(s, [{ role: 'system', content: buildMergeSystem(s.viewLang, s.mergePrefer) }, { role: 'user', content: user }])), sub.length);
        sub.forEach((it, j) => {
            const v = map.get(j + 1);
            if (!v) return;
            const text = v.replace(/^\(([A-Z])\)\s*/, '');
            result[it.k] = it.full.find(f => withoutNotes(f) === text) ?? text;
        });
    })));
    return result;
}

/* ------------------------------------------------------------------ */
/* Manual editor                                                       */
/* ------------------------------------------------------------------ */

function editableHtml(body) {
    return tokenize(body).map(p => (p.token
        ? `<span class="pz-tok" contenteditable="false" data-tok="${esc(p.token)}">${esc(p.token)}</span>`
        : esc(p.text))).join('');
}

function readEditable(el) {
    let out = '';
    el.childNodes.forEach(n => {
        if (n.nodeType === Node.TEXT_NODE) out += n.textContent;
        else if (n.classList?.contains('pz-tok')) out += n.dataset.tok;
        else out += ` ${readEditable(n)} `;
    });
    return out;
}

export async function openEditor(id, focus = null) {
    id = Number(id);
    const c = ctx();
    const m = c.chat[id];
    if (!isOurs(m)) { toastr.info('Prism으로 번역한 메시지에서 고칠 수 있어요.', 'Prism'); return; }
    const seg = segmentize(m.mes);
    const before = currentBodies(m, seg);
    const show = new Set(focus?.length ? focus : seg.slots.map((_, k) => k));

    const root = document.createElement('div');
    root.className = 'pz-pop pz-editor';
    const rows = () => seg.slots.map((slot, k) => !show.has(k) ? '' : `
        <div class="pz-row">
            <div class="pz-src"><span class="pz-num">${k + 1}</span>${esc(slot.body)}</div>
            <div class="pz-ed text_pole" contenteditable="true" data-k="${k}">${editableHtml(before[k])}</div>
        </div>`).join('');
    root.innerHTML = `
        <div class="pz-pop-head"><i class="fa-solid fa-pen-nib"></i><div><b>번역 손수정</b><small>회색 칩은 HTML 태그·매크로라 지워도 저장할 때 제자리로 돌아와요. 짝이 깨진 *·** 같은 기호도 자동으로 닫아요.</small></div></div>
        ${focus?.length && focus.length < seg.slots.length ? '<button class="pz-link pz-show-all">모든 문단 보기</button>' : ''}
        <div class="pz-rows">${rows()}</div>`;
    root.addEventListener('click', (ev) => {
        if (!ev.target.closest('.pz-show-all')) return;
        const edits = collect();
        seg.slots.forEach((_, k) => show.add(k));
        root.querySelector('.pz-rows').innerHTML = rows();
        for (const [k, v] of edits) { const el = root.querySelector(`.pz-ed[data-k="${k}"]`); if (el) el.innerHTML = editableHtml(v); }
        ev.target.remove();
    });
    root.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.matches('.pz-ed')) ev.preventDefault(); });
    root.addEventListener('paste', (ev) => {
        if (!ev.target.closest('.pz-ed')) return;
        ev.preventDefault();
        const text = (ev.clipboardData || window.clipboardData).getData('text').replace(/\s*\n+\s*/g, ' ');
        document.execCommand('insertText', false, text);
    });
    const collect = () => new Map([...root.querySelectorAll('.pz-ed')].map(el => [Number(el.dataset.k), readEditable(el)]));

    const res = await new c.Popup(root, c.POPUP_TYPE.TEXT, '', { okButton: '저장', cancelButton: '취소', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true }).show();
    if (res !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const msg = c.chat[id];
    if (!isOurs(msg) || msg.mes !== m.mes) { toastr.warning('그 사이 메시지가 바뀌어서 저장하지 않았어요.', 'Prism'); return; }
    const after = before.slice();
    let changed = 0;
    for (const [k, raw] of collect()) {
        const fixed = repairEdit(before[k], raw);
        if (fixed && fixed !== before[k]) { after[k] = fixed; changed++; }
    }
    if (!changed) return;
    const s = S();
    const from = storyLangOf(msg.mes);
    storeTranslation(msg, assemble(seg, after), { n: prismOf(msg).n, keepPrev: true });
    await rememberBodies(from, s.viewLang, s.nuance, seg.slots.map(x => x.body), after);
    learnEdits(seg, before, after, from, s.viewLang);
    rerender(id);
    await c.saveChat();
    toastr.success(`${changed}개 문단을 고쳤어요.`, 'Prism');
}

/** Keep the lines fixed by hand as examples of the wording the reader wants (말투·용어집 → 예시). */
const EXAMPLES_MAX = 200;
function learnEdits(seg, before, after, from, to) {
    if (S().learnEdits === false) return;
    const b = getBook(true);
    if (!b) return;
    let n = 0;
    seg.slots.forEach((slot, k) => {
        if (after[k] === before[k]) return;
        const src = String(slot.body).trim(), dst = withoutNotes(after[k]).trim();
        if (!src || !dst || dst === src) return;
        // One example per source line: a later fix of the same line replaces the earlier one.
        b.examples = b.examples.filter(e => e.src !== src);
        b.examples.unshift({ src, dst, from, to, at: Date.now() });
        n++;
    });
    if (!n) return;
    b.examples = b.examples.slice(0, EXAMPLES_MAX);
    save();
}

/* ------------------------------------------------------------------ */
/* Input box translation                                               */
/* ------------------------------------------------------------------ */

let inputMemo = null;
export async function translateInput() {
    const s = S();
    const box = document.getElementById('send_textarea');
    const btn = $('#pz_input_btn');
    if (!box || btn.hasClass('fa-spin')) return;
    const text = box.value;
    if (inputMemo && text === inputMemo.after) {
        box.value = inputMemo.before; inputMemo = null;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        toastr.info('번역 전 문장으로 되돌렸어요.', 'Prism');
        return;
    }
    if (!text.trim()) return;
    // Under 자동 감지, write in the language of the latest reply.
    const last = s.storyLang === 'Auto' ? [...ctx().chat].reverse().find(m => !m.is_user && !m.is_system && String(m.mes || '').trim()) : null;
    const seen = last ? storyLangOf(last.mes) : 'Auto';
    const to = s.storyLang !== 'Auto' ? s.storyLang : (seen !== 'Auto' ? seen : 'English');
    btn.addClass('fa-spin');
    try {
        const res = await translateSlots(text, { from: s.viewLang, to, nuance: 3, speaker: ctx().name1, notes: false });
        if (!res.out.some(Boolean)) { toastr.info('이미 이야기 언어로 쓰여 있어요.', 'Prism'); return; }
        const out = assemble(res.seg, res.out);
        box.value = out;
        inputMemo = { before: text, after: out };
        box.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (e) {
        toastr.error(String(e.message || e), 'Prism 입력 번역 실패');
    } finally {
        btn.removeClass('fa-spin');
    }
}

let bulk = null; // { ids, stopped } while "translate all" runs

/** Translate every untranslated message on screen. Called again while running, it stops them all. */
export async function translateChat() {
    if (bulk) {
        bulk.stopped = true;
        for (const i of bulk.ids) cancelMessage(i);
        toastr.info('전체 번역을 멈췄어요.', 'Prism');
        return;
    }
    const c = ctx();
    const s = S();
    const ids = c.chat.map((_, i) => i).filter(i => {
        const m = c.chat[i];
        return !m.is_system && (s.translateUser || !m.is_user) && !m.extra?.display_text && !jobs.has(i) && mesEl(i).length;
    });
    if (!ids.length) { toastr.info('번역할 메시지가 없어요.', 'Prism'); return; }
    const run = bulk = { ids, stopped: false };
    $('#pz_chat_all').addClass('pz-running');
    toastr.info(`${ids.length}개 메시지를 번역할게요. 버튼을 한 번 더 누르면 멈춰요.`, 'Prism');
    try {
        const done = await Promise.all(ids.map(i => translateMessage(i, { quiet: true })));
        if (!run.stopped) toastr.success(`${ids.length}개 중 ${done.filter(Boolean).length}개를 번역했어요.`, 'Prism');
    } finally {
        bulk = null;
        $('#pz_chat_all').removeClass('pz-running');
    }
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function wantsAuto(m, type) {
    const s = S();
    if (!s.enabled || !autoOn() || !m || m.is_system) return false;
    if (m.is_user && !s.translateUser) return false;
    if (type === 'first_message' && !s.autoGreeting) return false;
    return true;
}

function onRendered(id, type) {
    id = Number(id);
    const m = ctx().chat[id];
    decorate(id);
    if (!m) return;
    if (isOurs(m) || isForeign(m)) return;          // never touch an existing translation
    if (isStale(m)) {                                // Prism's translation of an older text
        if (!m.extra.display_text) { delete m.extra.prism; }
        else {
            // Never leave an old translation on screen next to a changed source (e.g. after "continue").
            if (editRetranslate(m)) translateMessage(id, { quiet: true });
            else { dropTranslation(m); rerender(id); }
            return;
        }
    }
    if (wantsAuto(m, type)) translateMessage(id, { quiet: true });
}

function onUpdated(id) {
    id = Number(id);
    const m = ctx().chat[id];
    if (!m) return;
    const job = jobs.get(id);
    if (job && job.source !== m.mes) {               // edited while its translation was running
        if (isStale(m)) { dropTranslation(m); rerender(id); }
        if (editRetranslate(m)) translateMessage(id, { quiet: true });
        else cancelMessage(id);
        return;
    }
    if (isOurs(m)) { rerender(id); return; }        // ST re-rendered the source after an edit
    if (!isStale(m)) { decorate(id); return; }      // untranslated, or another extension's
    dropTranslation(m);
    rerender(id);
    if (editRetranslate(m)) translateMessage(id, { quiet: true });
}

export function registerChat() {
    const { eventSource, event_types: E } = ctx();
    refreshButtons();
    $('#chat')
        .on('click', '.pz-btn', onButton)
        .on('click', '.mes_text', onTextTap)
        .on('scroll', closeFloating);
    $(document).on('click', '.pz-bubble, .pz-chip', onFloatingClick);
    document.addEventListener('pointerdown', (ev) => {
        if (floating && !floating.el.contains(ev.target) && !floating.block.contains(ev.target)) closeFloating();
    }, true);
    window.addEventListener('resize', closeFloating);

    eventSource.on(E.CHARACTER_MESSAGE_RENDERED, onRendered);
    eventSource.on(E.USER_MESSAGE_RENDERED, (id) => onRendered(id, 'user'));
    eventSource.on(E.MESSAGE_UPDATED, onUpdated);
    eventSource.on(E.MESSAGE_SWIPED, (id) => setTimeout(() => decorate(Number(id)), 0));
    eventSource.on(E.MORE_MESSAGES_LOADED, () => decorateAll());
    eventSource.on(E.CHAT_CHANGED, () => {
        cancelAll('chat-changed');
        closeFloating();
        setTimeout(decorateAll, 0);
    });
    decorateAll();
}

export function registerCommands() {
    const c = ctx();
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = c;
    if (!SlashCommandParser || !SlashCommand) return;
    const idArg = [SlashCommandArgument.fromProps({ description: '메시지 번호 (생략하면 마지막 메시지)', typeList: [ARGUMENT_TYPE.NUMBER], isRequired: false })];
    const pick = (v) => { const n = Number(v); return Number.isInteger(n) && String(v).trim() !== '' ? n : ctx().chat.length - 1; };
    const add = (name, help, fn, args = idArg) => SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name, callback: async (_a, v) => { await fn(pick(v)); return ''; }, unnamedArgumentList: args, helpString: help,
    }));
    add('prism', 'Prism: 메시지를 번역해요. 예) /prism 12', (i) => translateMessage(i));
    add('prism-redo', 'Prism: 새 버전으로 재번역해요.', (i) => translateMessage(i, { redo: true }));
    add('prism-versions', 'Prism: 번역본을 모아 보고 좋은 부분을 골라요.', (i) => openVersions(i));
    add('prism-edit', 'Prism: 번역을 손수정해요.', (i) => openEditor(i));
    add('prism-chat', 'Prism: 화면의 번역 안 된 메시지를 모두 번역해요.', () => translateChat(), []);
    const autoArg = [SlashCommandArgument.fromProps({ description: 'on / off / default', typeList: [ARGUMENT_TYPE.STRING], isRequired: false })];
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'prism-auto',
        helpString: 'Prism: 이 채팅방의 자동 번역을 켜거나(on) 끄거나(off) 기본 설정을 따르게(default) 해요. 값 없이 쓰면 지금 상태를 알려 줘요.',
        unnamedArgumentList: autoArg,
        callback: (_a, v) => {
            const w = String(v ?? '').trim().toLowerCase();
            if (w) {
                if (!inChat()) { toastr.info('채팅방을 연 뒤에 쓸 수 있어요.', 'Prism'); return ''; }
                setChatAuto(w === 'on' ? true : w === 'off' ? false : null);
                hooks.onChatAuto?.();
            }
            const own = chatAuto();
            toastr.info(`이 채팅방: ${autoOn() ? '자동 번역' : '자동 번역 안 함'}${own === null ? ' (기본 설정)' : ''}`, 'Prism');
            return '';
        },
    }));
}
