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

/** A shown line without its notes: what the line itself says. */
export function withoutNotes(line) {
    return String(line ?? '').replace(SHOWN_BLOCK, '').replace(SHOWN_MARK, '');
}

/** Whole text (several lines) without notes, for the earlier passages sent as reference. */
export function textWithoutNotes(text) {
    return String(text ?? '').split('\n').map(withoutNotes).join('\n');
}

/** True when a shown line carries notes. */
export const hasNotes = (line) => SHOWN_BLOCK.test(String(line ?? ''));
