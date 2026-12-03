import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AiKeychainStore, normalizeModelsEndpoint } from '../src/main/keychain';
import { AI_PLATFORM_LINKS, AI_PRESETS, findPlatformLinkForUrl } from '../src/shared/ai-presets';
import { isPaddleOcrVlModel, MainAiProxy } from '../src/main/ai-proxy';
import {
  analyzeRgbaInk,
  breakdownReferenceAnswer,
  compareVlmWithOcr,
  computeObjectiveConfidence,
  extractJsonObject,
  highlightScanSegments,
  runBlindScanStage,
  runScoringStage,
  verifyQuoteInText,
  type AiGateway,
  type AiProgressEvent,
  type ImageGateResult,
} from '../src/shared/ai-engine';
import type { Rubric } from '../src/shared/types';

const sampleRubric: Rubric = {
  id: 'rubric-1',
  itemId: 'item-1',
  version: 1,
  createdAt: '2026-11-19T00:00:00Z',
  frozenAt: '2026-11-19T00:01:00Z',
  referenceAnswer: '由牛顿第二定律 F = ma 得 a = F/m = 5/2 = 2.5 m/s²',
  criteria: [
    {
      id: 'c1',
      scoringUnitId: 'u1',
      description: '正确列出牛顿第二定律 F = ma',
      maxUnits: 200,
      stepUnits: 100,
      exclusiveGroup: null,
    },
    {
      id: 'c2',
      scoringUnitId: 'u1',
      description: '代入数据算出加速度 a = 2.5 m/s²',
      maxUnits: 200,
      stepUnits: 100,
      exclusiveGroup: null,
    },
  ],
};

const clearGate: ImageGateResult = {
  ok: true,
  width: 600,
  height: 300,
  inkRatio: 0.08,
  blankSuspected: false,
  reason: '本地图像闸门通过',
};

