import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AppError, type AiChatMessage, type RemoteModelInfo } from '../shared/types';
import { DEFAULT_AI_MAX_TOKENS, type AiDiagnosticEntry, type AiGateway } from '../shared/ai-engine';
import { formatScore } from '../shared/score-policy';
import { analyzeExamColumn, cellStatusLabels } from '../shared/gradebook/analysis';
import {
  AiKeychainStore,
  isLocalUrl,
  normalizeChatEndpoint,
  normalizeModelsEndpoint,
  validateApiBaseUrl,
} from './keychain';
import { getExamDetail } from './repositories/exams';
import { listRoster } from './repositories/classes';

const HTTP_HINTS: Record<number, string> = {
  400: '请确认所选模型支持当前图文/对话参数',
  401: 'API Key 无效或已过期，请在设置中核对',
  402: '账号余额不足，请检查服务商控制台',
  403: '无权限访问该模型或接口',
  404: '接口地址或模型 ID 不存在',
  429: '触发限流，请稍后再试',
};

const MAX_DIAGNOSTIC_LOG_BYTES = 256 * 1024;
const TRIM_DIAGNOSTIC_LOG_BYTES = 128 * 1024;

export function sanitizeDiagnosticPreview(text: string, maxLen = 500): string {
  const cleaned = String(text || '')
    .replace(/data:image\/[^;\s"'`]+;base64,[A-Za-z0-9+/=]+/gi, '[IMAGE_BASE64_OMITTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
}

function safeEndpointLabel(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    return `${u.origin}${u.pathname}`;
  } catch {
    return endpoint.split('?')[0] || '';
  }
}

export function isDeepSeekEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
  } catch {
    return false;
  }
}

export function isDeepSeekFlashModel(model: string): boolean {
  return /deepseek-flash/i.test(model);
}

export function isLikelyReasoningModel(model: string): boolean {
  return /deepseek-flash|deepseek-reasoner|deepseek-r1|\br1\b|qwq|thinking|\bo1\b|\bo3\b|\bo4\b|gemini-2\.5|seed-1\.|glm-4\.5|glm-z1|kimi-k2-thinking/i.test(
    model,
  );
}

export function isPaddleOcrVlModel(model: string): boolean {
  return /paddleocr[-_]?vl/i.test(model);
}

export function isDedicatedOcrModel(model: string): boolean {
  return /paddleocr[-_]?vl|deepseek-ocr|qwen.*ocr|got-ocr/i.test(model);
}

const DEFAULT_CHAT_TIMEOUT_MS = 95_000;
const OCR_TIMEOUT_MS = 35_000;

function withTimeoutSignal(
  external: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut && !(external?.aborted),
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function parseRetryMaxTokensFrom400(msg: string, currentMax: number | undefined): number | undefined | null {
  if (currentMax === undefined || !/max_tokens|max_completion_tokens|valid range|too large|must be <=/i.test(msg)) {
    return null;
  }
  const rangeMatch =
    msg.match(/\[\s*1\s*,\s*(\d+)\s*\]/) ||
    msg.match(/<=\s*(\d+)/) ||
    msg.match(/(?:maximum|max|limit|between\s+1\s+and)[^0-9]{0,16}(\d{3,6})/i);
  const cap = rangeMatch ? Number(rangeMatch[1]) : NaN;
  if (Number.isFinite(cap) && cap >= 256 && cap < currentMax) {
    return cap;
  }
  return undefined;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.ok) {
    let detail = '';
    try {
      detail = sanitizeDiagnosticPreview(await response.text(), 240);
    } catch {
      // ignore
    }
    throw new AppError(
      'AI_HTTP',
      `模型服务返回 HTTP ${response.status}（${HTTP_HINTS[response.status] || '请检查服务状态'}）${detail ? `：${detail}` : ''}`,
    );
  }
  const buf = await response.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new AppError('AI_HTTP', '响应内容超过大小限制');
  return new TextDecoder('utf-8').decode(buf);
}

interface ExtractedChatResponse {
  content: string;
  reasoning: string;
  finishReason: string | null;
  usage?: unknown;
}

