import { initSpeech, isSupported, speak, stop } from './speech.js';
import { diffWords } from './diff.js';
import {
  loadAnswers,
  saveAnswers,
  scoreChoices,
  countWords,
  buildSubmission,
  issueUrl,
  loadDraft,
  saveDraft,
  loadSent,
  saveSent,
  clearSent,
  loadPendingGeneration,
  savePendingGeneration,
  clearPendingGeneration,
  loadVideoConnection,
  saveVideoConnection,
  loadVideoLibrary,
  saveVideoEntry,
  removeVideoEntry,
  loadSubtitleMode,
  saveSubtitleMode,
  loadLastVideoId,
  saveLastVideoId,
  loadAutoScroll,
  saveAutoScroll,
  loadVideoSource,
  saveVideoSource,
  loadRowPlayMode,
  saveRowPlayMode,
  loadCaptionFile,
  saveCaptionFile,
  loadVideoJob,
  startVideoJob,
  saveVideoJobPiece,
  clearVideoJob,
} from './store.js';
import {
  TOEIC_MIN,
  TOEIC_MAX,
  buildPayload,
  isEmptyPayload,
  isApplied,
  normalizeTopicInput,
  pendingChanges,
  renderSettingsBody,
  settingsIssueUrl,
  topicKey,
  generateIssueUrl,
} from './settings.js';
// バンド定義は生成プロンプトが使うものと同じ実体 (二重管理を避ける)。
import { levelProfile } from './level.js';
import { fetchFromGitHub, fetchSetFile, RateLimitError } from './github.js';
import {
  buildGasRequest,
  buildVideoPrompt,
  checkRange,
  currentLineIndex,
  findYouTubeUrl,
  formatTime,
  GasError,
  groupTranscript,
  aiJobKey,
  aiPieceKey,
  cachedRun,
  capPieceKey,
  captionJobKey,
  halveRange,
  isLastPart,
  isTruncated,
  mapPool,
  mergeParts,
  PART_OVERRUN,
  rangeParts,
  runHalving,
  splitRange,
  parseGasResponse,
  parseTime,
  parseYouTubeUrl,
  resolveSubtitleMode,
  SUBTITLE_MODES,
  splitFilled,
  validateVideoSet,
  videoConfig,
  videoLabel,
} from './video.js';
import { createPlayer } from './youtube.js';
import { buildPhrasePrompt, checkPhrases, findPhraseLines, phraseSchema } from './phrases.js';
import {
  alignSentences,
  buildCaptionPrompt,
  buildCaptionRequest,
  cuesInRange,
  cuesToExtend,
  buildMaskPrompt,
  countMasked,
  fillMasks,
  maskSchema,
  parseCaptions,
  splitCues,
  toTranscript,
  validateCaptionSet,
} from './captions.js';

const state = { config: null, index: null, topics: [], setId: null, day: null, answers: null, tab: null };

const $ = (sel) => document.querySelector(sel);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

let toastTimer;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 1800);
}

function persist() {
  saveAnswers(state.setId, state.answers);
}

/* ---------- shared question rendering ---------- */

/**
 * `bind` で解答の置き場所を差し替えられる。既定はその日のセットの解答
 * (動画タブは自分の保存先を渡す)。
 */
function renderChoiceQuestions(section, questions, bind = dayAnswerBinding(section)) {
  const list = el('ol', { class: 'questions' });

  for (const q of questions) {
    const item = el('li');
    item.append(el('p', { class: 'qprompt' }, q.prompt));

    const explanation = el('p', { class: 'explanation hidden' }, q.explanation);
    const labels = q.choices.map((choice, i) => {
      const input = el('input', {
        type: 'radio',
        name: `${section}-${q.id}`,
        value: String(i),
      });
      input.checked = bind.get(q.id) === i;
      input.addEventListener('change', () => {
        bind.set(q.id, i);
        mark();
      });
      return el('label', { class: 'choice' }, input, el('span', {}, choice));
    });

    // Feedback is immediate: choice questions have an objective answer, so
    // there is nothing to gain by making the learner wait for grading.
    function mark() {
      const picked = bind.get(q.id);
      labels.forEach((label, i) => {
        label.classList.toggle('correct', picked !== undefined && i === q.answer);
        label.classList.toggle('wrong', picked === i && i !== q.answer);
      });
      explanation.classList.toggle('hidden', picked === undefined);
    }
    mark();

    item.append(...labels, explanation);
    list.append(item);
  }

  return list;
}

function dayAnswerBinding(section) {
  return {
    get: (id) => state.answers[section][id],
    set: (id, value) => {
      state.answers[section][id] = value;
      persist();
      updateScore();
    },
  };
}

function updateScore() {
  for (const section of ['listening', 'reading']) {
    const node = document.querySelector(`[data-score="${section}"]`);
    if (!node || !state.day[section]) continue;
    const { correct, total } = scoreChoices(state.day[section].questions, state.answers[section]);
    node.textContent = `${correct} / ${total}`;
    node.classList.toggle('done', correct === total);
  }
}

function speechControls(getText, { rate }) {
  const rateInput = el('input', {
    type: 'range',
    min: '0.6',
    max: '1.3',
    step: '0.05',
    value: String(rate),
    'aria-label': '再生速度',
  });
  const rateLabel = el('span', { class: 'meta' }, `${Number(rate).toFixed(2)}x`);
  rateInput.addEventListener('input', () => {
    rateLabel.textContent = `${Number(rateInput.value).toFixed(2)}x`;
  });

  const play = el(
    'button',
    {
      class: 'btn primary',
      onclick: () =>
        speak(getText(), {
          rate: Number(rateInput.value),
          lang: state.config.speech.lang,
        }).catch((e) => toast(e.message ?? '再生できませんでした')),
    },
    '▶ 再生',
  );

  return el(
    'div',
    { class: 'controls' },
    play,
    el('button', { class: 'btn small', onclick: stop }, '■ 停止'),
    rateInput,
    rateLabel,
  );
}

/* ---------- panels ---------- */

function listeningPanel(day) {
  const section = day.listening;
  const card = el('div', { class: 'card' });
  const script = el('p', { class: 'script hidden' }, section.script);

  card.append(
    el(
      'h2',
      {},
      section.title,
      ' ',
      el('span', { class: 'score', 'data-score': 'listening' }, ''),
    ),
    speechControls(() => section.script, { rate: state.config.speech.defaultRate }),
    el(
      'button',
      {
        class: 'btn small',
        onclick: (e) => {
          script.classList.toggle('hidden');
          e.target.textContent = script.classList.contains('hidden')
            ? 'スクリプトを表示'
            : 'スクリプトを隠す';
        },
      },
      'スクリプトを表示',
    ),
    script,
    el('h3', {}, '設問'),
    renderChoiceQuestions('listening', section.questions),
  );
  return card;
}

function dictationPanel(day) {
  const card = el('div', { class: 'card' });
  card.append(el('h2', {}, 'ディクテーション'), el('p', { class: 'meta' }, '聞こえた文をそのまま入力し、「答え合わせ」で照合します。'));

  const list = el('ol', { class: 'questions' });
  for (const sentence of day.dictation.sentences) {
    const item = el('li');
    const input = el('textarea', { rows: '2', placeholder: '聞こえた文を入力' });
    input.value = state.answers.dictation[sentence.id] ?? '';
    input.addEventListener('input', () => {
      state.answers.dictation[sentence.id] = input.value;
      persist();
    });

    const result = el('div', { class: 'diff hidden' });
    const hint = el('p', { class: 'explanation hidden' }, sentence.hint);

    const check = el(
      'button',
      {
        class: 'btn small',
        onclick: () => {
          const { ops, matched, total } = diffWords(sentence.text, input.value);
          result.replaceChildren(
            el('p', { class: 'score' }, `${matched} / ${total} 語一致`),
            el(
              'p',
              {},
              ops.map((op) =>
                op.type === 'same'
                  ? el('span', {}, `${op.word} `)
                  : op.type === 'missing'
                    ? el('del', {}, `${op.word} `)
                    : el('ins', {}, `${op.word} `),
              ),
            ),
            el('p', { class: 'explanation' }, `正解: ${sentence.text}`),
          );
          result.classList.remove('hidden');
          hint.classList.remove('hidden');
        },
      },
      '答え合わせ',
    );

    item.append(
      el(
        'div',
        { class: 'controls' },
        el(
          'button',
          {
            class: 'btn primary small',
            onclick: () =>
              speak(sentence.text, {
                rate: state.config.speech.dictationRate,
                lang: state.config.speech.lang,
              }).catch((e) => toast(e.message ?? '再生できませんでした')),
          },
          '▶ この文を再生',
        ),
        el(
          'button',
          {
            class: 'btn small',
            onclick: () =>
              speak(sentence.text, { rate: 0.65, lang: state.config.speech.lang }).catch(() => {}),
          },
          '🐢 ゆっくり',
        ),
        check,
      ),
      input,
      result,
      hint,
    );
    list.append(item);
  }

  card.append(list);
  return card;
}

function readingPanel(day) {
  const section = day.reading;
  const card = el('div', { class: 'card' });
  const glossary = el(
    'table',
    { class: 'glossary hidden' },
    (section.glossary ?? []).map((g) => el('tr', {}, el('td', {}, g.word), el('td', {}, g.meaning))),
  );

  card.append(
    el('h2', {}, 'リーディング ', el('span', { class: 'score', 'data-score': 'reading' }, '')),
    el('p', { class: 'passage' }, section.passage),
    section.glossary?.length
      ? el(
          'button',
          {
            class: 'btn small',
            onclick: (e) => {
              glossary.classList.toggle('hidden');
              e.target.textContent = glossary.classList.contains('hidden')
                ? '語注を表示'
                : '語注を隠す';
            },
          },
          '語注を表示',
        )
      : null,
    glossary,
    el('h3', {}, '設問'),
    renderChoiceQuestions('reading', section.questions),
  );
  return card;
}

function writingPanel(day) {
  const section = day.writing;
  const [min, max] = section.words;
  const card = el('div', { class: 'card' });

  const counter = el('p', { class: 'wordcount' }, '');
  const input = el('textarea', { rows: '10', placeholder: 'Write your answer in English.' });
  input.value = state.answers.writing ?? '';

  function refresh() {
    const n = countWords(input.value);
    counter.textContent = `${n} words (目標 ${min}〜${max})`;
    counter.classList.toggle('out', n > 0 && (n < min || n > max));
  }
  input.addEventListener('input', () => {
    state.answers.writing = input.value;
    persist();
    refresh();
  });
  refresh();

  const model = el('div', { class: 'hidden' }, el('p', { class: 'passage' }, section.modelAnswer));

  card.append(
    el('h2', {}, '英作文'),
    el('p', { class: 'qprompt' }, section.prompt),
    el(
      'ul',
      { class: 'explanation' },
      section.keyPoints.map((p) => el('li', {}, p)),
    ),
    input,
    counter,
    el(
      'button',
      {
        class: 'btn small',
        onclick: (e) => {
          model.classList.toggle('hidden');
          e.target.textContent = model.classList.contains('hidden')
            ? '模範解答を表示'
            : '模範解答を隠す';
        },
      },
      '模範解答を表示',
    ),
    model,
  );
  return card;
}

