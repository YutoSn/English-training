import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGasRequest,
  buildVideoPrompt,
  checkRange,
  currentLineIndex,
  endsSentence,
  findYouTubeUrl,
  formatTime,
  GasError,
  groupTranscript,
  parseGasResponse,
  quotaMessage,
  parseTime,
  parseYouTubeUrl,
  MAX_LINE_WORDS,
  mergeParts,
  overlongReason,
  PART_OVERRUN,
  rangeParts,
  halveRange,
  cachedRun,
  mapPool,
  aiJobKey,
  aiPieceKey,
  captionJobKey,
  capPieceKey,
  runHalving,
  isTruncated,
  splitRange,
  splitFilled,
  resolveSubtitleMode,
  validateVideoSet,
  videoConfig,
  videoSchema,
} from '../web/video.js';
import { readJson } from '../scripts/lib/paths.mjs';

const ID = 'dQw4w9WgXcQ';

test('parseYouTubeUrl は主な URL 形式から id を取り出す', () => {
  for (const url of [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}&list=PL123`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
    `https://www.youtube.com/live/${ID}?si=abc`,
  ]) {
    assert.equal(parseYouTubeUrl(url)?.id, ID, url);
  }
});

test('parseYouTubeUrl は t= を開始位置として返す', () => {
  assert.equal(parseYouTubeUrl(`https://youtu.be/${ID}?t=95`).start, 95);
  assert.equal(parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}&t=1m35s`).start, 95);
  assert.equal(parseYouTubeUrl(`https://youtu.be/${ID}`).start, null);
});

test('parseYouTubeUrl は YouTube 以外と壊れた id を弾く', () => {
  assert.equal(parseYouTubeUrl('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(parseYouTubeUrl('https://www.youtube.com/watch?v=short'), null);
  assert.equal(parseYouTubeUrl('not a url'), null);
  assert.equal(parseYouTubeUrl(''), null);
});

test('parseTime は mm:ss / h:mm:ss / 秒 / 1m20s を読む', () => {
  assert.equal(parseTime('1:20'), 80);
  assert.equal(parseTime('01:02:03'), 3723);
  assert.equal(parseTime('95'), 95);
  assert.equal(parseTime('1m20s'), 80);
  assert.equal(parseTime('2h'), 7200);
  assert.equal(parseTime('1:75'), null);
  assert.equal(parseTime(''), null);
  assert.equal(parseTime('abc'), null);
});

test('formatTime は時間があるときだけ時を出す', () => {
  assert.equal(formatTime(80), '1:20');
  assert.equal(formatTime(3723), '1:02:03');
  assert.equal(formatTime(5.9), '0:05');
});

test('checkRange は順序・長さを確かめる', () => {
  assert.equal(checkRange(80, 125, 300), null);
  assert.match(checkRange(null, 125), /時刻/);
  assert.match(checkRange(125, 80), /後/);
  assert.match(checkRange(80, 85), /10秒/);
  assert.match(checkRange(0, 400, 300), /5:00/);
  // 作成済みの字幕の中で狭めるときは下限を下げられる。
  assert.equal(checkRange(84, 87, 300, 1), null);
  assert.match(checkRange(84, 84.5, 300, 1), /1秒/);
});

test('videoConfig は config.video で既定値を上書きする', () => {
  assert.equal(videoConfig({}).attempts, 2);
  assert.equal(videoConfig({ video: { attempts: 3 } }).attempts, 3);
  assert.equal(videoConfig(readJson('data/config.json')).maxSeconds <= 600, true);
});

test('buildVideoPrompt は区間・日本語訳の指示・前回のエラーを埋め込む', () => {
  const prompt = buildVideoPrompt({
    start: 80,
    end: 125,
    feedback: ['transcript[0].ja (日本語訳) が空です'],
  });
  assert.match(prompt, /1:20〜2:05 \(80秒〜125秒\)/);
  assert.match(prompt, /ja はその行の自然な日本語訳/);
  assert.match(prompt, /前回の出力の問題点[\s\S]*transcript\[0\]\.ja/);
  assert.doesNotMatch(buildVideoPrompt({ start: 0, end: 30 }), /前回/);
  // 穴埋め・クイズはやめたので、もう頼まない。
  assert.doesNotMatch(prompt, /blanks|quiz/);
});

test('videoSchema の required は properties と一致する', () => {
  const check = (node, path) => {
    if (node.type === 'OBJECT') {
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), path);
      for (const [k, v] of Object.entries(node.properties)) check(v, `${path}.${k}`);
    }
    if (node.type === 'ARRAY') check(node.items, `${path}[]`);
  };
  check(videoSchema, 'root');
  assert.deepEqual(Object.keys(videoSchema.properties), ['title', 'transcript']);
});

