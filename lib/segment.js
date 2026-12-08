// Pure text helpers: no SillyTavern dependencies, so they can be unit-tested in Node.
//
// A message is split into lines. Lines that carry prose become numbered "slots" that are
// sent to the model; everything else (blank lines, code fences, bare HTML tags, rules)
// stays as a fixed skeleton. Translations are written back into the same skeleton, so a
// translation always has exactly the same line layout as its source. That 1:1 layout is
// what lets us show the original of any paragraph on tap and compare versions slot by slot
// without storing anything extra.

/** Short, fast, non-cryptographic hash (cyrb53) rendered in base 36. */
export function hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    const s = String(str ?? '');
    for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const FENCE = /^\s*(```|~~~)/;
const ONLY_TAGS = /^\s*(<[^>]*>\s*)+$/;
const RAW_OPEN = /<(style|script)\b[^>]*>/i;
// Markdown prefix kept out of the slot: blockquote marks, list bullets, numbers, headings.
const PREFIX = /^(\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?)/;
// Any letter in any script. Lines without one (rules, emoji rows, "...") are not sent.
const HAS_LETTER = /\p{L}/u;

/**
 * @param {string} text
 * @returns {{ lines: string[], slots: { line: number, pre: string, body: string, post: string }[] }}
 */
export function segmentize(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const slots = [];
    let fence = null;
    let raw = null;
    lines.forEach((line, i) => {
        const f = line.match(FENCE);
        if (fence) { if (f && f[1] === fence) fence = null; return; }
        if (f) { fence = f[1]; return; }
        if (raw) { if (new RegExp(`</${raw}>`, 'i').test(line)) raw = null; return; }
        const r = line.match(RAW_OPEN);
        if (r && !new RegExp(`</${r[1]}>`, 'i').test(line)) { raw = r[1].toLowerCase(); return; }
        if (!line.trim() || ONLY_TAGS.test(line) || !HAS_LETTER.test(line)) return;
        const pre = line.match(PREFIX)[1];
        const rest = line.slice(pre.length);
        const body = rest.trimEnd();
        if (!HAS_LETTER.test(body)) return;
        slots.push({ line: i, pre, body, post: rest.slice(body.length) });
    });
    return { lines, slots };
}

/** Rebuild a full text from a segmentation and one translated string per slot. */
export function assemble(seg, bodies) {
    const out = seg.lines.slice();
    seg.slots.forEach((s, k) => {
        const b = bodies[k];
        out[s.line] = s.pre + (typeof b === 'string' && b.trim() ? b.trim() : s.body) + s.post;
    });
    return out.join('\n');
}

/**
 * Read the slot bodies back out of a text that was produced by assemble() on the same
 * source. Returns null if the layout no longer matches (e.g. the user edited line breaks).
 */
export function extractBodies(seg, text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    if (lines.length !== seg.lines.length) return null;
    return seg.slots.map(s => {
        const l = lines[s.line];
        let body = l.startsWith(s.pre) ? l.slice(s.pre.length) : l.trimStart();
        if (s.post && body.endsWith(s.post)) body = body.slice(0, -s.post.length);
        return body.trimEnd();
    });
}

/** Format slots as "[#n] text" lines, numbered from `base` (1-based ids). */
export function numbered(bodies, base = 1) {
    return bodies.map((b, k) => `[#${base + k}] ${b}`).join('\n');
}

/**
 * Parse model output of "[#n] text" lines into a Map id -> text.
 * Continuation lines (no tag) are joined to the previous segment with a space.
 */
export function parseNumbered(output) {
    const map = new Map();
    let last = null;
    for (const raw of String(output ?? '').replace(/\r\n?/g, '\n').split('\n')) {
        const m = raw.match(/^\s*(?:[-*]\s*)?\[#\s*(\d+)\s*\]\s?(.*)$/);
        if (m) {
            last = Number(m[1]);
            map.set(last, m[2].trim());
        } else if (last !== null && raw.trim()) {
            map.set(last, `${map.get(last)} ${raw.trim()}`.trim());
        }
    }
    return map;
}

/** Strip reasoning blocks and stray code fences that some models wrap around output. */
export function tidy(text) {
    let t = String(text ?? '');
    t = t.replace(/<(think|thinking|thought|reasoning)>[\s\S]*?<\/\1>/gi, '');
    t = t.replace(/^[\s\S]*?<\/(think|thinking|thought|reasoning)>/i, '');
    const fence = t.trim().match(/^```[a-z]*\n([\s\S]*?)\n?```$/i);
    return (fence ? fence[1] : t).trim();
}

/** Split slot indices into batches no larger than maxChars / maxCount. */
export function batches(bodies, maxChars = 5000, maxCount = 60) {
    const out = [];
    let cur = [], size = 0;
    bodies.forEach((b, k) => {
        if (cur.length && (size + b.length > maxChars || cur.length >= maxCount)) {
            out.push(cur); cur = []; size = 0;
        }
        cur.push(k); size += b.length;
    });
    if (cur.length) out.push(cur);
    return out;
}

/** Pull the first JSON object out of a model reply (tolerates fences and chatter). */
export function parseJsonObject(text) {
    const t = tidy(text);
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('JSON을 찾지 못했어요.');
    return JSON.parse(t.slice(start, end + 1));
}

/**
 * Word-level diff: returns the tokens of `text` with a flag telling whether each one is
 * missing from `base` (LCS over whitespace-separated tokens). Used to highlight what a
 * version changed compared with another.
 * @returns {{ t: string, changed: boolean }[]}
 */
export function diffWords(base, text) {
    const a = String(base ?? '').split(/(\s+)/);
    const b = String(text ?? '').split(/(\s+)/);
    if (a.length * b.length > 250000) return b.map(t => ({ t, changed: false }));
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const out = [];
    let i = 0, j = 0;
    while (j < b.length) {
        if (i < a.length && a[i] === b[j]) { out.push({ t: b[j], changed: false }); i++; j++; }
        else if (i < a.length && dp[i + 1][j] >= dp[i][j + 1]) i++;
        else { out.push({ t: b[j], changed: !/^\s*$/.test(b[j]) }); j++; }
    }
    return out;
}
