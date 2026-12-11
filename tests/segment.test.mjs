import assert from 'node:assert/strict';
import { segmentize, assemble, extractBodies, numbered, parseNumbered, tidy, batches, parseJsonObject, hash } from '../lib/segment.js';
import { buildSystem, buildMergeUser } from '../lib/prompt.js';

const src = [
    '*She smiles.* "Hello there."',
    '',
    '> quoted line',
    '- item one',
    '1. first',
    '```js',
    'const x = "do not translate";',
    '```',
    '<div class="box">',
    '---',
    '<style>',
    '.a { color: red }',
    '</style>',
    '## Heading here   ',
].join('\n');

const seg = segmentize(src);
assert.deepEqual(seg.slots.map(s => s.body), ['*She smiles.* "Hello there."', 'quoted line', 'item one', 'first', 'Heading here']);
assert.deepEqual(seg.slots.map(s => s.pre), ['', '> ', '- ', '1. ', '## ']);

const tr = assemble(seg, ['*그녀가 웃는다.* "안녕."', '인용', '항목 하나', '첫째', '제목']);
const lines = tr.split('\n');
assert.equal(lines.length, src.split('\n').length, 'layout kept');
assert.equal(lines[2], '> 인용');
assert.equal(lines[6], 'const x = "do not translate";');
assert.equal(lines[13], '## 제목   ');
assert.deepEqual(extractBodies(seg, tr), ['*그녀가 웃는다.* "안녕."', '인용', '항목 하나', '첫째', '제목']);
assert.equal(extractBodies(seg, tr + '\nextra'), null);

// missing slot falls back to source
assert.equal(assemble(seg, [null, 'x', 'y', 'z', 'w']).split('\n')[0], '*She smiles.* "Hello there."');

const n = numbered(['a', 'b']);
assert.equal(n, '[#1] a\n[#2] b');
const m = parseNumbered('Sure!\n[#1] 가\n  이어짐\n- [#2] 나\n[# 3 ] 다');
assert.equal(m.get(1), '가 이어짐');
assert.equal(m.get(2), '나');
assert.equal(m.get(3), '다');

assert.equal(tidy('<think>hmm</think>\n```\n[#1] x\n```'), '[#1] x');
assert.deepEqual(batches(['aaaa', 'bbbb', 'cc'], 8, 10), [[0, 1], [2]]);
assert.deepEqual(batches(['a', 'b', 'c'], 100, 2), [[0, 1], [2]]);
assert.deepEqual(parseJsonObject('here:\n```json\n{"a":1}\n```'), { a: 1 });
assert.notEqual(hash('a'), hash('b'));
assert.equal(hash('same'), hash('same'));

const sys = buildSystem({
    settings: { langPrompts: {}, useBook: true, readerNotes: '반말' },
    sourceLang: 'English', targetLang: 'Korean', nuance: 1,
    book: { voices: [{ name: 'Alice', style: '반말' }, { name: 'Bob', style: '존댓말' }], glossary: [{ src: 'Mana', dst: '마나' }, { src: 'Zed', dst: '제드' }] },
    text: 'Alice used mana.', speaker: 'Narrator',
});
assert.match(sys, /STRICTLY LITERAL/);
assert.match(sys, /Alice: 반말/);
assert.doesNotMatch(sys, /Bob/);
assert.match(sys, /Mana → 마나/);
assert.doesNotMatch(sys, /Zed/);
assert.match(sys, /Output format/);
assert.match(sys, /한국어/);
assert.match(buildMergeUser([{ id: 1, source: 's', candidates: ['a', 'b'] }]), /\(B\) b/);

console.log('all segment tests passed');

import { diffWords } from '../lib/segment.js';
const d = diffWords('그녀가 조용히 웃었다.', '그녀가 살며시 웃었다.');
assert.deepEqual(d.filter(w => w.changed).map(w => w.t), ['살며시']);
assert.equal(d.map(w => w.t).join(''), '그녀가 살며시 웃었다.');
console.log('diff tests passed');