function reviewPanel(day) {
  const card = el('div', { class: 'card' });
  const submission = () => buildSubmission(day, state.answers, state.setId);
  const preview = el('textarea', { rows: '14', readonly: 'readonly' });
  preview.value = submission();

  card.append(
    el('h2', {}, 'Claude に採点してもらう'),
    el(
      'p',
      { class: 'meta' },
      'ディクテーションと英作文は自動採点できません。下の内容を Claude に渡すと、採点・添削・次の学習ポイントが返ってきます。',
    ),
    el(
      'div',
      { class: 'controls' },
      el(
        'button',
        {
          class: 'btn primary',
          onclick: async () => {
            preview.value = submission();
            try {
              await navigator.clipboard.writeText(preview.value);
              toast('コピーしました');
            } catch {
              preview.select();
              toast('選択しました。手動でコピーしてください');
            }
          },
        },
        '解答をコピー',
      ),
      state.config.repo
        ? el(
            'a',
            {
              class: 'btn',
              target: '_blank',
              rel: 'noopener',
              href: issueUrl(state.config.repo, day, submission(), state.setId),
              onclick: (e) => {
                e.currentTarget.href = issueUrl(
                  state.config.repo,
                  day,
                  submission(),
                  state.setId,
                );
              },
            },
            'GitHub Issue で提出',
          )
        : null,
      el(
        'button',
        {
          class: 'btn small',
          onclick: () => {
            preview.value = submission();
            toast('更新しました');
          },
        },
        '再読み込み',
      ),
    ),
    preview,
  );
  return card;
}

function settingsPanel() {
  const draft = loadDraft();
  const current = state.config.level.toeic;
  const frag = document.createDocumentFragment();

  const persistDraft = () => saveDraft(draft);

  /* ---- レベル ---- */
  const scoreLabel = el('span', { class: 'score' }, '');
  const bandBox = el('div', { class: 'explanation' });
  const slider = el('input', {
    type: 'range',
    min: String(TOEIC_MIN),
    max: String(TOEIC_MAX),
    step: '10',
    'aria-label': '目標TOEICスコア',
  });
  slider.value = String(draft.toeic ?? current);

  function refreshLevel() {
    const score = Number(slider.value);
    const profile = levelProfile(score);
    scoreLabel.textContent = `TOEIC ${score}`;
    scoreLabel.classList.toggle('done', score !== current);
    bandBox.replaceChildren(
      el('div', {}, `CEFR ${profile.cefr}`),
      el('div', {}, `語彙: ${profile.vocabulary}`),
      el('div', {}, `文長・構文: ${profile.sentence}`),
      el('div', {}, `話速: ${profile.speech}`),
    );
    draft.toeic = score === current ? null : score;
    persistDraft();
    refreshApply();
  }
  slider.addEventListener('input', refreshLevel);

  frag.append(
    el(
      'div',
      { class: 'card' },
      el('h2', {}, 'レベル ', scoreLabel),
      el('p', { class: 'meta' }, `現在の設定: TOEIC ${current} — 変更は次回の生成分から反映されます。`),
      el('div', { class: 'controls' }, slider),
      bandBox,
    ),
  );

  /* ---- テーマ ---- */
  const labelInput = el('input', { type: 'text', placeholder: '深海探査', 'aria-label': 'テーマ (日本語)' });
  const enInput = el('input', { type: 'text', placeholder: 'deep-sea exploration (省略可)', 'aria-label': 'テーマ (英語)' });
  const queue = el('ul', { class: 'topic-queue' });

  function addFromForm() {
    const topic = normalizeTopicInput(labelInput.value, enInput.value);
    if (!topic) return toast('テーマを入力してください');
    const known = state.topics.some(
      (t) => t.label === topic.label || (topic.en && topicKey(t) === topicKey(topic)),
    );
    if (known) return toast('すでに登録されています');
    if (draft.addTopics.some((t) => t.label === topic.label)) return toast('追加予定にあります');
    draft.addTopics.push(topic);
    labelInput.value = '';
    enInput.value = '';
    persistDraft();
    refreshQueue();
    refreshApply();
  }

  function refreshQueue() {
    queue.replaceChildren(
      ...draft.addTopics.map((topic, i) =>
        el(
          'li',
          {},
          el('span', {}, topic.label),
          el('span', { class: 'meta' }, topic.en ? topic.en : '英語フレーズは自動で補われます'),
          el(
            'button',
            {
              class: 'btn small',
              'aria-label': `${topic.label} を取り消す`,
              onclick: () => {
                draft.addTopics.splice(i, 1);
                persistDraft();
                refreshQueue();
                refreshApply();
              },
            },
            '取消',
          ),
        ),
      ),
    );
    queue.classList.toggle('hidden', draft.addTopics.length === 0);
  }

  labelInput.addEventListener('keydown', (e) => e.key === 'Enter' && addFromForm());
  enInput.addEventListener('keydown', (e) => e.key === 'Enter' && addFromForm());

  const known = el(
    'details',
    {},
    el('summary', { class: 'meta' }, `登録済みのテーマ ${state.topics.length} 件`),
    el(
      'table',
      { class: 'glossary' },
      [...state.topics]
        .sort((a, b) => (a.usedCount ?? 0) - (b.usedCount ?? 0))
        .map((t) =>
          el(
            'tr',
            {},
            el('td', {}, t.label),
            el('td', { class: 'meta' }, t.en),
            el('td', { class: 'meta' }, t.usedCount ? `${t.usedCount}回` : '未出題'),
          ),
        ),
    ),
  );

  frag.append(
    el(
      'div',
      { class: 'card' },
      el('h2', {}, 'テーマ'),
      el(
        'p',
        { class: 'meta' },
        '興味のあるワードを足すと、以降の問題からランダムに選ばれます。英語フレーズを省くと Gemini が訳して補います。',
      ),
      el('div', { class: 'controls topic-form' }, labelInput, enInput, el('button', { class: 'btn', onclick: addFromForm }, '追加')),
      queue,
      known,
    ),
  );

  /* ---- 反映 ---- */
  const summary = el('div', {});
  const actions = el('div', { class: 'controls' });
  const sentNote = el('p', { class: 'explanation hidden' });

  function refreshApply() {
    const payload = buildPayload(draft);
    const empty = isEmptyPayload(payload);

    summary.replaceChildren(
      empty
        ? el('p', { class: 'meta' }, '変更はありません。')
        : el(
            'ul',
            {},
            payload.toeic !== undefined
              ? el('li', {}, `目標レベル: TOEIC ${current} → ${payload.toeic}`)
              : null,
            ...(payload.addTopics ?? []).map((t) => el('li', {}, `テーマ追加: ${t.label}`)),
          ),
    );

    const body = empty ? '' : renderSettingsBody(payload, { toeic: current });
    actions.replaceChildren(
      state.config.repo
        ? el(
            'a',
            {
              class: `btn primary${empty ? ' disabled' : ''}`,
              target: '_blank',
              rel: 'noopener',
              href: empty ? '#' : settingsIssueUrl(state.config.repo, payload, { toeic: current }),
              onclick: (e) => {
                if (empty) return e.preventDefault();
                // Issue を開いた時点で「送信済み」とみなす。実際に反映されたかは
                // 次回読み込み時に data/*.json と突き合わせて判定する。
                saveSent(payload);
                refreshSent();
              },
            },
            'GitHub Issue で送信',
          )
        : null,
      el(
        'button',
        {
          class: 'btn small',
          onclick: async () => {
            if (empty) return toast('変更はありません');
            try {
              await navigator.clipboard.writeText(body);
              toast('コピーしました');
            } catch {
              toast('コピーできませんでした');
            }
          },
        },
        '内容をコピー',
      ),
      draft.toeic !== null || draft.addTopics.length
        ? el(
            'button',
            {
              class: 'btn small',
              onclick: () => {
                draft.toeic = null;
                draft.addTopics = [];
                slider.value = String(current);
                persistDraft();
                refreshLevel();
                refreshQueue();
              },
            },
            '下書きを破棄',
          )
        : null,
    );
  }

  function refreshSent() {
    const sent = loadSent();
    if (!sent) return sentNote.classList.add('hidden');
    if (isApplied(sent, { config: state.config, topics: state.topics })) {
      clearSent();
      return sentNote.classList.add('hidden');
    }
    const pending = pendingChanges(sent, { config: state.config, topics: state.topics });
    const parts = [
      pending.toeic !== null ? `TOEIC ${pending.toeic}` : null,
      ...pending.topics.map((t) => t.label),
    ].filter(Boolean);
    sentNote.textContent = `送信済み・反映待ち: ${parts.join(' / ')} — Actions が処理すると Issue にコメントが付き、次回このページを開いた時点でこの表示は消えます。`;
    sentNote.classList.remove('hidden');
  }

  frag.append(
    el('div', { class: 'card' }, el('h2', {}, '変更を反映する'), summary, actions, sentNote),
  );

  refreshLevel();
  refreshQueue();
  refreshSent();
  return frag;
}

/* ---------- 問題作成 ---------- */

/**
 * 生成は Actions 側で走るので、アプリは「Issue を出す → 新しいセットが
 * 増えるまで待つ → 出来たら開く」という形で追いかける。待機状態は
 * localStorage に置き、GitHub アプリへ移動して戻っても再開できるようにする。
 */
const generation = { running: false, message: '', error: '', listeners: new Set() };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function notifyGeneration() {
  for (const fn of generation.listeners) fn();
}

function setGenerationState({ message = '', error = '' }) {
  generation.message = message;
  generation.error = error;
  notifyGeneration();
}

async function pollForNewSet() {
  const pending = loadPendingGeneration();
  if (!pending || generation.running || !state.config.repo) return;

  generation.running = true;
  // 生成は 1 分前後かかる。無認証の GitHub API は 1 時間 60 回までなので、
  // 短い間隔で叩かず、最初だけ長めに待つ。
  const INTERVAL = 8000;
  const ATTEMPTS = 20;

  try {
    for (let i = 0; i < ATTEMPTS; i++) {
      if (!loadPendingGeneration()) return; // 待機を取り消された
      const waited = Math.round((Date.now() - pending.startedAt) / 1000);
      setGenerationState({ message: `作成中… (${waited}秒経過 / 目安1〜2分)` });
      await sleep(i === 0 ? 15000 : INTERVAL);
      if (!loadPendingGeneration()) return;

      let index;
      try {
        index = await fetchFromGitHub(state.config.repo, 'data/index.json');
      } catch (err) {
        if (err instanceof RateLimitError) {
          clearPendingGeneration();
          return setGenerationState({ error: err.message });
        }
        continue; // 一時的な失敗は次の周回で拾う
      }

      const fresh = index.days.find((d) => !pending.knownIds.includes(d.id));
      if (!fresh) continue;

      state.index = index;
      clearPendingGeneration();
      setGenerationState({ message: '' });
      refreshSetPicker(fresh.id);
      state.tab = OPEN_DAY; // 出来たての問題を、その日のセットの最初のタブで開く
      await loadSet(fresh.id);
      toast(`「${fresh.topic}」ができました`);
      return;
    }
    clearPendingGeneration();
    setGenerationState({
      error:
        '時間内に完成を確認できませんでした。Issue のコメントで失敗していないか確かめ、' +
        '成功していればページを開き直してください。',
    });
  } finally {
    generation.running = false;
    notifyGeneration();
  }
}

