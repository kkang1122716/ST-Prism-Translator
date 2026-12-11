import assert from 'node:assert/strict';
import { extractNotes, attachNotes, stripMarks, withoutNotes, textWithoutNotes, hasNotes } from '../lib/notes.js';
import { parseNumbered } from '../lib/segment.js';

// Note lines, headers and separators come out; segment lines stay.
const r = extractNotes('[#1] 단전[^1]에 기를 모았다.\n[#2] 강호[^2]를 떠났다.\n---\n**역주**\n[^1] 단전: 아랫배.\n- [^2]: 강호: 무림의 세계.');
assert.equal(r.text, '[#1] 단전[^1]에 기를 모았다.\n[#2] 강호[^2]를 떠났다.');
assert.equal(r.notes.get(1), '단전: 아랫배.');
assert.equal(r.notes.get(2), '강호: 무림의 세계.');
const map = parseNumbered(r.text, 2);
assert.equal(map.size, 2);

// Without notes nothing else is removed.
assert.equal(extractNotes('[#1] a\n---\n[#2] b').text, '[#1] a\n---\n[#2] b');

// Numbering restarts per line; markers with no note go; notes with no marker go.
const notes = new Map([[2, '강호: 무림.'], [3, '<b>x</b> 설명']]);
assert.equal(attachNotes('강호 [^2]를 떠나 [^5] 숲[^3]으로', notes),
  '강호<sup>[1]</sup>를 떠나 숲<sup>[2]</sup>으로<br><small>[1] 강호: 무림.</small><br><small>[2] x 설명</small>');
assert.equal(attachNotes('그냥 문장', notes), '그냥 문장');
assert.equal(stripMarks('단전[^1]에 [^ 2]'), '단전에');

// Shown notes come back out.
const shown = '단전<sup>[1]</sup>에<br><small>[1] 단전: 아랫배.</small>';
assert.ok(hasNotes(shown));
assert.equal(withoutNotes(shown), '단전에');
assert.equal(textWithoutNotes(`${shown}\n\n둘째 줄`), '단전에\n\n둘째 줄');
console.log('notes tests passed');