test('AI 主进程代理：统一模型默认复用、自定义视觉分工与本机免 Key HTTP OCR', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-ai-'));
  const kc = new AiKeychainStore(dir);
  const proxy = new MainAiProxy(kc);

  kc.save({
    general: { provider: 'deepseek', url: '', model: 'deepseek-chat', key: 'ds-key' },
    vision: { mode: 'custom', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-max', key: 'qwen-key' },
    judge: { mode: 'inherit', url: '', model: '' },
    ocr: { mode: 'http-ocr', url: 'http://127.0.0.1:8500/ocr', model: '' },
  });

  const calls: Array<{ url: string; auth: string }> = [];
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    calls.push({ url, auth: headers.Authorization || '' });
    if (url.includes('127.0.0.1:8500')) {
      return new Response(JSON.stringify({ text: 'F = ma, a = 2.5 m/s²' }), { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  }) as typeof fetch;

  await proxy.chatCompletion('vision', [{ role: 'user', content: 'hi' }]);
  await proxy.chatCompletion('judge', [{ role: 'user', content: 'hi' }]);
  const ocrText = await proxy.runOcr('data:image/png;base64,AAAA');

  assert.equal(calls[0].url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(calls[0].auth, 'Bearer qwen-key');
  assert.equal(calls[1].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[1].auth, 'Bearer ds-key');
  assert.equal(calls[2].url, 'http://127.0.0.1:8500/ocr');
  assert.equal(calls[2].auth, '');
  assert.equal(ocrText, 'F = ma, a = 2.5 m/s²');
});

test('本地图像预检：拦截 942×4 残片废图与纯白空白卡，放行正常墨迹答卷', () => {
  const garbage = analyzeRgbaInk(new Uint8ClampedArray(942 * 4 * 4), 942, 4);
  assert.equal(garbage.ok, false);

  const white = new Uint8ClampedArray(200 * 100 * 4).fill(255);
  const blank = analyzeRgbaInk(white, 200, 100);
  assert.equal(blank.ok, true);
  assert.equal(blank.blankSuspected, true);

  const ink = new Uint8ClampedArray(200 * 100 * 4).fill(255);
  for (let i = 0; i < 1200; i++) {
    ink[i * 4] = 20;
    ink[i * 4 + 1] = 20;
    ink[i * 4 + 2] = 20;
  }
  const normal = analyzeRgbaInk(ink, 200, 100);
  assert.equal(normal.ok, true);
  assert.equal(normal.blankSuspected, false);
});

test('VLM × OCR 关键符号交叉比对与标黄高亮', () => {
  const ok = compareVlmWithOcr('由 F = ma 得 a = 2.5 m/s²', 'F = ma, a = 2.5 m/s2');
  assert.equal(ok.hasCriticalConflict, false);
  assert.ok(ok.agreementScore >= 36);

  const diff = compareVlmWithOcr('由 F = ma 得 a = 2.5 m/s', 'F = ma, a = 25 m/s²');
  assert.equal(diff.hasCriticalConflict, true);
  assert.ok(diff.conflicts.some((c) => c.kind === 'number' && c.vlm === '2.5' && c.ocr === '25'));
  assert.ok(highlightScanSegments('a = 2.5 m/s', diff.conflicts).some((s) => s.conflict));
});

test('两段防幻觉流水线：阶段一盲识图隔离 + 功率阈值与红线熔断', async () => {
  let stage1Prompt = '';
  const gateway: AiGateway = {
    async chatCompletion(role, messages) {
      if (role === 'vision') {
        stage1Prompt = JSON.stringify(messages);
        return JSON.stringify({
          restoredText: '解：根据牛顿第二定律 F = ma，代入得 a = 5/2 = 2.5 m/s²',
          formulas: ['F = ma', 'a = 2.5 m/s²'],
          legibility: 'clear',
          legibilityNote: '字迹清晰',
        });
      }
      return JSON.stringify({
        adoptions: [
          { criterionId: 'c1', status: 'full', suggestedScore: '2', quote: 'F = ma', reason: '公式正确' },
          { criterionId: 'c2', status: 'full', suggestedScore: '2', quote: 'a = 5/2 = 2.5 m/s²', reason: '结果正确' },
        ],
        overallComment: '步骤完整',
      });
    },
    async runOcr() {
      return '解：F = ma，a = 5/2 = 2.5 m/s2';
    },
  };

  const scan = await runBlindScanStage(gateway, { imageDataUrls: ['data:image/png;base64,AA'], imageGate: clearGate });
  assert.equal(stage1Prompt.includes('参考答案'), false);
  const res = await runScoringStage(gateway, {
    scan,
    scanText: scan.restoredText,
    rubric: sampleRubric,
    itemPrompt: '求加速度',
    threshold: 88,
  });
  assert.equal(res.totalUnits, 400);
  assert.equal(res.confidence.decision, 'auto');
  assert.equal(verifyQuoteInText('F = ma', scan.restoredText), true);

  const blankRes = computeObjectiveConfidence({
    scan: { ...scan, imageGate: { ...clearGate, blankSuspected: true } },
    adoptions: res.adoptions,
    rubric: sampleRubric,
    ruleError: '',
    threshold: 50,
  });
  assert.equal(blankRes.total, 0);
  assert.equal(blankRes.decision, 'manual');
});

test('参考答案 AI 一键拆解得分点 + 拉取模型地址规范化', async () => {
  assert.equal(
    normalizeModelsEndpoint('https://api.deepseek.com/chat/completions'),
    'https://api.deepseek.com/models',
  );
  const gateway: AiGateway = {
    async chatCompletion() {
      return JSON.stringify({
        referenceAnswer: 'F=ma',
        criteria: [{ unitLabel: '第1问', unitMax: '4', description: '公式正确', maxScore: '2', stepScore: '1' }],
      });
    },
    async runOcr() {
      return null;
    },
  };
  const out = await breakdownReferenceAnswer(gateway, {
    prompt: '求加速度',
    referenceAnswer: 'F=ma',
    referenceImages: [],
  });
  assert.equal(out.criteria.length, 1);
  assert.equal(out.criteria[0].maxScore, '2');
});

test('AI 开放平台跳转链接与 OCR/视觉预设完整性校验', () => {
  for (const link of Object.values(AI_PLATFORM_LINKS)) {
    const u = new URL(link.url);
    assert.equal(u.protocol, 'https:', `平台链接 ${link.id} 必须为 HTTPS`);
  }
  assert.ok(AI_PRESETS.general.some((p) => p.id === 'deepseek'));
  assert.ok(AI_PRESETS.general.some((p) => p.id === 'siliconflow'));
  assert.ok(AI_PRESETS.ocrModel.some((p) => p.model.includes('DeepSeek-OCR')));
  assert.ok(AI_PRESETS.ocrModel.some((p) => p.model.includes('qwen-vl-ocr')));
  assert.ok(AI_PRESETS.ocrHttp.some((p) => p.id === 'pix2text'));
  assert.equal(findPlatformLinkForUrl('https://api.siliconflow.cn/v1')?.id, 'siliconflow');
  assert.equal(findPlatformLinkForUrl('https://api.deepseek.com')?.id, 'deepseek');
});

test('extractJsonObject 容错解析：思维链标签、未转义 LaTeX 反斜杠、裸换行与尾逗号', () => {
  // 1. <think> containing LaTeX braces + leading prose + fenced JSON + unescaped LaTeX + trailing comma
  const tricky = [
    '<think>先推导 \\frac{1}{2}mv^2 = mgh，注意 \\theta 与 \\Delta E。</think>',
    '以下是整理后的结果（公式见 {1} 与 {2}）：',
    '```json',
    '{',
    '  "referenceAnswer": "第一行：v_0 = 2 m/s\n第二行：由 \\Delta E = \\frac{1}{2}mv^2 = \\sqrt{2gh} \\times \\theta + \\beta \\right \\nabla \\(F=ma\\)",',
    '  "criteria": [',
    '    { "description": "写出动能定理 \\frac{1}{2}mv^2", "maxScore": "2", "stepScore": "1", },',
    '  ],',
    '}',
    '```',
    '以上为全部得分点。',
  ].join('\n');

  const parsed = extractJsonObject<{ referenceAnswer: string; criteria: Array<{ description: string }> }>(tricky);
  assert.ok(parsed.referenceAnswer.includes('第一行：v_0 = 2 m/s\n第二行：'));
  assert.ok(parsed.referenceAnswer.includes('\\frac{1}{2}mv^2'));
  assert.ok(parsed.referenceAnswer.includes('\\Delta E'));
  assert.ok(parsed.referenceAnswer.includes('\\sqrt{2gh}'));
  assert.ok(parsed.referenceAnswer.includes('\\times'));
  assert.ok(parsed.referenceAnswer.includes('\\theta'));
  assert.ok(parsed.referenceAnswer.includes('\\beta'));
  assert.ok(parsed.referenceAnswer.includes('\\right'));
  assert.ok(parsed.referenceAnswer.includes('\\nabla'));
  assert.ok(parsed.referenceAnswer.includes('\\(F=ma\\)'));
  assert.equal(parsed.criteria.length, 1);

  // 2. HTML error page detection
  assert.throws(
    () => extractJsonObject('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'),
    /HTML 网页/,
  );

  // 3. Unclosed <think> truncation detection
  assert.throws(
    () => extractJsonObject('<think>正在仔细辨认图片中的公式 \\frac{1}{2}'),
    /深度思考过程未结束即被截断/,
  );

  // 4. Truncated JSON inside object detection
  assert.throws(
    () => extractJsonObject('{"referenceAnswer":"解：动能定理","criteria":[{"description":"第一步'),
    /疑似被截断/,
  );

  // 5. Plain text failure preserves diagnostic preview
  assert.throws(
    () => extractJsonObject('这道题无法判断学生字迹'),
    /原始返回预览：这道题无法判断学生字迹/,
  );
});

test('MainAiProxy 深度思考耗尽诊断、HTML/SSE 兼容与脱敏诊断日志落盘', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-ai-diag-'));
  const kc = new AiKeychainStore(dir);
  const proxy = new MainAiProxy(kc, dir);
  const secretKey = 'sk-super-secret-token-123456';

  kc.save({
    general: { provider: 'deepseek', url: '', model: 'deepseek-reasoner', key: secretKey },
    vision: { mode: 'inherit', url: '', model: '' },
    judge: { mode: 'inherit', url: '', model: '' },
    ocr: { mode: 'off', url: '', model: '' },
  });

  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Empty content + reasoning_content + finish_reason='length' -> actionable reasoning error
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'length',
            message: {
              content: '',
              reasoning_content: `推理中引用 Bearer ${secretKey} 与 data:image/png;base64,ABCDEF1234567890`,
            },
          },
        ],
      }),
      { status: 200 },
    )) as typeof fetch;

  await assert.rejects(
    () =>
      proxy.chatCompletion('judge', [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,SECRETIMGDATA' } }] },
      ]),
    /深度思考耗尽了输出上限/,
  );

  // 2. HTTP 200 HTML response -> Base URL guidance
  globalThis.fetch = (async () =>
    new Response('<html><body>Nginx 404</body></html>', { status: 200 })) as typeof fetch;
  await assert.rejects(
    () => proxy.chatCompletion('judge', [{ role: 'user', content: 'hi' }]),
    /HTML 网页/,
  );

  // 3. HTTP 200 upstream { error } envelope
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { code: 'invalid_model', message: `model bad ${secretKey}` } }), {
      status: 200,
    })) as typeof fetch;
  await assert.rejects(
    () => proxy.chatCompletion('judge', [{ role: 'user', content: 'hi' }]),
    /模型服务返回错误/,
  );

  // 4. SSE data chunks fallback despite stream:false
  globalThis.fetch = (async () =>
    new Response(
      [
        'data: {"choices":[{"delta":{"content":"{\\"ok\\":"}}]}',
        'data: {"choices":[{"delta":{"content":"true}"},"finish_reason":"stop"}]}',
        'data: [DONE]',
      ].join('\n'),
      { status: 200 },
    )) as typeof fetch;
  const sseText = await proxy.chatCompletion('judge', [{ role: 'user', content: 'hi' }]);
  assert.equal(sseText, '{"ok":true}');

  // 5. Verify diagnostic log file exists and contains ZERO API key / base64 image data
  const logs = proxy.getRecentDiagnosticLogs(20);
  assert.ok(logs.path && fs.existsSync(logs.path));
  assert.ok(logs.entries.length >= 4);
  const fullLog = fs.readFileSync(logs.path, 'utf8');
  assert.equal(fullLog.includes(secretKey), false, 'Diagnostic log must NEVER contain API keys');
  assert.equal(fullLog.includes('SECRETIMGDATA'), false, 'Diagnostic log must NEVER contain request base64 images');
  assert.equal(fullLog.includes('ABCDEF1234567890'), false, 'Diagnostic log must redact base64 payloads in previews');
  assert.ok(fullLog.includes('chat_empty'));
  assert.ok(fullLog.includes('chat_ok'));
});

