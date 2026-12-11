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
// Document and head markup: never prose, never sent (a whole HTML page pasted into a message).
const HEAD_LINE = /<!DOCTYPE|<\/?(?:html|head|meta|link|title|base)\b/i;

/**
 * Tags whose content is data for the card's own scripts (a status panel, a state line), not
 * story text. Their lines are never sent, so a script that reads them finds them unchanged.
 */
let keepTags = [];
export function setKeepTags(list) {
    keepTags = String(list || '').split(/[\s,，、]+/).map(t => t.replace(/[<>/]/g, '').trim().toLowerCase()).filter(t => /^[\w-]+$/.test(t));
}
const opensTag = (line, t) => new RegExp(`<${t}\\b[^>]*>`, 'i').test(line);
const closesTag = (line, t) => new RegExp(`</${t}\\s*>`, 'i').test(line);

/**
 * A line that starts with a tag and holds three or more "key: value" fields, like
 * <state>◆era: …◆phase: …</state>: a record a card's script reads, not prose.
 */
const isRecordLine = (line) => /^\s*<[a-z][\w-]*\b/i.test(line)
    && (line.match(/[^\s:：◆|;；<>]{1,15}[:：][ \t]/g) || []).length >= 3;
// Markdown prefix kept out of the slot: blockquote marks, list bullets, numbers, headings.
const PREFIX = /^(\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?)/;
// Any letter in any script. Lines without one (rules, emoji rows, "...") are not sent.
const HAS_LETTER = /\p{L}/u;

/** The text a reader sees in a line: without tags and {{macros}}. */
const visible = (t) => String(t).replace(/<[^>]*>/g, '').replace(/\{\{[^{}]*\}\}/g, '');

/**
 * @param {string} text
 * @returns {{ lines: string[], slots: { line: number, pre: string, body: string, post: string }[] }}
 */