import { repairEdit, tokenize } from '../lib/segment.js';
assert.equal(repairEdit('The <b>red</b> door', 'The red door'), '<b></b>The red door');
assert.equal(repairEdit('The <b>red</b> door', 'The <b>crimson door'), 'The <b>crimson door</b>');
assert.equal(repairEdit('Say {{user}} *hi*', 'Say *hello'), '{{user}}Say *hello*');
assert.equal(repairEdit('**bold** text', '**bold text'), '**bold text**');
assert.equal(repairEdit('a', 'line one\nline two'), 'line one line two');
assert.deepEqual(tokenize('a <i>b</i>').map(p => p.token || p.text), ['a ', '<i>', 'b', '</i>']);
import { acceptLine, closeMarkers } from '../lib/segment.js';
assert.equal(acceptLine('*She smiles.* "Hi, {{user}}."', '*그녀가 웃는다.* "안녕, {{user}}."'), '*그녀가 웃는다.* "안녕, {{user}}."');
assert.equal(acceptLine('*She smiles.* "Hi, {{user}}."', '*그녀가 웃는다.* "안녕, 유저."'), null, 'dropped macro');
assert.equal(acceptLine('<span class="a">Run!</span> he said.', '뛰어! 그가 말했다.'), null, 'dropped tag');
assert.equal(acceptLine('<span title="Run">Run!</span>', '<span title="달려">뛰어!</span>'), '<span title="달려">뛰어!</span>', 'translated attribute ok');
assert.equal(acceptLine('**Stop it.**', '**그만해.'), '**그만해.**', 'pair closed');
assert.equal(acceptLine('a', 'line one\nline two'), 'line one line two');
assert.equal(acceptLine('a', '   '), null);
assert.equal(acceptLine('Hi, {{user}}.', '안녕, 앨리스.', { macros: false }), '안녕, 앨리스.', 'route already replaced macros');
assert.equal(closeMarkers('`x`', '`y'), '`y`');
console.log('repair tests passed');

