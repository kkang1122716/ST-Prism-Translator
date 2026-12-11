// The voice & glossary manager: per-character voices, glossary, examples and story
// background, collecting them from cards, world info and chat, and import / export.

import { buildScanSystem, SCAN_DEFAULT, SCAN_FORMAT, voiceNames, termSources, compactGlossary } from '../lib/prompt.js';
import { parseJsonObject, packScan } from '../lib/segment.js';
import { detectLanguage, proseOnly } from '../lib/lang.js';
import { callModel } from '../lib/api.js';
import { ctx, S, save, esc, bookOwner, getBook } from './core.js';

function knownBooks() {
    const c = ctx();
    const names = typeof c.getWorldInfoNames === 'function' ? c.getWorldInfoNames() : [];
    const charBook = c.characters?.[c.characterId]?.data?.extensions?.world;
    const chatBook = c.chatMetadata?.world_info;
    return names.map(n => ({ name: n, tag: n === charBook ? '캐릭터' : n === chatBook ? '채팅' : '' }))
        .sort((a, b) => (b.tag ? 1 : 0) - (a.tag ? 1 : 0));
}

async function worldEntries(name) {
    const data = await ctx().loadWorldInfo?.(name);
    return Object.values(data?.entries || {})
        .filter(e => !e.disable && String(e.content || '').trim())
        .map(e => ({ uid: String(e.uid), title: e.comment || (e.key || []).join(', ') || `#${e.uid}`, content: e.content }));
}

/** How much one collecting request reads. Longer material goes in several requests. */
const SCAN_CHUNK = 30000;

/**
 * The chosen sources as pieces (one card, one world-info entry, the recent chat), packed
 * into requests of at most SCAN_CHUNK characters. Nothing is cut off: a source that does
 * not fit goes into the next request, so every character and entry gets read.
 * @returns {Promise<string[]>}
 */
async function scanMaterial() {
    const c = ctx();
    const s = S();
    const sc = s.scan;
    const sub = (t) => { try { return c.substituteParams(String(t || '')); } catch { return String(t || ''); } };
    const parts = [];
    if (sc.card) {
        let chars = [];
        if (c.groupId) {
            const g = c.groups?.find(x => x.id === c.groupId);
            chars = (g?.members || []).map(a => c.characters.find(ch => ch.avatar === a)).filter(Boolean);
        } else if (c.characters?.[c.characterId]) chars = [c.characters[c.characterId]];
        for (const ch of chars) {
            const body = [ch.description, ch.personality, ch.scenario, ch.first_mes, ch.mes_example].map(sub).filter(x => x.trim()).join('\n\n');
            if (body) parts.push(`### Character card: ${ch.name}\n${body}`);
        }
    }
    if (sc.world) {
        for (const name of sc.worldBooks || []) {
            let entries = await worldEntries(name);
            if (sc.worldMode === 'pick') {
                const picked = new Set(sc.worldPicked?.[name] || []);
                entries = entries.filter(e => picked.has(e.uid));
            }
            for (const e of entries) parts.push(`### World info: ${name}\n[${e.title}]\n${sub(e.content)}`);
        }
    }
    if (sc.chat && Number(sc.chatCount) > 0) {
        const recent = c.chat.filter(m => !m.is_system && m.mes).slice(-Number(sc.chatCount)).map(m => `${m.name}: ${m.mes}`).join('\n\n');
        if (recent) parts.push(`### Recent story\n${recent.slice(-15000)}`);
        return packScan(parts, SCAN_CHUNK);
    }
    // Without the chat, the model cannot see how the story itself writes names
    // (陈宫 or 陳宮 or Chen Gong). A short piece of the latest replies goes with every request.
    const story = c.chat.filter(m => !m.is_user && !m.is_system && m.mes).slice(-3).map(m => proseOnly(m.mes)).join('\n').trim().slice(-2500);
    if (!story) return packScan(parts, SCAN_CHUNK);
    const head = `### Story sample (shows how the story writes names; match it)\n${story}\n\n`;
    return packScan(parts, SCAN_CHUNK - head.length).map(x => head + x);
}