export function segmentize(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const slots = [];
    let fence = null;
    let raw = null;
    let head = false;
    let kept = null;
    lines.forEach((line, i) => {
        const f = line.match(FENCE);
        if (fence) { if (f && f[1] === fence) fence = null; return; }
        if (f) { fence = f[1]; return; }
        if (raw) { if (new RegExp(`</${raw}>`, 'i').test(line)) raw = null; return; }
        const r = line.match(RAW_OPEN);
        if (r && !new RegExp(`</${r[1]}>`, 'i').test(line)) { raw = r[1].toLowerCase(); return; }
        if (head) { if (/<\/head>/i.test(line)) head = false; return; }
        if (kept) { if (closesTag(line, kept)) kept = null; return; }
        const k = keepTags.find(t => opensTag(line, t));
        if (k) { if (!closesTag(line, k)) kept = k; return; }
        if (isRecordLine(line)) return;
        if (/<head\b/i.test(line) && !/<\/head>/i.test(line)) { head = true; return; }
        // A line with a whole <style> / <script> or document markup is code, not prose.
        if (r || HEAD_LINE.test(line)) return;
        if (!line.trim() || ONLY_TAGS.test(line) || !HAS_LETTER.test(visible(line))) return;
        const pre = line.match(PREFIX)[1];
        const rest = line.slice(pre.length);
        const body = rest.trimEnd();
        if (!HAS_LETTER.test(visible(body))) return;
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
 * Untagged continuation lines are joined to the previous segment only when every expected
 * tag came back; otherwise they are dropped, so a model that ignores the tags can never
 * glue many lines into one giant paragraph.
 * @param {string} output
 * @param {number} [expected] number of segments that were sent
 */
export function parseNumbered(output, expected = 0) {
    const tagged = new Map();
    const extra = new Map();
    let last = null;
    for (const raw of String(output ?? '').replace(/\r\n?/g, '\n').split('\n')) {
        if (/^\s*<\/?segments>\s*$/i.test(raw)) continue; // echoed wrapper
        const m = raw.match(/^\s*(?:[-*]\s*)?\[#\s*(\d+)\s*\]\s?(.*)$/);
        if (m) {
            last = Number(m[1]);
            if (m[2].trim()) tagged.set(last, m[2].trim());
        } else if (last !== null && raw.trim()) {
            extra.set(last, [...(extra.get(last) || []), raw.trim()]);
        }
    }
    const complete = expected > 0 && Array.from({ length: expected }, (_, i) => i + 1).every(id => tagged.has(id));
    if (complete || !expected) {
        for (const [id, lines] of extra) if (tagged.has(id)) tagged.set(id, `${tagged.get(id)} ${lines.join(' ')}`);
    }
    return tagged;
}

/** A translated slot that is wildly longer than its source probably swallowed other lines. */
export function suspicious(source, translated) {
    return String(translated).length > String(source).length * 5 + 200;
}

/** Plain text of a slot body for matching against rendered DOM text. */
export function plain(text) {
    return String(text ?? '')
        .replace(/<[^>]*>/g, '')
        .replace(/[*_~`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/* Inline tokens a manual edit must not break: HTML tags, {{macros}}. */
const TOKEN = /<[^>]+>|\{\{[^{}]*\}\}/g;

/** Split a body into text and protected tokens: [{ text } | { token, i }]. */
export function tokenize(body) {
    const parts = [];
    let last = 0, i = 0;
    for (const m of String(body ?? '').matchAll(TOKEN)) {
        if (m.index > last) parts.push({ text: body.slice(last, m.index) });
        parts.push({ token: m[0], i: i++ });
        last = m.index + m[0].length;
    }
    if (last < String(body ?? '').length) parts.push({ text: body.slice(last) });
    return parts;
}

/**
 * Repair a manually edited body against the body it was edited from:
 * - every protected token comes back (in its original order) if it was deleted,
 * - line breaks are flattened (one slot = one line),
 * - markdown markers whose pairs were broken get closed again.
 * @param {string} before the body before editing
 * @param {string} after the edited text
 */
export function repairEdit(before, after) {
    let text = String(after ?? '').replace(/\s*\n+\s*/g, ' ').trim();
    const want = [...String(before ?? '').matchAll(TOKEN)].map(m => m[0]);
    if (want.length) {
        // Walk the wanted tokens in order; whatever is not found after the previous one is reinserted.
        // A deleted closing tag goes right after its reinserted opening tag (an empty pair
        // changes nothing on screen) or, if the opening tag survived, at the end.
        let cursor = 0;
        let prevMissing = false;
        want.forEach((tok, k) => {
            const at = text.indexOf(tok, cursor);
            if (at >= 0) { cursor = at + tok.length; prevMissing = false; return; }
            const closing = /^<\//.test(tok);
            const toEnd = closing && !prevMissing && !want.slice(k + 1).some(t => text.includes(t));
            const pos = toEnd ? text.length : cursor;
            text = text.slice(0, pos) + tok + text.slice(pos);
            cursor = pos + tok.length;
            prevMissing = true;
        });
    }
    return closeMarkers(before, text);
}

/** Close *, **, ~~ and ` pairs that were balanced in `before` but are broken in `text`. */
export function closeMarkers(before, text) {
    const count = (t, re) => (String(t).match(re) || []).length;
    for (const [marker, re] of [['**', /\*\*/g], ['~~', /~~/g], ['`', /`/g]]) {
        if (count(before, re) % 2 === 0 && count(text, re) % 2 === 1) text += marker;
    }
    const single = (t) => count(String(t).replace(/\*\*/g, ''), /\*/g);
    if (single(before) % 2 === 0 && single(text) % 2 === 1) text += '*';
    return text;
}

/**
 * A tag as it must come back: name and attributes exactly, except the values of attributes
 * that hold reader-facing text (title, alt, placeholder, aria-label), which may be translated.
 * A changed class, style, id or href breaks the page, so it is not accepted.
 */
const tagShape = (tag) => tag
    .replace(/\s(title|alt|placeholder|aria-label)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ' $1=""')
    .replace(/^<(\/?)([\w-]+)/, (_, sl, name) => `<${sl}${name.toLowerCase()}`)
    .replace(/=\s*"([^"]*)"|=\s*'([^']*)'/g, (_, a, b) => `=${a ?? b}`)
    .replace(/\s+/g, ' ')
    .replace(/\s*(\/?>)$/, '$1');

/** {{macros}} and HTML tags a translated line must keep. */
const tokenSignature = (t, macros) => [...String(t ?? '').matchAll(TOKEN)]
    .filter(m => macros || !m[0].startsWith('{{'))
    .map(m => (m[0].startsWith('{{') ? m[0] : tagShape(m[0])))
    .sort().join('\u0001');

/**
 * Check one translated line from the model against its source line.
 * Returns the line with broken markdown pairs closed, or null when the model dropped or
 * changed a {{macro}} or an HTML tag (the caller then retries or keeps the source).
 * Pass macros:false when the route replaced macros with names before sending (generateRaw does).
 */
export function acceptLine(source, translated, { macros = true } = {}) {
    const text = String(translated ?? '').replace(/\s*\n+\s*/g, ' ').trim();
    if (!text) return null;
    if (tokenSignature(source, macros) !== tokenSignature(text, macros)) return null;
    return closeMarkers(source, text);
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

/** Pack pieces into chunks of at most `size` characters; a longer piece is split. */
export function packScan(parts, size) {
    const chunks = [];
    let cur = '';
    for (let p of parts) {
        while (p.length > size) {
            if (cur) { chunks.push(cur); cur = ''; }
            chunks.push(p.slice(0, size));
            p = p.slice(size);
        }
        if (cur && cur.length + 2 + p.length > size) { chunks.push(cur); cur = ''; }
        cur = cur ? `${cur}\n\n${p}` : p;
    }
    if (cur.trim()) chunks.push(cur);
    return chunks;
}