const good = () => ({
  title: '新製品の発表',
  transcript: [
    {
      start: 80.2,
      end: 84.5,
      speaker: '',
      text: "Today we're unveiling something remarkable.",
      ja: '本日、驚くべきものを発表します。',
    },
    {
      start: 84.6,
      end: 90,
      speaker: '',
      text: 'It took us three years to get the battery right.',
      ja: 'バッテリーを完成させるのに3年かかりました。',
    },
  ],
});
const opts = { start: 80, end: 125 };

test('validateVideoSet は正しい字幕を通す', () => {
  assert.deepEqual(validateVideoSet(good(), opts), []);
});

test('validateVideoSet は区間外の時刻を「先頭から数える」指示付きで弾く', () => {
  const set = good();
  set.transcript[0] = { ...set.transcript[0], start: 0.2, end: 4.5 };
  const errors = validateVideoSet(set, opts);
  assert.ok(errors.some((e) => /区間.*外.*先頭から/.test(e)), errors.join('\n'));
});

test('validateVideoSet は日本語訳の抜けを弾く', () => {
  const set = good();
  delete set.transcript[1].ja;
  assert.match(validateVideoSet(set, opts).join('\n'), /transcript\[1\]\.ja/);
});

test('validateVideoSet は空の字幕・順序の乱れを弾く', () => {
  assert.match(validateVideoSet({ title: 'x', transcript: [] }, opts).join('\n'), /空/);
  const set = good();
  set.transcript.reverse();
  assert.match(validateVideoSet(set, opts).join('\n'), /時系列/);
});

test('resolveSubtitleMode は日本語訳の無い動画で ja を英文のみに落とす', () => {
  const withJa = good().transcript;
  const withoutJa = withJa.map(({ ja, ...rest }) => rest);
  assert.equal(resolveSubtitleMode('ja', withJa), 'ja');
  assert.equal(resolveSubtitleMode('ja', withoutJa), 'en');
  assert.equal(resolveSubtitleMode('none', withoutJa), 'none');
  assert.equal(resolveSubtitleMode('bogus', withJa), 'en');
  assert.equal(resolveSubtitleMode(undefined, withJa), 'en');
});

test('buildGasRequest は正規化した watch URL と整数の区間を送る', () => {
  const req = buildGasRequest({
    token: 't',
    videoId: ID,
    start: 80.4,
    end: 124.2,
    prompt: 'p',
    model: 'm',
  });
  assert.equal(req.videoUrl, `https://www.youtube.com/watch?v=${ID}`);
  assert.equal(req.start, 80);
  assert.equal(req.end, 125);
  assert.equal(req.schema, videoSchema);
});

test('parseGasResponse は成否と再試行の可否を伝える', () => {
  assert.deepEqual(parseGasResponse({ ok: true, text: '{"a":1}' }), { a: 1 });
  assert.throws(() => parseGasResponse({ ok: false, error: '合言葉が一致しません' }), /合言葉/);
  assert.throws(
    () => parseGasResponse({ ok: true, text: 'not json' }),
    (err) => err instanceof GasError && err.retriable,
  );
  assert.throws(
    () => parseGasResponse({ ok: false, error: 'x', retriable: true }),
    (err) => err.retriable === true,
  );
});

const L = (start, end, text, extra = {}) => ({ start, end, speaker: '', text, ...extra });

test('endsSentence は . ? ! と閉じ引用符を文末とし、言いさしは文末としない', () => {
  assert.equal(endsSentence('It works.'), true);
  assert.equal(endsSentence('Really?'), true);
  assert.equal(endsSentence('He said "stop."'), true);
  assert.equal(endsSentence('and then'), false);
  assert.equal(endsSentence('So...'), false);
  assert.equal(endsSentence('Well…'), false);
});

