/**
 * 動画の字幕から「覚えておくと聞きやすくなるコロケーション」を選ぶ。DOM も browser API も
 * 触らない — test/phrases.test.mjs が Node からそのまま import する。
 *
 * Gemini には字幕の英文だけを渡し (動画は付けない)、フレーズ・意味・聞こえ方のコツと、
 * 字幕に実際に出てくる形 (forms) を答えさせる。どの文に出てくるかは Gemini に数えさせず、
 * forms を字幕から探して決める (数え間違いが起きないように)。
 */

/** 選ばせる数。少なすぎれば作り直させる (最後の試行では1つでも受け入れる)。 */
export const PHRASE_COUNT = { min: 5, max: 8 };

/** 字幕の文から、補った伏せ字の印 [[語]] / [[?語]] を外す。 */
function plain(text) {
  return String(text ?? '').replace(/\[\[\??(.+?)\]\]/g, '$1');
}

/** 照合用: 小文字にし、アポストロフィ以外の記号を空白にする。前後にも空白を付ける。 */
function normalize(text) {
  const words = plain(text)
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim();
  return ` ${words} `;
}

/** forms のどれかを含む文の番号。語の途中では当てない ("go" が "going" に当たらない)。 */
export function findPhraseLines(lines, forms) {
  const needles = (forms ?? []).map(normalize).filter((f) => f.trim());
  const found = [];
  lines.forEach((line, i) => {
    const text = normalize(line.text);
    if (needles.some((n) => text.includes(n))) found.push(i);
  });
  return found;
}

/**
 * プロンプトに載せる字幕の文字数の上限。GAS は 60000 字を超えるプロンプトを受け付けない
 * (MAX_PROMPT_CHARS) ので、説明文と前回の問題点の分を残しておく。
 */
export const PHRASE_SOURCE_CHARS = 45000;

/**
 * 長い動画の字幕を上限に収める。先頭から切ると前半の表現ばかりになるので、全体から
 * 均等に文を抜き出す (文の途中では切らない。コロケーションは文の中にあるため)。
 */
export function sampleLines(texts, budget = PHRASE_SOURCE_CHARS) {
  const total = texts.reduce((sum, t) => sum + t.length + 1, 0);
  if (total <= budget) return { texts, sampled: false };
  const ratio = budget / total;
  const kept = [];
  let used = 0;
  let acc = 0;
  for (const text of texts) {
    acc += ratio;
    if (acc < 1) continue;
    acc -= 1;
    if (used + text.length + 1 > budget) break;
    kept.push(text);
    used += text.length + 1;
  }
  return { texts: kept, sampled: true };
}

export function buildPhrasePrompt({ transcript, feedback = [] }) {
  const source = sampleLines(transcript.map((line) => plain(line.text)));
  const lines = [
    'あなたは日本人英語学習者のためのリスニング講師です。',
    '下は YouTube 動画の英語字幕です。この動画を聞き取りやすくするために、',
    `先に覚えておくとよいコロケーション (語の決まった組み合わせ) を ${PHRASE_COUNT.min}〜` +
      `${PHRASE_COUNT.max} 個選び、JSON で答えてください。`,
    '',
    '## 選び方',
    '- **この動画の中で2回以上出てくるもの**を優先する。次に、速く話されると音がつながったり' +
      '弱くなったりして聞き取りにくいものを優先する。',
    '- 2〜4語のまとまり: 句動詞 (figure out)、決まった言い回し (end up ~ing)、' +
      'よく使う組み合わせ (make sense)、会話の決まり文句 (I mean, kind of) など。',
    '- 1語だけのもの、固有名詞、the / a だけが違うものは選ばない。同じものを重ねて選ばない。',
    '',
    '## 各項目',
    '- phrase: 見出しの形 (例: "end up ~ing", "figure out")。',
    '- ja: この動画での意味を、短い日本語で (25字以内)。',
    '- sound: 聞こえ方のコツを日本語で (40字以内)。音のつながり・弱形・脱落を、' +
      'カタカナも使って具体的に (例: "going to は「ガナ」のように縮まる")。',
    '- forms: 字幕の中に**そのままの綴りで出てくる形**をすべて (活用形も別々に。例: ' +
      '["figure out", "figured out", "figuring out"])。間に語が挟まる形 (figure it out) は、' +
      '挟まった形のまま書く。字幕に無い形は書かない。',
  ];
  if (feedback.length) {
    lines.push(
      '',
      '## 前回の出力の問題点',
      '前回の出力は次の理由で使えませんでした。直したうえで全体を出力し直してください。',
      ...feedback.map((f) => `- ${f}`),
    );
  }
  lines.push('', '## 字幕');
  if (source.sampled) {
    lines.push('(長い動画のため、字幕全体から均等に抜き出した文だけを載せています)');
  }
  lines.push(...source.texts);
  return lines.join('\n');
}

const str = (description) => ({ type: 'STRING', description });

export const phraseSchema = {
  type: 'OBJECT',
  properties: {
    phrases: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          phrase: str('見出しの形'),
          ja: str('この動画での意味'),
          sound: str('聞こえ方のコツ'),
          forms: { type: 'ARRAY', items: { type: 'STRING' }, description: '字幕に出てくる形' },
        },
        required: ['phrase', 'ja', 'sound', 'forms'],
        propertyOrdering: ['phrase', 'ja', 'sound', 'forms'],
      },
    },
  },
  required: ['phrases'],
};

/**
 * Gemini の答えから、字幕に実際に出てくるフレーズだけを残す。
 * errors は作り直しのときにプロンプトへ添える文言。strict が false (最後の試行) なら、
 * 数が足りなくても1つあれば受け入れる。
 */
export function checkPhrases(set, transcript, { strict = true } = {}) {
  const raw = Array.isArray(set?.phrases) ? set.phrases : [];
  const errors = [];
  const seen = new Set();
  const phrases = [];
  raw.forEach((p, i) => {
    const phrase = String(p?.phrase ?? '').trim();
    const ja = String(p?.ja ?? '').trim();
    const sound = String(p?.sound ?? '').trim();
    const forms = (Array.isArray(p?.forms) ? p.forms : []).map((f) => String(f).trim());
    if (!phrase || !ja || !sound) {
      errors.push(`phrases[${i}] の phrase / ja / sound に空のものがあります`);
      return;
    }
    if (seen.has(phrase.toLowerCase())) return;
    if (!findPhraseLines(transcript, forms).length) {
      errors.push(
        `"${phrase}" の forms (${forms.join(', ') || 'なし'}) が字幕に見つかりません。` +
          '字幕にそのままの綴りで出てくる形を書いてください',
      );
      return;
    }
    seen.add(phrase.toLowerCase());
    phrases.push({ phrase, ja, sound, forms: forms.filter(Boolean) });
  });
  const kept = phrases.slice(0, PHRASE_COUNT.max);
  if (strict && kept.length < PHRASE_COUNT.min) {
    const need = `${PHRASE_COUNT.min} 個以上`;
    errors.unshift(`字幕に出てくるフレーズが ${kept.length} 個しかありません (${need})`);
    return { phrases: kept, errors };
  }
  if (!kept.length) {
    return { phrases: kept, errors: ['字幕に出てくるフレーズがありません', ...errors] };
  }
  return { phrases: kept, errors: [] };
}