function mergeBook(book, data, overwrite) {
    let added = 0, updated = 0;
    const t = (x) => String(x ?? '').trim();
    const setting = t(data.setting).slice(0, 500);
    if (setting && (!t(book.setting) || overwrite) && setting !== t(book.setting)) { book.setting = setting; updated++; }
    for (const e of data.examples || []) {
        if (!t(e.src) || !t(e.dst) || book.examples.some(x => x.src === t(e.src))) continue;
        book.examples.push({ src: t(e.src), dst: t(e.dst), from: t(e.from), to: t(e.to), at: Number(e.at) || 0 });
        added++;
    }
    for (const v of data.voices || []) {
        const name = t(v.name);
        if (!name) continue;
        const names = new Set(voiceNames({ name, aliases: v.aliases }).map(n => n.toLowerCase()));
        const hit = book.voices.find(x => voiceNames(x).some(n => names.has(n.toLowerCase())));
        if (!hit) { book.voices.push({ name, aliases: t(v.aliases), style: t(v.style), words: t(v.words) }); added++; continue; }
        // Always learn new names for a known character: it is how the translator finds them.
        const known = new Set(voiceNames(hit).map(n => n.toLowerCase()));
        const fresh = [name, ...t(v.aliases).split(/[,，、]/)].map(t).filter(n => n && !known.has(n.toLowerCase()));
        if (fresh.length) { hit.aliases = [t(hit.aliases), ...fresh].filter(Boolean).join(', '); updated++; }
        if (overwrite) { hit.style = t(v.style) || hit.style; hit.words = t(v.words) || hit.words; updated++; }
    }
    for (const g of data.glossary || []) {
        const srcs = termSources(g), dst = t(g.dst);
        if (!srcs.length || !dst) continue;
        const low = new Set(srcs.map(x => x.toLowerCase()));
        // Same thing: a shared source form, or the same rendering. One row keeps every form.
        const hit = book.glossary.find(x => termSources(x).some(y => low.has(y.toLowerCase())))
            || book.glossary.find(x => t(x.dst) === dst);
        if (!hit) { book.glossary.push({ src: srcs.join(', '), dst }); added++; continue; }
        const have = new Set(termSources(hit).map(y => y.toLowerCase()));
        const fresh = srcs.filter(y => !have.has(y.toLowerCase()));
        if (fresh.length) { hit.src = [...termSources(hit), ...fresh].join(', '); updated++; }
        if (overwrite && t(hit.dst) !== dst) { hit.dst = dst; updated++; }
    }
    return { added, updated };
}

/** The language the story is written in, read from the chat's recent replies, or the setting. */
function scanStoryLang() {
    const s = S();
    const recent = (ctx().chat || []).filter(m => !m.is_user && !m.is_system && m.mes).slice(-5).map(m => m.mes).join('\n');
    const seen = detectLanguage(proseOnly(recent));
    if (seen) return seen;
    return s.storyLang && s.storyLang !== 'Auto' ? s.storyLang : '';
}

async function runScan() {
    const s = S();
    if (!bookOwner()) { toastr.info('캐릭터 채팅에서 쓸 수 있어요.', 'Prism'); return false; }
    if (!s.scan.chat && !s.scan.card && !s.scan.world) { toastr.info('수집할 출처를 하나 이상 골라 주세요.', 'Prism'); return false; }
    const chunks = await scanMaterial();
    const storyLang = scanStoryLang();
    if (!chunks.length) { toastr.info('고른 출처에 읽을 내용이 없어요.', 'Prism'); return false; }
    let added = 0, failed = 0, lastError = '';
    for (let i = 0; i < chunks.length; i++) {
        if (chunks.length > 1) toastr.info(`${i + 1} / ${chunks.length} 읽는 중…`, 'Prism', { timeOut: 2500 });
        try {
            const reply = await callModel(s, [{ role: 'system', content: buildScanSystem(s.viewLang, s.scanPrompt, storyLang) }, { role: 'user', content: chunks[i] }], { maxTokens: Math.max(8000, Number(s.maxTokens) || 0) });
            added += mergeBook(getBook(true), parseJsonObject(reply), false).added;
            save();
        } catch (e) {
            failed++;
            lastError = String(e.message || e);
        }
    }
    if (failed === chunks.length) { toastr.error(lastError, '수집 실패'); return false; }
    toastr.success(`새 항목 ${added}개를 모았어요.` + (failed ? ` (${chunks.length}번 중 ${failed}번은 실패: ${lastError})` : ''), 'Prism');
    return true;
}