function generatePanel() {
  const card = el('div', { class: 'card' });
  const status = el('p', { class: 'explanation hidden' });

  const listId = 'known-topics';
  const input = el('input', {
    type: 'text',
    list: listId,
    placeholder: '深海探査 (空ならおまかせ)',
    'aria-label': 'テーマ',
  });
  const datalist = el(
    'datalist',
    { id: listId },
    state.topics.map((t) => el('option', { value: t.label })),
  );

  const stop = el(
    'button',
    {
      class: 'btn small hidden',
      onclick: () => {
        clearPendingGeneration();
        setGenerationState({ message: '' });
        toast('待機をやめました (作成自体は続きます)');
      },
    },
    '待機をやめる',
  );

  const submit = el(
    'a',
    {
      class: 'btn primary',
      target: '_blank',
      rel: 'noopener',
      href: '#',
      onclick: (e) => {
        if (!state.config.repo) {
          e.preventDefault();
          return toast('data/config.json の repo が未設定です');
        }
        e.currentTarget.href = generateIssueUrl(state.config.repo, input.value);
        savePendingGeneration({
          topic: input.value.trim(),
          startedAt: Date.now(),
          knownIds: state.index.days.map((d) => d.id),
        });
        input.value = '';
        setGenerationState({ message: '作成中… (0秒経過 / 目安1〜2分)' });
        pollForNewSet();
      },
    },
    '作成する',
  );

  function refresh() {
    const pending = loadPendingGeneration();
    const text = generation.error || generation.message;
    status.textContent = text;
    status.classList.toggle('hidden', !text);
    status.classList.toggle('error', Boolean(generation.error));
    stop.classList.toggle('hidden', !pending);
    submit.classList.toggle('disabled', Boolean(pending));
  }

  generation.listeners.clear();
  generation.listeners.add(refresh);

  card.append(
    el('h2', {}, '問題を作る'),
    el(
      'p',
      { class: 'meta' },
      'テーマを1つ入れて「作成する」を押すと GitHub の Issue が開きます。' +
        'そのまま送信すれば作成が始まり、出来たこのページが自動で開きます (目安1〜2分)。',
    ),
    el('div', { class: 'controls topic-form' }, input, datalist, submit, stop),
    status,
    el(
      'p',
      { class: 'meta' },
      '新しいテーマはそのままネタ帳にも追加されます。空のまま押すと、ネタ帳から自動で選びます。',
    ),
  );

  refresh();
  return card;
}

/* ---------- 動画 (YouTube) ---------- */

/**
 * 生成は GAS ウェブアプリ (gas/Code.gs) 経由で Gemini を呼ぶ。Actions を通さないので
 * その場で結果が返る。プロンプトと検証は web/video.js が持ち、検証に落ちたら
 * エラーを添えて作り直す (generate-day.mjs と同じ考え方)。
 */
const video = { player: null, entryId: null, busy: false, open: null };

/*
 * 画面の下から出るパネル (シート)。「動画を追加」「再生区間」「保存した動画」を、字幕を
 * どこまでスクロールしていても、その場で開けるようにする。中身の要素はそのまま移し入れる
 * (イベントや入力中の値を保ったまま)。
 */
const sheet = { root: null, title: null, body: null };

function ensureSheet() {
  if (sheet.root) return;
  sheet.title = el('h2', {});
  sheet.body = el('div', { class: 'sheet-body' });
  const panel = el(
    'div',
    { class: 'sheet', role: 'dialog', 'aria-modal': 'true' },
    el(
      'div',
      { class: 'sheet-head' },
      sheet.title,
      el('button', { class: 'btn small', 'aria-label': '閉じる', onclick: closeSheet }, '✕'),
    ),
    sheet.body,
  );
  sheet.root = el('div', { class: 'sheet-backdrop hidden' }, panel);
  // 外側 (暗いところ) をタップしたら閉じる
  sheet.root.addEventListener('click', (e) => e.target === sheet.root && closeSheet());
  document.addEventListener('keydown', (e) => e.key === 'Escape' && closeSheet());
  document.body.append(sheet.root);
}

function openSheet(title, content) {
  ensureSheet();
  sheet.title.textContent = title;
  sheet.body.replaceChildren(content);
  sheet.root.classList.remove('hidden');
  document.body.classList.add('sheet-open');
  sheet.body.scrollTop = 0;
}

function closeSheet() {
  if (!sheet.root || sheet.root.classList.contains('hidden')) return;
  sheet.root.classList.add('hidden');
  document.body.classList.remove('sheet-open');
  sheet.body.replaceChildren();
}

function destroyVideoPlayer() {
  clearInterval(video.followTimer);
  video.player?.destroy();
  video.player = null;
}

/**
 * 自分で字幕をスクロールしたら、しばらく自動スクロールを止める (読んでいる途中で
 * 引き戻されないように)。リスナーは1つだけ付けて、ビューアをまたいで使い回す。
 */
const MANUAL_SCROLL_PAUSE_MS = 4000;
video.manualScrollAt = 0;
for (const type of ['touchmove', 'wheel']) {
  window.addEventListener(type, () => (video.manualScrollAt = Date.now()), { passive: true });
}

const GAS_TIMEOUT_MS = 6.5 * 60 * 1000;

/** GAS 経由で Gemini に1回頼む。失敗は GasError (retriable 付き) か Error で返す。 */
async function callGas(gasUrl, req) {
  // Content-Type を付けずに文字列で送る = text/plain の単純リクエスト。
  // GAS はプリフライト (OPTIONS) に答えられないので、これ以外の形だと CORS で落ちる。
  // 応答が来ないまま止まらないよう、GAS の実行上限 (6分) を少し過ぎたら諦めて再試行する。
  let res;
  try {
    res = await fetch(gasUrl, {
      method: 'POST',
      body: JSON.stringify(req),
      signal: AbortSignal.timeout?.(GAS_TIMEOUT_MS),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new GasError('GAS の応答がありませんでした (時間切れ)', { retriable: true });
    }
    throw err;
  }
  if (!res.ok) throw new Error(`GAS に接続できませんでした (${res.status})`);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(
      'GAS の応答が JSON ではありません。' +
        'デプロイの「アクセスできるユーザー」が「全員」か確認してください',
    );
  }
  return parseGasResponse(body);
}

/** 分けた区間1つ分の字幕を作る。検証に落ちたらエラーを添えて作り直す。 */
async function requestPart({ gasUrl, token, videoId, start, end, part }, onAttempt) {
  const cfg = videoConfig(state.config);
  const endSlack = isLastPart(part) ? 3 : PART_OVERRUN;
  let feedback = [];

  for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
    onAttempt(attempt);
    const prompt = buildVideoPrompt({ start, end, feedback, part });
    const req = buildGasRequest({ token, videoId, start, end, prompt, model: cfg.model });

    let set;
    try {
      set = await callGas(gasUrl, req);
    } catch (err) {
      // 答えが切れた (MAX_TOKENS) ときは、同じ大きさで頼み直しても切れるので、
      // ここでは再試行せず呼び出し元に返す (runHalving が半分に分ける)。
      if (retriable(err) && attempt < cfg.attempts) continue;
      throw err;
    }

    const checkLength = attempt < cfg.attempts;
    const errors = validateVideoSet(set, { start, end, endSlack, checkLength });
    if (errors.length === 0) return set;
    feedback = errors.slice(0, 15);
  }
  throw new Error(`字幕が条件を満たしませんでした: ${feedback.slice(0, 3).join(' / ')}`);
}

/** 同じ依頼をもう一度試す価値があるか。答えが長すぎて切れたものは、分けないと直らない。 */
const retriable = (err) => err instanceof GasError && err.retriable && !isTruncated(err);

/**
 * 進み具合の表示。答えが切れて半分に分けるたびに、依頼の総数が1つ増える。
 * @returns {{ text: () => string, done: () => void, split: () => void }}
 */
function progressCounter(total) {
  let finished = 0;
  return {
    text: () => (total > 1 ? `${Math.min(finished + 1, total)} / ${total} 回目, ` : ''),
    done: () => finished++,
    split: () => {
      total++;
      toast('長かったので分けて作り直しています');
    },
    add: (n) => (total += n),
  };
}

/**
 * 作成中は画面を消さない (Wake Lock)。別のアプリに切り替えると OS が外すので、戻ってきたら
 * かけ直す。使えないブラウザでは何もしない。戻り値で外す。
 */
async function keepScreenOn() {
  if (!('wakeLock' in navigator)) return () => {};
  let lock = null;
  let active = true;
  const acquire = async () => {
    try {
      lock = await navigator.wakeLock.request('screen');
    } catch {
      /* 省電力モードなどで断られることがある。作成は続ける */
    }
  };
  const onVisible = () => {
    if (active && document.visibilityState === 'visible') acquire();
  };
  await acquire();
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    active = false;
    document.removeEventListener('visibilitychange', onVisible);
    lock?.release().catch(() => {});
  };
}

/**
 * 字幕の作成1件を走らせる共通部分: 二重起動の防止、画面を消さない、進み具合の表示、
 * 途中経過の保存 (アプリが閉じられても「続きから作成」できる)。
 * work({ step }) の中で、分けた1回分ごとに step(raw, keyOf) で包んだ関数を使う。
 * 包んだ関数は、終わった分は保存し、前回終わっていればその結果を返す。
 */
async function runCreation({ job, total, label, setStatus }, work) {
  if (video.busy) throw new Error('作成中です。終わるまでお待ちください');
  video.busy = true;
  const finished = Object.values(startVideoJob(job)).filter((r) => r.split !== true).length;
  if (finished) toast(`前回の続きから作成します (${finished} 件済み)`);
  const release = await keepScreenOn();
  const progress = progressCounter(total);
  const began = Date.now();
  const tick = () => {
    const waited = Math.round((Date.now() - began) / 1000);
    setStatus(`${label}… (${progress.text()}${waited}秒経過)`);
  };
  tick();
  const timer = setInterval(tick, 1000);
  const step = (raw, keyOf) => {
    const run = cachedRun(raw, {
      keyOf,
      get: (key) => loadVideoJob()?.pieces?.[key],
      set: (key, result) => saveVideoJobPiece(job.key, key, result),
    });
    return async (input) => {
      const result = await run(input);
      progress.done();
      return result;
    };
  };
  try {
    const entry = await work({ step, onSplit: progress.split, addTotal: progress.add });
    clearVideoJob();
    setStatus('');
    return entry;
  } finally {
    clearInterval(timer);
    release();
    video.busy = false;
  }
}

