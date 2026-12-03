import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildCrawlFrameScript,
  parseScoreButtonLabel,
  scoreOptionCluster,
} from '../src/main/zhixue-crawl-utils';
import {
  breakdownReferenceAnswer,
  extractJsonObject,
  type AiGateway,
} from '../src/shared/ai-engine';

test('网阅分值标签解析：兼容小数/.5/快捷键后缀/满分零分/扣分，排除题号百分比页码', () => {
  assert.deepEqual(parseScoreButtonLabel('0'), { label: '0', value: 0, isZeroMark: true });
  assert.deepEqual(parseScoreButtonLabel('0.5'), { label: '0.5', value: 0.5, isZeroMark: undefined });
  assert.deepEqual(parseScoreButtonLabel('.5'), { label: '.5', value: 0.5, isZeroMark: undefined });
  assert.deepEqual(parseScoreButtonLabel('+2分'), { label: '+2分', value: 2, isZeroMark: undefined });
  assert.deepEqual(parseScoreButtonLabel('得3分'), { label: '得3分', value: 3, isZeroMark: undefined });

  // Trailing shortcut text variants
  assert.deepEqual(parseScoreButtonLabel('3\n快捷键3'), { label: '3', value: 3, isZeroMark: undefined });
  assert.deepEqual(parseScoreButtonLabel('3(F3)'), { label: '3', value: 3, isZeroMark: undefined });
  assert.deepEqual(parseScoreButtonLabel('3 [3]'), { label: '3', value: 3, isZeroMark: undefined });
  assert.deepEqual(parseScoreButtonLabel('3分(Alt+3)'), { label: '3分', value: 3, isZeroMark: undefined });
  assert.deepEqual(parseScoreButtonLabel('3 · K3'), { label: '3', value: 3, isZeroMark: undefined });

  // Full / Zero / Half / Deduction
  assert.deepEqual(parseScoreButtonLabel('满分(6)'), { label: '满分(6)', value: 6, isFullMark: true });
  assert.deepEqual(parseScoreButtonLabel('满分'), { label: '满分', value: null, isFullMark: true });
  assert.deepEqual(parseScoreButtonLabel('零分'), { label: '零分', value: 0, isZeroMark: true });
  assert.deepEqual(parseScoreButtonLabel('-1.5'), { label: '-1.5', value: -1.5, isDelta: true });

  // Non-score distractors must return null
  assert.equal(parseScoreButtonLabel('第3题'), null);
  assert.equal(parseScoreButtonLabel('30%'), null);
  assert.equal(parseScoreButtonLabel('3/10'), null);
  assert.equal(parseScoreButtonLabel('2026'), null);
  assert.equal(parseScoreButtonLabel('1页'), null);
  assert.equal(parseScoreButtonLabel('12:30'), null);

  // Attribute fallbacks for <input type="button"> or icon-only buttons
  assert.deepEqual(parseScoreButtonLabel('', { valueAttr: '4' }), {
    label: '4',
    value: 4,
    isZeroMark: undefined,
  });
  assert.deepEqual(parseScoreButtonLabel('', { dataScore: '2.5' }), {
    label: '2.5',
    value: 2.5,
    isZeroMark: undefined,
  });
});

test('网阅控件聚类评分：真实打分面板（含0/小数/满分）稳定压过分页栏与题号栏', () => {
  const paginationScore = scoreOptionCluster({
    items: Array.from({ length: 12 }, (_, i) => ({ value: i + 1 })),
    containerHint: 'el-pagination is-background top-pager',
    leftRatio: 0.2,
    bottomPx: 42,
    uniformGrid: true,
  });

  const questionNavScore = scoreOptionCluster({
    items: Array.from({ length: 18 }, (_, i) => ({ value: i + 1 })),
    containerHint: 'question-list sidebar',
    leftRatio: 0.05,
    bottomPx: 300,
    uniformGrid: true,
  });

  const realScorePad = scoreOptionCluster({
    items: [
      { value: 0, isZeroMark: true },
      { value: 1 },
      { value: 2 },
      { value: 3 },
      { value: 4 },
      { value: 5 },
      { value: 6, isFullMark: true },
    ],
    containerHint: 'marking-right score-board',
    leftRatio: 0.72,
    bottomPx: 420,
    uniformGrid: true,
  });

  const halfStepPad = scoreOptionCluster({
    items: [
      { value: 0, isZeroMark: true },
      { value: 0.5 },
      { value: 1 },
      { value: 1.5 },
      { value: 2 },
      { value: 6, isFullMark: true },
    ],
    containerHint: 'panel',
    leftRatio: 0.65,
    bottomPx: 460,
    uniformGrid: true,
  });

  assert.ok(paginationScore < 0, `Pagination cluster must score negative, got ${paginationScore}`);
  assert.ok(questionNavScore < 0, `Question nav cluster must score negative, got ${questionNavScore}`);
  assert.ok(realScorePad > 60, `Real scoreboard must score high, got ${realScorePad}`);
  assert.ok(halfStepPad > realScorePad * 0.7, `Half-step pad must rank well (${halfStepPad})`);
});

