// Lightweight language guess, good enough to tell "this is already in the language I read".
// Script-based for CJK / Cyrillic / Thai, stop-word based for Latin-script languages.

const RANGES = {
    hangul: /[가-힯ᄀ-ᇿ㄰-㆏]/g,
    kana: /[぀-ヿㇰ-ㇿ]/g,
    han: /[一-鿿㐀-䶿]/g,
    cyrillic: /[Ѐ-ӿ]/g,
    thai: /[฀-๿]/g,
    latin: /[A-Za-zÀ-ɏḀ-ỿ]/g,
};

const STOP = {
    English: ['the', 'and', 'you', 'is', 'are', 'was', 'to', 'of', 'in', 'it', 'that', 'he', 'she', 'with', 'for', 'her', 'his', 'not', 'what', 'this'],
    Spanish: ['el', 'la', 'de', 'que', 'y', 'en', 'los', 'se', 'del', 'las', 'por', 'una', 'con', 'no', 'es', 'su', 'para', 'pero', 'está', 'como'],
    French: ['le', 'la', 'les', 'de', 'et', 'des', 'est', 'un', 'une', 'que', 'pas', 'je', 'vous', 'il', 'elle', 'dans', 'pour', 'qui', 'sur', 'avec'],
    German: ['der', 'die', 'das', 'und', 'ist', 'nicht', 'ich', 'sie', 'er', 'es', 'ein', 'eine', 'zu', 'mit', 'auf', 'den', 'dem', 'du', 'wir', 'sich'],
    Portuguese: ['o', 'a', 'de', 'que', 'e', 'do', 'da', 'em', 'um', 'uma', 'não', 'para', 'com', 'os', 'as', 'você', 'ele', 'ela', 'mas', 'está'],
    Italian: ['il', 'la', 'di', 'che', 'e', 'non', 'un', 'una', 'per', 'con', 'sono', 'mi', 'ti', 'lo', 'gli', 'della', 'è', 'questo', 'ma', 'anche'],
    Indonesian: ['yang', 'dan', 'di', 'itu', 'dengan', 'untuk', 'tidak', 'ini', 'dari', 'dalam', 'akan', 'pada', 'aku', 'kamu', 'saya', 'ada', 'juga', 'bisa', 'sudah', 'mereka'],
    Vietnamese: ['và', 'của', 'là', 'không', 'có', 'một', 'những', 'được', 'cho', 'này', 'người', 'tôi', 'bạn', 'anh', 'em', 'cô', 'đã', 'với', 'các', 'trong'],
};

function strip(text) {
    return String(text ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/<(style|script|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\{\{[^{}]*\}\}/g, ' ')
        .replace(/https?:\/\/\S+/g, ' ');
}

/** Readable story text: no code blocks, style or script, tags, macros or links. */
export function proseOnly(text) {
    return strip(text).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

/**
 * Is `text` written in `lang`? Returns true / false, or null when it cannot tell
 * (too little text, or an unsupported language).
 */
export function isInLanguage(text, lang) {
    const t = strip(text);
    const n = {};
    let total = 0;
    for (const [k, re] of Object.entries(RANGES)) { n[k] = (t.match(re) || []).length; total += n[k]; }
    if (total < 2) return null;
    const share = (x) => x / total;
    switch (lang) {
        case 'Korean': return share(n.hangul) >= 0.5;
        case 'Japanese': return n.kana > 0 && share(n.kana + n.han) >= 0.5 && n.kana >= n.hangul;
        case 'Chinese (Simplified)':
        case 'Chinese (Traditional)': return share(n.han) >= 0.5 && n.kana === 0;
        case 'Russian': return share(n.cyrillic) >= 0.5;
        case 'Thai': return share(n.thai) >= 0.5;
        default: break;
    }
    if (!STOP[lang]) return null;
    if (share(n.latin) < 0.7) return false;
    const words = t.toLowerCase().match(/[\p{L}']+/gu) || [];
    if (words.length < 3) return null;
    let best = null, bestScore = 0;
    for (const [name, list] of Object.entries(STOP)) {
        const set = new Set(list);
        const score = words.filter(w => set.has(w)).length;
        if (score > bestScore) { best = name; bestScore = score; }
    }
    if (!best) return null;
    return best === lang;
}

// A few very common characters that differ between simplified and traditional Chinese.
const SIMPLIFIED = /[这们说个时么来为会过对还没发东车门见长马让话边从问间听觉经爱]/g;
const TRADITIONAL = /[這們說個時麼來為會過對還沒發東車門見長馬讓話邊從問間聽覺經愛]/g;

/**
 * Guess the language of a text, for picking the prompt of its language pair.
 * Returns a name from the language list, 'Chinese' when it is Chinese but the script variant
 * is unclear, or null when it cannot tell (too short, mixed, unsupported).
 * @param {string} text
 * @param {number} [minLetters] fewer letters than this -> null
 */
export function detectLanguage(text, minLetters = 20) {
    const t = strip(text);
    const n = {};
    let total = 0;
    for (const [k, re] of Object.entries(RANGES)) { n[k] = (t.match(re) || []).length; total += n[k]; }
    if (total < minLetters) return null;
    const share = (x) => x / total;
    if (share(n.hangul) >= 0.5) return 'Korean';
    if (n.kana >= 3 && share(n.kana + n.han) >= 0.5) return 'Japanese';
    if (share(n.han) >= 0.5 && n.kana === 0) {
        const s = (t.match(SIMPLIFIED) || []).length;
        const tr = (t.match(TRADITIONAL) || []).length;
        if (s > tr) return 'Chinese (Simplified)';
        if (tr > s) return 'Chinese (Traditional)';
        return 'Chinese';
    }
    if (share(n.cyrillic) >= 0.5) return 'Russian';
    if (share(n.thai) >= 0.5) return 'Thai';
    if (share(n.latin) < 0.7) return null;
    const words = t.toLowerCase().match(/[\p{L}']+/gu) || [];
    let best = null, bestScore = 0, second = 0;
    for (const [name, list] of Object.entries(STOP)) {
        const set = new Set(list);
        const score = words.filter(w => set.has(w)).length;
        if (score > bestScore) { second = bestScore; best = name; bestScore = score; } else if (score > second) second = score;
    }
    // Clear winner only: several stop words, and well ahead of the next language.
    return best && bestScore >= 3 && bestScore >= second * 1.5 ? best : null;
}

/** Same language, counting simplified and traditional Chinese as one. */
export function sameLanguage(a, b) {
    const fam = (l) => (String(l).startsWith('Chinese') ? 'Chinese' : l);
    return fam(a) === fam(b);
}
