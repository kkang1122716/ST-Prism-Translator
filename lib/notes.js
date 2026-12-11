// Translator's notes (역주). Pure functions, no SillyTavern dependencies.
//
// The model marks a word with [^1] inside its segment line, and after all segment lines
// writes the notes as "[^1] explanation". Each note is attached to the line that uses its
// marker, so a translated line stays one line and the 1:1 line layout is kept:
//
//   그는 단전<sup>[1]</sup>에 기를 모았다.<br><small>[1] 단전: 배꼽 아래, 기를 모으는 자리.</small>
//
// <br> breaks the line on screen without adding a line to the text. The notes live only in
// the shown translation (extra.display_text): the chat model reads the source (mes), and the
// earlier passages sent with a translation request have their notes removed.

const NOTE_LINE = /^\s*(?:[-*]\s*)?\[\^\s*(\d+)\s*\]\s*[:：.)\-–—]?\s*(.+?)\s*$/;
const NOTE_HEADER = /^\s*(?:#+\s*)?(?:\*\*)?\s*(?:역주|각주|주석|訳注|译注|譯注|脚注|translator'?s? notes?|notes?|footnotes?)\s*(?:\*\*)?\s*[:：]?\s*(?:\*\*)?\s*$/i;
const SEPARATOR = /^\s*(?:-{3,}|\*{3,}|_{3,}|={3,})\s*$/;
const MARK = /\s*\[\^\s*(\d+)\s*\]/g;

/** Rendered note markers and the note block at the end of a line. */
const SHOWN_MARK = /<sup>\[\d+\]<\/sup>/g;
const SHOWN_BLOCK = /(?:<br>\s*<small>\[\d+\][^<]*<\/small>\s*)+$/;

/**
 * Take the note lines out of a model reply.
 * @param {string} reply
 * @returns {{ text: string, notes: Map<number, string> }} the reply without note lines, and
 *   note number -> note text
 */
export function extractNotes(reply) {
    const notes = new Map();
    const keep = [];
    const lines = String(reply ?? '').replace(/\r\n?/g, '\n').split('\n');
    for (const line of lines) {
        const m = line.match(NOTE_LINE);
        if (m && !/^\s*\[#/.test(line)) { notes.set(Number(m[1]), cleanNote(m[2])); continue; }
        keep.push(line);
    }
    // Header and separator lines only go when there were notes ("역주:", "---").
    const text = notes.size ? keep.filter(l => !NOTE_HEADER.test(l) && !SEPARATOR.test(l)).join('\n') : keep.join('\n');
    return { text, notes };
}

/** Note text is shown as plain text: no tags, no line breaks. */
function cleanNote(t) {
    return String(t ?? '').replace(/<[^>]*>/g, '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
}

/** Remove raw [^n] markers (before checking a line, or when notes are off). */
export const stripMarks = (t) => String(t ?? '').replace(/\s*\[\^\s*\d+\s*\]/g, '');

/**
 * Turn one accepted line with [^n] markers into its shown form, numbering its notes from 1.
 * Markers with no note are dropped, and so are notes whose marker is not in the line.
 * @param {string} line accepted translated line
 * @param {Map<number,string>} notes from extractNotes
 */
export function attachNotes(line, notes) {
    const used = [];
    let text = String(line ?? '').replace(MARK, (_, n) => {
        const note = cleanNote(notes?.get(Number(n)));
        if (!note) return '';
        let i = used.findIndex(u => u.n === Number(n));
        if (i < 0) { used.push({ n: Number(n), note }); i = used.length - 1; }
        return `<sup>[${i + 1}]</sup>`;
    });
    if (!used.length) return text;
    return text + used.map((u, i) => `<br><small>[${i + 1}] ${u.note}</small>`).join('');
}

/**
 * A shown line back in the form the model writes: [^n] markers in the text and the notes
 * apart, so the line can be revised and its notes put back with attachNotes.
 * @returns {{ text: string, notes: Map<number,string> }}
 */
export function toMarked(line) {
    const notes = new Map();
    const s = String(line ?? '');
    const block = s.match(SHOWN_BLOCK)?.[0] || '';
    for (const m of block.matchAll(/<small>\[(\d+)\]\s*([^<]*)<\/small>/g)) notes.set(Number(m[1]), m[2].trim());
    const text = s.slice(0, s.length - block.length).replace(/<sup>\[(\d+)\]<\/sup>/g, (all, n) => (notes.has(Number(n)) ? `[^${n}]` : all));
    return { text, notes };
}

/** A shown line without its notes: what the line itself says. */
export function withoutNotes(line) {
    return String(line ?? '').replace(SHOWN_BLOCK, '').replace(SHOWN_MARK, '');
}

/** Whole text (several lines) without notes, for the earlier passages sent as reference. */
export function textWithoutNotes(text) {
    return String(text ?? '').split('\n').map(withoutNotes).join('\n');
}

/**
 * Footnote layout for one rendered message: number the markers across the whole message
 * and list the notes once at the end. Works on the DOM only, so the stored translation
 * keeps its one-line-per-source-line form (each line still carries its own notes).
 * @param {Element} box the message text element
 * @returns {number} how many notes were moved
 */
export function gatherFootnotes(box) {
    if (!box || box.querySelector(':scope > .pz-footnotes')) return 0;
    if (!box.querySelector('small')) return 0;          // no notes in this message
    const isMark = (e) => e.tagName === 'SUP' && /^\[\d+\]$/.test(e.textContent.trim());
    const isNote = (e) => e.tagName === 'SMALL' && /^\[\d+\]\s/.test(e.textContent.trim());
    const list = [];
    // Markers wait for their note (it follows at the end of the same line). Markers with no
    // note, such as the story's own footnote numbers, are left as they are.
    // A line ends at a block or at a <br> that is not followed by a note: markers of an
    // earlier line never pair with a later line's note.
    let local = new Map(), afterNote = false, n = 0;
    const nextEl = (e) => { let x = e.nextSibling; while (x && x.nodeType === 3 && !x.textContent.trim()) x = x.nextSibling; return x; };
    const skip = [...box.querySelectorAll('.pz-orig, .pz-acts, .pz-footnotes')];
    for (const e of box.querySelectorAll('p, li, blockquote, h1, h2, h3, h4, h5, h6, br, sup, small')) {
        if (skip.length && skip.some(x => x.contains(e))) continue;
        if (e.tagName === 'BR') {
            const x = nextEl(e);
            if (!(x?.nodeType === 1 && isNote(x))) { local = new Map(); afterNote = false; }
            continue;
        }
        if (e.tagName !== 'SUP' && e.tagName !== 'SMALL') { local = new Map(); afterNote = false; continue; }
        if (isMark(e)) {
            if (afterNote) { local = new Map(); afterNote = false; }   // next line numbers from 1 again
            const i = Number(e.textContent.trim().slice(1, -1));
            if (!local.has(i)) local.set(i, []);
            local.get(i).push(e);
        } else if (isNote(e)) {
            afterNote = true;
            const m = e.textContent.trim().match(/^\[(\d+)\]\s*([\s\S]*)$/);
            const own = local.get(Number(m[1]));
            if (!own?.length) continue;
            const g = ++n;
            for (const s of own) { s.textContent = `[${g}]`; s.classList.add('pz-fn'); s.title = m[2]; }
            local.delete(Number(m[1]));
            list.push({ g, text: m[2] });
            const br = e.previousSibling?.nodeType === 3 && !e.previousSibling.textContent.trim() ? e.previousSibling.previousSibling : e.previousSibling;
            if (br?.tagName === 'BR') br.remove();
            e.remove();
        }
    }
    if (!list.length) return 0;
    const div = box.ownerDocument.createElement('div');
    div.className = 'pz-footnotes';
    div.innerHTML = '<div class="pz-fn-head">역주</div>';
    for (const { g, text } of list.sort((a, b) => a.g - b.g)) {
        const row = box.ownerDocument.createElement('div');
        row.className = 'pz-fn-row';
        const num = box.ownerDocument.createElement('b');
        num.textContent = `[${g}]`;
        row.append(num, ' ', text);
        div.append(row);
    }
    box.append(div);
    return list.length;
}

/** True when a shown line carries notes. */
export const hasNotes = (line) => SHOWN_BLOCK.test(String(line ?? ''));