/**
 * 区間を splitRange で分け、順番に作ってつなぐ。Gemini の時刻は後ろほどずれるので、
 * 短い区間ごとに正しい開始位置から数え直させて、ずれが溜まらないようにする。
 * 答えが長すぎて切れたら、その区間をさらに半分に分ける (runHalving)。
 * 無料枠の回数制限に当たらないよう、並列にはせず1つずつ頼む。
 */
async function requestVideoSet({ videoId, start, end }, { step, onSplit }) {
  const { gasUrl, token } = loadVideoConnection();
  if (!gasUrl || !token) throw new Error('先に「接続設定」で GAS の URL と合言葉を保存してください');

  const run = step(
    (p) =>
      requestPart({ gasUrl, token, videoId, ...p }, (attempt) => {
        if (attempt > 1) toast(`条件を満たさなかったので作り直しています (${attempt}回目)`);
      }),
    aiPieceKey,
  );
  const pieces = rangeParts(splitRange(start, end, videoConfig(state.config).chunkSeconds));
  const sets = [];
  const canSplit = (p) => p.end - p.start >= 20;
  // 分けた区間は互いに関係ないので、同時に何件か送る (結果は区間の順に並ぶ)。
  const perPiece = await mapPool(pieces, videoConfig(state.config).concurrency, (piece) =>
    runHalving(piece, run, { split: halveRange, canSplit, onSplit }),
  );
  sets.push(...perPiece.flat());
  return {
    title: sets[0].title,
    transcript: mergeParts(sets.map((set) => set.transcript)),
  };
}

/**
 * 字幕を作って保存する。進み具合は setStatus に流す。
 * 作成フォーム・「再生区間を変更」(字幕の無い範囲へ広げたとき)・「続きから作成」から使う。
 */
async function createVideoEntry({ videoId, start, end }, setStatus) {
  const { gasUrl, token } = loadVideoConnection();
  if (!gasUrl || !token) throw new Error('先に「接続設定」で GAS の URL と合言葉を保存してください');
  const job = {
    key: aiJobKey(videoId, start, end),
    source: 'ai',
    videoId,
    start,
    end,
    label: `AI ${formatTime(start)}〜${formatTime(end)}`,
  };
  const total = splitRange(start, end, videoConfig(state.config).chunkSeconds).length;
  return runCreation({ job, total, label: '作成中', setStatus }, async (ctx) => {
    const set = await requestVideoSet({ videoId, start, end }, ctx);
    const id = `${videoId}@${start}-${end}`;
    // phrasesPending: 開いたときに「覚えておきたいフレーズ」を選ばせる (videoViewer)
    const entry = { id, videoId, start, end, createdAt: Date.now(), set, phrasesPending: true };
    saveVideoEntry(entry);
    return entry;
  });
}

/* ---- 字幕ファイル / 文字起こしのコピーから作る ---- */

/**
 * 字幕行のまとまり1つ分を、Gemini に文へ区切り直して訳してもらう。時刻は字幕行のものを
 * 使うので、Gemini には番号 (何行目から何行目か) だけを答えさせる。番号の使い方が
 * おかしければエラーを添えて作り直す。
 */
/**
 * 字幕ファイル用の速いモデル (captionModel) が使えなければ (404)、ふだんのモデルに戻す。
 * 一度戻したら、このページを開いている間は戻したままにする。
 */
let captionModelUnavailable = false;
async function callCaptionGas(gasUrl, token, prompt, schema) {
  const cfg = videoConfig(state.config);
  if (!captionModelUnavailable && cfg.captionModel && cfg.captionModel !== cfg.model) {
    try {
      const model = cfg.captionModel;
      return await callGas(gasUrl, buildCaptionRequest({ token, prompt, model, schema }));
    } catch (err) {
      if (!/Gemini API 404/.test(String(err?.message))) throw err;
      captionModelUnavailable = true;
    }
  }
  return callGas(gasUrl, buildCaptionRequest({ token, prompt, model: cfg.model, schema }));
}

async function requestCaptionPart({ gasUrl, token, cues, part }) {
  const cfg = videoConfig(state.config);
  let feedback = [];
  for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
    const prompt = buildCaptionPrompt({ cues, feedback, part });
    let set;
    try {
      set = await callCaptionGas(gasUrl, token, prompt);
    } catch (err) {
      if (retriable(err) && attempt < cfg.attempts) continue; // 切れたものは分けて頼み直す
      throw err;
    }
    // 行番号の数え間違いは作り直させずに、語数から付け直す (依頼を増やさない)。
    if (set && typeof set === 'object') {
      set = { ...set, sentences: alignSentences(cues, set.sentences) };
    }
    // 長すぎる行は作り直しの理由にするが、最後の試行では受け入れる (作成自体を失敗させない)。
    const errors = validateCaptionSet(set, cues.length, { checkLength: attempt < cfg.attempts });
    if (errors.length === 0) {
      return { title: set.title, transcript: toTranscript(cues, set.sentences) };
    }
    if (attempt < cfg.attempts) toast(`区切り方を直しています (${attempt + 1}回目)`);
    feedback = errors.slice(0, 15);
  }
  throw new Error(`字幕を区切り直せませんでした: ${feedback.slice(0, 3).join(' / ')}`);
}

/**
 * 字幕行を Gemini に区切り直して訳してもらう (保存はしない)。groups は字幕行のまとまりの
 * 配列で、まとまりどうしは間が空いているので別々に訳す (広げるときの「前」と「後ろ」)。
 * まとまりごとに { title, transcript } を返す。job には再開に要るもの (extra) も残す。
 */
async function translateCueGroups({ videoId, groups, label, setStatus, extra = {} }) {
  const { gasUrl, token } = loadVideoConnection();
  if (!gasUrl || !token) throw new Error('先に「接続設定」で GAS の URL と合言葉を保存してください');

  const all = groups.flat();
  const job = {
    key: `${captionJobKey(videoId, all)}${extra.extend ? ':extend' : ''}`,
    source: 'captions',
    videoId,
    groups, // 続きから作るとき、字幕ファイルを選び直さなくて済むように
    label,
    ...extra,
  };
  // まとまりごとに CUES_PER_REQUEST 行ずつに分け、どのまとまりの分かを覚えておく
  const parts = groups.flatMap((cues, group) => splitCues(cues).map((part) => ({ group, part })));
  return runCreation(
    { job, total: parts.length, label: '日本語訳を作成中', setStatus },
    async ({ step, onSplit, addTotal }) => {
      // 分けて頼むときは「長い字幕の一部」と伝える (part を付ける)。
      const run = step(
        (piece) =>
          requestCaptionPart({
            gasUrl,
            token,
            cues: piece,
            part: parts.length > 1 || piece.length < all.length ? {} : undefined,
          }),
        capPieceKey,
      );
      // 答えが長すぎて切れたら、字幕行を半分ずつに分けて頼み直す。
      // 分けた部分は互いに関係ないので、同時に何件か送る (結果は字幕の順に並ぶ)。
      const perPart = await mapPool(parts, videoConfig(state.config).concurrency, ({ part }) =>
        runHalving(part, run, {
          split: (piece) => [piece.slice(0, piece.length / 2), piece.slice(piece.length / 2)],
          canSplit: (piece) => piece.length >= 8,
          onSplit,
        }),
      );
      const translated = groups.map((_, group) => {
        const results = perPart.filter((_, i) => parts[i].group === group).flat();
        return {
          title: results[0]?.title ?? '',
          transcript: results.flatMap((r) => r.transcript),
        };
      });
      // 伏せ字 [ __ ] を含む文は、その区間の音声を聞いて補い直す (推測より正確)。
      for (const result of translated) {
        result.transcript = await listenForMasks({ videoId, gasUrl, token }, result.transcript, {
          step,
          addTotal,
        });
      }
      return translated;
    },
  );
}

/** 字幕ファイルの字幕行 (cues) から動画の字幕を作る。allCues はファイル全体 (広げる用に残す)。 */
async function createCaptionEntry({ videoId, cues, allCues }, setStatus) {
  if (allCues) saveCaptionFile(videoId, allCues);
  const start = Math.floor(cues[0].start);
  const end = Math.ceil(cues.at(-1).end);
  const [result] = await translateCueGroups({
    videoId,
    groups: [cues],
    label: `字幕ファイル ${formatTime(start)}〜${formatTime(end)}`,
    setStatus,
  });
  const entry = {
    id: `${videoId}@${start}-${end}`,
    videoId,
    start,
    end,
    createdAt: Date.now(),
    source: 'captions',
    set: result,
    phrasesPending: true, // 開いたときに「覚えておきたいフレーズ」を選ばせる (videoViewer)
  };
  saveVideoEntry(entry);
  return entry;
}

/**
 * 字幕ファイルから作った動画の字幕を、[start, end] まで広げる。足りない前後の字幕行だけを
 * 訳して、今の字幕の前後につなぐ (作り直さない)。再生区間も [start, end] にする。
 */
async function extendCaptionEntry(entry, { start, end }, setStatus) {
  const allCues = loadCaptionFile(entry.videoId);
  if (!allCues) {
    throw new Error(
      'この動画の字幕ファイルが保存されていません。「動画を追加」で字幕ファイルを読み込み直すと、' +
        '広げられるようになります',
    );
  }
  const { before, after } = cuesToExtend(allCues, entry.set.transcript, start, end);
  if (!before.length && !after.length) {
    const first = formatTime(allCues[0].start);
    const last = formatTime(allCues.at(-1).end);
    throw new Error(`字幕ファイルにその区間の字幕がありません (ファイルは ${first}〜${last})`);
  }
  const groups = [before, after].filter((g) => g.length);
  const results = await translateCueGroups({
    videoId: entry.videoId,
    groups,
    label: `字幕を ${formatTime(start)}〜${formatTime(end)} に広げる`,
    setStatus,
    extra: { extend: { entryId: entry.id, start, end } },
  });
  const added = Object.fromEntries(
    groups.map((g, i) => [g === before ? 'before' : 'after', results[i]]),
  );
  entry.set.transcript = [
    ...(added.before?.transcript ?? []),
    ...entry.set.transcript,
    ...(added.after?.transcript ?? []),
  ];
  if (before.length) entry.start = Math.min(entry.start, Math.floor(before[0].start));
  if (after.length) entry.end = Math.max(entry.end, Math.ceil(after.at(-1).end));
  entry.play = { start, end };
  saveVideoEntry(entry);
  return entry;
}