test('groupTranscript は "Hi." だけの行を次の文とつなぐ', () => {
  const groups = groupTranscript([
    L(10, 10.6, 'Hi.', { ja: 'こんにちは。' }),
    L(10.7, 15, "Today I'm going to show you how we built the new battery.", {
      ja: '今日は新しいバッテリーの作り方をお見せします。',
    }),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0], {
    start: 10,
    end: 15,
    speaker: '',
    text: "Hi. Today I'm going to show you how we built the new battery.",
    ja: 'こんにちは。今日は新しいバッテリーの作り方をお見せします。',
  });
});

test('groupTranscript は文の途中では切らず、文末まで待つ', () => {
  const groups = groupTranscript([
    L(0, 4, 'We spent three long years testing every single cell'),
    L(4, 6, 'in the lab.'),
    L(6, 12, 'Then we finally shipped it to customers around the world.'),
  ]);
  assert.deepEqual(
    groups.map((g) => g.text),
    [
      'We spent three long years testing every single cell in the lab.',
      'Then we finally shipped it to customers around the world.',
    ],
  );
  for (const g of groups) assert.ok(endsSentence(g.text));
});

test('groupTranscript は十分な長さの文はそのまま1行にする', () => {
  const lines = [
    L(0, 6, 'This first sentence is already long enough to stand on its own.'),
    L(6, 12, 'And so is this second one, which also has plenty of words.'),
  ];
  assert.deepEqual(groupTranscript(lines), lines);
});

test('groupTranscript は文末が来なくても maxSeconds で切る', () => {
  const lines = Array.from({ length: 8 }, (_, i) => L(i * 5, i * 5 + 5, 'and then we kept going'));
  const groups = groupTranscript(lines, { maxSeconds: 20 });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].end - groups[0].start, 20);
});

test('groupTranscript は最後の短い端切れを1つ前の行に足す', () => {
  const groups = groupTranscript([
    L(0, 6, 'This first sentence is already long enough to stand on its own.'),
    L(6, 7, 'Okay.'),
  ]);
  assert.equal(groups.length, 1);
  assert.match(groups[0].text, /own\. Okay\.$/);
});

test('groupTranscript は端切れを足すと長すぎるなら別の行に残す', () => {
  const groups = groupTranscript(
    [L(0, 18, 'This first sentence is already long enough to stand on its own.'), L(18, 22, 'Okay.')],
    { maxSeconds: 20 },
  );
  assert.deepEqual(
    groups.map((g) => g.text),
    ['This first sentence is already long enough to stand on its own.', 'Okay.'],
  );
});

test('groupTranscript は空の話者を別人として扱わない', () => {
  const [g] = groupTranscript([
    L(0, 1, 'Hi.', { speaker: 'Host' }),
    L(1, 8, "Today we're unveiling something truly remarkable for everyone."),
  ]);
  assert.equal(g.speaker, 'Host');
  assert.equal(g.text, "Hi. Today we're unveiling something truly remarkable for everyone.");
});

test('groupTranscript は話者が替わるとき話者名を本文に残す', () => {
  const [g] = groupTranscript([
    L(0, 1, 'Hi.', { speaker: 'A' }),
    L(1, 2, 'Hello.', { speaker: 'B' }),
    L(2, 8, 'Shall we start the meeting with the quarterly numbers?', { speaker: 'A' }),
  ]);
  assert.equal(g.speaker, '');
  assert.equal(g.text, 'A: Hi. B: Hello. A: Shall we start the meeting with the quarterly numbers?');
});

test('buildVideoPrompt は原則1文ずつ区切り、短い挨拶だけつなぐよう頼む', () => {
  const prompt = buildVideoPrompt({ start: 0, end: 60 });
  assert.match(prompt, /原則1文/);
  assert.match(prompt, /2文以上を1要素にまとめない/);
  assert.match(prompt, /"Hi\."/);
});

test('overlongReason は長すぎる行と、長い文を3つ以上まとめた行を弾く', () => {
  assert.equal(overlongReason('A normal sentence with about twelve words in it, nothing more.'), null);
  assert.equal(overlongReason('Yes. Yes. I know.'), null); // 短い文の連続は許す
  assert.match(
    overlongReason(
      'We went there last weekend. It was a lot of fun for everyone. ' +
        'Then we came home and had dinner with friends.',
    ),
    /3文をまとめています/,
  );
  assert.match(overlongReason(`${'word '.repeat(MAX_LINE_WORDS + 1)}end.`), /長すぎます/);
});

