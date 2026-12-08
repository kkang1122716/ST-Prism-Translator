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
        .replace(/<[^>]*>/g, ' ')
        .replace(/\{\{[^{}]*\}\}/g, ' ')
        .replace(/https?:\/\/\S+/g, ' ');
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