export async function openBook(onChange = () => {}) {
    const c = ctx();
    const owner = bookOwner();
    if (!owner) { toastr.info('캐릭터 채팅을 열면 관리할 수 있어요.', 'Prism'); return; }
    const s = S();
    const sc = s.scan;
    if (!sc.worldBooks?.length) sc.worldBooks = knownBooks().filter(b => b.tag).map(b => b.name);
    const view = { tab: 'voices', filter: '', entries: {}, busy: false, sel: new Set(), last: null };
    const clearSel = () => { view.sel = new Set(); view.last = null; };
    // Bar above a list: select all shown, delete the selected, delete everything.
    const selBar = (shown, total) => `
        <div class="pz-row-inline pz-selbar">
          <label class="pz-selall"><input type="checkbox" data-selall ${shown.length && shown.every(i => view.sel.has(i)) ? 'checked' : ''}><span>전체 선택</span></label>
          <small class="pz-selhint">Shift를 누르고 고르면 범위로 골라요</small>
          <button class="menu_button" data-seldel ${view.sel.size ? '' : 'disabled'}><i class="fa-solid fa-trash-can"></i> 선택 삭제 <b class="pz-selcount">${view.sel.size}</b></button>
          <button class="menu_button" data-delall ${total ? '' : 'disabled'}><i class="fa-solid fa-dumpster"></i> 전체 삭제</button>
        </div>`;
    const selBox = (i) => `<input type="checkbox" class="pz-sel" data-sel="${i}" ${view.sel.has(i) ? 'checked' : ''} title="선택">`;
    /** Indices of the rows the current tab shows, in screen order. */
    const shownRows = () => [...root.querySelectorAll('.pz-sel')].map(x => Number(x.dataset.sel));
    const root = document.createElement('div');
    root.className = 'pz-pop pz-book';

    const render = async () => {
        const b = getBook(true);
        let body = '';
        if (view.tab === 'voices') {
            body = `<button class="menu_button pz-wide" data-add="voice"><i class="fa-solid fa-plus"></i> 말투 추가</button>`
                + selBar(b.voices.map((_, i) => i), b.voices.length)
                + (b.voices.length ? b.voices.map((v, i) => `
                <div class="pz-vcard" data-i="${i}">
                  <div class="pz-row-inline">${selBox(i)}<input class="text_pole" data-v="name" placeholder="이름 (원문 표기 그대로)" value="${esc(v.name)}">
                  <button class="menu_button pz-icon" data-del="voice" data-i="${i}" title="삭제"><i class="fa-solid fa-trash-can"></i></button></div>
                  <input class="text_pole" data-v="aliases" placeholder="다른 이름 (자, 호칭, 번역 이름 등, 쉼표로)" value="${esc(v.aliases || '')}">
                  <textarea class="text_pole" rows="2" data-v="style" placeholder="말투 (반말/존댓말, 어미, 1인칭 등)">${esc(v.style)}</textarea>
                  <input class="text_pole" data-v="words" placeholder="자주 쓰는 말" value="${esc(v.words || '')}">
                </div>`).join('') : '<div class="pz-empty">아직 없어요.</div>');
        } else if (view.tab === 'terms') {
            const f = view.filter.toLowerCase();
            const list = b.glossary.map((g, i) => ({ g, i })).filter(({ g }) => !f || g.src.toLowerCase().includes(f) || g.dst.toLowerCase().includes(f));
            body = `<div class="pz-row-inline"><input class="text_pole pz-filter" placeholder="검색" value="${esc(view.filter)}">
                <button class="menu_button" data-add="term"><i class="fa-solid fa-plus"></i> 추가</button>
                <button class="menu_button" data-compact title="번역이 같은 줄을 한 줄로 합쳐요 (예: Lü Bu, Lu Bu → 여포)"><i class="fa-solid fa-compress"></i> 같은 번역 합치기</button></div>
                <div class="pz-note">원문 칸에 쉼표로 여러 표기를 적으면 한 줄로 함께 써요 (예: 陈宫, Chen Gong).</div>`
                + selBar(list.map(x => x.i), b.glossary.length)
                + (list.length ? list.map(({ g, i }) => `
                <div class="pz-term" data-i="${i}">
                  ${selBox(i)}<input class="text_pole" data-g="src" placeholder="원문 (여러 표기는 쉼표로)" value="${esc(g.src)}">
                  <i class="fa-solid fa-arrow-right pz-arrow"></i>
                  <input class="text_pole" data-g="dst" placeholder="번역" value="${esc(g.dst)}">
                  <button class="menu_button pz-icon" data-del="term" data-i="${i}" title="삭제"><i class="fa-solid fa-trash-can"></i></button>
                </div>`).join('') : `<div class="pz-empty">${f ? '검색 결과가 없어요.' : '아직 없어요.'}</div>`);
        } else if (view.tab === 'examples') {
            body = `<div class="pz-note">손수정 창에서 내가 고친 줄이 여기 모여요. 번역할 때 이번 메시지와 인물·용어·글자가 많이 겹치는 예시를 최대 4개 골라 보내서, 내가 좋아하는 말투를 따르게 해요. 맞지 않는 예시는 고치거나 지워 주세요.${s.learnEdits === false ? ' <b>지금은 설정에서 꺼져 있어요.</b>' : ''}</div>`
                + selBar(b.examples.map((_, i) => i), b.examples.length)
                + (b.examples.length ? b.examples.map((e, i) => `
                <div class="pz-ex" data-i="${i}">
                  ${selBox(i)}<textarea class="text_pole" rows="1" data-x="src" placeholder="원문">${esc(e.src)}</textarea>
                  <button class="menu_button pz-icon" data-del="example" data-i="${i}" title="삭제"><i class="fa-solid fa-trash-can"></i></button>
                  <textarea class="text_pole" rows="2" data-x="dst" placeholder="내가 고친 번역">${esc(e.dst)}</textarea>
                </div>`).join('') : '<div class="pz-empty">아직 없어요. 메시지 버튼의 “손수정”으로 번역을 고치면 모여요.</div>');
        } else {
            const books = knownBooks();
            const entryList = async (name) => {
                view.entries[name] ??= await worldEntries(name).catch(() => []);
                const picked = new Set(sc.worldPicked?.[name] || []);
                return view.entries[name].length ? view.entries[name].map(e => `
                    <label class="pz-entry"><input type="checkbox" data-entry="${esc(e.uid)}" data-book="${esc(name)}" ${picked.has(e.uid) ? 'checked' : ''}>
                    <span><b>${esc(e.title)}</b><small>${esc(String(e.content).slice(0, 90))}</small></span></label>`).join('') : '<div class="pz-empty">켜진 항목이 없어요.</div>';
            };
            let worldHtml = '';
            if (sc.world) {
                worldHtml = `<div class="pz-sub">읽을 월드인포</div>`
                    + (books.length ? `<div class="pz-books">${books.map(bk => `<label><input type="checkbox" data-wbook="${esc(bk.name)}" ${sc.worldBooks.includes(bk.name) ? 'checked' : ''}><span>${esc(bk.name)}${bk.tag ? `<em>${bk.tag}</em>` : ''}</span></label>`).join('')}</div>` : '<div class="pz-empty">월드인포가 없어요.</div>')
                    + `<div class="pz-seg pz-seg-sm"><label><input type="radio" name="pz_wmode" value="all" ${sc.worldMode !== 'pick' ? 'checked' : ''}><span>항목 전체</span></label><label><input type="radio" name="pz_wmode" value="pick" ${sc.worldMode === 'pick' ? 'checked' : ''}><span>고른 항목만</span></label></div>`;
                if (sc.worldMode === 'pick') {
                    for (const name of sc.worldBooks) worldHtml += `<div class="pz-sub">${esc(name)}</div><div class="pz-entries">${await entryList(name)}</div>`;
                }
            }
            body = `
                <div class="pz-note">고른 출처를 읽고 캐릭터 말투와 고유명사를 모아요. 이미 있는 항목은 바꾸지 않고 새 항목만 더해요.</div>
                <label class="pz-tog"><span class="pz-tog-text">최근 대화<small>기본 출처</small></span><input type="checkbox" data-scan="chat" ${sc.chat ? 'checked' : ''}><i class="pz-tog-ui"></i></label>
                <label class="pz-field pz-inline-field"><span>읽을 메시지 수</span><input class="text_pole" type="number" min="1" max="200" data-scan-n value="${Number(sc.chatCount) || 20}"></label>
                <label class="pz-tog"><span class="pz-tog-text">캐릭터 설명<small>설명·성격·시나리오·첫 메시지·예시 대화</small></span><input type="checkbox" data-scan="card" ${sc.card ? 'checked' : ''}><i class="pz-tog-ui"></i></label>
                <label class="pz-tog"><span class="pz-tog-text">월드인포</span><input type="checkbox" data-scan="world" ${sc.world ? 'checked' : ''}><i class="pz-tog-ui"></i></label>
                ${worldHtml}
                <details class="pz-fixed pz-scan-prompt" ${view.scanOpen ? 'open' : ''}>
                  <summary>수집 프롬프트 <em>${String(s.scanPrompt || '').trim() ? '직접 씀' : '기본값'}</em></summary>
                  <div class="pz-note">무엇을 모으고 어떤 모양으로 적을지 정해요. {{target_lang}} 자리에 감상 언어가 들어가요. 칸을 비우면 기본값을 써요.</div>
                  <textarea class="text_pole pz-scan-text" rows="12" data-scan-prompt>${esc(String(s.scanPrompt || '').trim() || SCAN_DEFAULT)}</textarea>
                  <button class="menu_button" data-scan-reset><i class="fa-solid fa-rotate-left"></i> 기본값으로</button>
                  <div class="pz-sub">답 형식 (고정: 확장이 읽는 모양이라 바꿀 수 없어요)</div><pre class="pz-fixed-text">${esc(SCAN_FORMAT.replace('{{story_rule}}', '- (이야기 언어: 최근 대화에서 알아낸 언어로 이름과 용어를 적으라는 줄이 여기 들어가요)'))}</pre>
                </details>
                <button class="menu_button pz-wide pz-go" ${view.busy ? 'disabled' : ''}><i class="fa-solid ${view.busy ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></i> 이 설정으로 수집</button>`;
        }
        root.innerHTML = `
            <div class="pz-pop-head"><i class="fa-solid fa-book-open"></i><div><b>${esc(owner.name)} · 말투와 용어</b><small>이 캐릭터의 모든 채팅에서 함께 쓰여요</small></div></div>
            <label class="pz-field pz-setting"><span>이야기 배경 <small>(시대·장소·분위기를 한 줄로. 번역할 때 함께 보내요. 수집하면 비어 있을 때 채워요)</small></span>
              <input class="text_pole" data-setting placeholder="예: 후한 말 중국, 전란 중, 예스러운 문체" value="${esc(b.setting || '')}"></label>
            <div class="pz-seg pz-tabs3">
              <label><input type="radio" name="pz_btab" value="voices" ${view.tab === 'voices' ? 'checked' : ''}><span>말투 ${b.voices.length}</span></label>
              <label><input type="radio" name="pz_btab" value="terms" ${view.tab === 'terms' ? 'checked' : ''}><span>용어 ${b.glossary.length}</span></label>
              <label><input type="radio" name="pz_btab" value="examples" ${view.tab === 'examples' ? 'checked' : ''}><span>예시 ${b.examples.length}</span></label>
              <label><input type="radio" name="pz_btab" value="scan" ${view.tab === 'scan' ? 'checked' : ''}><span><i class="fa-solid fa-wand-magic-sparkles"></i> 수집</span></label>
            </div>
            <div class="pz-book-body">${body}</div>`;
    };

    root.addEventListener('change', async (ev) => {
        const t = ev.target;
        if (t.name === 'pz_btab') { view.tab = t.value; clearSel(); await render(); return; }
        if (t.dataset.scan) { sc[t.dataset.scan] = t.checked; save(); await render(); return; }
        if (t.dataset.wbook) {
            const set = new Set(sc.worldBooks); if (t.checked) set.add(t.dataset.wbook); else set.delete(t.dataset.wbook);
            sc.worldBooks = [...set]; save(); await render(); return;
        }
        if (t.name === 'pz_wmode') { sc.worldMode = t.value; save(); await render(); return; }
        if (t.dataset.entry) {
            const list = new Set(sc.worldPicked[t.dataset.book] || []);
            if (t.checked) list.add(t.dataset.entry); else list.delete(t.dataset.entry);
            sc.worldPicked[t.dataset.book] = [...list]; save();
        }
    });
    // <details> toggle does not bubble: listen while capturing to keep the prompt box open across redraws
    root.addEventListener('toggle', (ev) => { if (ev.target.matches?.('.pz-scan-prompt')) view.scanOpen = ev.target.open; }, true);
    root.addEventListener('input', (ev) => {
        const t = ev.target;
        const b = getBook(true);
        if (t.matches('.pz-filter')) {
            view.filter = t.value;
            clearSel();
            render().then(() => { const f = root.querySelector('.pz-filter'); f?.focus(); f?.setSelectionRange(f.value.length, f.value.length); });
            return;
        }
        if (t.dataset.scanN !== undefined) { sc.chatCount = Number(t.value) || 20; save(); return; }
        if (t.dataset.scanPrompt !== undefined) { view.scanOpen = true; s.scanPrompt = t.value.trim() === SCAN_DEFAULT.trim() ? '' : t.value; save(); return; }
        if (t.dataset.v) { const i = Number(t.closest('.pz-vcard').dataset.i); if (b.voices[i]) { b.voices[i][t.dataset.v] = t.value; save(); } }
        if (t.dataset.g) { const i = Number(t.closest('.pz-term').dataset.i); if (b.glossary[i]) { b.glossary[i][t.dataset.g] = t.value; save(); } }
        if (t.dataset.x) { const i = Number(t.closest('.pz-ex').dataset.i); if (b.examples[i]) { b.examples[i][t.dataset.x] = t.value; save(); } }
        if (t.dataset.setting !== undefined) { b.setting = t.value; save(); }
    });
    root.addEventListener('click', (ev) => {
        const box = ev.target.closest('.pz-sel, [data-selall]');
        if (!box) return;
        const rows = shownRows();
        if (box.matches('[data-selall]')) {
            rows.forEach(i => (box.checked ? view.sel.add(i) : view.sel.delete(i)));
            view.last = null;
        } else {
            const i = Number(box.dataset.sel);
            const a = rows.indexOf(view.last), z = rows.indexOf(i);
            if (ev.shiftKey && a >= 0 && z >= 0) {
                // Range: everything between the last box and this one takes this box's state.
                for (const k of rows.slice(Math.min(a, z), Math.max(a, z) + 1)) box.checked ? view.sel.add(k) : view.sel.delete(k);
                window.getSelection?.()?.removeAllRanges();
            } else if (box.checked) view.sel.add(i); else view.sel.delete(i);
            view.last = i;
        }
        // Update the boxes and the bar in place, so the list does not jump.
        root.querySelectorAll('.pz-sel').forEach(x => { x.checked = view.sel.has(Number(x.dataset.sel)); });
        const all = root.querySelector('[data-selall]');
        if (all) all.checked = rows.length > 0 && rows.every(k => view.sel.has(k));
        const del = root.querySelector('[data-seldel]');
        if (del) { del.disabled = !view.sel.size; del.querySelector('.pz-selcount').textContent = view.sel.size; }
    });
    const ask = async (text) => {
        const c2 = ctx();
        if (typeof c2.callGenericPopup === 'function') return !!(await c2.callGenericPopup(text, c2.POPUP_TYPE.CONFIRM));
        return window.confirm(text);
    };
    root.addEventListener('click', async (ev) => {
        const t = ev.target.closest('button');
        if (!t) return;
        const b = getBook(true);
        // The list the current tab edits: book key and its name in messages.
        const [key, what] = { terms: ['glossary', '용어'], examples: ['examples', '예시'] }[view.tab] || ['voices', '말투'];
        const list = b[key];
        if (t.dataset.seldel !== undefined) {
            if (!view.sel.size || !(await ask(`고른 ${what} ${view.sel.size}개를 지울까요? 되돌릴 수 없어요.`))) return;
            b[key] = list.filter((_, i) => !view.sel.has(i));
            clearSel(); save(); await render(); return;
        }
        if (t.dataset.delall !== undefined) {
            if (!list.length || !(await ask(`${what} ${list.length}개를 모두 지울까요? 되돌릴 수 없어요.`))) return;
            b[key] = [];
            clearSel(); save(); await render(); return;
        }
        // Adding, deleting one row or merging moves the rows: start the selection over.
        if (t.dataset.add || t.dataset.del || t.dataset.compact !== undefined) clearSel();
        if (t.dataset.add === 'voice') b.voices.unshift({ name: '', aliases: '', style: '', words: '' });
        else if (t.dataset.add === 'term') { view.filter = ''; b.glossary.unshift({ src: '', dst: '' }); }
        else if (t.dataset.del === 'voice') b.voices.splice(Number(t.dataset.i), 1);
        else if (t.dataset.del === 'term') b.glossary.splice(Number(t.dataset.i), 1);
        else if (t.dataset.del === 'example') b.examples.splice(Number(t.dataset.i), 1);
        else if (t.dataset.scanReset !== undefined) { s.scanPrompt = ''; view.scanOpen = true; }
        else if (t.dataset.compact !== undefined) {
            const { glossary, merged } = compactGlossary(b.glossary);
            b.glossary = glossary;
            toastr.info(merged ? `${merged}줄을 합쳤어요.` : '합칠 줄이 없어요.', 'Prism');
        }
        else if (t.matches('.pz-go')) {
            view.busy = true; await render();
            const ok = await runScan();
            view.busy = false;
            if (ok) view.tab = 'voices';
        } else return;
        save();
        await render();
    });

    await render();
    await new c.Popup(root, c.POPUP_TYPE.TEXT, '', { okButton: '닫기', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true }).show();
    const b = getBook();
    if (b) {
        b.voices = b.voices.filter(v => v.name.trim() || v.style.trim());
        b.glossary = b.glossary.filter(g => g.src.trim() || g.dst.trim());
        b.examples = b.examples.filter(e => String(e.src || '').trim() && String(e.dst || '').trim());
        save();
    }
    onChange();
}