test('validateVideoSet は長すぎる行を弾くが、checkLength: false なら通す', () => {
  const long = `${'word '.repeat(MAX_LINE_WORDS + 5)}end.`;
  const set = { title: 't', transcript: [L(80, 100, long, { ja: 'あ' })] };
  assert.match(validateVideoSet(set, { start: 80, end: 125 }).join('\n'), /長すぎます/);
  assert.deepEqual(validateVideoSet(set, { start: 80, end: 125, checkLength: false }), []);
});

test('buildVideoPrompt は時刻を音声に合わせるよう頼む', () => {
  assert.match(buildVideoPrompt({ start: 0, end: 60 }), /最初の単語が実際に聞こえ始める時刻/);
});

test('splitRange は約1分ずつに分け、短い端切れは1つ前に足す', () => {
  assert.deepEqual(splitRange(80, 260, 60), [
    [80, 140],
    [140, 200],
    [200, 260],
  ]);
  // 最後が 20 秒 (半分未満) なら前に足す
  assert.deepEqual(splitRange(80, 220, 60), [
    [80, 140],
    [140, 220],
  ]);
  // 1分以内ならそのまま1つ
  assert.deepEqual(splitRange(0, 50, 60), [[0, 50]]);
});

test('mergeParts は境目で重なった行を、時刻か文章の一致で1つにする', () => {
  const a = [
    L(80, 100, 'We started this project three years ago.'),
    L(130, 142, 'It took us dozens of failed attempts to get there.'),
  ];
  const b = [
    // 時刻はずれているが、同じ文を次の区間も書いている
    L(145, 150, 'dozens of failed attempts to get there.'),
    L(150, 158, 'Today we are finally ready to show you.'),
  ];
  assert.deepEqual(
    mergeParts([a, b]).map((l) => l.text),
    [
      'We started this project three years ago.',
      'It took us dozens of failed attempts to get there.',
      'Today we are finally ready to show you.',
    ],
  );
});

test('mergeParts は短い文の偶然の一致では捨てない', () => {
  const merged = mergeParts([[L(0, 10, 'Yes.')], [L(60, 61, 'Yes.'), L(61, 65, 'Right.')]]);
  assert.equal(merged.length, 3);
});

test('buildVideoPrompt は分けた区間の境目の扱いを伝える', () => {
  const middle = buildVideoPrompt({ start: 140, end: 200, part: { first: false, last: false } });
  assert.match(middle, /分けたうちの一部/);
  assert.match(middle, /途中の文は含めない/);
  assert.match(middle, new RegExp(`最大${PART_OVERRUN}秒はみ出してよい`));
  const first = buildVideoPrompt({ start: 80, end: 140, part: { first: true, last: false } });
  assert.doesNotMatch(first, /途中の文は含めない/);
  const last = buildVideoPrompt({ start: 200, end: 260, part: { first: false, last: true } });
  assert.doesNotMatch(last, /はみ出してよい/);
  assert.doesNotMatch(buildVideoPrompt({ start: 0, end: 50 }), /区間の境目/);
  const whole = buildVideoPrompt({ start: 0, end: 50, part: { first: true, last: true } });
  assert.doesNotMatch(whole, /区間の境目/);
});

test('rangeParts と halveRange は先頭・末尾の印を正しく受け継ぐ', () => {
  const parts = rangeParts([
    [80, 140],
    [140, 200],
  ]);
  assert.deepEqual(parts, [
    { start: 80, end: 140, part: { first: true, last: false } },
    { start: 140, end: 200, part: { first: false, last: true } },
  ]);
  assert.deepEqual(halveRange(parts[1]), [
    { start: 140, end: 170, part: { first: false, last: false } },
    { start: 170, end: 200, part: { first: false, last: true } },
  ]);
  const [a, b] = halveRange({ start: 0, end: 60, part: { first: true, last: true } });
  assert.deepEqual([a.part, b.part], [
    { first: true, last: false },
    { first: false, last: true },
  ]);
});

test('runHalving は答えが切れたら半分に分けてやり直し、順番どおりに返す', async () => {
  const tried = [];
  const results = await runHalving(
    [1, 2, 3, 4, 5, 6, 7, 8],
    async (items) => {
      tried.push(items.length);
      if (items.length > 2) throw new GasError('生成が完了しませんでした (finishReason: MAX_TOKENS)');
      return items.join('');
    },
    {
      split: (items) => [items.slice(0, items.length / 2), items.slice(items.length / 2)],
      canSplit: (items) => items.length > 1,
    },
  );
  assert.deepEqual(results, ['12', '34', '56', '78']);
  assert.deepEqual(tried, [8, 4, 2, 2, 4, 2, 2]);
});