function extractPartsText(parts: unknown[], kind: 'text' | 'reasoning'): string {
  return parts
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const p = part as Record<string, unknown>;
      const t = typeof p.type === 'string' ? p.type.toLowerCase() : '';
      const isReasoning = t === 'thinking' || t === 'reasoning';
      if (kind === 'reasoning') {
        if (!isReasoning) return '';
        return typeof p.thinking === 'string'
          ? p.thinking
          : typeof p.reasoning === 'string'
            ? p.reasoning
            : typeof p.text === 'string'
              ? p.text
              : '';
      }
      if (isReasoning) return '';
      return typeof p.text === 'string' ? p.text : typeof p.content === 'string' ? p.content : '';
    })
    .join('');
}

function formatUpstreamEnvelopeError(errObj: unknown): string {
  if (typeof errObj === 'string') return sanitizeDiagnosticPreview(errObj, 240);
  if (errObj && typeof errObj === 'object') {
    const e = errObj as Record<string, unknown>;
    const msg = typeof e.message === 'string' ? e.message : '';
    const code = e.code !== undefined ? `[${String(e.code)}] ` : '';
    const combined = `${code}${msg}`.trim();
    if (combined) return sanitizeDiagnosticPreview(combined, 240);
  }
  return '上游模型接口返回错误';
}

export function extractChatResponse(raw: string): ExtractedChatResponse {
  const trimmed = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new AppError('AI_FORMAT', '模型返回内容为空');
  }
  if (/^<!doctype\s+html\b|^<html\b/i.test(trimmed)) {
    throw new AppError('AI_FORMAT', '接口返回了 HTML 网页而非模型 JSON，请检查 AI Base URL 地址是否正确');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (/^data:/m.test(trimmed)) {
      let content = '';
      let reasoning = '';
      let finishReason: string | null = null;
      let usage: unknown;
      let parsedChunks = 0;

      for (const line of trimmed.split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        parsedChunks++;
        if (chunk.error) {
          throw new AppError('AI_HTTP', `模型服务返回错误：${formatUpstreamEnvelopeError(chunk.error)}`);
        }
        const choices = Array.isArray(chunk.choices) ? (chunk.choices as Array<Record<string, unknown>>) : [];
        const c0 = choices[0];
        const delta = (c0?.delta || c0?.message) as Record<string, unknown> | undefined;
        if (delta) {
          if (typeof delta.content === 'string') content += delta.content;
          else if (Array.isArray(delta.content)) {
            content += extractPartsText(delta.content, 'text');
            reasoning += extractPartsText(delta.content, 'reasoning');
          }
          if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
          else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
        }
        if (typeof c0?.finish_reason === 'string') finishReason = c0.finish_reason;
        if (chunk.usage !== undefined) usage = chunk.usage;
      }

      if (parsedChunks > 0) {
        return { content, reasoning, finishReason, usage };
      }
    }
    throw new AppError('AI_FORMAT', '模型返回内容不是合法 JSON');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj && obj.error) {
    throw new AppError('AI_HTTP', `模型服务返回错误：${formatUpstreamEnvelopeError(obj.error)}`);
  }

  const choices = Array.isArray(obj?.choices) ? (obj.choices as Array<Record<string, unknown>>) : [];
  const choice = choices[0];
  const message = choice?.message as Record<string, unknown> | undefined;

  let content = '';
  let reasoning = '';
  let recognizedEnvelope = false;

  if (message) {
    recognizedEnvelope = true;
    if (typeof message.content === 'string') {
      content = message.content;
    } else if (Array.isArray(message.content)) {
      content = extractPartsText(message.content, 'text');
      reasoning += extractPartsText(message.content, 'reasoning');
    }
    if (typeof message.reasoning_content === 'string') reasoning += message.reasoning_content;
    else if (typeof message.reasoning === 'string') reasoning += message.reasoning;
  } else if (typeof choice?.text === 'string') {
    recognizedEnvelope = true;
    content = choice.text;
  } else if (typeof obj?.output_text === 'string') {
    recognizedEnvelope = true;
    content = obj.output_text;
  } else if (Array.isArray(obj?.content)) {
    recognizedEnvelope = true;
    content = extractPartsText(obj.content, 'text');
    reasoning += extractPartsText(obj.content, 'reasoning');
  }

  if (!recognizedEnvelope) {
    throw new AppError('AI_FORMAT', '模型未返回有效文本内容');
  }

  const finishReason =
    typeof choice?.finish_reason === 'string'
      ? choice.finish_reason
      : typeof obj?.stop_reason === 'string'
        ? obj.stop_reason
        : null;

  return { content, reasoning, finishReason, usage: obj?.usage };
}