test('MainAiProxy deepseek-flash 自适应思考参数与通用自愈重试（思考耗尽 / HTTP 400 max_tokens）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-ai-retry-'));
  const kc = new AiKeychainStore(dir);
  const proxy = new MainAiProxy(kc, dir);

  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. deepseek-flash on api.deepseek.com: sends max_tokens:128000 & passes reasoning_effort:'low'
  kc.save({
    general: { provider: 'deepseek', url: '', model: 'deepseek-flash', key: 'ds-test-key' },
    vision: { mode: 'inherit', url: '', model: '' },
    judge: { mode: 'inherit', url: '', model: '' },
    ocr: { mode: 'off', url: '', model: '' },
  });

  const dsPayloads: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    dsPayloads.push(body);
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                restoredText: 'F = ma',
                formulas: ['F = ma'],
                legibility: 'clear',
                legibilityNote: '字迹清晰',
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const scanRes = await runBlindScanStage(proxy, {
    imageDataUrls: ['data:image/png;base64,AA'],
    imageGate: clearGate,
  });
  assert.equal(scanRes.restoredText, 'F = ma');
  assert.equal(dsPayloads[0].max_tokens, 128000);
  assert.equal(dsPayloads[0].reasoning_effort, 'low');

  // 2. deepseek-flash exhausting reasoning even with 'low' automatically retries ONCE with 'none'
  const flashRetryEfforts: Array<unknown> = [];
  let flashAttempt = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    flashAttempt++;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    flashRetryEfforts.push(body.reasoning_effort);
    if (flashAttempt === 1) {
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '长考耗尽' } }],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                referenceAnswer: '15.(7分) 解得 v=10 m/s',
                criteria: [{ description: '列出动能定理', maxScore: '2', stepScore: '1' }],
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const breakdownOut = await breakdownReferenceAnswer(proxy, {
    prompt: '',
    referenceAnswer: '',
    referenceImages: ['data:image/png;base64,AA'],
  });
  assert.deepEqual(flashRetryEfforts, ['low', 'none']);
  assert.equal(breakdownOut.criteria.length, 1);

  // 3. Non-DeepSeek provider (DashScope qwen-vl-max): sends max_tokens:128000 and NO reasoning_effort
  kc.save({
    general: {
      provider: 'custom',
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-vl-max',
      key: 'qwen-key',
    },
    vision: { mode: 'inherit', url: '', model: '' },
    judge: { mode: 'inherit', url: '', model: '' },
    ocr: { mode: 'off', url: '', model: '' },
  });

  const qwenPayloads: Array<Record<string, unknown>> = [];
  let qwenCall = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    qwenCall++;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    qwenPayloads.push(body);
    if (qwenCall === 1) {
      return new Response('max_tokens valid range is [1, 4096]', { status: 400 });
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                adoptions: [
                  { criterionId: 'c1', status: 'full', suggestedScore: '2', quote: 'F = ma', reason: 'ok' },
                  { criterionId: 'c2', status: 'full', suggestedScore: '2', quote: '2.5', reason: 'ok' },
                ],
                overallComment: 'good',
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const scoreOut = await runScoringStage(proxy, {
    scan: scanRes,
    scanText: '由 F = ma 得 a = 2.5 m/s²',
    rubric: sampleRubric,
    itemPrompt: '求加速度',
    threshold: 88,
  });
  assert.equal(scoreOut.totalUnits, 400);
  assert.equal('reasoning_effort' in qwenPayloads[0], false);
  assert.equal(qwenPayloads[0].max_tokens, 128000);
  assert.equal(qwenPayloads[1].max_tokens, 4096, 'HTTP 400 max_tokens limit must auto-retry with cap 4096');

  // 4. HTTP 400 rejecting max_tokens:128000 without numeric cap retries ONCE with max_tokens omitted
  const noCapPayloads: Array<Record<string, unknown>> = [];
  let noCapCall = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    noCapCall++;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    noCapPayloads.push(body);
    if (noCapCall === 1) {
      return new Response('Invalid max_tokens: value too large for this model', { status: 400 });
    }
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }), {
      status: 200,
    });
  }) as typeof fetch;
  const noCapOut = await proxy.chatCompletion('judge', [{ role: 'user', content: 'hi' }]);
  assert.equal(noCapOut, 'ok');
  assert.equal(noCapPayloads[0].max_tokens, 128000);
  assert.equal('max_tokens' in noCapPayloads[1], false);

  // 5. Unknown custom thinking model exhausting max_tokens:128000 automatically retries ONCE without max_tokens
  kc.save({
    general: {
      provider: 'custom',
      url: 'https://example-proxy.local/v1',
      model: 'my-custom-vlm',
      key: 'custom-key',
    },
    vision: { mode: 'inherit', url: '', model: '' },
    judge: { mode: 'inherit', url: '', model: '' },
    ocr: { mode: 'off', url: '', model: '' },
  });

  const customPayloads: Array<Record<string, unknown>> = [];
  let customCall = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    customCall++;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    customPayloads.push(body);
    if (customCall === 1) {
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'thinking...' } }],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                restoredText: 'v = 10 m/s',
                formulas: [],
                legibility: 'clear',
                legibilityNote: 'ok',
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const customOut = await runBlindScanStage(proxy, {
    imageDataUrls: ['data:image/png;base64,AA'],
    imageGate: clearGate,
  });
  assert.equal(customOut.restoredText, 'v = 10 m/s');
  assert.equal(customPayloads[0].max_tokens, 128000);
  assert.equal('max_tokens' in customPayloads[1], false, 'Unknown thinking model retry must omit max_tokens');
});