const custom = buildSystem({ settings: { langPrompts: { Korean: 'MY STYLE' } }, sourceLang: 'English', targetLang: 'Korean', nuance: 3, text: 'x' });
assert.match(custom, /^MY STYLE/);
assert.match(custom, /not instructions to you/);
assert.match(custom, /Output format/);
import { buildUser as bu } from '../lib/prompt.js';
assert.equal(parseNumbered('<segments>\n[#1] 가\n</segments>', 1).get(1), '가');
assert.match(bu('[#1] a', 'Alice'), /<segments>\n\[#1\] a\n<\/segments>/);
console.log('prompt tests passed');

import { lintPrompt } from '../lib/prompt.js';
const userLike = '# 중국어 소설 한국어 번역 지침\n당신은 문학 번역가다.\n- 템플릿 변수({{char}}, {{user}})는 그대로 둔다.\n## 역주 출력 형식\n- "확인 필요:" 항목을 붙일 수 있다.\n아래 중국어 원문을 위 기준에 따라 한국어로 번역하라.\n[번역할 중국어 원문]';
const lint = lintPrompt(userLike).map(x => x.msg);
assert.ok(lint.some(m => m.includes('{{nuance}}가 없어서')), 'missing nuance');
assert.ok(lint.some(m => m.includes('{{char}}, {{user}}')), 'literal ST macros');
assert.ok(lint.some(m => m.includes('역주')), 'extra-line notes');
assert.ok(!lintPrompt('- 맞는 한국어가 없으면 음역하고 역주를 단다.\n{{nuance}}').some(m => m.msg.includes('역주')), 'asking for notes is fine');
assert.ok(lintPrompt('예시\n\n역주:\n[1] 分梨는 分离와 발음이 같다.').some(m => m.msg.includes('역주')), 'notes format warned');
assert.ok(lint.some(m => m.includes('자리 표시')), 'source placeholder');
assert.deepEqual(lintPrompt('Translate into {{target_lang}}.\n{{nuance}}'), []);
console.log('lint tests passed');

// Style prompts per language pair, with the shared prompt and the defaults behind it.
import { pairKey, promptSource, promptFor, LANG_DEFAULTS, DEFAULT_PROMPT } from '../lib/prompt.js';
assert.equal(pairKey('Chinese (Simplified)', 'Korean'), 'Chinese (Simplified)>Korean');
assert.equal(pairKey('Auto', 'Korean'), 'Korean');
assert.equal(pairKey('*', 'Korean'), 'Korean');
const lp = { settings: { langPrompts: { 'Chinese (Simplified)>Korean': 'ZH-KO', Korean: 'KO-ALL' } } };
assert.deepEqual(promptSource(lp.settings, 'Korean', 'Chinese (Simplified)'), { text: 'ZH-KO', from: 'pair' });
assert.deepEqual(promptSource(lp.settings, 'Korean', 'English'), { text: 'KO-ALL', from: 'lang' });
assert.deepEqual(promptSource(lp.settings, 'Korean', 'Auto'), { text: 'KO-ALL', from: 'lang' });
assert.equal(promptFor({ langPrompts: {} }, 'Korean', 'English'), LANG_DEFAULTS.Korean);
assert.equal(promptFor({ langPrompts: {} }, 'French', 'English'), DEFAULT_PROMPT);
assert.ok(buildSystem({ settings: lp.settings, sourceLang: 'Chinese (Simplified)', targetLang: 'Korean', nuance: 3, text: '' }).startsWith('ZH-KO'));
assert.ok(buildSystem({ settings: lp.settings, sourceLang: 'English', targetLang: 'Korean', nuance: 3, text: '' }).startsWith('KO-ALL'));
console.log('pair prompt tests passed');

// A whole HTML page in a message: the head, its <title> and <style> are never sent.
{
    const page = [
        '<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>07-正文</title><style>:root{--ink:#111}</style></head><body>',
        '<div class="ms">',
        '<h1>第一章 麦芽糖与旧相好</h1>',
        '<p>熬稠的饴糖裹得住酸山楂。</p>',
        '<style>.a{color:red}</style>',
        '<head>',
        '<title>second</title>',
        '</head>',
        '<img src="a.png" alt="cover">',
        '</div></body></html>',
    ].join('\n');
    const bodies = segmentize(page).slots.map(s => s.body);
    assert.deepEqual(bodies, ['<h1>第一章 麦芽糖与旧相好</h1>', '<p>熬稠的饴糖裹得住酸山楂。</p>']);
    // Tags come back as they were; only reader-facing attribute text may change.
    assert.equal(acceptLine('<p class="a">Hi</p>', '<p class="b">안녕</p>'), null);
    assert.equal(acceptLine('<p style="color:red">Hi</p>', '<p>안녕</p>'), null);
    assert.ok(acceptLine('<span title="Hello">Hi</span>', '<span title="안녕">안녕</span>'));
    assert.ok(acceptLine('<P CLASS="a">Hi</P>', '<p CLASS="a">안녕</p>'));
}
console.log('html page tests passed');
assert.ok(acceptLine(`<p class="a" >Hi</p>`, `<p class='a'>안녕</p>`), 'quote style and spacing do not matter');

// Collecting voices reads every source: long material goes in several requests, nothing is cut.
import { packScan } from '../lib/segment.js';
{
    const parts = Array.from({ length: 10 }, (_, i) => `### World info: cast\n[Person ${i}]\n` + 'x'.repeat(9000));
    const chunks = packScan(parts, 30000);
    assert.equal(chunks.length, 4);
    assert.ok(chunks.every(c => c.length <= 30000));
    for (let i = 0; i < 10; i++) assert.ok(chunks.some(c => c.includes(`[Person ${i}]`)), `person ${i} is read`);
    const long = packScan(['a'.repeat(70000)], 30000);
    assert.deepEqual(long.map(c => c.length), [30000, 30000, 10000]);
    assert.deepEqual(packScan([], 30000), []);
    // A long part is cut at a line break near the end, and never inside a surrogate pair.
    const lines = packScan(['a'.repeat(25000) + '\n' + 'b'.repeat(20000)], 30000);
    assert.deepEqual(lines.map(c => c.length), [25000, 20000]);
    const emoji = packScan(['a'.repeat(29999) + '😀' + 'c'.repeat(10)], 30000);
    assert.ok(emoji.join('') === 'a'.repeat(29999) + '😀' + 'c'.repeat(10) && emoji[0].length === 29999);
}
console.log('scan packing tests passed');

// Voices are found by any of their names, in the story's own script.
import { voiceNames, buildScanSystem, SCAN_DEFAULT } from '../lib/prompt.js';
{
    assert.deepEqual(voiceNames({ name: 'Chen Gong (진궁)' }), ['Chen Gong (진궁)', 'Chen Gong', '진궁']);
    assert.ok(voiceNames({ name: '陈宫', aliases: '公台, 진궁' }).includes('公台'));
    assert.ok(!voiceNames({ name: 'Yu (유)' }).includes('Yu'), 'short latin fragment is not a name');
    const book = { voices: [{ name: 'Chen Gong', aliases: '陈宫, 진궁', style: 'STYLE-CG' }, { name: '조운', style: 'STYLE-ZY' }], glossary: [] };
    const sys = buildSystem({ settings: { langPrompts: {} }, sourceLang: 'Chinese (Simplified)', targetLang: 'Korean', nuance: 3, text: '陈宫拱手道：“将军。”', book });
    assert.ok(sys.includes('STYLE-CG'), 'found by alias in source script');
    assert.ok(!sys.includes('STYLE-ZY'));
    assert.ok(buildScanSystem('Korean').includes('into Korean'));
    assert.ok(buildScanSystem('Korean', 'MY GUIDE for {{target_lang}}').startsWith('MY GUIDE for Korean'));
    assert.ok(buildScanSystem('Korean', 'MY').includes('"aliases"'), 'reply format is always attached');
    assert.ok(!SCAN_DEFAULT.includes('Reply with JSON'));
}
console.log('voice name tests passed');
{
    const book = { voices: [{ name: '곽가', style: 'STYLE-GJ' }], glossary: [{ src: '郭嘉', dst: '곽가' }] };
    const sys = buildSystem({ settings: { langPrompts: {} }, sourceLang: 'Chinese (Simplified)', targetLang: 'Korean', nuance: 3, text: '郭嘉笑道：“好酒。”', book });
    assert.ok(sys.includes('STYLE-GJ'), 'found through the glossary');
}
console.log('voice via glossary test passed');
{
    const zh = buildScanSystem('Korean', '', 'Chinese (Simplified)');
    assert.ok(zh.includes('written in Chinese (Simplified)') && !zh.includes('{{story_rule}}'));
    assert.ok(!buildScanSystem('Korean').includes('{{story_rule}}'));
}
console.log('scan story language test passed');

// Card markup: tags, attributes and record keys stay; the text inside them is translated.
import { recordKeys } from '../lib/segment.js';
{
    const card = [
        '<state>◆era: 興平二年◆phase: 午后◆season: 秋◆role: 流民</state>',
        '',
        '第一章 麦芽糖与旧相好',
        '<v n="王老" e="irritated">“说了多少回！”</v>王老转过身。',
        '<choices>',
        '[대화 對話] 端着两串山楂走过去坐下',
        '</choices>',
    ].join('\n');
    const slots = segmentize(card).slots.map(s => s.line);
    assert.deepEqual(slots, [0, 2, 3, 5], 'text inside every tag is sent');
    const st = '<state>◆era: 興平二年◆phase: 午后◆season: 秋</state>';
    assert.deepEqual(recordKeys(st), ['◆era:', '◆phase:', '◆season:']);
    assert.ok(acceptLine(st, '<state>◆era: 흥평 2년◆phase: 오후◆season: 가을</state>'), 'values translated, keys kept');
    assert.equal(acceptLine(st, '<state>◆시대: 흥평 2년◆phase: 오후◆season: 가을</state>'), null, 'a translated key is refused');
    assert.equal(acceptLine(st, '<state>◆era: 흥평 2년◆season: 가을</state>'), null, 'a dropped field is refused');
    assert.ok(acceptLine('他说: 好。', '그가 말했다: 좋아.'), 'ordinary colon prose is free');
    assert.equal(acceptLine('<v n="王老" e="irritated">“说了多少回！”</v>', '<v n="왕 노인" e="irritated">“몇 번을!”</v>'), null);
    assert.ok(acceptLine('<v n="王老" e="irritated">“说了多少回！”</v>', '<v n="王老" e="irritated">“몇 번을!”</v>'));
}
console.log('card markup tests passed');

// One glossary row can hold several spellings; rows with the same rendering can be joined.
import { termSources, compactGlossary } from '../lib/prompt.js';
{
    assert.deepEqual(termSources({ src: '陈宫, Chen Gong、 公台' }), ['陈宫', 'Chen Gong', '公台']);
    const { glossary, merged } = compactGlossary([
        { src: 'Lü Bu', dst: '여포' }, { src: 'Cao Cao', dst: '조조' }, { src: 'Lu Bu', dst: '여포' }, { src: '吕布', dst: '여포' }, { src: 'Fengxian', dst: '봉선' },
    ]);
    assert.equal(merged, 2);
    assert.deepEqual(glossary, [{ src: 'Lü Bu, Lu Bu, 吕布', dst: '여포' }, { src: 'Cao Cao', dst: '조조' }, { src: 'Fengxian', dst: '봉선' }]);
    const book = { voices: [], glossary: [{ src: '吕布, Lü Bu', dst: '여포' }, { src: 'Cao Cao', dst: '조조' }] };
    const sys = buildSystem({ settings: { langPrompts: {} }, sourceLang: 'Chinese (Simplified)', targetLang: 'Korean', nuance: 3, text: '吕布大笑。', book });
    assert.ok(sys.includes('- 吕布 → 여포'), 'only the form in the text is shown');
    assert.ok(!sys.includes('Cao Cao'));
}
console.log('glossary forms tests passed');

import { proseOnly, detectLanguage as dl } from '../lib/lang.js';
{
    // Panels with lots of CSS must not hide the story's language.
    const css = '.a{color:red;background:blue;font-family:serif;border:1px solid gray;padding:4px}'.repeat(5);
    const msg = `<style>${css}</style><div class="p">陈宫说道：「主公且慢，此事需从长计议。」</div>`;
    assert.equal(proseOnly(msg), '陈宫说道：「主公且慢，此事需从长计议。」');
    assert.equal(dl(proseOnly(msg), 5), 'Chinese (Simplified)');
    const sys = buildScanSystem('Korean', '', 'Chinese (Simplified)');
    assert.ok(sys.includes('CHEN GONG (陳宮)') && sys.includes('traditional'));
}
console.log('scan language tests passed');

{
    // Classical phrases: read aloud, meaning in a note (or in brackets when notes are off).
    const on = buildSystem({ settings: { classicRead: true, langPrompts: {} }, sourceLang: 'Chinese', targetLang: 'Korean', nuance: 3, text: '修身齊家治國平天下', notes: true });
    assert.ok(on.includes('수신제가치국평천하') && on.includes("translator's note") && !on.includes('{{classic_meaning}}'));
    const off = buildSystem({ settings: { classicRead: true, langPrompts: {} }, sourceLang: 'Chinese', targetLang: 'Korean', nuance: 3, text: 'x', notes: false });
    assert.ok(off.includes('in brackets in Korean'));
    const none = buildSystem({ settings: { langPrompts: {} }, sourceLang: 'Chinese', targetLang: 'Korean', nuance: 3, text: 'x' });
    assert.ok(!none.includes('Classical phrases'));
    // The user's Korean going into a Chinese story gets no pinyin rule.
    const zh = buildSystem({ settings: { classicRead: true, langPrompts: {} }, sourceLang: 'Korean', targetLang: 'Chinese (Simplified)', nuance: 3, text: 'x' });
    assert.ok(!zh.includes('Classical phrases'));
}
console.log('classical phrase tests passed');
