import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  FileText,
  ImagePlus,
  Loader2,
  Plus,
  Sparkles,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import type { ExamDetail, ExamSummary, Rubric } from '../../../shared/types';
import { formatScore, parsePoints } from '../../../shared/score-policy';
import {
  appendUniqueDataUrls,
  filesToAppendedDataUrls,
  pickImageFilesFromDataTransfer,
} from '../../components/ui/clipboardImages';
import { Badge, Button, Input, Select, Textarea } from '../../components/ui/primitives';

export interface QuickCriterionDraft {
  id: string;
  description: string;
  maxScore: string;
  stepScore: string;
}

export interface ActiveZhixueRubric {
  source: 'quick' | 'exam';
  rubric: Rubric | null;
  rubricId?: string;
  prompt: string;
  knowledgePoints?: string[];
  summary: string;
}

function safeParsePoints(val: string, fallback = 0): number {
  try {
    return parsePoints(val);
  } catch {
    return fallback;
  }
}

export function ZhixueRubricCard({
  exams,
  inferredMax,
  inferredStep,
  guidedStep,
  onRequestStep,
  onDoneSetup,
  onChange,
  onNotify,
}: {
  exams: ExamSummary[];
  inferredMax: number | null;
  inferredStep: number | null;
  guidedStep?: 3 | 4;
  onRequestStep?: (step: 1 | 2 | 3 | 4) => void;
  onDoneSetup?: () => void;
  onChange: (active: ActiveZhixueRubric) => void;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [source, setSource] = useState<'quick' | 'exam'>('quick');

  // Step 3 inputs: Original Question (原题) + Reference Answer (参考答案)
  const [prompt, setPrompt] = useState('');
  const [questionImages, setQuestionImages] = useState<string[]>([]);
  const [questionDragging, setQuestionDragging] = useState(false);

  const [refAnswer, setRefAnswer] = useState('');
  const [refImages, setRefImages] = useState<string[]>([]);
  const [draggingImg, setDraggingImg] = useState(false);

  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const [maxScore, setMaxScore] = useState('6');
  const [maxScoreExplicit, setMaxScoreExplicit] = useState(false);
  const [stepScore, setStepScore] = useState('1');

  // Step 4 outputs: Extracted Knowledge Points + Scoring Criteria
  const [knowledgePoints, setKnowledgePoints] = useState<string[]>([]);
  const [newKpInput, setNewKpInput] = useState('');
  const [criteria, setCriteria] = useState<QuickCriterionDraft[]>([]);
  const [breakingDown, setBreakingDown] = useState(false);
  const [breakdownStartedAt, setBreakdownStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [progressDetail, setProgressDetail] = useState('');
  const [breakdownError, setBreakdownError] = useState<string | null>(null);

  const questionFileRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ExamCenter import mode
  const [examId, setExamId] = useState(exams[0]?.id || '');
  const [examDetail, setExamDetail] = useState<ExamDetail | null>(null);
  const [itemId, setItemId] = useState('');

  // Auto-sync maxScore / stepScore from crawled webpage score controls unless teacher manually edited
  useEffect(() => {
    if (!maxScoreExplicit && inferredMax !== null && inferredMax > 0) {
      setMaxScore(String(inferredMax));
    }
    if (!maxScoreExplicit && inferredStep !== null && inferredStep > 0) {
      setStepScore(String(inferredStep));
    }
  }, [inferredMax, inferredStep, maxScoreExplicit]);

  // Live timer while AI breakdown is running
  useEffect(() => {
    if (!breakingDown || !breakdownStartedAt) {
      setElapsedSec(0);
      return;
    }
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - breakdownStartedAt) / 1000)));
    }, 500);
    return () => window.clearInterval(timer);
  }, [breakingDown, breakdownStartedAt]);

  // Subscribe to backend AI progress stream for immediate visibility into model stage/error
  useEffect(() => {
    if (!breakingDown) return;
    const unsubscribe = window.workbenchApi.ai.onProgress((ev) => {
      if (ev.op !== 'breakdown') return;
      if (ev.detail) setProgressDetail(ev.detail);
      if (ev.status === 'error' && ev.detail) {
        setBreakdownError(ev.detail);
      }
    });
    return () => {
      unsubscribe();
    };
  }, [breakingDown]);

  // Keep exam selection valid when exams list updates
  useEffect(() => {
    if (exams.length && !exams.some((e) => e.id === examId)) {
      setExamId(exams[0].id);
    }
  }, [exams, examId]);

  useEffect(() => {
    if (source !== 'exam' || !examId) {
      setExamDetail(null);
      return;
    }
    let cancelled = false;
    window.workbenchApi.exams
      .getDetail(examId)
      .then((d) => {
        if (cancelled) return;
        setExamDetail(d);
        const firstWithRubric = d.gradingItems.find((g) => g.rubric) || d.gradingItems[0];
        setItemId(firstWithRubric?.id || '');
      })
      .catch((err) => {
        if (!cancelled) {
          setBreakdownError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [source, examId]);

  const activeExamItem = useMemo(
    () => examDetail?.gradingItems.find((g) => g.id === itemId) || null,
    [examDetail, itemId],
  );

  const builtQuickRubric = useMemo<Rubric | null>(() => {
    if (!criteria.length) return null;
    const parsedCriteria = criteria
      .filter((c) => c.description.trim())
      .map((c, idx) => ({
        id: c.id || `c-${idx + 1}`,
        scoringUnitId: 'u-zhixue',
        description: c.description.trim(),
        maxUnits: Math.max(0, safeParsePoints(c.maxScore, 0)),
        stepUnits: Math.max(50, safeParsePoints(c.stepScore, safeParsePoints(stepScore, 100)) || 100),
        exclusiveGroup: null,
      }));
    if (!parsedCriteria.length) return null;
    return {
      id: 'zhixue-quick-rubric',
      itemId: 'zhixue-quick-item',
      version: 1,
      referenceAnswer: refAnswer.trim(),
      frozenAt: null,
      createdAt: '',
      criteria: parsedCriteria,
    };
  }, [criteria, refAnswer, stepScore]);

  const totalCriteriaUnits = useMemo(
    () => (builtQuickRubric ? builtQuickRubric.criteria.reduce((s, c) => s + c.maxUnits, 0) : 0),
    [builtQuickRubric],
  );

  const activeState = useMemo<ActiveZhixueRubric>(() => {
    if (source === 'exam') {
      return {
        source: 'exam',
        rubric: activeExamItem?.rubric || null,
        rubricId: activeExamItem?.rubric?.id,
        prompt: activeExamItem?.prompt || '',
        knowledgePoints: [],
        summary: activeExamItem
          ? `${examDetail?.exam.title || '考试'} · ${activeExamItem.label}（${formatScore(activeExamItem.maxUnits)}分）`
          : '未从考试中心选择题目',
      };
    }

    const kpSummary = knowledgePoints.length ? ` · ${knowledgePoints.length}个考点` : '';
    const summary = builtQuickRubric
      ? `${builtQuickRubric.criteria.length}个得分点 · 满分${formatScore(totalCriteriaUnits)}分${kpSummary}`
      : questionImages.length || refImages.length || refAnswer.trim() || prompt.trim()
        ? '已传题/答案 · 待识别考点与拆点'
        : '待填答案';

    return {
      source: 'quick',
      rubric: builtQuickRubric,
      prompt: [
        prompt.trim(),
        knowledgePoints.length ? `核心考点：${knowledgePoints.join('、')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      knowledgePoints,
      summary,
    };
  }, [source, activeExamItem, examDetail, builtQuickRubric, totalCriteriaUnits, knowledgePoints, questionImages.length, refImages.length, refAnswer, prompt]);

  useEffect(() => {
    onChange(activeState);
  }, [activeState, onChange]);

  async function ingestImages(target: 'question' | 'ref', incomingDataUrls: string[]) {
    if (!incomingDataUrls.length) return;
    setBreakdownError(null);
    if (target === 'question') {
      setQuestionImages((prev) => appendUniqueDataUrls(prev, incomingDataUrls, 4));
      onNotify(`已添加 ${incomingDataUrls.length} 张原题图片`);
    } else {
      setRefImages((prev) => appendUniqueDataUrls(prev, incomingDataUrls, 4));
      onNotify(`已添加 ${incomingDataUrls.length} 张参考答案图片`);
    }
  }

  async function handlePasteClipboardButton(target: 'question' | 'ref') {
    setBreakdownError(null);
    try {
      if (navigator.clipboard && 'read' in navigator.clipboard) {
        const items = await navigator.clipboard.read();
        const files: File[] = [];
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'));
          if (imgType) {
            const blob = await item.getType(imgType);
            files.push(new File([blob], `clipboard-${Date.now()}.png`, { type: imgType }));
          }
        }
        if (files.length) {
          const urls = await filesToAppendedDataUrls([], files, 4);
          await ingestImages(target, urls);
          return;
        }
      }
      const txt = await navigator.clipboard.readText();
      if (txt.trim()) {
        if (target === 'question') {
          setPrompt((prev) => (prev.trim() ? `${prev.trim()}\n${txt.trim()}` : txt.trim()));
          onNotify('已从剪贴板粘贴原题文字');
        } else {
          setRefAnswer((prev) => (prev.trim() ? `${prev.trim()}\n${txt.trim()}` : txt.trim()));
          onNotify('已从剪贴板粘贴参考答案文字');
        }
        return;
      }
      const msg = '剪贴板里没有图片或文字，请先截图或复制后重试';
      setBreakdownError(msg);
      onNotify(msg, 'err');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '读取剪贴板失败，请直接在输入框内按 Ctrl+V / Cmd+V 粘贴';
      setBreakdownError(msg);
      onNotify(msg, 'err');
    }
  }

  function handleZonePaste(target: 'question' | 'ref', e: React.ClipboardEvent) {
    const files = pickImageFilesFromDataTransfer(e.clipboardData, 4);
    if (!files.length) return;
    e.preventDefault();
    filesToAppendedDataUrls([], files, 4)
      .then((urls) => ingestImages(target, urls))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : '粘贴图片失败';
        setBreakdownError(msg);
        onNotify(msg, 'err');
      });
  }

  function handleZoneDrop(target: 'question' | 'ref', e: React.DragEvent) {
    e.preventDefault();
    if (target === 'question') setQuestionDragging(false);
    else setDraggingImg(false);
    const files = pickImageFilesFromDataTransfer(e.dataTransfer, 4);
    if (!files.length) {
      const msg = '拖入的文件中没有图片（支持 PNG / JPG / WebP）';
      setBreakdownError(msg);
      onNotify(msg, 'err');
      return;
    }
    filesToAppendedDataUrls([], files, 4)
      .then((urls) => ingestImages(target, urls))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : '读取拖入图片失败';
        setBreakdownError(msg);
        onNotify(msg, 'err');
      });
  }

  async function handleAiBreakdown(overrides?: { qImgs?: string[]; rImgs?: string[] }) {
    const qImgs = overrides?.qImgs ?? questionImages;
    const rImgs = overrides?.rImgs ?? refImages;
    const hasInput = Boolean(prompt.trim() || qImgs.length || refAnswer.trim() || rImgs.length);
    if (!hasInput) {
      const msg = '请先输入或上传至少一项「原题」或「参考答案」（文字、截图或拍照均可）';
      setBreakdownError(msg);
      onNotify(msg, 'err');
      return;
    }

    setBreakdownError(null);
    setProgressDetail('正在提交原题与参考答案给视觉/教研模型…');
    if (guidedStep === 3) {
      onRequestStep?.(4);
    }

    setBreakingDown(true);
    setBreakdownStartedAt(Date.now());
    try {
      const res = await window.workbenchApi.ai.breakdownReference({
        prompt: prompt.trim(),
        questionImageDataUrls: qImgs,
        referenceAnswer: refAnswer.trim(),
        referenceImageDataUrls: rImgs,
        totalScoreHint: maxScore.trim() || undefined,
      });

      if (res.questionText?.trim() && !prompt.trim()) {
        setPrompt(res.questionText.trim());
      }
      if (res.referenceAnswer?.trim()) {
        setRefAnswer(res.referenceAnswer.trim());
      }
      if (Array.isArray(res.knowledgePoints)) {
        setKnowledgePoints(
          res.knowledgePoints.map((k) => k.trim()).filter(Boolean),
        );
      }

      const nextCriteria: QuickCriterionDraft[] = (res.criteria || []).map((c, idx) => ({
        id: `c-${Date.now()}-${idx + 1}`,
        description: c.description.trim(),
        maxScore: String(c.maxScore || '1'),
        stepScore: String(c.stepScore || stepScore || '1'),
      }));

      if (!nextCriteria.length) {
        const msg = 'AI 未返回有效得分点清单，请补充更清晰的原题或参考答案后重试';
        setBreakdownError(msg);
        onNotify(msg, 'err');
        return;
      }

      setCriteria(nextCriteria);
      setExpanded(true);
      onNotify(
        `AI 已识别 ${res.knowledgePoints?.length || 0} 个考点，并拆解出 ${nextCriteria.length} 个得分点`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBreakdownError(msg);
      onNotify(`识别考点/拆点失败：${msg}`, 'err');
    } finally {
      setBreakingDown(false);
      setBreakdownStartedAt(null);
    }
  }

  function addKnowledgePoint() {
    const clean = newKpInput.trim();
    if (!clean) return;
    if (!knowledgePoints.includes(clean)) {
      setKnowledgePoints((prev) => [...prev, clean]);
    }
    setNewKpInput('');
  }

  function addBlankCriterion() {
    setBreakdownError(null);
    setCriteria((prev) => [
      ...prev,
      {
        id: `c-${Date.now()}-${prev.length + 1}`,
        description: '',
        maxScore: '1',
        stepScore: stepScore || '1',
      },
    ]);
  }

  function handleConfirmDoneSetup() {
    if (source === 'quick' && (!builtQuickRubric || builtQuickRubric.criteria.length === 0)) {
      const msg = '请先完成至少 1 条有效得分点配置，再进入批阅';
      setBreakdownError(msg);
      onNotify(msg, 'err');
      return;
    }
    if (source === 'exam' && !activeExamItem?.rubric) {
      const msg = '当前所选考试题目尚无评分细则，请切换有细则的题目或使用「现场传题与答案」';
      setBreakdownError(msg);
      onNotify(msg, 'err');
      return;
    }
    setBreakdownError(null);
    onDoneSetup?.();
  }

  const showStep3 = !guidedStep || guidedStep === 3;
  const showStep4 = !guidedStep || guidedStep === 4;
  const statusReady = Boolean(activeState.rubric && activeState.rubric.criteria.length > 0);

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 flex flex-col gap-2">
      {/* Compact Header (collapsible only in unguided legacy usage) */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {!guidedStep ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-1.5 text-left"
          >
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            <span className="text-[12.5px] font-semibold text-[var(--ink-primary)]">原题、参考答案与评分细则</span>
          </button>
        ) : (
          <div className="flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5 text-[var(--accent)]" />
            <span className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
              {guidedStep === 3 ? '第 3 步：上传原题与参考答案' : '第 4 步：AI 识别考点与得分点'}
            </span>
          </div>
        )}
        <Badge tone={statusReady ? 'ok' : breakdownError ? 'warn' : 'neutral'}>
          {source === 'quick' && !statusReady ? '待填答案' : activeState.summary}
        </Badge>
      </div>

      {(expanded || guidedStep) && (
        <div className="flex flex-col gap-2.5 pt-1 border-t border-[var(--border-subtle)]/60">
          {/* Mode selector: Quick vs ExamCenter */}
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="inline-flex rounded-md bg-[var(--bg-surface)] p-0.5 border border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => {
                  setSource('quick');
                  setBreakdownError(null);
                }}
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                  source === 'quick'
                    ? 'bg-[var(--accent)] text-[var(--accent-ink)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                现场传题与答案
              </button>
              <button
                type="button"
                onClick={() => {
                  setSource('exam');
                  setBreakdownError(null);
                }}
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                  source === 'exam'
                    ? 'bg-[var(--accent)] text-[var(--accent-ink)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                从考试中心导入
              </button>
            </div>

            {source === 'quick' && showStep3 && (
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-secondary)]">
                <span>本题满分</span>
                <Input
                  value={maxScore}
                  onChange={(e) => {
                    setMaxScoreExplicit(true);
                    setMaxScore(e.target.value);
                  }}
                  className="w-12 h-6 px-1.5 text-[11px] text-center"
                />
                <span>步长</span>
                <Input
                  value={stepScore}
                  onChange={(e) => {
                    setMaxScoreExplicit(true);
                    setStepScore(e.target.value);
                  }}
                  className="w-12 h-6 px-1.5 text-[11px] text-center"
                />
              </div>
            )}
          </div>

          {source === 'exam' ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-1">
                <label className="text-[11px] text-[var(--ink-secondary)]">选择考试</label>
                <Select
                  value={examId}
                  onValueChange={setExamId}
                  placeholder={exams.length ? '选择考试' : '暂无已建考试（请使用现场传题与答案）'}
                  options={exams.map((e) => ({ value: e.id, label: e.title }))}
                  disabled={!exams.length}
                />
              </div>
              {examDetail && (
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-[var(--ink-secondary)]">选择题目与细则</label>
                  <Select
                    value={itemId}
                    onValueChange={setItemId}
                    placeholder="选择题目"
                    options={examDetail.gradingItems.map((g) => ({
                      value: g.id,
                      label: `${g.label}（${formatScore(g.maxUnits)}分${g.rubric ? ' · 有细则' : ' · 无细则'}）`,
                    }))}
                  />
                </div>
              )}
              {activeExamItem?.rubric && (
                <div className="rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 text-[11.5px] text-[var(--ink-secondary)] flex flex-col gap-1">
                  <div className="font-medium text-[var(--ink-primary)]">
                    已载入 {activeExamItem.rubric.criteria.length} 条评分细则：
                  </div>
                  {activeExamItem.rubric.criteria.map((c, idx) => (
                    <div key={c.id} className="flex items-center justify-between gap-2">
                      <span className="truncate">{idx + 1}. {c.description}</span>
                      <span className="font-mono shrink-0">{formatScore(c.maxUnits)}分</span>
                    </div>
                  ))}
                </div>
              )}
              {guidedStep && (
                <div className="flex items-center justify-between gap-2 pt-1">
                  {guidedStep === 4 ? (
                    <Button size="xs" variant="ghost" onClick={() => onRequestStep?.(3)}>
                      <ArrowLeft className="w-3 h-3" /> 返回第 3 步
                    </Button>
                  ) : (
                    <Button size="xs" variant="ghost" onClick={() => onRequestStep?.(2)}>
                      <ArrowLeft className="w-3 h-3" /> 上一步
                    </Button>
                  )}
                  <Button size="xs" variant="primary" onClick={handleConfirmDoneSetup}>
                    使用此细则，进入批阅 <ArrowRight className="w-3 h-3" />
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {/* STEP 3: Upload Original Question + Reference Answer */}
              {showStep3 && (
                <div className="flex flex-col gap-2.5">
                  {/* Original Question block */}
                  <div
                    className={`rounded-md border p-2 transition-colors ${
                      questionDragging
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]/30'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setQuestionDragging(true);
                    }}
                    onDragLeave={() => setQuestionDragging(false)}
                    onDrop={(e) => handleZoneDrop('question', e)}
                  >
                    <div className="flex items-center justify-between gap-1.5 mb-1">
                      <span className="text-[11.5px] font-semibold text-[var(--ink-primary)]">
                        A. 原题题干 / 原题图片
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => handlePasteClipboardButton('question')}
                          title="粘贴剪贴板原题截图或文字"
                        >
                          <ClipboardPaste className="w-3 h-3" /> 粘贴
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => questionFileRef.current?.click()}
                          title="从本地选择原题图片"
                        >
                          <ImagePlus className="w-3 h-3" /> 传原题图
                        </Button>
                        <input
                          ref={questionFileRef}
                          type="file"
                          multiple
                          accept="image/*"
                          className="hidden"
                          onChange={async (e) => {
                            const files = Array.from(e.target.files || []);
                            e.target.value = '';
                            if (!files.length) return;
                            const urls = await filesToAppendedDataUrls([], files, 4);
                            await ingestImages('question', urls);
                          }}
                        />
                      </div>
                    </div>
                    <Textarea
                      value={prompt}
                      onChange={(e) => {
                        setPrompt(e.target.value);
                        setBreakdownError(null);
                      }}
                      onPaste={(e) => handleZonePaste('question', e)}
                      rows={2}
                      placeholder="粘贴原题题干文字；或直接在此处 Ctrl+V / 拖拽原题截图（支持图文混合）"
                      className="text-[12px]"
                    />
                    {questionImages.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                        {questionImages.map((src, idx) => (
                          <div
                            key={`${idx}-${src.slice(0, 24)}`}
                            className="relative group w-14 h-14 rounded border border-[var(--border-subtle)] overflow-hidden bg-black/5"
                          >
                            <img
                              src={src}
                              alt={`原题图片 ${idx + 1}`}
                              className="w-full h-full object-cover cursor-zoom-in"
                              onClick={() => setLightboxImage(src)}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                setQuestionImages((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/70 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                              title="移除图片"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Reference Answer block */}
                  <div
                    className={`rounded-md border p-2 transition-colors ${
                      draggingImg
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]/30'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDraggingImg(true);
                    }}
                    onDragLeave={() => setDraggingImg(false)}
                    onDrop={(e) => handleZoneDrop('ref', e)}
                  >
                    <div className="flex items-center justify-between gap-1.5 mb-1">
                      <span className="text-[11.5px] font-semibold text-[var(--ink-primary)]">
                        B. 参考答案 / 评分标准图片
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => handlePasteClipboardButton('ref')}
                          title="粘贴剪贴板参考答案截图或文字"
                        >
                          <ClipboardPaste className="w-3 h-3" /> 粘贴
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => fileInputRef.current?.click()}
                          title="从本地选择参考答案图片"
                        >
                          <ImagePlus className="w-3 h-3" /> 传答案图
                        </Button>
                        <input
                          ref={fileInputRef}
                          type="file"
                          multiple
                          accept="image/*"
                          className="hidden"
                          onChange={async (e) => {
                            const files = Array.from(e.target.files || []);
                            e.target.value = '';
                            if (!files.length) return;
                            const urls = await filesToAppendedDataUrls([], files, 4);
                            await ingestImages('ref', urls);
                          }}
                        />
                      </div>
                    </div>
                    <Textarea
                      value={refAnswer}
                      onChange={(e) => {
                        setRefAnswer(e.target.value);
                        setBreakdownError(null);
                      }}
                      onPaste={(e) => handleZonePaste('ref', e)}
                      rows={2}
                      placeholder="粘贴参考答案文字或公式；或直接 Ctrl+V / 拖拽参考答案截图、手写答案照片"
                      className="text-[12px]"
                    />
                    {refImages.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                        {refImages.map((src, idx) => (
                          <div
                            key={`${idx}-${src.slice(0, 24)}`}
                            className="relative group w-14 h-14 rounded border border-[var(--border-subtle)] overflow-hidden bg-black/5"
                          >
                            <img
                              src={src}
                              alt={`参考答案图片 ${idx + 1}`}
                              className="w-full h-full object-cover cursor-zoom-in"
                              onClick={() => setLightboxImage(src)}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                setRefImages((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/70 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                              title="移除图片"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {guidedStep === 3 && breakdownError && (
                    <div className="rounded-md border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-2.5 py-2 text-[11.5px] text-[var(--danger)] flex items-start gap-2">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <div className="flex-1">{breakdownError}</div>
                    </div>
                  )}

                  {guidedStep === 3 && (
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <Button size="xs" variant="ghost" onClick={() => onRequestStep?.(2)}>
                        <ArrowLeft className="w-3 h-3" /> 返回第 2 步
                      </Button>
                      <Button
                        size="xs"
                        variant="primary"
                        onClick={() => handleAiBreakdown()}
                        disabled={breakingDown}
                      >
                        <Sparkles className="w-3 h-3" />
                        下一步：AI 识别考点并拆得分点 <ArrowRight className="w-3 h-3" />
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* STEP 4: AI Knowledge Points + Scoring Criteria Confirmation */}
              {showStep4 && (
                <div className="flex flex-col gap-2">
                  {/* Running banner */}
                  {breakingDown && (
                    <div className="rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)]/30 px-2.5 py-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Loader2 className="w-4 h-4 animate-spin text-[var(--accent)] shrink-0" />
                        <div className="min-w-0">
                          <div className="text-[12px] font-semibold text-[var(--ink-primary)]">
                            AI 正在识别考点与得分点…（已耗时 {elapsedSec}s）
                          </div>
                          {progressDetail && (
                            <div className="text-[11px] text-[var(--ink-secondary)] truncate">
                              {progressDetail}
                            </div>
                          )}
                        </div>
                      </div>
                      <Button
                        size="xs"
                        variant="danger"
                        onClick={() => window.workbenchApi.ai.cancelActive()}
                      >
                        取消
                      </Button>
                    </div>
                  )}

                  {/* Persistent inline error alert with immediate retry + diagnostics */}
                  {!breakingDown && breakdownError && (
                    <div className="rounded-md border border-[var(--danger)]/40 bg-[var(--danger-soft)] p-2.5 flex flex-col gap-1.5">
                      <div className="flex items-start gap-1.5 text-[11.5px] font-medium text-[var(--danger)]">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span className="break-words">{breakdownError}</span>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Button size="xs" variant="primary" onClick={() => handleAiBreakdown()}>
                          重新识别考点与拆点
                        </Button>
                        {guidedStep === 4 && (
                          <Button size="xs" variant="ghost" onClick={() => onRequestStep?.(3)}>
                            返回第 3 步修改原题/答案
                          </Button>
                        )}
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => window.workbenchApi.ai.openDiagnosticLog()}
                        >
                          查看诊断日志
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Extracted Knowledge Points (本题考点) */}
                  <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-semibold text-[var(--ink-primary)] flex items-center gap-1">
                        <Tag className="w-3 h-3 text-[var(--accent)]" /> 本题核心考点
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => handleAiBreakdown()}
                        disabled={breakingDown}
                      >
                        <Sparkles className="w-3 h-3" /> {criteria.length ? '重新 AI 识别' : 'AI 识别考点与拆点'}
                      </Button>
                    </div>

                    {knowledgePoints.length > 0 ? (
                      <div className="flex items-center gap-1 flex-wrap">
                        {knowledgePoints.map((kp) => (
                          <span
                            key={kp}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent)]/25"
                          >
                            {kp}
                            <button
                              type="button"
                              onClick={() =>
                                setKnowledgePoints((prev) => prev.filter((item) => item !== kp))
                              }
                              className="hover:opacity-75"
                              title="删除考点"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {breakingDown
                          ? '正在提炼本题考察知识点…'
                          : '点击右上角「AI 识别考点与拆点」，或下方手动添加考点标签'}
                      </div>
                    )}

                    <div className="flex items-center gap-1.5">
                      <Input
                        value={newKpInput}
                        onChange={(e) => setNewKpInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addKnowledgePoint();
                          }
                        }}
                        placeholder="手动补充考点（回车添加）"
                        className="h-6 text-[11px] px-2 flex-1"
                      />
                      <Button size="xs" variant="ghost" onClick={addKnowledgePoint}>
                        <Plus className="w-3 h-3" /> 加考点
                      </Button>
                    </div>
                  </div>

                  {/* Extracted / editable criteria list */}
                  <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-semibold text-[var(--ink-primary)]">
                        得分点清单（{criteria.length} 条 · 合计 {formatScore(totalCriteriaUnits)} / {maxScore || '?'} 分）
                      </span>
                      <Button size="xs" variant="ghost" onClick={addBlankCriterion}>
                        <Plus className="w-3 h-3" /> 新增得分点
                      </Button>
                    </div>

                    {criteria.length === 0 ? (
                      <div className="text-[11px] text-[var(--ink-muted)] py-2 text-center border border-dashed border-[var(--border-subtle)] rounded">
                        {breakingDown ? '正在生成得分点清单…' : '暂无得分点，请点击「AI 识别考点与拆点」或「新增得分点」'}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5 max-h-56 overflow-y-auto pr-0.5">
                        {criteria.map((c, idx) => (
                          <div
                            key={c.id}
                            className="flex items-center gap-1.5 bg-[var(--bg-muted)] rounded px-1.5 py-1 border border-[var(--border-subtle)]/70"
                          >
                            <span className="text-[10.5px] font-mono text-[var(--ink-muted)] w-4 text-center shrink-0">
                              {idx + 1}
                            </span>
                            <Input
                              value={c.description}
                              onChange={(e) =>
                                setCriteria((prev) =>
                                  prev.map((row) =>
                                    row.id === c.id ? { ...row, description: e.target.value } : row,
                                  ),
                                )
                              }
                              placeholder="得分点要求"
                              className="h-6 text-[11.5px] px-1.5 flex-1 min-w-0"
                            />
                            <Input
                              value={c.maxScore}
                              onChange={(e) =>
                                setCriteria((prev) =>
                                  prev.map((row) =>
                                    row.id === c.id ? { ...row, maxScore: e.target.value } : row,
                                  ),
                                )
                              }
                              title="分值"
                              className="h-6 text-[11px] px-1 w-11 text-center shrink-0"
                            />
                            <span className="text-[10.5px] text-[var(--ink-muted)] shrink-0">分</span>
                            <button
                              type="button"
                              onClick={() =>
                                setCriteria((prev) => prev.filter((row) => row.id !== c.id))
                              }
                              className="text-[var(--ink-muted)] hover:text-[var(--danger)] p-0.5"
                              title="删除得分点"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Compact editable summary of recognized prompt & answer */}
                    {(prompt.trim() || refAnswer.trim()) && (
                      <details className="text-[11px] text-[var(--ink-secondary)] pt-0.5">
                        <summary className="cursor-pointer select-none hover:text-[var(--ink-primary)]">
                          查看 / 微调识别出的题干与参考答案文本
                        </summary>
                        <div className="flex flex-col gap-1.5 mt-1.5">
                          <Textarea
                            value={prompt}
                            onChange={(e) => setPrompt(e.target.value)}
                            rows={2}
                            placeholder="题干文本"
                            className="text-[11.5px]"
                          />
                          <Textarea
                            value={refAnswer}
                            onChange={(e) => setRefAnswer(e.target.value)}
                            rows={2}
                            placeholder="参考答案文本"
                            className="text-[11.5px]"
                          />
                        </div>
                      </details>
                    )}
                  </div>

                  {guidedStep === 4 && (
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <Button size="xs" variant="ghost" onClick={() => onRequestStep?.(3)}>
                        <ArrowLeft className="w-3 h-3" /> 返回第 3 步
                      </Button>
                      <Button
                        size="xs"
                        variant="primary"
                        disabled={breakingDown}
                        onClick={handleConfirmDoneSetup}
                      >
                        <CheckCircle2 className="w-3 h-3" /> 完成配置，进入批阅 <ArrowRight className="w-3 h-3" />
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Inline image zoom preview (kept inside right panel so native WebContentsView never covers it) */}
      {lightboxImage && (
        <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-[var(--ink-secondary)]">图片放大预览</span>
            <Button size="xs" variant="ghost" onClick={() => setLightboxImage(null)}>
              <X className="w-3 h-3" /> 收起放大图
            </Button>
          </div>
          <div className="rounded overflow-hidden bg-black/5 flex items-center justify-center p-1">
            <img
              src={lightboxImage}
              alt="图片放大预览"
              className="w-full max-h-72 rounded object-contain cursor-zoom-out"
              onClick={() => setLightboxImage(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