function extractOcrText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const data = JSON.parse(trimmed) as Record<string, unknown>;
    const pick = (v: unknown): string => {
      if (typeof v === 'string') return v;
      if (Array.isArray(v)) {
        return v
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') {
              const r = item as Record<string, unknown>;
              return String(r.text ?? r.content ?? r.markdown ?? r.words ?? '');
            }
            return '';
          })
          .filter(Boolean)
          .join('\n');
      }
      if (v && typeof v === 'object') {
        const r = v as Record<string, unknown>;
        return pick(r.text ?? r.markdown ?? r.result ?? r.results ?? r.lines ?? r.words_result ?? r.data ?? '');
      }
      return '';
    };
    return pick(data).trim() || trimmed;
  } catch {
    return trimmed;
  }
}

export class MainAiProxy implements AiGateway {
  private logPath: string | null;

  constructor(
    private keychain: AiKeychainStore,
    userDataDir?: string,
  ) {
    this.logPath = userDataDir ? path.join(userDataDir, 'logs', 'ai-diagnostics.log') : null;
  }

  getDiagnosticLogPath(): string | null {
    return this.logPath;
  }

  getRoleModelName(role: 'vision' | 'judge' | 'ocr'): string {
    if (role === 'ocr') {
      const o = this.keychain.resolveOcr();
      if (o.mode === 'off') return 'off';
      if (o.mode === 'vision-model') return o.model || '未命名 OCR 模型';
      return 'HTTP OCR';
    }
    return this.keychain.resolveChatRole(role).model;
  }

  logDiagnostic(entry: AiDiagnosticEntry): void {
    if (!this.logPath) return;
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      const record: Record<string, unknown> = {
        ts: new Date().toISOString(),
        ...entry,
      };
      if (typeof entry.error === 'string') {
        record.error = sanitizeDiagnosticPreview(entry.error, 400);
      }
      if (typeof entry.rawPreview === 'string') {
        record.rawPreview = sanitizeDiagnosticPreview(entry.rawPreview, 500);
      }
      if (typeof entry.endpoint === 'string') {
        record.endpoint = safeEndpointLabel(entry.endpoint);
      }
      fs.appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, 'utf8');