/**
 * 伏せ字 [ __ ] を含む文だけ、その文の前後1秒を含む区間の動画を Gemini に渡して、実際に何と
 * 言っているかを聞き取らせる (文脈からの推測より正確)。聞き取れた語は [[語]]、聞き取れな
 * かった所は推測のまま [[?語]] にする。聞き取りの依頼が失敗しても、作成は止めない。
 * 音声を聞くので、字幕ファイル用の軽いモデルではなく、ふだんのモデルを使う。
 */
async function listenForMasks({ videoId, gasUrl, token }, transcript, { step, addTotal }) {
  const targets = transcript
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => countMasked(line.text) > 0);
  if (!targets.length) return transcript;
  addTotal(targets.length);
  const cfg = videoConfig(state.config);
  const run = step(
    async ({ line }) => {
      const start = Math.max(0, line.start - 1);
      const end = Math.max(line.end + 1, start + 3);
      const prompt = buildMaskPrompt({ text: line.text, start, end });
      const req = buildGasRequest({ token, videoId, start, end, prompt, model: cfg.model });
      try {
        return await callGas(gasUrl, { ...req, schema: maskSchema });
      } catch {
        return null; // 聞き取れなくても推測のまま残す
      }
    },
    ({ line }) => `mask:${line.start}-${line.end}`,
  );
  const answers = await mapPool(targets, cfg.concurrency, run);
  const next = [...transcript];
  targets.forEach(({ line, index }, i) => {
    next[index] = fillMasks(line, answers[i]);
  });
  return next;
}

/** 「続きから作成」: 新しく作る途中か、広げる途中かで呼び分ける。 */
function resumeCaptionJob(job, setStatus) {
  if (job.extend) {
    const entry = loadVideoLibrary().find((e) => e.id === job.extend.entryId);
    if (!entry) throw new Error('広げようとしていた動画が見つかりません (削除された可能性があります)');
    return extendCaptionEntry(entry, job.extend, setStatus);
  }
  // 以前の形式の途中経過は job.cues に字幕行がある
  const cues = job.groups?.[0] ?? job.cues;
  return createCaptionEntry({ videoId: job.videoId, cues }, setStatus);
}

/** 入力欄の時刻を読み、区間として正しくなければ日本語のメッセージを返す。 */
function readRange(
  startInput,
  endInput,
  minSeconds,
  maxSeconds = videoConfig(state.config).maxSeconds,
) {
  const start = parseTime(startInput.value);
  const end = parseTime(endInput.value);
  const error = checkRange(start, end, maxSeconds, minSeconds);
  return error ? { error } : { start, end };
}

const timeInput = (placeholder, label) =>
  el('input', { type: 'text', placeholder, 'aria-label': label, inputmode: 'numeric' });

function statusLine() {
  const node = el('p', { class: 'explanation hidden' });
  node.set = (text, isError = false) => {
    node.textContent = text;
    node.classList.toggle('hidden', !text);
    node.classList.toggle('error', isError);
  };
  return node;
}

function videoPanel() {
  const frag = document.createDocumentFragment();
  const viewer = el('div', {});

  /* ---- 作成フォーム ---- */
  const urlInput = el('input', {
    type: 'url',
    placeholder: 'https://www.youtube.com/watch?v=...',
    'aria-label': 'YouTube の URL',
  });
  const startInput = timeInput('開始 1:20', '開始時刻');
  const endInput = timeInput('終了 2:05', '終了時刻');
  const status = statusLine();

  /* 字幕の作り方: 字幕ファイル・コピー (時刻が正確) か、AI が動画から書き起こすか */
  const SOURCES = [
    ['captions', '📄 字幕ファイル・コピー'],
    ['ai', '🤖 AI が書き起こす'],
  ];
  let source = loadVideoSource();
  const sourceButtons = SOURCES.map(([id, label]) =>
    el(
      'button',
      {
        class: 'btn small',
        'aria-pressed': 'false',
        onclick: () => {
          source = id;
          saveVideoSource(id);
          refreshSource();
        },
      },
      label,
    ),
  );
  const sourceNote = el('p', { class: 'meta' });

  const fileInput = el('input', {
    type: 'file',
    // 字幕の種類だけを伝えて、選ぶ画面にほかのファイルが並びにくくする (絞り込み方は端末による)
    accept: '.srt,.vtt,.sbv,application/x-subrip,text/vtt',
    'aria-label': '字幕ファイル',
  });
  const pasteInput = el('textarea', {
    rows: '4',
    placeholder: 'または、YouTube の「文字起こしを表示」の一覧をここに貼り付け',
    'aria-label': '文字起こしの貼り付け',
  });
  const captionInfo = el('p', { class: 'meta' });
  let fileCues = null; // 選んだファイルから読み取った字幕行

  /** 貼り付けがあればそれを、無ければ選んだファイルを読む。 */
  function currentCues() {
    if (pasteInput.value.trim()) return parseCaptions(pasteInput.value);
    return fileCues ?? [];
  }

  function refreshCaptionInfo() {
    const cues = currentCues();
    captionInfo.textContent = cues.length
      ? `字幕 ${cues.length} 行を読み取りました ` +
        `(${formatTime(cues[0].start)}〜${formatTime(cues.at(-1).end)})`
      : '字幕ファイル (.srt / .vtt) を選ぶか、文字起こしを貼り付けてください。';
  }

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileCues = file ? parseCaptions(await file.text()) : null;
    if (file && !fileCues.length) toast('字幕を読み取れませんでした。形式を確かめてください');
    refreshCaptionInfo();
  });
  pasteInput.addEventListener('input', refreshCaptionInfo);

  // 字幕ファイルを手に入れる外部サイト。第三者のサイトで広告が多いので、その旨も添える。
  const externalLink = (href, label) =>
    el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, label);
  const captionSites = el(
    'p',
    { class: 'meta caption-sites' },
    '字幕ファイルの入手: ',
    externalLink('https://downsub.com/', 'DownSub'),
    ' / ',
    externalLink('https://savesubs.com/', 'SaveSubs'),
    ' — 動画の URL を貼り、English の SRT を保存。外部サイトで広告が多いので、' +
      '押すのは SRT のボタンだけにしてください。',
  );

  const captionArea = el(
    'div',
    { class: 'caption-source' },
    captionSites,
    el('label', { class: 'file-pick btn small' }, '📂 字幕ファイルを選ぶ', fileInput),
    pasteInput,
    captionInfo,
  );

  function refreshSource() {
    SOURCES.forEach(([id], i) => {
      sourceButtons[i].setAttribute('aria-pressed', String(id === source));
    });
    const captions = source === 'captions';
    captionArea.classList.toggle('hidden', !captions);
    // 字幕ファイルでは区間は任意 (空なら字幕全体)。
    startInput.placeholder = captions ? '開始 (任意)' : '開始 1:20';
    endInput.placeholder = captions ? '終了 (任意)' : '終了 2:05';
    sourceNote.textContent = captions
      ? '字幕ファイルの時刻をそのまま使うので、字幕と再生位置がずれません。' +
        'Gemini には文の区切りと日本語訳だけを頼みます。区間を空にすると字幕全体を使います。'
      : '字幕の無い動画向け。Gemini が動画を聞いて書き起こします' +
        ' (時刻がずれることがあります)。区間は5分以内。';
  }
  refreshCaptionInfo();

  // 共有リンクに t= が付いていれば開始に入れておく。
  urlInput.addEventListener('change', () => {
    const parsed = parseYouTubeUrl(urlInput.value);
    if (parsed?.start != null && !startInput.value) startInput.value = formatTime(parsed.start);
  });

  const submit = el(
    'button',
    {
      class: 'btn primary',
      onclick: async () => {
        const parsed = parseYouTubeUrl(urlInput.value);
        if (!parsed) return status.set('YouTube の動画 URL を入れてください', true);

        let make;
        if (source === 'captions') {
          const start = parseTime(startInput.value);
          const end = parseTime(endInput.value);
          const typed = (input, value) => input.value.trim() && value === null;
          if (typed(startInput, start) || typed(endInput, end)) {
            return status.set('開始と終了は 1:20 のような形で入れてください (空でも可)', true);
          }
          const all = currentCues();
          const cues = cuesInRange(all, start, end);
          if (!cues.length) {
            const why = all.length
              ? '指定した区間に字幕がありません'
              : '字幕ファイルを選ぶか、文字起こしを貼り付けてください';
            return status.set(why, true);
          }
          make = () => createCaptionEntry({ videoId: parsed.id, cues, allCues: all }, status.set);
        } else {
          const range = readRange(startInput, endInput);
          if (range.error) return status.set(range.error, true);
          make = () => createVideoEntry({ videoId: parsed.id, ...range }, status.set);
        }

        await runFromForm(make);
      },
    },
    '作成する',
  );

  /* ---- 接続設定 ---- */
  const conn = loadVideoConnection();
  const gasInput = el('input', {
    type: 'url',
    placeholder: 'https://script.google.com/macros/s/.../exec',
    'aria-label': 'GAS ウェブアプリの URL',
  });
  gasInput.value = conn.gasUrl;
  const tokenInput = el('input', {
    type: 'password',
    placeholder: '合言葉',
    'aria-label': '合言葉',
    autocomplete: 'off',
  });
  tokenInput.value = conn.token;
  const connection = el(
    'details',
    conn.gasUrl && conn.token ? {} : { open: 'open' },
    el('summary', { class: 'meta' }, '接続設定 (GAS の URL と合言葉)'),
    el(
      'p',
      { class: 'meta' },
      'この端末にだけ保存されます。作り方はリポジトリの gas/README.md を参照してください。',
    ),
    el(
      'div',
      { class: 'controls topic-form' },
      gasInput,
      tokenInput,
      el(
        'button',
        {
          class: 'btn',
          onclick: () => {
            saveVideoConnection({ gasUrl: gasInput.value.trim(), token: tokenInput.value });
            toast('保存しました');
          },
        },
        '保存',
      ),
    ),
  );

  // 普段は畳んでおき、動画を一番上に出す。保存した動画が1本も無いときだけ最初から開く。
  /*
   * 作成の途中で止まった (アプリが閉じられた・失敗した) ものがあれば、続きから作れるようにする。
   * 字幕行や区間は保存してあるので、ファイルを選び直さなくてよい。
   */
  const jobBanner = el('div', { class: 'job-banner hidden' });

  /** 作成を走らせて、成功したら開く。失敗したら理由を出し、続きからの案内を出し直す。 */
  async function runFromForm(make) {
    submit.classList.add('disabled');
    jobBanner.classList.add('hidden');
    try {
      const entry = await make();
      openEntry(entry.id);
      toast('字幕ができました');
    } catch (err) {
      status.set(err.message ?? String(err), true);
    } finally {
      submit.classList.remove('disabled');
      refreshJob();
    }
  }

  function refreshJob() {
    const job = loadVideoJob();
    if (!job || video.busy) return jobBanner.classList.add('hidden');
    const done = Object.values(job.pieces ?? {}).filter((r) => r.split !== true).length;
    jobBanner.replaceChildren(
      el('p', {}, `⏸ 作成途中の字幕があります: ${job.label} (${done} 回分 済み)`),
      el(
        'div',
        { class: 'controls' },
        el(
          'button',
          {
            class: 'btn primary small',
            onclick: () =>
              runFromForm(() =>
                job.source === 'captions'
                  ? resumeCaptionJob(job, status.set)
                  : createVideoEntry(job, status.set),
              ),
          },
          '▶ 続きから作成',
        ),
        el(
          'button',
          {
            class: 'btn small',
            onclick: () => {
              if (!confirm('作成途中の字幕を破棄しますか？')) return;
              clearVideoJob();
              refreshJob();
            },
          },
          '破棄',
        ),
      ),
    );
    jobBanner.classList.remove('hidden');
  }

  const addCard = el(
    'details',
    {
      class: 'card add-card',
      // 保存した動画が無いとき、作成途中のものがあるときは最初から開く
      ...(loadVideoLibrary().length && !loadVideoJob() ? {} : { open: 'open' }),
    },
    el('summary', {}, el('h2', {}, '＋ 動画を追加')),
    jobBanner,
    el('div', { class: 'controls topic-form' }, urlInput),
    el(
      'div',
      { class: 'controls segmented', role: 'group', 'aria-label': '字幕の作り方' },
      sourceButtons,
    ),
    sourceNote,
    captionArea,
    el('div', { class: 'controls topic-form' }, startInput, endInput, submit),
    status,
    connection,
  );

  /* ---- 保存した動画 ---- */
  const libraryList = el('ul', { class: 'video-library' });
  const libraryCard = el('div', { class: 'card' }, el('h2', {}, '保存した動画'), libraryList);

  function refreshLibrary() {
    const entries = loadVideoLibrary();
    libraryList.replaceChildren(
      ...entries.map((entry) =>
        el(
          'li',
          { class: entry.id === video.entryId ? 'current' : '' },
          el(
            'button',
            { class: 'link', onclick: () => openEntry(entry.id) },
            el('span', {}, entry.set?.title ?? entry.videoId),
            el('span', { class: 'meta' }, `${formatTime(entry.start)}〜${formatTime(entry.end)}`),
          ),
          el(
            'button',
            {
              class: 'btn small',
              'aria-label': `${videoLabel(entry)} を削除`,
              onclick: () => {
                if (!confirm(`「${videoLabel(entry)}」を削除しますか？`)) return;
                removeVideoEntry(entry.id);
                if (entry.id === video.entryId) openEntry(null);
                else refreshLibrary();
                toast('削除しました');
              },
            },
            '削除',
          ),
        ),
      ),
    );
    libraryCard.classList.toggle('hidden', entries.length === 0);
  }

  /*
   * 動画を開いているときは「動画を追加」「保存した動画」を固定エリアのボタンからシートで開く。
   * 開いていないとき (初回・開いていた動画を消したとき) は画面に直接出す。
   */
  const inline = el('div', {});

  function openEntry(id) {
    const entry = id ? loadVideoLibrary().find((e) => e.id === id) : null;
    closeSheet();
    destroyVideoPlayer();
    video.entryId = entry?.id ?? null;
    saveLastVideoId(video.entryId);
    if (entry) {
      inline.replaceChildren();
    } else {
      addCard.open = true;
      inline.replaceChildren(addCard, libraryCard);
    }
    viewer.replaceChildren(...(entry ? videoViewer(entry) : []));
    refreshLibrary();
  }
  // 再生区間の変更で新しい字幕を作ったとき、ビューアからも開けるように。
  video.open = openEntry;
  // 固定エリアのボタンから開く
  video.openAdd = () => {
    addCard.open = true;
    refreshJob();
    openSheet('＋ 動画を追加', addCard);
  };
  video.openLibrary = () => {
    refreshLibrary();
    openSheet('📂 保存した動画', libraryCard);
  };

  /**
   * Android の「共有」で届いたもの (sw.js が受け取る) を「動画を追加」に入れる。
   * YouTube アプリからは URL、ファイルアプリからは字幕ファイルが届く。
   */
  video.receiveShare = (payload) => {
    if (video.entryId) video.openAdd();
    else addCard.open = true;
    const url = findYouTubeUrl(payload.url, payload.text, payload.title);
    if (url) {
      urlInput.value = url;
      urlInput.dispatchEvent(new Event('change'));
    }
    if (payload.fileText) {
      source = 'captions';
      saveVideoSource(source);
      refreshSource();
      fileCues = parseCaptions(payload.fileText);
      refreshCaptionInfo();
      if (!fileCues.length) toast('共有されたファイルから字幕を読み取れませんでした');
    }
    const got = [url && 'URL', payload.fileText && `字幕ファイル (${payload.fileName ?? ''})`];
    toast(`共有を受け取りました: ${got.filter(Boolean).join(' と ') || '使えるものがありません'}`);
    if (!video.entryId) addCard.scrollIntoView({ block: 'start' });
  };

  refreshSource();
  refreshJob();
  frag.append(inline, viewer);

  // タブを作り直したとき (別のセットを開いたとき) も開いていた動画を戻す。
  // 起動直後は、前回最後に見ていた動画を開く (消されていれば何も開かない)。
  openEntry(video.entryId ?? loadLastVideoId());
  return frag;
}