test('runHalving は切れた以外のエラーや、もう分けられないときはそのまま投げる', async () => {
  const other = () => Promise.reject(new GasError('合言葉が一致しません'));
  const opts = { split: (x) => [x, x], canSplit: () => true };
  await assert.rejects(runHalving(1, other, opts), /合言葉/);
  const truncated = () => Promise.reject(new GasError('finishReason: MAX_TOKENS'));
  await assert.rejects(runHalving(1, truncated, { ...opts, canSplit: () => false }), /MAX_TOKENS/);
  assert.equal(isTruncated(new Error('x (finishReason: MAX_TOKENS)')), true);
  assert.equal(isTruncated(new Error('Gemini API 429')), false);
});

test('validateVideoSet は endSlack の分だけ区間の終わりのはみ出しを許す', () => {
  const set = { title: 't', transcript: [L(190, 210, 'a.', { ja: 'あ' })] };
  assert.notDeepEqual(validateVideoSet(set, { start: 140, end: 200 }), []);
  assert.deepEqual(validateVideoSet(set, { start: 140, end: 200, endSlack: PART_OVERRUN }), []);
});

test('currentLineIndex は再生位置の行を返し、行の間では直前の行のまま', () => {
  const lines = [L(80, 85, 'a.'), L(90, 95, 'b.'), L(100, 105, 'c.')];
  assert.equal(currentLineIndex(lines, 70), -1);
  assert.equal(currentLineIndex(lines, 80), 0);
  assert.equal(currentLineIndex(lines, 87), 0);
  assert.equal(currentLineIndex(lines, 92), 1);
  assert.equal(currentLineIndex(lines, 200), 2);
});

test('cachedRun は終わった分を保存し、次は頼まずにその結果を返す', async () => {
  const store = {};
  const calls = [];
  const run = cachedRun(
    async (p) => {
      calls.push(p.start);
      return `set ${p.start}`;
    },
    { keyOf: aiPieceKey, get: (k) => store[k], set: (k, v) => (store[k] = v) },
  );
  assert.equal(await run({ start: 80, end: 140 }), 'set 80');
  assert.equal(await run({ start: 80, end: 140 }), 'set 80');
  assert.deepEqual(calls, [80]);
  assert.deepEqual(store, { '80-140': 'set 80' });
});

test('cachedRun は切れた部分を覚え、次はすぐ「切れた」として返す (失敗は保存しない)', async () => {
  const store = {};
  let calls = 0;
  const opts = { keyOf: aiPieceKey, get: (k) => store[k], set: (k, v) => (store[k] = v) };
  const truncating = cachedRun(async () => {
    calls++;
    throw new GasError('finishReason: MAX_TOKENS');
  }, opts);
  await assert.rejects(truncating({ start: 0, end: 60 }), (err) => isTruncated(err));
  assert.deepEqual(store['0-60'], { split: true });
  await assert.rejects(truncating({ start: 0, end: 60 }), (err) => isTruncated(err));
  assert.equal(calls, 1, '2回目は Gemini に頼まない');

  const failing = cachedRun(async () => {
    throw new GasError('合言葉が一致しません');
  }, opts);
  await assert.rejects(failing({ start: 60, end: 120 }), /合言葉/);
  assert.equal(store['60-120'], undefined);
});

test('runHalving + cachedRun で、再開時は前回分けた部分から続く', async () => {
  const store = {};
  const opts = { keyOf: (x) => x.join(','), get: (k) => store[k], set: (k, v) => (store[k] = v) };
  const split = (x) => [x.slice(0, x.length / 2), x.slice(x.length / 2)];
  const canSplit = (x) => x.length > 1;
  // 1回目: 2つより大きいと切れ、[3,4] を頼んだところでアプリが閉じられた
  let sent = [];
  const first = cachedRun(async (x) => {
    sent.push(x.join(''));
    if (x.length > 2) throw new GasError('MAX_TOKENS');
    if (x[0] === 3) throw new Error('アプリが閉じられた');
    return x.join('');
  }, opts);
  await assert.rejects(runHalving([1, 2, 3, 4], first, { split, canSplit }), /閉じられた/);
  assert.deepEqual(sent, ['1234', '12', '34']);
  // 2回目: 1234 は前回切れたのですぐ分け、12 は保存済み。頼むのは 34 だけ
  sent = [];
  const second = cachedRun(async (x) => {
    sent.push(x.join(''));
    if (x.length > 2) throw new GasError('MAX_TOKENS');
    return x.join('');
  }, opts);
  assert.deepEqual(await runHalving([1, 2, 3, 4], second, { split, canSplit }), ['12', '34']);
  assert.deepEqual(sent, ['34']);
});