      const st = fs.statSync(this.logPath);
      if (st.size > MAX_DIAGNOSTIC_LOG_BYTES) {
        const buf = fs.readFileSync(this.logPath);
        const startOffset = Math.max(0, buf.length - TRIM_DIAGNOSTIC_LOG_BYTES);
        const newlineIdx = buf.indexOf(0x0a, startOffset);
        const sliced = newlineIdx >= 0 && newlineIdx + 1 < buf.length ? buf.subarray(newlineIdx + 1) : buf.subarray(startOffset);
        fs.writeFileSync(this.logPath, sliced);
      }
    } catch {
      // Never let diagnostics break AI execution
    }
  }

  getRecentDiagnosticLogs(maxLines = 40): { path: string | null; entries: string[] } {
    if (!this.logPath || !fs.existsSync(this.logPath)) {
      return { path: this.logPath, entries: [] };
    }
    try {
      const lines = fs
        .readFileSync(this.logPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      return { path: this.logPath, entries: lines.slice(-Math.max(1, maxLines)) };
    } catch {
      return { path: this.logPath, entries: [] };
    }
  }

  async listModels(params: {
    url: string;
    key?: string;
    fallbackRole?: 'general' | 'vision' | 'judge' | 'ocr';
  }): Promise<RemoteModelInfo[]> {
    const modelsUrl = normalizeModelsEndpoint(params.url);
    let key = (params.key || '').trim();
    if (!key && params.fallbackRole) {
      key = this.keychain.resolveFallbackKey(params.fallbackRole, params.url);
    }
    if (!key && !isLocalUrl(modelsUrl)) {
      throw new AppError('AI_CONFIG', '请先填写 API Key 再拉取可用模型列表');
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const response = await fetch(modelsUrl, { method: 'GET', headers });
    const raw = await readBoundedText(response, 2 * 1024 * 1024);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AppError('AI_FORMAT', '模型列表接口未返回合法 JSON');
    }
    const obj = parsed as { data?: unknown[]; models?: unknown[] };
    const rows = Array.isArray(parsed)
      ? parsed
      : Array.isArray(obj?.data)
        ? obj.data
        : Array.isArray(obj?.models)
          ? obj.models
          : [];
    const seen = new Set<string>();
    const out: RemoteModelInfo[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const id = String(r.id ?? r.model ?? r.name ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name =
        typeof r.name === 'string' && r.name.trim() && r.name.trim() !== id
          ? r.name.trim()
          : undefined;
      const modalities = Array.isArray(r.input_modalities)
        ? r.input_modalities
        : Array.isArray((r.architecture as Record<string, unknown> | undefined)?.input_modalities)
          ? ((r.architecture as Record<string, unknown>).input_modalities as unknown[])
          : null;
      const vision = modalities
        ? modalities.includes('image')
        : /vl|vision|gpt-4o|claude-3|gemini|glm-4v|qwen.*vl/i.test(id)
          ? true
          : undefined;
      out.push({ id, name, vision });
    }
    if (!out.length) throw new AppError('AI_FORMAT', '该接口返回了空模型列表，请手动填写模型 ID');
    return out;
  }

  async chatCompletion(
    role: 'vision' | 'judge' | 'general',
    messages: unknown[],
    opts: {
      signal?: AbortSignal;
      maxTokens?: number;
      temperature?: number;
      reasoningEffort?: 'none' | 'low' | 'high';
      timeoutMs?: number;
    } = {},
  ): Promise<string> {
    const resolved = this.keychain.resolveChatRole(role);
    const isDsEndpoint = isDeepSeekEndpoint(resolved.endpoint);
    const isDsFlash = isDeepSeekFlashModel(resolved.model);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;

    let reqMaxTokens: number | undefined = opts.maxTokens ?? DEFAULT_AI_MAX_TOKENS;
    let reqReasoningEffort: 'none' | 'low' | 'high' | undefined =
      opts.reasoningEffort && isDsEndpoint && isDsFlash ? opts.reasoningEffort : undefined;

    const hasImages = JSON.stringify(messages).includes('image_url');
    const endpoint = safeEndpointLabel(resolved.endpoint);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (resolved.key) headers.Authorization = `Bearer ${resolved.key}`;

    const buildPayload = (maxTok?: number, effort?: 'none' | 'low' | 'high') => {
      const body: Record<string, unknown> = {
        model: resolved.model,
        messages,
        stream: false,
        temperature: opts.temperature ?? 0.2,
      };
      if (maxTok !== undefined) body.max_tokens = maxTok;
      if (effort !== undefined) body.reasoning_effort = effort;
      return JSON.stringify(body);
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const attemptStartedAt = Date.now();
      const payload = buildPayload(reqMaxTokens, reqReasoningEffort);
      const tSig = withTimeoutSignal(opts.signal, timeoutMs);

      let raw = '';
      try {
        const response = await fetch(resolved.endpoint, {
          method: 'POST',
          headers,
          body: payload,
          signal: tSig.signal,
        });
        raw = await readBoundedText(response, 2 * 1024 * 1024);
        tSig.cleanup();
      } catch (err) {
        tSig.cleanup();
        if (tSig.didTimeout()) {
          const timeoutErr = new AppError(
            'AI_TIMEOUT',
            `模型（${resolved.model}）请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请重试或切换更快的模型`,
          );
          this.logDiagnostic({
            event: 'chat_timeout',
            role,
            model: resolved.model,
            endpoint,
            durationMs: Date.now() - attemptStartedAt,
            hasImages,
            maxTokens: reqMaxTokens,
            reasoningEffort: reqReasoningEffort,
            error: timeoutErr.message,
          });
          throw timeoutErr;
        }
        if ((err as Error).name === 'AbortError') throw err;
        const msg = (err as Error).message || String(err);
        const statusMatch = msg.match(/HTTP (\d{3})/);
        const statusCode = statusMatch ? Number(statusMatch[1]) : undefined;

        if (attempt === 0 && statusCode === 400) {
          if (reqReasoningEffort !== undefined && /reasoning_effort|thinking|unrecognized|unknown/i.test(msg)) {
            this.logDiagnostic({
              event: 'chat_param_retry',
              role,
              model: resolved.model,
              endpoint,
              status: 400,
              durationMs: Date.now() - attemptStartedAt,
              hasImages,
              maxTokens: reqMaxTokens,
              reasoningEffort: reqReasoningEffort,
              error: msg,
            });
            reqReasoningEffort = undefined;
            continue;
          }
          const retryMax = parseRetryMaxTokensFrom400(msg, reqMaxTokens);
          if (retryMax !== null) {
            this.logDiagnostic({
              event: 'chat_param_retry',
              role,
              model: resolved.model,
              endpoint,
              status: 400,
              durationMs: Date.now() - attemptStartedAt,
              hasImages,
              maxTokens: reqMaxTokens,
              reasoningEffort: reqReasoningEffort,
              error: msg,
            });
            reqMaxTokens = retryMax;
            continue;
          }
        }

        this.logDiagnostic({
          event: 'chat_http_error',
          role,
          model: resolved.model,
          endpoint,
          status: statusCode,
          durationMs: Date.now() - attemptStartedAt,
          hasImages,
          maxTokens: reqMaxTokens,
          reasoningEffort: reqReasoningEffort,
          error: msg,
        });
        throw err;
      }

      let extracted: ExtractedChatResponse;
      try {
        extracted = extractChatResponse(raw);
      } catch (err) {
        this.logDiagnostic({
          event: 'chat_invalid_envelope',
          role,
          model: resolved.model,
          endpoint,
          status: 200,
          durationMs: Date.now() - attemptStartedAt,
          hasImages,
          maxTokens: reqMaxTokens,
          reasoningEffort: reqReasoningEffort,
          error: (err as Error).message,
          rawPreview: raw.slice(0, 800),
        });
        throw err;
      }

      const { content, reasoning, finishReason } = extracted;
      if (!content.trim()) {
        if (attempt === 0 && finishReason === 'length' && reasoning.trim()) {
          if (reqMaxTokens !== undefined) {
            this.logDiagnostic({
              event: 'chat_empty_retry',
              role,
              model: resolved.model,
              endpoint,
              status: 200,
              durationMs: Date.now() - attemptStartedAt,
              finishReason,
              hasImages,
              maxTokens: reqMaxTokens,
              reasoningEffort: reqReasoningEffort,
              contentLen: 0,
              reasoningLen: reasoning.length,
              rawPreview: reasoning.slice(0, 800),
            });
            reqMaxTokens = undefined;
            if (isDsEndpoint && isDsFlash) {
              reqReasoningEffort = reqReasoningEffort === 'low' ? 'none' : 'low';
            }
            continue;
          }
          if (isDsEndpoint && isDsFlash && reqReasoningEffort !== 'none') {
            this.logDiagnostic({
              event: 'chat_empty_retry',
              role,
              model: resolved.model,
              endpoint,
              status: 200,
              durationMs: Date.now() - attemptStartedAt,
              finishReason,
              hasImages,
              maxTokens: reqMaxTokens,
              reasoningEffort: reqReasoningEffort,
              contentLen: 0,
              reasoningLen: reasoning.length,
              rawPreview: reasoning.slice(0, 800),
            });
            reqReasoningEffort = 'none';
            continue;
          }
        }

        this.logDiagnostic({
          event: 'chat_empty',
          role,
          model: resolved.model,
          endpoint,
          status: 200,
          durationMs: Date.now() - attemptStartedAt,
          finishReason,
          hasImages,
          maxTokens: reqMaxTokens,
          reasoningEffort: reqReasoningEffort,
          contentLen: 0,
          reasoningLen: reasoning.length,
          rawPreview: (reasoning || raw).slice(0, 800),
        });
        if (reasoning.trim()) {
          throw new AppError(
            'AI_FORMAT',
            finishReason === 'length'
              ? '模型深度思考耗尽了输出上限（finish_reason=length），正文字段为空；建议在设置中切换非深度思考模型或减少单次图片内容后重试'
              : '模型仅返回了思考过程而正文为空；建议在设置中切换非深度思考模型或查看 AI 诊断日志',
          );
        }
        if (finishReason === 'content_filter') {
          throw new AppError('AI_FORMAT', '模型触发内容安全过滤，返回内容为空');
        }
        throw new AppError('AI_FORMAT', '模型返回了空内容，请检查模型配置或在「设置 → AI 模型」中查看 AI 诊断日志');
      }

      this.logDiagnostic({
        event: 'chat_ok',
        role,
        model: resolved.model,
        endpoint,
        status: 200,
        durationMs: Date.now() - attemptStartedAt,
        finishReason,
        hasImages,
        maxTokens: reqMaxTokens,
        reasoningEffort: reqReasoningEffort,
        contentLen: content.length,
        reasoningLen: reasoning.length,
      });
      return content;
    }

    throw new AppError('AI_FORMAT', '模型返回了空内容，请查看 AI 诊断日志');
  }

  async runOcr(imageDataUrl: string, signal?: AbortSignal): Promise<string | null> {
    const o = this.keychain.resolveOcr();
    if (o.mode === 'off') return null;
    if (o.mode === 'vision-model') {
      const endpoint = normalizeChatEndpoint(o.url);
      if (!o.key && !isLocalUrl(endpoint)) {
        throw new AppError('AI_CONFIG', '请先配置辅助 OCR 模型的 API Key');
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (o.key) headers.Authorization = `Bearer ${o.key}`;
      const isDsEndpoint = isDeepSeekEndpoint(endpoint);
      const isDsFlash = isDeepSeekFlashModel(o.model);
      const isPaddle = isPaddleOcrVlModel(o.model);
      const isDedicated = isDedicatedOcrModel(o.model);
      let reqMaxTokens: number | undefined = isDedicated ? 4096 : DEFAULT_AI_MAX_TOKENS;
      let reqFreqPenalty: number | undefined = isDedicated ? 0.1 : undefined;
      let reqReasoningEffort: 'none' | undefined = isDsEndpoint && isDsFlash ? 'none' : undefined;
      const ocrMessages = isPaddle
        ? [
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: imageDataUrl } },
                { type: 'text', text: 'OCR:' },
              ],
            },
          ]
        : [
            {
              role: 'system',
              content:
                '你是纯文字与数学/物理公式 OCR 抄录工具。请严格逐字逐符号抄录图片中手写内容，原样保留数字、小数点、正负号、单位和公式，严禁改正学生错误，不要输出解释。',
            },
            {
              role: 'user',
              content: [
                { type: 'text', text: '请逐字抄录此图中的全部手写文字与公式：' },
                { type: 'image_url', image_url: { url: imageDataUrl } },
              ],
            },
          ];

      for (let attempt = 0; attempt < 2; attempt++) {
        const startedAt = Date.now();
        const tSig = withTimeoutSignal(signal, OCR_TIMEOUT_MS);
        const ocrBody: Record<string, unknown> = {
          model: o.model,
          stream: false,
          temperature: 0,
          messages: ocrMessages,
        };
        if (reqMaxTokens !== undefined) ocrBody.max_tokens = reqMaxTokens;
        if (reqFreqPenalty !== undefined) ocrBody.frequency_penalty = reqFreqPenalty;
        if (reqReasoningEffort !== undefined) ocrBody.reasoning_effort = reqReasoningEffort;
        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            headers,
            signal: tSig.signal,
            body: JSON.stringify(ocrBody),
          });
          const raw = await readBoundedText(response, 2 * 1024 * 1024);
          tSig.cleanup();
          const extracted = extractChatResponse(raw);
          const text = extracted.content.trim();
          if (!text) {
            throw new AppError('AI_FORMAT', '辅助 OCR 模型返回内容为空');
          }
          this.logDiagnostic({
            event: 'ocr_ok',
            role: 'ocr',
            model: o.model,
            endpoint: safeEndpointLabel(endpoint),
            status: 200,
            durationMs: Date.now() - startedAt,
            finishReason: extracted.finishReason,
            hasImages: true,
            maxTokens: reqMaxTokens,
            contentLen: text.length,
          });
          return text;
        } catch (err) {
          tSig.cleanup();
          if (tSig.didTimeout()) {
            const timeoutErr = new AppError(
              'OCR_TIMEOUT',
              `辅助 OCR（${o.model || 'HTTP OCR'}）响应超时（超过 ${Math.round(OCR_TIMEOUT_MS / 1000)} 秒）`,
            );
            this.logDiagnostic({
              event: 'ocr_error',
              role: 'ocr',
              model: o.model,
              endpoint: safeEndpointLabel(endpoint),
              durationMs: Date.now() - startedAt,
              hasImages: true,
              maxTokens: reqMaxTokens,
              error: timeoutErr.message,
            });
            throw timeoutErr;
          }
          if ((err as Error).name === 'AbortError') throw err;
          const msg = (err as Error).message || String(err);
          const statusMatch = msg.match(/HTTP (\d{3})/);
          const statusCode = statusMatch ? Number(statusMatch[1]) : undefined;
          if (attempt === 0 && statusCode === 400) {
            if (reqFreqPenalty !== undefined && /frequency_penalty|unrecognized|unknown/i.test(msg)) {
              reqFreqPenalty = undefined;
              continue;
            }
            if (reqReasoningEffort !== undefined && /reasoning_effort|thinking|unrecognized|unknown/i.test(msg)) {
              reqReasoningEffort = undefined;
              continue;
            }
            const retryMax = parseRetryMaxTokensFrom400(msg, reqMaxTokens);
            if (retryMax !== null) {
              reqMaxTokens = retryMax;
              continue;
            }
          }
          this.logDiagnostic({
            event: 'ocr_error',
            role: 'ocr',
            model: o.model,
            endpoint: safeEndpointLabel(endpoint),
            status: statusCode,
            durationMs: Date.now() - startedAt,
            hasImages: true,
            maxTokens: reqMaxTokens,
            error: msg,
          });
          throw err;
        }
      }
      throw new AppError('AI_FORMAT', '辅助 OCR 模型返回内容为空');
    }

    const endpoint = validateApiBaseUrl(o.url, 'OCR 接口地址').toString();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (o.key) headers.Authorization = `Bearer ${o.key}`;
    const rawBase64 = imageDataUrl.includes(',') ? imageDataUrl.split(',')[1] : imageDataUrl;
    const startedAt = Date.now();
    const tSig = withTimeoutSignal(signal, OCR_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: tSig.signal,
        body: JSON.stringify({ image: imageDataUrl, image_base64: rawBase64 }),
      });
      const raw = await readBoundedText(response, 2 * 1024 * 1024);
      tSig.cleanup();
      const text = extractOcrText(raw);
      this.logDiagnostic({
        event: 'ocr_ok',
        role: 'ocr',
        model: 'HTTP OCR',
        endpoint: safeEndpointLabel(endpoint),
        status: 200,
        durationMs: Date.now() - startedAt,
        hasImages: true,
        contentLen: text.length,
      });
      return text;
    } catch (err) {
      tSig.cleanup();
      if (tSig.didTimeout()) {
        const timeoutErr = new AppError(
          'OCR_TIMEOUT',
          `辅助 OCR（HTTP OCR）响应超时（超过 ${Math.round(OCR_TIMEOUT_MS / 1000)} 秒）`,
        );
        this.logDiagnostic({
          event: 'ocr_error',
          role: 'ocr',
          model: 'HTTP OCR',
          endpoint: safeEndpointLabel(endpoint),
          durationMs: Date.now() - startedAt,
          hasImages: true,
          error: timeoutErr.message,
        });
        throw timeoutErr;
      }
      if ((err as Error).name !== 'AbortError') {
        this.logDiagnostic({
          event: 'ocr_error',
          role: 'ocr',
          model: 'HTTP OCR',
          endpoint: safeEndpointLabel(endpoint),
          durationMs: Date.now() - startedAt,
          hasImages: true,
          error: (err as Error).message,
        });
      }
      throw err;
    }
  }

  /** Privacy-transparent read-only exam analytics AI tutor. */
  async chatExamTutor(
    db: DatabaseSync,
    params: {
      examId: string;
      columnId?: string;
      privacyMode: 'summary-only' | 'anonymized-rows';
      messages: AiChatMessage[];
    },
  ): Promise<{ reply: string; sentPreview: string }> {
    const detail = getExamDetail(db, params.examId);
    const members = listRoster(db, detail.exam.classId, false);
    const clsRow = db
      .prepare(`SELECT name FROM classes WHERE id = ?`)
      .get(detail.exam.classId) as { name: string } | undefined;

    const targetColId =
      params.columnId ||
      detail.columns.find((c) => c.role === 'total')?.id ||
      detail.columns[0]?.id ||
      'computed';

    const colSummaries = detail.columns.map((c) => {
      const a = analyzeExamColumn({
        columns: detail.columns,
        scores: detail.scores,
        members,
        columnId: c.id,
      });
      return {
        column: c.label,
        source: c.source,
        maxScore: formatScore(a.maxUnits),
        validCount: a.count,
        absent: a.statusCounts.absent,
        mean: formatScore(a.meanUnits),
        median: formatScore(a.medianUnits),
        max: formatScore(a.maxObservedUnits),
        min: formatScore(a.minUnits),
        stdDev: formatScore(a.stdDevUnits),
        passRate: a.passCount !== null && a.count ? `${((a.passCount / a.count) * 100).toFixed(1)}%` : '未设满分',
        excellentRate:
          a.excellentCount !== null && a.count
            ? `${((a.excellentCount / a.count) * 100).toFixed(1)}%`
            : '未设满分',
        distribution: a.bands.map((b) => `${b.label}: ${b.count}人(${b.pct.toFixed(1)}%)`),
      };
    });

    const contextObj: Record<string, unknown> = {
      className: clsRow?.name || '当前班级',
      examTitle: detail.exam.title,
      examDate: detail.exam.examDate,
      studentCount: members.length,
      focusColumn: detail.columns.find((c) => c.id === targetColId)?.label || '全部科目',
      columnSummaries: colSummaries,
    };

    if (params.privacyMode === 'anonymized-rows') {
      const scoreMap = new Map(detail.scores.map((s) => [`${s.membershipId}:${s.columnId}`, s]));
      contextObj.anonymizedStudents = members.slice(0, 120).map((m, idx) => {
        const rec: Record<string, string> = { student: `学生${idx + 1}` };
        for (const c of detail.columns) {
          const sc = scoreMap.get(`${m.membershipId}:${c.id}`);
          rec[c.label] = !sc
            ? '未录'
            : sc.status === 'score'
              ? formatScore(sc.units)
              : cellStatusLabels[sc.status];
        }
        return rec;
      });
    }

    const contextText = JSON.stringify(contextObj, null, 2);
    const systemPrompt =
      '你是中学资深教研与学情分析助教（只读模式，不修改数据）。请严格依据下方提供的本场考试统计数据，用简洁、结构化、可落地的教学建议回答老师的问题。\n' +
      '要求：1) 所有引用的均分、人数、百分比必须严格与提供数据一致，绝不编造；2) 若当前为「仅统计摘要」模式而老师问及个别学生明细，请提醒可切换至「匿名明细」模式；3) 尽量给出讲评重点、分层辅导建议或试卷难度诊断。\n\n' +
      `【本场考试数据上下文（${params.privacyMode === 'summary-only' ? '仅汇总统计，无个人记录' : '已脱敏匿名明细，无真实姓名学号'}）】\n${contextText}`;

    const recentMessages = params.messages.slice(-12).map((m) => ({
      role: m.role,
      content: m.content.slice(0, 4000),
    }));

    const reply = await this.chatCompletion(
      'general',
      [{ role: 'system', content: systemPrompt }, ...recentMessages],
      { maxTokens: DEFAULT_AI_MAX_TOKENS, temperature: 0.3 },
    );

    return { reply, sentPreview: contextText };
  }

  /** Customize or expand a moral/safety lesson plan, parent script, or notice for the active class (zero student PII). */
  async generateHomeroomMaterial(
    db: DatabaseSync,
    params: {
      classId: string;
      theme: string;
      partLabel: string;
      baseContent?: string;
      customPrompt?: string;
    },
  ): Promise<{ content: string }> {
    const clsRow = db
      .prepare(`SELECT name, school, term_label FROM classes WHERE id = ?`)
      .get(params.classId) as { name: string; school: string; term_label: string } | undefined;
    const memberCnt = db
      .prepare(`SELECT COUNT(*) AS cnt FROM memberships WHERE class_id = ? AND status = 'active'`)
      .get(params.classId) as { cnt: number } | undefined;

    const systemPrompt =
      '你是经验丰富的中学班主任德育与家校沟通文案助手。请严格围绕老师指定的主题与场景，输出可直接用于班会宣讲、家长会发言或微信家长群发布的实用文本。\n' +
      '要求：1) 语气诚恳专业、接地气、无空话套话；2) 结构清晰、可直接复制使用；3) 严禁编造具体学生姓名或隐私信息。';

    const userPrompt = [
      `【班级背景】${clsRow?.school ? `${clsRow.school} ` : ''}${clsRow?.name || '当前班级'}${clsRow?.term_label ? `（${clsRow.term_label}）` : ''}，共约 ${memberCnt?.cnt || 0} 人。`,
      `【教育主题】${params.theme}`,
      `【目标板块】${params.partLabel}`,
      params.baseContent ? `【基础参考素材】\n${params.baseContent.slice(0, 3000)}` : '',
      params.customPrompt
        ? `【老师补充要求】\n${params.customPrompt.slice(0, 1200)}`
        : '【老师补充要求】请结合当前中学班级实际场景，优化润色并给出更具操作性与感染力的定制版本。',
    ]
      .filter(Boolean)
      .join('\n\n');

    const content = await this.chatCompletion(
      'general',
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { maxTokens: DEFAULT_AI_MAX_TOKENS, temperature: 0.55 },
    );
    return { content: content.trim() };
  }
}