test('参考答案图片拆点：支持纯图片视觉识图，并在纯文本模型失败时自动回退 OCR + judge', async () => {
  // Case 1: Vision model directly succeeds with image_url payload
  let seenRole = '';
  let hasImageUrl = false;
  const visionGateway: AiGateway = {
    async chatCompletion(role, messages) {
      seenRole = role;
      hasImageUrl = JSON.stringify(messages).includes('image_url');
      return JSON.stringify({
        referenceAnswer: '解：由动能定理 W = 1/2 mv^2（2分），解得 v = 4 m/s（2分）。',
        criteria: [
          { unitLabel: '第1问', unitMax: '4', description: '写出动能定理表达式', maxScore: '2', stepScore: '1' },
          { unitLabel: '第1问', unitMax: '4', description: '解得末速度 v = 4 m/s', maxScore: '2', stepScore: '1' },
        ],
      });
    },
    async runOcr() {
      return null;
    },
  };

  const direct = await breakdownReferenceAnswer(visionGateway, {
    prompt: '求滑块末速度',
    referenceAnswer: '',
    referenceImages: ['data:image/png;base64,iVBORw0KGgo='],
  });
  assert.equal(seenRole, 'vision');
  assert.equal(hasImageUrl, true);
  assert.ok(direct.referenceAnswer.includes('动能定理'));
  assert.equal(direct.criteria.length, 2);

  // Case 2: Vision fails (e.g. text-only model), automatically falls back to runOcr + judge
  const fallbackRoles: string[] = [];
  const textPlusOcrGateway: AiGateway = {
    async chatCompletion(role) {
      fallbackRoles.push(role);
      if (role === 'vision') {
        throw new Error('当前模型不支持 image_url 输入');
      }
      return JSON.stringify({
        referenceAnswer: 'F = ma (2分)，a = 5 m/s^2 (2分)',
        criteria: [
          { unitLabel: '第1问', unitMax: '4', description: '列出牛顿第二定律 F = ma', maxScore: '2', stepScore: '1' },
          { unitLabel: '第1问', unitMax: '4', description: '求得加速度 a = 5 m/s^2', maxScore: '2', stepScore: '1' },
        ],
      });
    },
    async runOcr() {
      return 'F = ma (2分)\na = 5 m/s^2 (2分)';
    },
  };

  const fallbackOut = await breakdownReferenceAnswer(textPlusOcrGateway, {
    prompt: '',
    referenceAnswer: '',
    referenceImages: ['data:image/png;base64,iVBORw0KGgo='],
  });
  assert.deepEqual(fallbackRoles, ['vision', 'judge']);
  assert.equal(fallbackOut.criteria.length, 2);
  assert.ok(fallbackOut.referenceAnswer.includes('F = ma'));

  // Case 3: Vision returns plain Markdown/Chinese text (no JSON) -> auto-recovered by 2nd-pass judge
  const calls3: string[] = [];
  const plainTextRecovered = await breakdownReferenceAnswer(
    {
      async chatCompletion(role) {
        calls3.push(role);
        if (role === 'vision') {
          return '参考答案识别结果：\n1. 写出动能定理 \\frac{1}{2}mv^2 = mgh（2分）\n2. 解得 v = 4 m/s（2分）';
        }
        return JSON.stringify({
          reference_answer: '1. 写出动能定理 1/2 mv^2 = mgh（2分）；2. 解得 v = 4 m/s（2分）',
          points: [
            { unit_label: '第1问', unit_max: '4', desc: '写出动能定理表达式', score: '2', step_score: '1' },
            { unit_label: '第1问', unit_max: '4', desc: '解得 v = 4 m/s', score: '2', step_score: '1' },
          ],
        });
      },
      async runOcr() {
        return null;
      },
    },
    {
      prompt: '求物块速度',
      referenceAnswer: '',
      referenceImages: ['data:image/png;base64,iVBORw0KGgo='],
    },
  );
  assert.deepEqual(calls3, ['vision', 'judge']);
  assert.equal(plainTextRecovered.criteria.length, 2);
  assert.ok(plainTextRecovered.referenceAnswer.includes('动能定理'));
  assert.equal(plainTextRecovered.criteria[0].description, '写出动能定理表达式');

  // Case 4: Top-level JSON array alias format accepted cleanly
  const topArrayOut = extractJsonObject<unknown[]>(
    '<think>先列出得分点</think>\n```json\n[{"description":"列牛顿第二定律 F=ma","maxScore":"2","stepScore":"1"}]\n```',
  );
  assert.equal(Array.isArray(topArrayOut), true);
  assert.equal(topArrayOut.length, 1);

  const arrayBreakdown = await breakdownReferenceAnswer(
    {
      async chatCompletion() {
        return '<think>推理步骤</think>\n[{"desc":"列牛顿第二定律 F=ma","maxScore":"2","stepScore":"1"}]';
      },
      async runOcr() {
        return null;
      },
    },
    { prompt: '', referenceAnswer: 'F=ma', referenceImages: [] },
  );
  assert.equal(arrayBreakdown.criteria.length, 1);
  assert.equal(arrayBreakdown.criteria[0].description, '列牛顿第二定律 F=ma');

  // Case 5: Image refusal message when OCR is off throws actionable AI_CONFIG error
  await assert.rejects(
    () =>
      breakdownReferenceAnswer(
        {
          async chatCompletion() {
            return '抱歉，我是纯文本模型，无法查看图片内容，请提供文字版答案。';
          },
          async runOcr() {
            return null;
          },
        },
        { prompt: '', referenceAnswer: '', referenceImages: ['data:image/png;base64,iVBORw0KGgo='] },
      ),
    (err: Error) => {
      assert.ok(err.message.includes('无法查看图片'));
      return true;
    },
  );
});