/* ---- 覚えておきたいフレーズ ---- */

/** フレーズを選んでいる最中の動画 (id) と、失敗したときの理由。 */
const phraseJobs = new Set();
const phraseErrors = new Map();

/**
 * 字幕から、覚えておくと聞きやすくなるフレーズ (コロケーション) を Gemini に選ばせる。
 * 字幕ファイルと同じ文章だけの依頼で、速いモデルを使う。保存はしない。
 */
async function requestPhrases(transcript) {
  const { gasUrl, token } = loadVideoConnection();
  if (!gasUrl || !token) throw new Error('先に「接続設定」で GAS の URL と合言葉を保存してください');
  const cfg = videoConfig(state.config);
  let feedback = [];
  for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
    const prompt = buildPhrasePrompt({ transcript, feedback });
    let set;
    try {
      set = await callCaptionGas(gasUrl, token, prompt, phraseSchema);
    } catch (err) {
      if (retriable(err) && attempt < cfg.attempts) continue;
      throw err;
    }
    const { phrases, errors } = checkPhrases(set, transcript, { strict: attempt < cfg.attempts });
    if (!errors.length) return phrases;
    feedback = errors.slice(0, 10);
  }
  throw new Error(`フレーズを選べませんでした: ${feedback.slice(0, 2).join(' / ')}`);
}

/**
 * 動画のフレーズを選んで保存する。字幕とは別の依頼なので、失敗しても字幕はそのまま使える
 * (理由は phraseErrors に残し、シートに出す)。終わったら、開いているビューアに知らせる。
 */
async function makePhrases(entry) {
  if (phraseJobs.has(entry.id)) return;
  phraseJobs.add(entry.id);
  phraseErrors.delete(entry.id);
  video.phrasesChanged?.(entry.id);
  let phrases;
  try {
    phrases = await requestPhrases(entry.set.transcript);
  } catch (err) {
    phraseErrors.set(entry.id, err.message);
  }
  phraseJobs.delete(entry.id);
  // 選んでいる間に再生区間などが変わっているかもしれないので、保存データを読み直して足す
  const latest = loadVideoLibrary().find((e) => e.id === entry.id);
  if (latest) {
    if (phrases) latest.phrases = phrases;
    delete latest.phrasesPending;
    saveVideoEntry(latest);
  }
  video.phrasesChanged?.(entry.id, latest);
  if (phrases && video.entryId === entry.id) {
    toast(`📝 覚えておきたいフレーズを ${phrases.length} 個選びました`);
  }
}

