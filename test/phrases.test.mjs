import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPhrasePrompt,
  checkPhrases,
  findPhraseLines,
  phraseSchema,
  PHRASE_COUNT,
  PHRASE_SOURCE_CHARS,
  sampleLines,
} from '../web/phrases.js';

const lines = [
  'So I ended up going to the store.',
  "I couldn't figure it out, and it doesn't make sense.",
  'We figured out the answer. That makes sense, kind of.',
  'That was [[freaking]] good, kind of weird.',
  'Let me go.',
].map((text, i) => ({ start: i * 5, end: i * 5 + 4, text }));

test('findPhraseLines は大文字小文字・句読点を無視し、語の途中では当てない', () => {
  assert.deepEqual(findPhraseLines(lines, ['make sense', 'makes sense']), [1, 2]);
  assert.deepEqual(findPhraseLines(lines, ['Kind Of']), [2, 3]);
  assert.deepEqual(findPhraseLines(lines, ['go']), [4]); // going / ended up going には当てない
  assert.deepEqual(findPhraseLines(lines, ["couldn’t figure it out"]), [1]); // 曲がった ' も同じ
  assert.deepEqual(findPhraseLines(lines, ['freaking good']), [3]); // 補った語の印は外して探す
  assert.deepEqual(findPhraseLines(lines, ['', '  ']), []);
});

const item = (phrase, forms) => ({ phrase, ja: '意味', sound: 'コツ', forms });

test('checkPhrases は字幕に出てこないフレーズを落とし、足りなければ作り直させる', () => {
  const set = {
    phrases: [
      item('make sense', ['make sense', 'makes sense']),
      item('kind of', ['kind of']),
      item('figure out', ['figure it out', 'figured out']),
      item('look forward to', ['look forward to']), // 字幕に無い
    ],
  };
  const strict = checkPhrases(set, lines);
  assert.equal(strict.phrases.length, 3);
  assert.match(strict.errors[0], /3 個しかありません/);
  assert.ok(strict.errors.some((e) => /look forward to.*見つかりません/.test(e)));

  // 最後の試行では、見つかったものだけで受け入れる
  const last = checkPhrases(set, lines, { strict: false });
  assert.deepEqual(last.errors, []);
  assert.deepEqual(
    last.phrases.map((p) => p.phrase),
    ['make sense', 'kind of', 'figure out'],
  );
});

test('checkPhrases は空の項目と重複を除き、多すぎれば上限で切る', () => {
  const many = Array.from({ length: PHRASE_COUNT.max + 2 }, (_, i) =>
    item(`kind of ${i}`, ['kind of']),
  );
  const empty = { phrase: '', ja: '', sound: '', forms: [] };
  const set = { phrases: [empty, item('KIND OF', ['kind of']), item('kind of', ['kind of']), ...many] };
  const { phrases, errors } = checkPhrases(set, lines);
  assert.deepEqual(errors, []);
  assert.equal(phrases.length, PHRASE_COUNT.max);
  assert.equal(phrases.filter((p) => p.phrase.toLowerCase() === 'kind of').length, 1);
  assert.match(checkPhrases({}, lines, { strict: false }).errors[0], /ありません/);
});

test('buildPhrasePrompt は字幕の英文と前回の問題点を渡し、スキーマは4項目を求める', () => {
  const prompt = buildPhrasePrompt({ transcript: lines, feedback: ['足りません'] });
  assert.match(prompt, /That was freaking good/); // [[ ]] は外して渡す
  assert.match(prompt, /- 足りません/);
  assert.match(prompt, /2回以上出てくるもの/);
  const { required } = phraseSchema.properties.phrases.items;
  assert.deepEqual(required, ['phrase', 'ja', 'sound', 'forms']);
});

test('buildPhrasePrompt は長い動画の字幕を全体から均等に抜き出して GAS の上限に収める', () => {
  // 1時間超の動画相当: 1文 80 字 × 2000 文 = 16万字
  const long = Array.from({ length: 2000 }, (_, i) => ({
    start: i,
    end: i + 1,
    text: `Sentence number ${String(i).padStart(4, '0')} kind of goes on and on like this here.`,
  }));
  const prompt = buildPhrasePrompt({ transcript: long, feedback: ['x'.repeat(2000)] });
  assert.ok(prompt.length < 60000, `prompt ${prompt.length} 字`); // gas/Code.gs の MAX_PROMPT_CHARS
  assert.match(prompt, /均等に抜き出した/);
  assert.match(prompt, /Sentence number 000\d/); // 前半も
  assert.match(prompt, /Sentence number 19\d\d/); // 後半も入る

  const short = sampleLines(['a', 'b']);
  assert.deepEqual(short, { texts: ['a', 'b'], sampled: false });
  assert.ok(sampleLines(long.map((l) => l.text)).texts.join('\n').length <= PHRASE_SOURCE_CHARS);
  assert.doesNotMatch(buildPhrasePrompt({ transcript: lines }), /抜き出した/);
});