test('buildCrawlFrameScript clipRect：按框选得分区坐标剪枝，忽略框外题号/分页按钮', () => {
  type FakeRect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
  type FakeEl = {
    nodeType: number;
    id: string;
    tagName: string;
    innerText: string;
    textContent: string;
    childNodes: Array<{ nodeType: number; nodeValue: string }>;
    children: FakeEl[];
    disabled: boolean;
    isContentEditable: boolean;
    parentElement: FakeEl | null;
    parentNode: FakeEl | null;
    ownerDocument: unknown;
    shadowRoot: null;
    className: string;
    title: string;
    _rect: FakeRect;
    getBoundingClientRect: () => FakeRect;
    getAttribute: (k: string) => string | null;
    setAttribute: () => void;
    removeAttribute: () => void;
    closest: () => null;
    matches: (sel: string) => boolean;
    contains: (other: unknown) => boolean;
    dispatchEvent: () => boolean;
    click: () => void;
  };

  const fakeWindow = {
    location: { href: 'https://example.test/marking' },
    getComputedStyle: () => ({
      display: 'inline-flex',
      visibility: 'visible',
      opacity: '1',
      cursor: 'pointer',
      pointerEvents: 'auto',
    }),
  };

  const fakeDoc: {
    defaultView: typeof fakeWindow;
    querySelector: () => null;
    querySelectorAll: (sel: string) => FakeEl[];
  } = {
    defaultView: fakeWindow,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const makeButton = (label: string, x: number, y: number, w = 36, h = 28): FakeEl => {
    const rect: FakeRect = { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h };
    const el: FakeEl = {
      nodeType: 1,
      id: '',
      tagName: 'BUTTON',
      innerText: label,
      textContent: label,
      childNodes: [{ nodeType: 3, nodeValue: label }],
      children: [],
      disabled: false,
      isContentEditable: false,
      parentElement: null,
      parentNode: null,
      ownerDocument: fakeDoc,
      shadowRoot: null,
      className: 'btn',
      title: '',
      _rect: rect,
      getBoundingClientRect: () => rect,
      getAttribute: () => null,
      setAttribute: () => {},
      removeAttribute: () => {},
      closest: () => null,
      matches: () => false,
      contains: (other) => other === el,
      dispatchEvent: () => true,
      click: () => {},
    };
    return el;
  };

  // Page has distractor buttons at x=20..90 AND real score buttons inside clipRect x=420..560
  const outsideBtn1 = makeButton('12', 20, 20);
  const outsideBtn2 = makeButton('13', 65, 20);
  const insideBtn0 = makeButton('0', 420, 120);
  const insideBtn1 = makeButton('1', 465, 120);
  const insideBtn2 = makeButton('2', 510, 120);
  const submitInside = makeButton('提交', 450, 175, 80, 32);

  const allElements = [outsideBtn1, outsideBtn2, insideBtn0, insideBtn1, insideBtn2, submitInside];
  fakeDoc.querySelectorAll = (sel: string) => {
    if (sel.includes('data-cyz-') || sel.includes('input') && !sel.includes('button')) return [];
    return allElements;
  };

  const script = buildCrawlFrameScript({
    frameKey: 'f-test',
    clipRect: { x: 400, y: 100, width: 220, height: 140 },
  });

  const sandbox = {
    location: { href: 'https://example.test/marking' },
    getComputedStyle: fakeWindow.getComputedStyle,
    window: fakeWindow,
    document: fakeDoc,
    ShadowRoot: undefined,
    CSS: { escape: (s: string) => s },
    Map,
    Set,
    Array,
    Math,
    Number,
    String,
    RegExp,
    Boolean,
  };

  const result = vm.runInNewContext(script, sandbox) as {
    scoreOptions: Array<{ label: string; value: number | null }>;
    submitButton: { label: string } | null;
  };

  const labels = Array.from(result.scoreOptions, (o) => o.label);
  assert.deepEqual(labels, ['0', '1', '2'], 'clipRect must retain score buttons inside box and exclude outside buttons');
  assert.equal(result.submitButton?.label, '提交');
});