function videoViewer(entry) {
  const { set } = entry;
  // 字幕ファイルから作った動画。範囲の外は AI では作らない (時刻の正確さが混ざるため)。
  const fromCaptions = entry.source === 'captions';
  // ▶ で再生する単位。短い行は文末までつないでおく (表示時に通すので古いデータにも効く)。
  const grouped = groupTranscript(set.transcript, videoConfig(state.config).segment);
  // 字幕が掛かる範囲。字幕を作った区間を基本に、境目で言い切った文が少しはみ出す分も含める。
  const base = {
    start: Math.min(entry.start, grouped[0]?.start ?? entry.start),
    end: Math.max(entry.end, grouped.at(-1)?.end ?? entry.end),
  };

  // 再生区間。字幕の範囲の内側なら、作り直さずに狭めたり動かしたりできる。
  // entry.play が無い = 字幕の範囲全体。
  const play = { start: entry.play?.start ?? base.start, end: entry.play?.end ?? base.end };

  /* ---- プレーヤー ---- */
  const host = el('div', {});
  const frame = el('div', { class: 'video-frame' }, host);
  const rate = el(
    'select',
    { 'aria-label': '再生速度' },
    [0.5, 0.75, 1, 1.25].map((r) => el('option', { value: String(r) }, `${r}x`)),
  );
  rate.value = '1';
  rate.addEventListener('change', () => video.player?.setRate(Number(rate.value)));

  const ready = createPlayer(host, { videoId: entry.videoId, ...play })
    .then((player) => {
      // 待っている間に別の動画を開いていたら捨てる。
      if (video.entryId !== entry.id) return player.destroy();
      video.player = player;
    })
    .catch((err) => toast(err.message));
  const withPlayer = (fn) => () => ready.then(() => video.player && fn(video.player));

  /* ---- 再生区間 ---- */
  const rangeHelp = el('p', { class: 'meta' });
  const rangeLabel = el('p', { class: 'meta' });
  const playStart = timeInput('開始', '再生区間の開始');
  const playEnd = timeInput('終了', '再生区間の終了');
  const rangeStatus = statusLine();
  const resetBtn = el(
    'button',
    { class: 'btn small', onclick: () => applyPlayRange(base.start, base.end) },
    '最初の区間に戻す',
  );

  function refreshRange() {
    playStart.value = formatTime(play.start);
    playEnd.value = formatTime(play.end);
    const narrowed = play.start !== base.start || play.end !== base.end;
    rangeLabel.textContent =
      `再生区間 ${formatTime(play.start)}〜${formatTime(play.end)}` +
      (narrowed ? ` (字幕は ${formatTime(base.start)}〜${formatTime(base.end)})` : '');
    rangeHelp.textContent =
      `字幕のある ${formatTime(base.start)}〜${formatTime(base.end)} の内側ならすぐ切り替わります。` +
      (fromCaptions
        ? 'はみ出す区間は、保存してある字幕ファイルから足りない部分だけ訳して広げます。'
        : 'はみ出す区間は字幕を新しく作ります。');
    resetBtn.classList.toggle('hidden', !narrowed);
  }

  function applyPlayRange(start, end) {
    play.start = start;
    play.end = end;
    entry.play = start === base.start && end === base.end ? undefined : { start, end };
    saveVideoEntry(entry);
    video.player?.setSegment(start, end);
    refreshRange();
    renderTranscript();
  }

  const changeBtn = el(
    'button',
    {
      class: 'btn small',
      onclick: async () => {
        // 字幕のある範囲の内側なら、再生区間を変えるだけ (API を呼ばない)。
        // 1文だけのくり返しもできるよう、このときは1秒から受け付ける。
        // 字幕ファイルから作った動画は5分を超えることがあるので、ここでは長さで弾かず、
        // 字幕の範囲に収まっているかだけを見る。
        const inner = readRange(playStart, playEnd, 1, Infinity);
        if (!inner.error && inner.start >= base.start && inner.end <= base.end) {
          rangeStatus.set('');
          applyPlayRange(inner.start, inner.end);
          return toast('再生区間を変更しました');
        }
        if (fromCaptions) {
          // 字幕ファイルから作った動画は、保存してあるファイル全体から足りない前後だけを訳す。
          if (inner.error) return rangeStatus.set(inner.error, true);
          rangeStatus.set('');
          changeBtn.classList.add('disabled');
          try {
            await extendCaptionEntry(entry, inner, rangeStatus.set);
            video.open?.(entry.id);
            toast('字幕を広げました');
          } catch (err) {
            rangeStatus.set(err.message ?? String(err), true);
          } finally {
            changeBtn.classList.remove('disabled');
          }
          return;
        }
        const range = readRange(playStart, playEnd);
        if (range.error) return rangeStatus.set(range.error, true);
        rangeStatus.set('');
        // 外側にはみ出すときは、その区間の字幕を新しく作る。
        changeBtn.classList.add('disabled');
        try {
          const created = await createVideoEntry(
            { videoId: entry.videoId, ...range },
            rangeStatus.set,
          );
          video.open?.(created.id);
          toast('新しい区間の字幕ができました');
        } catch (err) {
          rangeStatus.set(err.message ?? String(err), true);
        } finally {
          changeBtn.classList.remove('disabled');
        }
      },
    },
    '変更',
  );

  // 見出しと区間の変更はスクロールで流れてよい。動画と再生ボタンだけを上に固定する
  // (player-stage)。固定は親 (ビューア) の中で効くので、字幕カードを読み進める間ずっと見える。
  // 区間の変更は字幕の下に置く。上は動画 (固定) と字幕だけにして、操作の邪魔をしない。
  // 「⏱」ボタンからシートで開く (字幕の下に置くと、長い字幕のあとまでスクロールが要る)。
  const rangeCard = el(
    'div',
    { class: 'card' },
    rangeLabel,
    rangeHelp,
    el('div', { class: 'controls topic-form' }, playStart, playEnd, changeBtn, resetBtn),
    rangeStatus,
  );

  /*
   * 字幕の ▶ を押したときの再生のしかた。「続けて再生」はその文から再生区間の終わりまで、
   * 「1文くり返し」はその文だけをくり返す。止めるときは動画をタップ (YouTube の一時停止)。
   */
  // 狭いスマホでも ↕ と同じ1行に収まるよう、ボタンは文字だけにする (行の ▶ / 🔂 で見分けられる)
  const PLAY_MODES = [
    ['continue', '続けて再生'],
    ['loop', '1文くり返し'],
  ];
  let playMode = loadRowPlayMode();
  const playModeButtons = PLAY_MODES.map(([id, label]) =>
    el(
      'button',
      {
        class: 'btn small',
        'aria-pressed': 'false',
        onclick: () => {
          playMode = id;
          saveRowPlayMode(id);
          refreshPlayMode();
          renderTranscript(); // ▶ / 🔂 の印を付け替える
        },
      },
      label,
    ),
  );
  function refreshPlayMode() {
    PLAY_MODES.forEach(([id], i) => {
      playModeButtons[i].setAttribute('aria-pressed', String(id === playMode));
    });
  }
  /** 字幕の行の ▶ を押したとき。 */
  const playRow = (line) =>
    withPlayer((p) =>
      playMode === 'loop' ? p.playLine(line, true) : p.playFrom(line.start, play.end),
    );

  /*
   * 固定エリアの頭の1行: タイトルと、どこからでも押せるボタン。「＋」「⏱」「📂」は
   * 下からシートを開く。「↕」は自動スクロールのオン・オフ。
   */
  const iconButton = (label, text, onclick) =>
    el('button', { class: 'btn small icon-btn', 'aria-label': label, title: label, onclick }, text);
  const addButton = iconButton('動画を追加', '＋', () => video.openAdd?.());
  // 作成途中の字幕があれば「＋」に印を付ける (続きから作成できる)
  addButton.classList.toggle('badge', Boolean(loadVideoJob()));
  const stageHead = el(
    'div',
    { class: 'stage-head' },
    el('h2', { class: 'stage-title', title: set.title }, set.title),
    addButton,
    iconButton('再生区間', '⏱', () => openSheet('⏱ 再生区間', rangeCard)),
    iconButton('覚えておきたいフレーズ', '📝', () => {
      renderPhrases();
      openSheet('📝 覚えておきたいフレーズ', phraseBox);
    }),
    iconButton('保存した動画', '📂', () => video.openLibrary?.()),
  );

  // 再生のしかた・速度・自動スクロール (↕ はあとで足す) を1行に並べる
  const stageRow = el(
    'div',
    { class: 'controls stage-row' },
    el(
      'div',
      { class: 'segmented', role: 'group', 'aria-label': '字幕の ▶ を押したときの再生' },
      playModeButtons,
    ),
    rate,
  );
  const stage = el('div', { class: 'player-stage' }, stageHead, frame, stageRow);

  /* ---- 字幕 ---- */
  const transcriptList = el('ol', { class: 'transcript' });
  const noneNote = el(
    'p',
    { class: 'meta' },
    '字幕を隠しています。各行の ▶ でその部分だけ再生できます。',
  );
  let mode = resolveSubtitleMode(loadSubtitleMode(), set.transcript);
  const hasJa = resolveSubtitleMode('ja', set.transcript) === 'ja';

  const modeButtons = SUBTITLE_MODES.map((m) =>
    el(
      'button',
      {
        class: 'btn small',
        'aria-pressed': 'false',
        // 日本語訳を作る前に保存した動画には ja が無い。
        ...(m.id === 'ja' && !hasJa ? { disabled: 'disabled', title: '日本語訳がありません' } : {}),
        onclick: () => {
          mode = m.id;
          saveSubtitleMode(mode);
          keepRowInPlace(refreshMode);
        },
      },
      m.label,
    ),
  );

  function refreshMode() {
    SUBTITLE_MODES.forEach((m, i) => {
      modeButtons[i].setAttribute('aria-pressed', String(m.id === mode));
    });
    transcriptList.className = `transcript subs-${mode}`;
    noneNote.classList.toggle('hidden', mode !== 'none');
  }

  function renderTranscript() {
    // 再生区間に少しでも掛かる行だけを出す。
    const lines = grouped.filter((l) => l.end > play.start && l.start < play.end);
    transcriptList.replaceChildren(
      ...lines.map((line) =>
        el(
          'li',
          {},
          el(
            'div',
            { class: 'row-buttons' },
            el(
              'button',
              {
                class: 'btn small',
                'aria-label':
                  playMode === 'loop'
                    ? `${formatTime(line.start)} の文をくり返す`
                    : `${formatTime(line.start)} から続けて再生`,
                onclick: playRow(line),
              },
              `${playMode === 'loop' ? '🔂' : '▶'} ${formatTime(line.start)}`,
            ),
          ),
          el(
            'div',
            { class: 'line' },
            el(
              'div',
              { class: 'line-en' },
              line.speaker ? el('span', { class: 'meta' }, `${line.speaker}: `) : null,
              // 伏せ字 [ __ ] を推測で補った語 ([[語]]) は色を変えて出す
              splitFilled(line.text).map((part) =>
                part.filled
                  ? el(
                      'mark',
                      {
                        class: part.guessed ? 'filled guessed' : 'filled',
                        title: part.guessed
                          ? '伏せられていた語を、聞き取れなかったので文脈から推測しました'
                          : '伏せられていた語を、音声を聞いて補いました',
                      },
                      part.guessed ? `${part.text}?` : part.text,
                    )
                  : part.text,
              ),
            ),
            line.ja ? el('div', { class: 'line-ja' }, line.ja) : null,
          ),
        ),
      ),
    );
    rows = lines.map((line, i) => ({ line, li: transcriptList.children[i] }));
    currentRow = -1;
  }

  /* ---- 再生中の行のハイライトと自動スクロール ---- */
  let rows = [];
  let currentRow = -1;
  let autoScroll = loadAutoScroll();

  /**
   * 表示を切り替えても (日本語訳の有無で行の高さが変わる)、見ている行を画面の同じ位置に
   * 保つ。見ている行は、再生中の行が画面に見えていればそれ、無ければ動画のすぐ下の行。
   */
  function keepRowInPlace(change) {
    const below = stage.getBoundingClientRect().bottom;
    const visible = (li) => {
      const r = li.getBoundingClientRect();
      return r.bottom > below && r.top < window.innerHeight;
    };
    const current = rows[currentRow]?.li;
    const anchor =
      current && visible(current) ? current : rows.map((r) => r.li).find(visible);
    const before = anchor?.getBoundingClientRect().top;
    change();
    if (!anchor?.isConnected) return;
    window.scrollBy({ top: anchor.getBoundingClientRect().top - before, behavior: 'instant' });
  }

  /**
   * 行を、固定された動画 (stage) のすぐ下に来るようにスクロールする。
   * 再生中の行そのものではなく1つ前の行を渡し、再生中の行を上から2番目に置く
   * (直前の文も読み返せるように)。
   */
  function scrollToRow(li) {
    const below = stage.getBoundingClientRect().bottom;
    const top = li.getBoundingClientRect().top;
    if (Math.abs(top - below - 8) < 4) return;
    window.scrollTo({ top: window.scrollY + top - below - 8, behavior: 'smooth' });
  }

  function follow() {
    const player = video.player;
    if (!player || video.entryId !== entry.id) return;
    const index = currentLineIndex(
      rows.map((r) => r.line),
      player.currentTime(),
    );
    if (index === currentRow) return;
    rows[currentRow]?.li.classList.remove('current');
    currentRow = index;
    const row = rows[index];
    if (!row) return;
    row.li.classList.add('current');
    const userScrolling = Date.now() - video.manualScrollAt < MANUAL_SCROLL_PAUSE_MS;
    if (autoScroll && player.isPlaying() && !userScrolling) {
      scrollToRow((rows[index - 1] ?? row).li);
    }
  }

  clearInterval(video.followTimer);
  video.followTimer = setInterval(follow, 250);

  const autoScrollBtn = el(
    'button',
    {
      class: 'btn small icon-btn',
      'aria-label': '自動スクロール',
      title: '自動スクロール',
      onclick: () => {
        autoScroll = !autoScroll;
        saveAutoScroll(autoScroll);
        refreshAutoScroll();
        if (autoScroll && rows[currentRow]) scrollToRow(rows[currentRow].li);
      },
    },
    '',
  );
  function refreshAutoScroll() {
    autoScrollBtn.setAttribute('aria-pressed', String(autoScroll));
    autoScrollBtn.textContent = '↕';
  }
  refreshAutoScroll();
  stageRow.append(autoScrollBtn);

  // 表示の切り替えは、字幕を読み進めながら押せるよう動画の下 (固定部分) に置く。
  stage.append(
    el(
      'div',
      { class: 'controls segmented', role: 'group', 'aria-label': '字幕の表示' },
      modeButtons,
    ),
  );

  // 見出しと自動スクロールは固定エリアへ移したので、字幕カードは字幕だけ。
  const subtitleCard = el('div', { class: 'card' }, noneNote, transcriptList);

  /* ---- 覚えておきたいフレーズ (📝 のシート) ---- */
  const phraseBox = el('div', { class: 'phrase-box' });

  function renderPhrases() {
    const running = phraseJobs.has(entry.id);
    const error = phraseErrors.get(entry.id);
    const phrases = entry.phrases ?? [];
    // 登場箇所は、いま字幕に出ている行 (再生区間の内側) から探す
    const lines = rows.map((r) => r.line);
    const items = phrases.map((p) => {
      const hits = findPhraseLines(lines, p.forms);
      return el(
        'li',
        { class: 'phrase' },
        el(
          'div',
          { class: 'phrase-head' },
          el('strong', {}, p.phrase),
          el('span', { class: 'meta' }, hits.length ? `${hits.length}回` : 'この区間には無し'),
        ),
        el('div', {}, p.ja),
        el('div', { class: 'phrase-sound' }, `🔊 ${p.sound}`),
        hits.length
          ? el(
              'div',
              { class: 'phrase-lines' },
              hits.map((i) =>
                el(
                  'button',
                  {
                    class: 'btn small',
                    'aria-label': `${formatTime(lines[i].start)} の文を再生`,
                    onclick: () => {
                      closeSheet();
                      playRow(lines[i])();
                    },
                  },
                  `▶ ${formatTime(lines[i].start)}`,
                ),
              ),
            )
          : null,
      );
    });
    phraseBox.replaceChildren(
      el(
        'p',
        { class: 'meta' },
        'この動画でよく出てくる、覚えておくと聞き取りやすくなる表現です。' +
          '▶ でその文から再生します。',
      ),
      items.length ? el('ol', { class: 'phrase-list' }, items) : null,
      running ? el('p', { class: 'meta' }, '⏳ フレーズを選んでいます…') : null,
      error ? el('p', { class: 'meta error' }, `⚠ ${error}`) : null,
      !running && !items.length && !error
        ? el('p', { class: 'meta' }, 'まだフレーズがありません。')
        : null,
      el(
        'div',
        { class: 'controls' },
        el(
          'button',
          {
            class: 'btn small',
            disabled: running ? 'disabled' : null,
            onclick: () => makePhrases(entry),
          },
          items.length ? '↻ 選び直す' : '📝 フレーズを選ぶ',
        ),
      ),
    );
  }

  // 選び終わったら (このビューアを開き直していても) 保存データを取り込んで描き直す
  video.phrasesChanged = (id, latest) => {
    if (id !== entry.id) return;
    if (latest) {
      entry.phrases = latest.phrases;
      delete entry.phrasesPending;
    }
    renderPhrases();
  };

  refreshRange();
  renderTranscript();
  refreshMode();
  refreshPlayMode();
  renderPhrases();
  // 新しく作った字幕は、開いたときにフレーズを選ばせる (字幕の作成とは別の依頼)
  if (entry.phrasesPending) makePhrases(entry);
  return [stage, subtitleCard];
}