test('作成の鍵は、同じ入力なら同じ・違えば違う', () => {
  const cues = [
    { start: 80, end: 82, text: 'a' },
    { start: 82, end: 85, text: 'b' },
  ];
  assert.equal(captionJobKey('v', cues), captionJobKey('v', cues.map((c) => ({ ...c }))));
  assert.notEqual(captionJobKey('v', cues), captionJobKey('v', cues.slice(0, 1)));
  assert.notEqual(aiJobKey('v', 80, 140), aiJobKey('v', 80, 141));
  assert.equal(capPieceKey(cues), '80+2');
});

test('mapPool は同時に limit 件まで走らせ、結果は元の順に返す', async () => {
  let running = 0;
  let peak = 0;
  const results = await mapPool([30, 10, 20, 5, 15], 3, async (ms, i) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, ms));
    running--;
    return `#${i}`;
  });
  assert.deepEqual(results, ['#0', '#1', '#2', '#3', '#4']);
  assert.equal(peak, 3);
});

test('mapPool は失敗したら新しい分を始めず、走っている分を待ってから最初の失敗を投げる', async () => {
  const finished = [];
  await assert.rejects(
    mapPool([1, 2, 3, 4, 5], 2, async (n) => {
      await new Promise((r) => setTimeout(r, n === 2 ? 30 : 5));
      if (n === 1) throw new Error('1 が失敗');
      finished.push(n);
    }),
    /1 が失敗/,
  );
  // 1 と同時に走っていた 2 は最後まで終わり (途中経過の保存が済む)、3 以降は始まらない
  assert.deepEqual(finished, [2]);
});

test('videoConfig の既定は、字幕ファイル用に速いモデル、同時3件', () => {
  const cfg = videoConfig({});
  assert.equal(cfg.captionModel, 'gemini-flash-lite-latest');
  assert.equal(cfg.concurrency, 3);
});

test('findYouTubeUrl は共有で届いた文の中から YouTube の URL を探す', () => {
  assert.equal(
    findYouTubeUrl('', 'Great talk https://youtu.be/dQw4w9WgXcQ?si=abc via YouTube'),
    'https://youtu.be/dQw4w9WgXcQ?si=abc',
  );
  const watch = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  assert.equal(findYouTubeUrl(watch), watch);
  assert.equal(findYouTubeUrl('no url here', 'https://example.com/x'), null);
  assert.equal(findYouTubeUrl(undefined, null), null);
});

test('splitFilled は [[語]] を聞き取った語、[[?語]] を推測の語として切り出す', () => {
  assert.deepEqual(splitFilled('That was [[damn]] good, [[?hell]] yes.'), [
    { text: 'That was ', filled: false },
    { text: 'damn', filled: true, guessed: false },
    { text: ' good, ', filled: false },
    { text: 'hell', filled: true, guessed: true },
    { text: ' yes.', filled: false },
  ]);
  assert.deepEqual(splitFilled('No masks here.'), [{ text: 'No masks here.', filled: false }]);
  assert.deepEqual(splitFilled('[[damn]]'), [{ text: 'damn', filled: true, guessed: false }]);
});

test('quotaMessage は待っても直らない上限だけを見分け、parseGasResponse は再試行させない', () => {
  const cap =
    'Gemini API 429: { "error": { "code": 429, "message": "Your project has exceeded its monthly ' +
    'spending cap. Please go to AI Studio", "status": "RESOURCE_EXHAUSTED" } }';
  assert.match(quotaMessage(cap), /利用額が上限/);
  const daily = 'Gemini API 429: GenerateRequestsPerDayPerProjectPerModel-FreeTier';
  assert.match(quotaMessage(daily), /今日/);
  assert.equal(quotaMessage('Gemini API 429: GenerateRequestsPerMinutePerProjectPerModel'), null);
  assert.throws(
    () => parseGasResponse({ ok: false, error: cap, retriable: true }),
    (err) => err instanceof GasError && !err.retriable && /ai\.studio\/spend/.test(err.message),
  );
});
