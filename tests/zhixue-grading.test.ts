import assert from 'node:assert/strict';
import test from 'node:test';
import {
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