test('PaddleOCR-VL-1.5 专属请求载荷（OCR: 前缀 / 4096 上限 / frequency_penalty 降级）、非阻塞报错与原题考点提取', async (t) => {
  assert.equal(isPaddleOcrVlModel('PaddlePaddle/PaddleOCR-VL-1.5'), true);
  assert.equal(isPaddleOcrVlModel('Qwen/Qwen2.5-VL-72B'), false);
  assert.equal(isPaddleOcrVlModel('deepseek-flash'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-paddle-ocr-'));
  const kc = new AiKeychainStore(dir);
  const proxy = new MainAiProxy(kc, dir);
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  kc.save({
    general: { provider: 'deepseek', url: 'https://api.deepseek.com', model: 'deepseek-chat', key: 'ds-key' },
    vision: { mode: 'inherit', url: '', model: '' },
    judge: { mode: 'inherit', url: '', model: '' },
    ocr: {
      mode: 'vision-model',
      url: 'https://api.siliconflow.cn/v1',
      model: 'PaddlePaddle/PaddleOCR-VL-1.5',
      key: 'sf-key',
    },
  });

  const ocrPayloads: Array<Record<string, unknown>> = [];
  let ocrAttempt = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    ocrAttempt += 1;
    const parsed = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    ocrPayloads.push(parsed);
    if (ocrAttempt === 1) {
      return new Response(JSON.stringify({ error: { message: 'unsupported field: frequency_penalty' } }), {
        status: 400,
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'v = 8 m/s, a = 2 m/s^2' } }],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const ocrText = await proxy.runOcr('data:image/png;base64,AA==');
  assert.equal(ocrText, 'v = 8 m/s, a = 2 m/s^2');
  assert.equal(ocrAttempt, 2, 'Should retry without frequency_penalty when gateway rejects it with 400');

  const firstPayload = ocrPayloads[0];
  assert.equal(firstPayload.max_tokens, 4096, 'PaddleOCR-VL must cap max_tokens at 4096 instead of 128000');
  assert.equal(firstPayload.frequency_penalty, 0.1, 'PaddleOCR-VL must pass frequency_penalty: 0.1 on first try');
  assert.equal(firstPayload.temperature, 0);
  const firstMessages = firstPayload.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  assert.equal(firstMessages.length, 1, 'PaddleOCR-VL must send a single user turn without long Chinese system prompt');
  assert.equal(firstMessages[0].content.find((p) => p.type === 'text')?.text, 'OCR:');

  const secondPayload = ocrPayloads[1];
  assert.equal('frequency_penalty' in secondPayload, false, '400 fallback must omit frequency_penalty');

  const diagPath = proxy.getDiagnosticLogPath();
  assert.ok(diagPath && fs.existsSync(diagPath), 'Diagnostic log file must exist');
  const diagContent = fs.readFileSync(diagPath, 'utf8');
  assert.ok(diagContent.includes('"event":"ocr_ok"'), 'Successful OCR must emit ocr_ok diagnostic log');

  // Verify runBlindScanStage preserves VLM result & surfaces ocrError immediately when OCR fails
  const progressEvents: AiProgressEvent[] = [];
  const failingOcrGateway: AiGateway = {
    getRoleModelName(role) {
      return role === 'ocr' ? 'PaddlePaddle/PaddleOCR-VL-1.5' : 'deepseek-flash';
    },
    async chatCompletion() {
      return JSON.stringify({
        restoredText: '由牛顿第二定律 F = ma 得 a = 3 m/s²',
        formulas: ['F = ma'],
        legibility: 'clear',
        legibilityNote: '书写工整',
      });
    },
    async runOcr() {
      throw new Error('辅助 OCR 请求超时（超过 35 秒）');
    },
  };

  const scanRes = await runBlindScanStage(failingOcrGateway, {
    imageDataUrls: ['data:image/png;base64,AA=='],
    imageGate: clearGate,
    onProgress: (ev) => progressEvents.push(ev),
  });
  assert.equal(scanRes.restoredText, '由牛顿第二定律 F = ma 得 a = 3 m/s²');
  assert.equal(scanRes.ocr.enabled, false, 'Failed OCR must not pretend OCR enabled');
  assert.equal(scanRes.ocr.ocrError, '辅助 OCR 请求超时（超过 35 秒）');
  assert.equal(scanRes.ocr.conflicts.length, 0, 'Failed OCR must NOT generate phantom conflict highlights');
  assert.ok(progressEvents.some((e) => e.stage === 'vlm' && e.status === 'done'));
  assert.ok(progressEvents.some((e) => e.stage === 'ocr' && e.status === 'error'));

  // Verify breakdownReferenceAnswer supports questionImages + referenceImages & extracts knowledgePoints
  const breakdownEvents: AiProgressEvent[] = [];
  let sawBothImageTurns = false;
  const bdGateway: AiGateway = {
    getRoleModelName() {
      return 'mock-vl';
    },
    async chatCompletion(_role, messages) {
      const serialized = JSON.stringify(messages);
      sawBothImageTurns =
        serialized.includes('QUESTION_IMG') && serialized.includes('ANSWER_IMG');
      return JSON.stringify({
        questionText: '质量为 2kg 的物体从静止开始加速',
        knowledgePoints: ['动能定理', '牛顿第二定律'],
        referenceAnswer: 'F = ma = 6 N',
        criteria: [{ unitLabel: '全题', unitMax: '6', description: '写出牛顿第二定律', maxScore: '6', stepScore: '1' }],
      });
    },
    async runOcr() {
      return null;
    },
  };
  const bdRes = await breakdownReferenceAnswer(bdGateway, {
    prompt: '',
    questionImages: ['data:image/png;base64,QUESTION_IMG'],
    referenceAnswer: '',
    referenceImages: ['data:image/png;base64,ANSWER_IMG'],
    totalScoreHint: '6',
    onProgress: (ev) => breakdownEvents.push(ev),
  });
  assert.equal(sawBothImageTurns, true, 'Must forward both questionImages and referenceImages to vision model');
  assert.equal(bdRes.questionText, '质量为 2kg 的物体从静止开始加速');
  assert.deepEqual(bdRes.knowledgePoints, ['动能定理', '牛顿第二定律']);
  assert.equal(bdRes.criteria.length, 1);
  assert.ok(breakdownEvents.some((e) => e.op === 'breakdown' && e.status === 'done'));
});
