// Checks on a finished translation that need no model call. Pure functions.

import { withoutNotes } from './notes.js';

/** Letters and digits only: tags, markup, spaces and punctuation do not count. */
const letters = (t) => (String(t ?? '').replace(/<[^>]*>/g, ' ').match(/[\p{L}\p{N}]/gu) || []).length;

/** Sentences, counted by their end marks (. ! ? 。 ！ ？ … and runs of them). */
const sentences = (t) => (String(t ?? '').replace(/<[^>]*>/g, ' ').match(/[^.!?。！？…\n]+[.!?。！？…]+/g) || []).length;

/**
 * Is a revised line close enough in length to the draft to be the same content reworded?
 * Polishing should change wording, not add or drop content.
 */
export function sameSize(draft, revised, low = 0.55, high = 1.5) {
    const a = letters(withoutNotes(draft)), b = letters(withoutNotes(revised));
    if (a < 8) return b > 0 && Math.abs(b - a) <= 4;
    return b >= a * low && b <= a * high;
}

function median(xs) {
    const a = [...xs].sort((x, y) => x - y);
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/**
 * Lines whose translation looks too short for its source, so something may be missing.
 * Languages differ in length, so the yardstick is the message itself: the usual ratio of
 * translation to source length across its lines.
 * A line is flagged when its source has at least `min` letters and
 * - its ratio is under half the usual one, or
 * - it has at least two sentences fewer than the source and its ratio is under 3/4 of the usual one.
 * With fewer than three measurable lines there is no usual ratio, and only a line that keeps
 * half or fewer of the source's sentences (and lost at least two) is flagged.
 * @param {string[]} sources source line bodies
 * @param {(string|null)[]} outs shown translations of the same lines (notes allowed)
 * @returns {number[]} indices of flagged lines
 */
export function shortLines(sources, outs, { min = 20 } = {}) {
    const rows = [];
    sources.forEach((src, k) => {
        const out = outs[k];
        if (!out || out === src) return;               // not translated, or kept as it was
        const a = letters(src);
        if (a < min) return;
        const b = letters(withoutNotes(out));
        rows.push({ k, r: b / a, lost: sentences(src) - sentences(withoutNotes(out)), n: sentences(src) });
    });
    if (!rows.length) return [];
    if (rows.length < 3) return rows.filter(x => x.lost >= 2 && x.n - x.lost <= x.n / 2).map(x => x.k);
    const usual = median(rows.map(x => x.r));
    return rows.filter(x => x.r < usual * 0.5 || (x.lost >= 2 && x.r < usual * 0.75)).map(x => x.k);
}