export function exportBook() {
    const book = getBook();
    if (!book || (!book.voices.length && !book.glossary.length && !book.examples.length && !book.setting)) { toastr.info('내보낼 항목이 없어요.', 'Prism'); return; }
    const data = {
        format: 'prism-book', version: 1, name: book.name, exportedAt: new Date().toISOString(), setting: book.setting || '',
        voices: book.voices.filter(v => v.name?.trim()).map(v => ({ name: v.name.trim(), aliases: v.aliases || '', style: v.style || '', words: v.words || '' })),
        glossary: book.glossary.filter(g => g.src?.trim() && g.dst?.trim()).map(g => ({ src: g.src.trim(), dst: g.dst.trim() })),
        examples: book.examples.filter(e => e.src && e.dst).map(e => ({ src: e.src, dst: e.dst, from: e.from || '', to: e.to || '', at: e.at || 0 })),
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `prism-book-${(book.name || 'book').replace(/[\\/:*?"<>|]+/g, '_')}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function parseBookFile(text) {
    const d = JSON.parse(String(text).replace(/^﻿/, ''));
    const str = (x, max = 4000) => (typeof x === 'string' ? x.slice(0, max) : '');
    let voices, glossary, examples = [], setting = '';
    if (d?.format === 'prism-book') { voices = d.voices; glossary = d.glossary; examples = Array.isArray(d.examples) ? d.examples : []; setting = d.setting; }
    else if (d?.format === 'interpres-book') { voices = (d.voiceCards || []).map(v => ({ name: v.name, style: v.style })); glossary = d.glossary; }
    else throw new Error('Prism(또는 Interpres) 말투·용어 파일이 아니에요.');
    if (!Array.isArray(voices ?? []) || !Array.isArray(glossary ?? [])) throw new Error('파일 형식이 잘못되었어요.');
    return {
        voices: (voices || []).slice(0, 2000).map(v => ({ name: str(v?.name, 200), aliases: str(v?.aliases, 1000), style: str(v?.style), words: str(v?.words, 1000) })),
        glossary: (glossary || []).slice(0, 20000).map(g => ({ src: str(g?.src, 500), dst: str(g?.dst, 500) })),
        examples: examples.slice(0, 500).map(e => ({ src: str(e?.src, 2000), dst: str(e?.dst, 2000), from: str(e?.from, 40), to: str(e?.to, 40), at: Number(e?.at) || 0 })),
        setting: str(setting, 500),
    };
}

export async function importBook(file, onChange = () => {}) {
    if (!file) return;
    if (!bookOwner()) { toastr.info('캐릭터 채팅에서 가져올 수 있어요.', 'Prism'); return; }
    if (file.size > 5 * 1024 * 1024) { toastr.error('5MB 이하 파일만 가져올 수 있어요.', 'Prism'); return; }
    try {
        const data = parseBookFile(await file.text());
        const c = ctx();
        const r = await c.Popup.show.confirm('같은 항목이 이미 있으면?', '파일 내용으로 <b>갱신</b>할까요?<br><small>“새 항목만”을 누르면 기존 항목은 그대로 둬요.</small>', { okButton: '갱신', cancelButton: '새 항목만' });
        if (r === null || r === undefined) return;
        const { added, updated } = mergeBook(getBook(true), data, r === c.POPUP_RESULT.AFFIRMATIVE);
        save();
        onChange();
        toastr.success(`추가 ${added}개 · 갱신 ${updated}개`, '가져오기 완료');
    } catch (e) {
        toastr.error(String(e.message || e), '가져오기 실패');
    }
}
