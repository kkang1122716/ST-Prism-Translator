import assert from 'node:assert/strict';
import { shortLines } from '../lib/check.js';
import { buildSystem, pickExamples, buildMergeSystem, buildScanSystem } from '../lib/prompt.js';

{
    // Chinese → Korean: Korean runs longer. Line 3 lost most of its content.
    const src = [
        '他慢慢地走进房间，看着窗外的雨，心里想着很多事情。',
        '她笑了笑，把茶杯放在桌子上，轻声说道：你来了。',
        '将军站在城墙上，望着远处的敌军营地，久久没有说话。夜风吹动他的披风。他终于转身下令。',
        '天色渐暗，城中的灯火一盏一盏亮了起来，街上行人稀少。',
    ];
    const out = [
        '그는 천천히 방으로 들어가 창밖의 비를 바라보며 여러 가지 생각에 잠겼다.',
        '그녀는 살짝 웃으며 찻잔을 탁자에 내려놓고 조용히 말했다. 왔구나.',
        '장군은 성벽 위에 섰다.',
        '날이 저물자 성안의 등불이 하나둘 켜졌고, 거리에는 오가는 사람이 드물었다.',
    ];
    assert.deepEqual(shortLines(src, out), [2]);
    // Untranslated lines, short source lines and notes do not count.
    assert.deepEqual(shortLines(src, [out[0], src[1], null, out[3]]), []);
    assert.deepEqual(shortLines(['짧다'], ['x']), []);
    const noted = out.map((x, i) => (i === 0 ? `${x}<sup>[1]</sup><br><small>[1] 설명입니다 아주 긴 설명이 붙어도 길이에 들지 않아요 아주 길게 길게</small>` : x));
    assert.deepEqual(shortLines(src, noted), [2]);
    // Two lines only: flagged only when half the sentences are gone.
    assert.deepEqual(shortLines([src[2], src[0]], [out[2], out[0]]), [0]);
}
console.log('short line tests passed');

{
    const ex = [
        { src: '陈宫冷笑一声', dst: '진궁이 코웃음을 쳤다', from: 'Chinese (Simplified)', to: 'Korean', at: 1 },
        { src: '吕布大怒', dst: '여포가 크게 노했다', from: 'Chinese (Simplified)', to: 'Korean', at: 3 },
        { src: 'Hello there', dst: '안녕', from: 'English', to: 'Korean', at: 5 },
        { src: '陈宫说', dst: '陳宮 said', from: 'Chinese (Simplified)', to: 'English', at: 9 },
    ];
    const got = pickExamples(ex, '陈宫冷笑道：你来了', 'Chinese (Traditional)', 'Korean');
    assert.equal(got[0].dst, '진궁이 코웃음을 쳤다');             // shares the most
    assert.ok(got.every(e => e.to === 'Korean' && e.from.startsWith('Chinese')));
    assert.equal(got.length, 2);                                  // closest, then the newest one left
    const sys = buildSystem({ settings: { langPrompts: {} }, sourceLang: 'Chinese (Simplified)', targetLang: 'Korean', nuance: 3,
        book: { setting: '후한 말 중국, 전란 중', voices: [], glossary: [], examples: ex }, text: '陈宫冷笑道' });
    assert.ok(sys.includes('# Story background') && sys.includes('후한 말 중국'));
    assert.ok(sys.includes("reader's own corrections") && sys.includes('→ 진궁이 코웃음을 쳤다'));
    const off = buildSystem({ settings: { langPrompts: {}, learnEdits: false, useBook: true }, sourceLang: 'Chinese (Simplified)', targetLang: 'Korean', nuance: 3,
        book: { setting: '', voices: [], glossary: [], examples: ex }, text: '陈宫冷笑道' });
    assert.ok(!off.includes("reader's own corrections") && !off.includes('Story background'));
}
console.log('examples and background tests passed');

{
    assert.ok(buildMergeSystem('Korean', 'natural').includes('most naturally'));
    assert.ok(buildMergeSystem('Korean', 'literal').includes('closest to the source'));
    assert.ok(!buildMergeSystem('Korean').includes('prefer the one'));
    const scan = buildScanSystem('Korean');
    assert.ok(scan.includes('"setting"') && scan.includes('one line in Korean') && !scan.includes('{{'));
}
console.log('merge and scan prompt tests passed');

import { toMarked, attachNotes } from '../lib/notes.js';
import { sameSize } from '../lib/check.js';
import { buildPolishSystem, buildPolishUser } from '../lib/prompt.js';
{
    // A shown line goes back to [^n] form and returns unchanged after attachNotes.
    const shown = attachNotes('비단 도포[^1]를 입은 하북[^2] 상인', new Map([[1, '도포: 옛 남자 겉옷.'], [2, '하북: 황하 북쪽.']]));
    const m = toMarked(shown);
    assert.equal(m.text, '비단 도포[^1]를 입은 하북[^2] 상인');
    assert.equal(m.notes.get(2), '하북: 황하 북쪽.');
    assert.equal(attachNotes(m.text, m.notes), shown);
    // The story's own <sup>[5]</sup> with no note stays as it is.
    assert.equal(toMarked('각주<sup>[5]</sup> 있음').text, '각주<sup>[5]</sup> 있음');
    // Length guard: rewording passes, adding or dropping a sentence does not.
    const d = '그녀는 그의 손을 잡는 것이었다. 그리고 조용히 웃었다.';
    assert.ok(sameSize(d, '그녀는 그 손을 꼭 잡고 조용히 웃었다.'));
    assert.ok(!sameSize(d, '그녀는 웃었다.'));
    assert.ok(!sameSize(d, d + ' 창밖에는 비가 내리고 있었고 바람이 세차게 불어왔다.'));
    const sys = buildPolishSystem('Korean', 'Chinese (Simplified)', '대사는 반말');
    assert.ok(sys.includes('leave it out') && sys.includes('Do not add, drop') && sys.includes('대사는 반말') && sys.includes('NONE'));
    assert.ok(!sys.includes('# Your task and its limits'));
    assert.equal(buildPolishUser([{ id: 1, source: '你来了', draft: '네가 왔다' }]), '[#1] SOURCE: 你来了\n[#1] DRAFT: 네가 왔다');
}
console.log('polish tests passed');