/* ---------- shell ---------- */

const PANELS = [
  ['listening', 'リスニング', listeningPanel],
  ['dictation', 'ディクテーション', dictationPanel],
  ['reading', 'リーディング', readingPanel],
  ['writing', '英作文', writingPanel],
];

/** 動画タブがメイン。先頭に置き、起動時はここを開く。 */
const MAIN_PANELS = [['video', '動画', videoPanel]];

/** その日の問題に紐づかないタブ。常に最後に並ぶ。 */
const EXTRA_PANELS = [
  ['review', '採点', reviewPanel],
  ['generate', '作成', generatePanel],
  ['settings', '設定', settingsPanel],
];

/** state.tab に入れると「その日のセットの最初のタブ」を開く。 */
const OPEN_DAY = Symbol('open-day');

function render(day) {
  stop();
  destroyVideoPlayer();
  const tabs = $('#tabs');
  const panels = $('#panels');
  tabs.replaceChildren();
  panels.replaceChildren();

  const dayEntries = PANELS.filter(([key]) => day[key]);
  const entries = [...MAIN_PANELS, ...dayEntries, ...EXTRA_PANELS];
  if (state.tab === OPEN_DAY) state.tab = dayEntries[0]?.[0] ?? null;

  for (const [key, label, build] of entries) {
    const panel = el('section', { class: 'panel', id: `panel-${key}` });
    panel.append(build(day));
    panels.append(panel);

    const tab = el(
      'button',
      {
        role: 'tab',
        'aria-selected': 'false',
        'aria-controls': `panel-${key}`,
        onclick: () => selectTab(key),
      },
      label,
    );
    tabs.append(tab);
  }

  selectTab(state.tab && entries.some(([k]) => k === state.tab) ? state.tab : entries[0][0]);
  updateScore();
}

function selectTab(key) {
  state.tab = key;
  // 動画タブでは日付の選択がいらないので、ヘッダを詰めて字幕の表示幅を空ける (CSS 側)。
  document.body.dataset.tab = key;
  stop();
  if (key !== 'video') video.player?.pause();
  document.querySelectorAll('#panels .panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${key}`);
  });
  document.querySelectorAll('#tabs button').forEach((b) => {
    b.setAttribute('aria-selected', String(b.getAttribute('aria-controls') === `panel-${key}`));
  });
  if (key === 'review') {
    // The preview is a snapshot; rebuild it whenever the tab is opened.
    const preview = document.querySelector('#panel-review textarea');
    if (preview) preview.value = buildSubmission(state.day, state.answers, state.setId);
  }
}

async function loadSet(setId) {
  state.day = await fetchSetFile(state.config.repo, setId);
  state.setId = setId;
  state.answers = loadAnswers(setId);
  $('#day-meta').textContent = `${state.day.topic.label} · TOEIC ${state.day.level.toeic} 相当`;
  const url = new URL(location.href);
  url.searchParams.set('set', setId);
  url.searchParams.delete('date');
  history.replaceState(null, '', url);
  render(state.day);
}

/**
 * 選択肢を index の内容から作り直す (生成直後に新しいセットを足すため)。
 * 同じ日に複数セットがあると日付とテーマだけでは区別できないので、
 * id の連番 (`YYYY-MM-DD-2` の 2) を添える。
 */
function setLabel({ id, date, topic }) {
  const seq = String(id).slice(11);
  return `${date} · ${topic}${seq ? ` #${seq}` : ''}`;
}

function refreshSetPicker(selected) {
  const select = $('#day-select');
  select.replaceChildren(
    ...state.index.days.map((d) => el('option', { value: d.id }, setLabel(d))),
  );
  select.value = selected;
}

/**
 * video.html (Android のホーム画面に置くアプリ) は動画タブだけを出す。
 * 日次セットを読まないので、問題が1つも無くても動く。
 */
const VIDEO_ONLY = document.body.dataset.app === 'video';

function renderVideoOnly() {
  const panel = el('section', { class: 'panel active', id: 'panel-video' });
  panel.append(videoPanel());
  $('#panels').replaceChildren(panel);
  document.body.dataset.tab = 'video';
}

/**
 * sw.js を登録する。役目は2つ: Android の「アプリをインストール」の条件を満たすことと、
 * 起動のたびに最新のファイルを取りに行くこと (古い画面のまま、を防ぐ)。
 * 失敗してもアプリは普通に動くので握りつぶす。
 */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

/** sticky な動画の top に使うヘッダの高さ。折り返しや表示切り替えで変わるので見張る。 */
function trackHeaderHeight() {
  const header = document.querySelector('header');
  const update = () =>
    document.documentElement.style.setProperty('--header-h', `${header.offsetHeight}px`);
  update();
  if ('ResizeObserver' in window) new ResizeObserver(update).observe(header);
}

async function boot() {
  trackHeaderHeight();
  registerServiceWorker();
  if (VIDEO_ONLY) return bootVideoOnly();
  try {
    const [config, index, topics] = await Promise.all([
      fetch('data/config.json', { cache: 'no-cache' }).then((r) => r.json()),
      fetch('data/index.json', { cache: 'no-cache' }).then((r) => r.json()),
      // 設定タブでしか使わないが、失敗してもアプリ全体は動かす。
      fetch('data/topics.json', { cache: 'no-cache' })
        .then((r) => r.json())
        .catch(() => ({ topics: [] })),
    ]);
    state.config = config;
    state.index = index;
    state.topics = topics.topics ?? [];

    if (index.days.length === 0) throw new Error('問題がまだありません');

    const params = new URL(location.href).searchParams;
    const requested = params.get('set') ?? params.get('date');
    const initial = index.days.some((d) => d.id === requested) ? requested : index.days[0].id;
    refreshSetPicker(initial);
    $('#day-select').addEventListener('change', (e) => loadSet(e.target.value).catch(showError));

    await loadSet(initial);

    // Voice loading can take up to a second in some browsers; never make the
    // learner wait on it to see the questions.
    if (!isSupported()) toast('この端末では音声再生が使えません');
    else initSpeech(config.speech.lang);

    // 生成待ちのまま離脱していたら追いかけを再開する。
    if (loadPendingGeneration()) pollForNewSet();
  } catch (err) {
    showError(err);
  }
}

/** 共有で届いたもの (sw.js が Cache に置く) を1回だけ取り出す。無ければ null。 */
async function takeSharedPayload() {
  const url = new URL(location.href);
  if (!url.searchParams.has('shared') || !('caches' in window)) return null;
  url.searchParams.delete('shared');
  history.replaceState(null, '', url);
  try {
    const cache = await caches.open('english-training-share');
    const response = await cache.match('shared-payload');
    if (!response) return null;
    await cache.delete('shared-payload');
    return await response.json();
  } catch {
    return null;
  }
}

async function bootVideoOnly() {
  try {
    state.config = await fetch('data/config.json', { cache: 'no-cache' }).then((r) => r.json());
    renderVideoOnly();
    const shared = await takeSharedPayload();
    if (shared) video.receiveShare?.(shared);
  } catch (err) {
    showError(err);
  }
}

function showError(err) {
  $('#status').textContent = err.message ?? String(err);
}

boot();
