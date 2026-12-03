import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  CornerDownLeft,
  Crop,
  Crosshair,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Maximize2,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  RefreshCw,
  ScanEye,
  ScanSearch,
  Send,
  Settings,
  Sparkles,
  SquareMousePointer,
  Tag,
  Target,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  ExamSummary,
  ZhixueCrawledControls,
  ZhixueRoiRect,
  ZhixueSiteProfile,
  ZhixueState,
} from '../../../shared/types';
import {
  highlightScanSegments,
  inspectImageBlob,
  LEGIBILITY_LABELS,
  POWER_PRESETS,
  type AiProgressEvent,
  type GradingResult,
} from '../../../shared/ai-engine';
import { formatScore } from '../../../shared/score-policy';
import { Badge, Button, Card, Input, Slider, Textarea } from '../../components/ui/primitives';
import { ZhixueRubricCard, type ActiveZhixueRubric } from './ZhixueRubricCard';

type PipelineStageKey = 'capture' | 'vlm' | 'ocr' | 'scoring';
type PipelineStageStatus = 'idle' | 'running' | 'done' | 'error' | 'skipped';
interface PipelineStageState {
  status: PipelineStageStatus;
  model?: string;
  elapsedMs?: number;
  detail?: string;
}
type PipelineStagesState = Record<PipelineStageKey, PipelineStageState>;

const INITIAL_PIPELINE: PipelineStagesState = {
  capture: { status: 'idle' },
  vlm: { status: 'idle' },
  ocr: { status: 'idle' },
  scoring: { status: 'idle' },
};

type GradingMode = 'manual' | 'semi-auto' | 'auto';

const PLATFORM_PRESETS = [
  { label: '智学网', url: 'https://www.zhixue.com/login.html' },
  { label: '七天网络', url: 'https://www.7net.cc/' },
  { label: '好分数', url: 'https://www.haofenshu.com/' },
];

const AUTO_DELAY_PRESETS = [0.8, 1.5, 2.5, 4, 6] as const;

async function dataUrlToBlob(url: string): Promise<Blob> {
  const res = await fetch(url);
  return res.blob();
}

function playGentleAlert() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 660;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.16);
    setTimeout(() => void ctx.close().catch(() => {}), 300);
  } catch {
    // ignore in muted/headless environments
  }
}

const DEFAULT_PANEL_WIDTH = 380;
const MIN_PANEL_WIDTH = 280;
const MAX_PANEL_WIDTH = 620;
const MIN_WEBVIEW_WIDTH = 280;

export function ZhixueCompanion({
  exams,
  overlayBlocked,
  onOpenAiSettings,
  onNotify,
}: {
  exams: ExamSummary[];
  /** True whenever any React modal/drawer/Cmd+K is open so native WebContentsView never covers it. */
  overlayBlocked: boolean;
  onOpenAiSettings: () => void;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}) {
  const splitRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [urlInput, setUrlInput] = useState('https://www.zhixue.com/login.html');
  const [viewState, setViewState] = useState<ZhixueState>({
    attached: false,
    url: 'https://www.zhixue.com/login.html',
    title: '智学网 / 网阅伴侣',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    autoFitWidth: true,
  });

  // Resizable & collapsible right AI console state (persisted in preferences.json)
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [splitWidth, setSplitWidth] = useState(1100);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const dragOriginRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const latestPanelWidthRef = useRef(DEFAULT_PANEL_WIDTH);

  // Saved site profile vs active-session calibration (never draw stale ROI blindly on entry)
  const [profile, setProfile] = useState<ZhixueSiteProfile>({
    origin: 'default',
    roi: null,
    scoreRoi: null,
    autoDelaySec: 1.5,
  });
  const [sessionRoi, setSessionRoi] = useState<ZhixueRoiRect | null>(null);
  const [sessionScoreRoi, setSessionScoreRoi] = useState<ZhixueRoiRect | null>(null);
  const [consolePhase, setConsolePhase] = useState<'setup' | 'grade'>('setup');
  const [setupStep, setSetupStep] = useState<1 | 2 | 3 | 4>(1);
  const [step1PreviewUrl, setStep1PreviewUrl] = useState('');
  const [step1Error, setStep1Error] = useState<string | null>(null);
  const [step2Error, setStep2Error] = useState<string | null>(null);
  const [gradingError, setGradingError] = useState<string | null>(null);
  const [ocrErrorNote, setOcrErrorNote] = useState<string | null>(null);
  const [pipelineStages, setPipelineStages] = useState<PipelineStagesState>(INITIAL_PIPELINE);
  const [showRoiFrame, setShowRoiFrame] = useState(true);
  const [pickingRoi, setPickingRoi] = useState(false);
  const [pickingKind, setPickingKind] = useState<'answer' | 'score' | null>(null);
  const [pickingRole, setPickingRole] = useState<'score-group' | 'submit' | null>(null);
  const [crawling, setCrawling] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [controls, setControls] = useState<ZhixueCrawledControls | null>(null);

  // Grading mode & automation controls
  const [mode, setMode] = useState<GradingMode>('semi-auto');
  const [threshold, setThreshold] = useState(88);
  const [autoDelaySec, setAutoDelaySec] = useState(1.5);
  const [autoDelayInput, setAutoDelayInput] = useState('1.5');
  const [semiPreselect, setSemiPreselect] = useState(true);
  const [loopRunning, setLoopRunning] = useState(false);
  const [loopStatus, setLoopStatus] = useState('');
  const [countdownMs, setCountdownMs] = useState(0);
  const [gradedCount, setGradedCount] = useState(0);

  // Active rubric (inline quick rubric or bound ExamCenter rubric)
  const [activeRubric, setActiveRubric] = useState<ActiveZhixueRubric>({
    source: 'quick',
    rubric: null,
    prompt: '',
    summary: '',
  });

  // Capture, recognition & scoring result
  const [capturedUrl, setCapturedUrl] = useState('');
  const [expandShot, setExpandShot] = useState(false);
  const [aiResult, setAiResult] = useState<GradingResult | null>(null);
  const [editableScan, setEditableScan] = useState('');
  const [manualScore, setManualScore] = useState('');
  const [busy, setBusy] = useState(false);

  // Live refs for safe async loop execution
  const loopStopRef = useRef(false);
  const loopRunningRef = useRef(false);
  const modeRef = useRef<GradingMode>(mode);
  const thresholdRef = useRef(threshold);
  const autoDelaySecRef = useRef(autoDelaySec);
  const semiPreselectRef = useRef(semiPreselect);
  const profileRef = useRef(profile);
  const sessionRoiRef = useRef<ZhixueRoiRect | null>(sessionRoi);
  const sessionScoreRoiRef = useRef<ZhixueRoiRect | null>(sessionScoreRoi);
  const activeRubricRef = useRef(activeRubric);
  const controlsRef = useRef(controls);
  const overlayBlockedRef = useRef(overlayBlocked);

  modeRef.current = mode;
  thresholdRef.current = threshold;
  autoDelaySecRef.current = autoDelaySec;
  semiPreselectRef.current = semiPreselect;
  profileRef.current = profile;
  sessionRoiRef.current = sessionRoi;
  sessionScoreRoiRef.current = sessionScoreRoi;
  activeRubricRef.current = activeRubric;
  controlsRef.current = controls;
  overlayBlockedRef.current = overlayBlocked;

  const stopLoop = useCallback(
    (reason?: string) => {
      loopStopRef.current = true;
      loopRunningRef.current = false;
      setLoopRunning(false);
      setCountdownMs(0);
      setLoopStatus(reason || '');
    },
    [],
  );

  // Hydrate persisted right-panel layout preferences & observe split container width
  useEffect(() => {
    window.workbenchApi.vault
      .getPreferences()
      .then((prefs) => {
        if (prefs.zhixuePanelCollapsed !== undefined) {
          setPanelCollapsed(Boolean(prefs.zhixuePanelCollapsed));
        }
        if (prefs.zhixuePanelWidth && prefs.zhixuePanelWidth >= MIN_PANEL_WIDTH) {
          const clamped = Math.min(MAX_PANEL_WIDTH, prefs.zhixuePanelWidth);
          setPanelWidth(clamped);
          latestPanelWidthRef.current = clamped;
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const el = splitRef.current;
    if (!el) return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 200) setSplitWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const maxAllowedPanelWidth = Math.max(
    MIN_PANEL_WIDTH,
    Math.min(MAX_PANEL_WIDTH, Math.round(splitWidth - MIN_WEBVIEW_WIDTH)),
  );
  const effectivePanelWidth = Math.max(
    MIN_PANEL_WIDTH,
    Math.min(panelWidth, maxAllowedPanelWidth),
  );
  latestPanelWidthRef.current = effectivePanelWidth;

  function handleTogglePanelCollapsed() {
    setPanelCollapsed((prev) => {
      const next = !prev;
      void window.workbenchApi.vault.updatePreferences({ zhixuePanelCollapsed: next });
      return next;
    });
  }

  function handleSplitterPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = { startX: e.clientX, startWidth: effectivePanelWidth };
    setDraggingSplit(true);
  }

  function handleSplitterPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragOriginRef.current) return;
    const delta = dragOriginRef.current.startX - e.clientX;
    const next = Math.max(
      MIN_PANEL_WIDTH,
      Math.min(maxAllowedPanelWidth, Math.round(dragOriginRef.current.startWidth + delta)),
    );
    setPanelWidth(next);
    latestPanelWidthRef.current = next;
  }

  function finishSplitterDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragOriginRef.current) return;
    dragOriginRef.current = null;
    setDraggingSplit(false);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    void window.workbenchApi.vault.updatePreferences({
      zhixuePanelWidth: latestPanelWidthRef.current,
    });
  }

  function handleSplitterDoubleClick() {
    const resetW = Math.min(DEFAULT_PANEL_WIDTH, maxAllowedPanelWidth);
    setPanelWidth(resetW);
    latestPanelWidthRef.current = resetW;
    void window.workbenchApi.vault.updatePreferences({ zhixuePanelWidth: resetW });
  }

  // Listen to WebContentsView navigation & Escape emergency-stop events
  useEffect(() => {
    const unsubState = window.workbenchApi.zhixue.onStateChange((st) => {
      setViewState(st);
      if (st.url) setUrlInput(st.url);
    });
    const unsubEsc = window.workbenchApi.zhixue.onEscapePressed(() => {
      if (loopRunningRef.current) {
        stopLoop('已按 Esc 紧急暂停');
        onNotify('已按 Esc 紧急暂停自动/半自动阅卷');
      }
    });
    return () => {
      unsubState();
      unsubEsc();
    };
  }, [stopLoop, onNotify]);

  // Also listen to Esc when focus is in the parent renderer window
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (loopRunningRef.current || countdownMs > 0)) {
        stopLoop('已按 Esc 紧急暂停');
        onNotify('已按 Esc 紧急暂停自动/半自动阅卷');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [countdownMs, stopLoop, onNotify]);

  // Load persisted site profile when origin changes
  const currentOrigin = (() => {
    try {
      return new URL(viewState.url).origin;
    } catch {
      return 'default';
    }
  })();

  useEffect(() => {
    window.workbenchApi.zhixue.getSiteProfile(viewState.url).then((p) => {
      setProfile(p);
      setSessionRoi(null);
      setSessionScoreRoi(null);
      setStep1PreviewUrl('');
      setStep1Error(null);
      setStep2Error(null);
      const delay = p.autoDelaySec ?? 1.5;
      setAutoDelaySec(delay);
      setAutoDelayInput(String(delay));
    });
  }, [currentOrigin]);

  // Draw dashed ROI highlight ONLY for regions confirmed/drawn in the current session
  useEffect(() => {
    if (!viewState.attached || viewState.loading || overlayBlocked || pickingRoi || pickingRole) return;
    const anyBox = Boolean(sessionRoi || sessionScoreRoi);
    void window.workbenchApi.zhixue.setRoiHighlight(
      sessionRoi,
      anyBox && showRoiFrame,
      sessionScoreRoi,
    );
  }, [
    viewState.attached,
    viewState.loading,
    viewState.url,
    overlayBlocked,
    sessionRoi,
    sessionScoreRoi,
    showRoiFrame,
    pickingRoi,
    pickingRole,
  ]);

  // Listen to live AI stage progress during blind-scan & scoring
  useEffect(() => {
    const unsubscribe = window.workbenchApi.ai.onProgress((ev: AiProgressEvent) => {
      if (ev.op !== 'blind-scan' && ev.op !== 'scoring') return;
      const stageKey = ev.stage === 'vlm' || ev.stage === 'ocr' || ev.stage === 'scoring' ? ev.stage : null;
      if (!stageKey) return;
      setPipelineStages((prev) => ({
        ...prev,
        [stageKey]: {
          status: ev.status,
          model: ev.model,
          elapsedMs: ev.elapsedMs,
          detail: ev.detail,
        },
      }));
      if (ev.status === 'error' && ev.detail) {
        if (stageKey === 'ocr') {
          setOcrErrorNote(ev.detail);
        } else {
          setGradingError(ev.detail);
        }
      }
    });
    return () => {
      unsubscribe();
    };
  }, []);

  // Attach / Resize / Detach native Electron WebContentsView cleanly
  useEffect(() => {
    const el = hostRef.current;
    if (!el || overlayBlocked) {
      void window.workbenchApi.zhixue.detach();
      return;
    }

    const syncBounds = (attachFirst: boolean) => {
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.height < 60) return;
      const bounds = { x: r.left, y: r.top, width: r.width, height: r.height };
      if (attachFirst) void window.workbenchApi.zhixue.attach(bounds);
      else void window.workbenchApi.zhixue.resize(bounds);
    };

    syncBounds(true);
    const handleWindowResize = () => syncBounds(false);
    const ro = new ResizeObserver(handleWindowResize);
    ro.observe(el);
    window.addEventListener('resize', handleWindowResize);

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', handleWindowResize);
      loopStopRef.current = true;
      loopRunningRef.current = false;
      void window.workbenchApi.zhixue.detach();
    };
  }, [overlayBlocked]);

  async function updateAutoDelay(sec: number) {
    const clamped = Math.round(Math.max(0.5, Math.min(15, sec)) * 10) / 10;
    setAutoDelaySec(clamped);
    setAutoDelayInput(String(clamped));
    const saved = await window.workbenchApi.zhixue.saveSiteProfile({
      url: viewState.url,
      autoDelaySec: clamped,
    });
    setProfile(saved);
  }

  async function handlePickRegion(kind: 'answer' | 'score' = 'answer') {
    if (pickingRoi) {
      await window.workbenchApi.zhixue.cancelPickRegion();
      setPickingRoi(false);
      setPickingKind(null);
      return;
    }
    stopLoop();
    setPickingRoi(true);
    setPickingKind(kind);
    if (kind === 'answer') setStep1Error(null);
    else setStep2Error(null);

    try {
      await window.workbenchApi.zhixue.setRoiHighlight(null, false, null);
      const rect = await window.workbenchApi.zhixue.pickRegion(kind);
      if (!rect) return;

      if (kind === 'answer') {
        const saved = await window.workbenchApi.zhixue.saveSiteProfile({
          url: viewState.url,
          roi: rect,
        });
        setProfile(saved);
        setSessionRoi(rect);
        setShowRoiFrame(true);
        await window.workbenchApi.zhixue.setRoiHighlight(rect, true, sessionScoreRoiRef.current);

        const preview = await window.workbenchApi.zhixue.captureRegion(rect);
        if (!preview?.dataUrl) {
          const msg = '框选区截图返回空图像，请确认左侧答卷页面已完成加载后重试';
          setStep1Error(msg);
          onNotify(msg, 'err');
          return;
        }
        setStep1PreviewUrl(preview.dataUrl);
        setCapturedUrl(preview.dataUrl);
        const blob = await dataUrlToBlob(preview.dataUrl);
        const { gate } = await inspectImageBlob(blob);
        if (!gate.ok || gate.blankSuspected) {
          const msg = `框选答题区预检异常：${gate.reason}`;
          setStep1Error(msg);
          onNotify(msg, 'err');
        } else {
          setStep1Error(null);
          onNotify(`第 1 步完成：已框选答题区 ${rect.width} × ${rect.height} px`);
        }
      } else {
        const saved = await window.workbenchApi.zhixue.saveSiteProfile({
          url: viewState.url,
          scoreRoi: rect,
          scoreGroupSelector: '',
          scoreGroupFrameUrl: '',
        });
        setProfile(saved);
        setSessionScoreRoi(rect);
        setShowRoiFrame(true);
        await window.workbenchApi.zhixue.setRoiHighlight(sessionRoiRef.current, true, rect);

        const res = await handleCrawlControls({
          scoreRoi: rect,
          scoreGroupSelector: '',
          scoreGroupFrameUrl: '',
          submitSelector: saved.submitSelector,
          submitFrameUrl: saved.submitFrameUrl,
        });
        if (!res || (!res.scoreOptions.length && !res.scoreInputs.length)) {
          setStep2Error(
            '在框选得分区内未识别到分值按钮或打分输入框，请重新框选覆盖给分按钮，或改用「全页自动探测」/「拾取得分框」',
          );
        }
      }
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (kind === 'score') setStep2Error(msg);
      else setStep1Error(msg);
      onNotify(msg, 'err');
    } finally {
      setPickingRoi(false);
      setPickingKind(null);
    }
  }

  async function handleUseSavedRoi() {
    const rect = profileRef.current.roi;
    if (!rect) return;
    setStep1Error(null);
    setSessionRoi(rect);
    setShowRoiFrame(true);
    try {
      await window.workbenchApi.zhixue.setRoiHighlight(rect, true, sessionScoreRoiRef.current);
      const preview = await window.workbenchApi.zhixue.captureRegion(rect);
      if (!preview?.dataUrl) {
        const msg = '沿用答题区截图失败：左侧画面为空，请确认已进入学生答卷页';
        setStep1Error(msg);
        onNotify(msg, 'err');
        return;
      }
      setStep1PreviewUrl(preview.dataUrl);
      setCapturedUrl(preview.dataUrl);
      const blob = await dataUrlToBlob(preview.dataUrl);
      const { gate } = await inspectImageBlob(blob);
      if (!gate.ok || gate.blankSuspected) {
        const msg = `沿用答题区预检异常（可能页面尺寸或位置变化）：${gate.reason}`;
        setStep1Error(msg);
        onNotify(msg, 'err');
      } else {
        onNotify(`已沿用上次答题区 ${rect.width} × ${rect.height} px`);
      }
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setStep1Error(msg);
      onNotify(msg, 'err');
    }
  }

  async function handleUseSavedScoreRoi() {
    const rect = profileRef.current.scoreRoi;
    if (!rect) return;
    setStep2Error(null);
    setSessionScoreRoi(rect);
    setShowRoiFrame(true);
    await window.workbenchApi.zhixue.setRoiHighlight(sessionRoiRef.current, true, rect);
    const res = await handleCrawlControls({
      scoreRoi: rect,
      scoreGroupSelector: '',
      scoreGroupFrameUrl: '',
      submitSelector: profileRef.current.submitSelector,
      submitFrameUrl: profileRef.current.submitFrameUrl,
    });
    if (!res || (!res.scoreOptions.length && !res.scoreInputs.length)) {
      setStep2Error('沿用的得分区内未发现得分按钮或打分框，请重新框选得分区或使用全页自动探测');
    }
  }

  async function handleClearRegion() {
    const saved = await window.workbenchApi.zhixue.saveSiteProfile({
      url: viewState.url,
      roi: null,
    });
    setProfile(saved);
    setSessionRoi(null);
    setStep1PreviewUrl('');
    setStep1Error(null);
    const scoreRect = sessionScoreRoiRef.current;
    await window.workbenchApi.zhixue.setRoiHighlight(null, Boolean(scoreRect && showRoiFrame), scoreRect);
    onNotify('已清除当前答题区，请重新框选');
  }

  async function handleClearScoreRegion() {
    const saved = await window.workbenchApi.zhixue.saveSiteProfile({
      url: viewState.url,
      scoreRoi: null,
    });
    setProfile(saved);
    setSessionScoreRoi(null);
    setStep2Error(null);
    const ansRect = sessionRoiRef.current;
    await window.workbenchApi.zhixue.setRoiHighlight(ansRect, Boolean(ansRect && showRoiFrame), null);
    onNotify('已清除得分区范围，将探测整个页面');
  }

  async function handleCrawlControls(overrideHints?: {
    scoreRoi?: ZhixueRoiRect | null;
    scoreGroupSelector?: string;
    scoreGroupFrameUrl?: string;
    submitSelector?: string;
    submitFrameUrl?: string;
  }) {
    setCrawling(true);
    setStep2Error(null);
    try {
      const hasExplicitScoreRoi = Boolean(overrideHints && 'scoreRoi' in overrideHints);
      const effectiveScoreRoi = hasExplicitScoreRoi
        ? overrideHints?.scoreRoi ?? null
        : sessionScoreRoiRef.current ?? null;
      const res = await window.workbenchApi.zhixue.crawlControls({
        scoreRoi: effectiveScoreRoi,
        scoreGroupSelector:
          overrideHints && 'scoreGroupSelector' in overrideHints
            ? overrideHints.scoreGroupSelector
            : profileRef.current.scoreGroupSelector,
        scoreGroupFrameUrl:
          overrideHints && 'scoreGroupFrameUrl' in overrideHints
            ? overrideHints.scoreGroupFrameUrl
            : profileRef.current.scoreGroupFrameUrl,
        submitSelector: overrideHints?.submitSelector ?? profileRef.current.submitSelector,
        submitFrameUrl: overrideHints?.submitFrameUrl ?? profileRef.current.submitFrameUrl,
      });
      setControls(res);
      if (!res.scoreOptions.length && !res.scoreInputs.length) {
        setStep2Error(res.summary || '未探测到分值按钮或打分输入框，请尝试「框选得分区」或「拾取得分框」');
      } else {
        setStep2Error(null);
      }
      onNotify(res.summary, res.scoreOptions.length || res.scoreInputs.length ? 'ok' : 'err');
      return res;
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setStep2Error(`得分区探测失败：${msg}`);
      onNotify(msg, 'err');
      return null;
    } finally {
      setCrawling(false);
    }
  }

  async function handleDiagnosePage() {
    setDiagnosing(true);
    try {
      const report = await window.workbenchApi.zhixue.diagnosePage();
      await navigator.clipboard.writeText(report);
      onNotify('已复制页面控件结构诊断（不含图片/学生信息），可粘贴反馈精准适配');
    } catch (e) {
      onNotify((e as Error).message || '复制诊断失败', 'err');
    } finally {
      setDiagnosing(false);
    }
  }

  async function handlePickElement(role: 'score-group' | 'submit') {
    if (pickingRole === role) {
      await window.workbenchApi.zhixue.cancelPickElement();
      setPickingRole(null);
      return;
    }
    stopLoop();
    setPickingRole(role);
    setStep2Error(null);
    try {
      const picked = await window.workbenchApi.zhixue.pickElement(role);
      if (picked) {
        const patch =
          role === 'score-group'
            ? { url: viewState.url, scoreGroupSelector: picked.selector, scoreGroupFrameUrl: picked.frameUrl }
            : { url: viewState.url, submitSelector: picked.selector, submitFrameUrl: picked.frameUrl };
        const saved = await window.workbenchApi.zhixue.saveSiteProfile(patch);
        setProfile(saved);
        onNotify(
          role === 'score-group'
            ? `已校准得分选项区（${picked.label}），正在重新探测…`
            : `已校准提交按钮「${picked.label}」`,
        );
        await handleCrawlControls({
          scoreRoi: role === 'score-group' ? null : sessionScoreRoiRef.current,
          scoreGroupSelector: saved.scoreGroupSelector,
          scoreGroupFrameUrl: saved.scoreGroupFrameUrl,
          submitSelector: saved.submitSelector,
          submitFrameUrl: saved.submitFrameUrl,
        });
      }
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setStep2Error(msg);
      onNotify(msg, 'err');
    } finally {
      setPickingRole(null);
    }
  }

  async function gradeCurrentPaper(): Promise<GradingResult | null> {
    const activeRoi = sessionRoiRef.current;
    if (!activeRoi) {
      const msg = '第 1 步未完成：请先在「准备配置 → 1 答题区」框选答题区（或点击沿用上次答题区）';
      setGradingError(msg);
      onNotify(msg, 'err');
      return null;
    }
    const rubricState = activeRubricRef.current;
    if (!rubricState.rubric || !rubricState.rubric.criteria.length) {
      const msg = '第 3/4 步未完成：请先上传原题与参考答案并生成至少 1 条得分点后再批阅';
      setGradingError(msg);
      onNotify(msg, 'err');
      return null;
    }

    setBusy(true);
    setGradingError(null);
    setOcrErrorNote(null);
    setPipelineStages({
      capture: { status: 'running', detail: '正在截取答题区并检查清晰度…' },
      vlm: { status: 'idle' },
      ocr: { status: 'idle' },
      scoring: { status: 'idle' },
    });

    try {
      const shot = await window.workbenchApi.zhixue.captureRegion(activeRoi);
      if (!shot?.dataUrl) {
        const msg = '步骤① 截取答题区失败：未获得有效截图';
        setPipelineStages((prev) => ({ ...prev, capture: { status: 'error', detail: msg } }));
        setGradingError(msg);
        onNotify(msg, 'err');
        return null;
      }
      setCapturedUrl(shot.dataUrl);
      const blob = await dataUrlToBlob(shot.dataUrl);
      const { dataUrl, gate } = await inspectImageBlob(blob);
      if (!gate.ok || gate.blankSuspected) {
        const msg = `步骤① 截取答题区未通过预检：${gate.reason}`;
        setPipelineStages((prev) => ({ ...prev, capture: { status: 'error', detail: gate.reason } }));
        setGradingError(msg);
        onNotify(msg, 'err');
        return null;
      }

      setPipelineStages((prev) => ({
        ...prev,
        capture: { status: 'done', detail: `${gate.width}×${gate.height}px` },
        vlm: { status: 'running', detail: '正在调用主视觉模型识别手写字迹…' },
        ocr: { status: 'running', detail: '正在并行调用辅助 OCR 交叉检验…' },
      }));

      let scan;
      try {
        scan = await window.workbenchApi.ai.runBlindScan({
          imageDataUrls: [dataUrl],
          imageGate: gate,
          subjectHint: rubricState.prompt || '高中物理主观题',
        });
      } catch (err) {
        const msg = (err as Error).message || String(err);
        setPipelineStages((prev) => ({
          ...prev,
          vlm: prev.vlm.status === 'done' ? prev.vlm : { status: 'error', detail: msg },
        }));
        setGradingError(msg);
        onNotify(msg, 'err');
        return null;
      }

      setEditableScan(scan.restoredText);
      if (scan.ocr.ocrError) {
        setOcrErrorNote(scan.ocr.ocrError);
        setPipelineStages((prev) => ({
          ...prev,
          ocr: { status: 'error', detail: scan.ocr.ocrError },
        }));
      }

      setPipelineStages((prev) => ({
        ...prev,
        scoring: { status: 'running', detail: '正在核对考点与得分点逐点判分…' },
      }));

      let res: GradingResult;
      try {
        res = await window.workbenchApi.ai.runScoring({
          scan,
          scanText: scan.restoredText,
          rubricId: rubricState.source === 'exam' ? rubricState.rubricId : undefined,
          inlineRubric: rubricState.source === 'quick' ? rubricState.rubric : undefined,
          itemPrompt: rubricState.prompt,
          threshold: thresholdRef.current,
        });
      } catch (err) {
        const msg = (err as Error).message || String(err);
        setPipelineStages((prev) => ({
          ...prev,
          scoring: { status: 'error', detail: msg },
        }));
        setGradingError(msg);
        onNotify(msg, 'err');
        return null;
      }

      setPipelineStages((prev) => ({
        ...prev,
        scoring: {
          status: 'done',
          detail: `建议 ${formatScore(res.totalUnits)}/${formatScore(res.maxUnits)} 分（置信度 ${res.confidence.total}%）`,
        },
      }));
      setAiResult(res);
      setEditableScan(res.scan.restoredText);
      setManualScore(formatScore(res.totalUnits));
      return res;
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setGradingError(msg);
      onNotify(msg, 'err');
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function reScoreWithEditedText() {
    const rubricState = activeRubricRef.current;
    if (!aiResult || !rubricState.rubric) return;
    setBusy(true);
    setGradingError(null);
    setPipelineStages((prev) => ({
      ...prev,
      scoring: { status: 'running', detail: '正在按修正文本重新判分…' },
    }));
    try {
      const res = await window.workbenchApi.ai.runScoring({
        scan: aiResult.scan,
        scanText: editableScan,
        rubricId: rubricState.source === 'exam' ? rubricState.rubricId : undefined,
        inlineRubric: rubricState.source === 'quick' ? rubricState.rubric : undefined,
        itemPrompt: rubricState.prompt,
        threshold: thresholdRef.current,
      });
      setAiResult(res);
      setManualScore(formatScore(res.totalUnits));
      setPipelineStages((prev) => ({
        ...prev,
        scoring: { status: 'done', detail: `重算 ${formatScore(res.totalUnits)} 分（置信度 ${res.confidence.total}%）` },
      }));
      onNotify(`已按修正内容重算：建议 ${formatScore(res.totalUnits)} 分（置信度 ${res.confidence.total}%）`);
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setPipelineStages((prev) => ({
        ...prev,
        scoring: { status: 'error', detail: msg },
      }));
      setGradingError(`重新判分失败：${msg}`);
      onNotify(msg, 'err');
    } finally {
      setBusy(false);
    }
  }

  async function applyScoreToPage(opts: {
    scoreText: string;
    optionId?: string;
    frameUrl?: string;
    autoSubmit: boolean;
  }) {
    const text = opts.scoreText.trim();
    if (!text && !opts.optionId) return null;
    const res = await window.workbenchApi.zhixue.applyScore({
      scoreText: text,
      optionId: opts.optionId,
      frameUrl: opts.frameUrl,
      autoSubmit: opts.autoSubmit,
      scoreRoi: sessionScoreRoiRef.current ?? undefined,
      scoreGroupSelector: profileRef.current.scoreGroupSelector,
      scoreGroupFrameUrl: profileRef.current.scoreGroupFrameUrl,
      submitSelector: profileRef.current.submitSelector,
      submitFrameUrl: profileRef.current.submitFrameUrl,
      inferredMax: controlsRef.current?.inferredMax ?? null,
    });
    if (res.ok && res.submitted) {
      setGradedCount((c) => c + 1);
    } else if (!res.ok) {
      setGradingError(`网页打分/提交失败：${res.detail}`);
    }
    onNotify(res.detail, res.ok ? 'ok' : 'err');
    return res;
  }

  async function startAutomationLoop() {
    if (!sessionRoiRef.current) {
      const msg = '第 1 步未完成：请先在「准备配置 → 1 答题区」框选答题区再开启自动阅卷';
      setGradingError(msg);
      onNotify(msg, 'err');
      return;
    }
    if (!activeRubricRef.current.rubric || !activeRubricRef.current.rubric.criteria.length) {
      const msg = '第 3/4 步未完成：请先上传原题与答案并生成得分点后再开启自动阅卷';
      setGradingError(msg);
      onNotify(msg, 'err');
      return;
    }
    if (overlayBlockedRef.current) return;

    // Auto-crawl score controls once if not crawled yet
    if (!controls || (!controls.scoreOptions.length && !controls.scoreInputs.length)) {
      await handleCrawlControls();
    }

    loopStopRef.current = false;
    loopRunningRef.current = true;
    setLoopRunning(true);

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const roi = () => sessionRoiRef.current || undefined;

    try {
      while (!loopStopRef.current && !overlayBlockedRef.current) {
        const currentMode = modeRef.current;
        setLoopStatus(currentMode === 'auto' ? '自动模式：正在抓图识图判分…' : '半自动模式：正在识图判分…');
        const res = await gradeCurrentPaper();
        if (!res || loopStopRef.current) {
          stopLoop('已停止');
          break;
        }

        // Snapshot baseline of current paper so we can detect when next paper loads
        await window.workbenchApi.zhixue.markPaperBaseline(roi());
        const suggested = formatScore(res.totalUnits);

        if (currentMode === 'semi-auto') {
          if (semiPreselectRef.current && res.confidence.redlines.length === 0) {
            await window.workbenchApi.zhixue.applyScore({
              scoreText: suggested,
              autoSubmit: false,
              scoreRoi: sessionScoreRoiRef.current ?? undefined,
              scoreGroupSelector: profileRef.current.scoreGroupSelector,
              scoreGroupFrameUrl: profileRef.current.scoreGroupFrameUrl,
              submitSelector: profileRef.current.submitSelector,
              submitFrameUrl: profileRef.current.submitFrameUrl,
              inferredMax: controlsRef.current?.inferredMax ?? null,
            });
          } else if (res.confidence.redlines.length > 0) {
            playGentleAlert();
          }
          setLoopStatus(
            res.confidence.redlines.length
              ? `半自动提醒：触发红线，请人工核对并提交（换新卷后自动继续）`
              : `半自动就绪：建议 ${suggested} 分（置信度 ${res.confidence.total}%），请确认提交，换新卷后自动识图`,
          );

          // Wait until teacher submits and next paper appears
          while (!loopStopRef.current && !overlayBlockedRef.current && modeRef.current === 'semi-auto') {
            await sleep(750);
            if (loopStopRef.current) break;
            const ch = await window.workbenchApi.zhixue.checkPaperChanged(roi());
            if (ch.stableChanged) {
              await sleep(250);
              break;
            }
          }
          if (modeRef.current !== 'semi-auto') continue;
          continue;
        }

        // AUTO MODE: strictly gated by 4-dim objective confidence + 4 redlines + 0 OCR conflicts
        if (res.confidence.decision !== 'auto') {
          playGentleAlert();
          const reason = `置信度 ${res.confidence.total}% 未达阈值 ${thresholdRef.current}%（或触发红线/OCR冲突），已暂停等待人工接管`;
          stopLoop(reason);
          onNotify(reason, 'err');
          break;
        }

        // Interceptable countdown with user-selected interval!
        const totalMs = Math.max(500, Math.round(autoDelaySecRef.current * 1000));
        setLoopStatus(`高置信 ${res.confidence.total}% · 倒计时自动给 ${suggested} 分并提交（Esc 急停）`);
        for (let left = totalMs; left > 0; left -= 100) {
          if (loopStopRef.current || overlayBlockedRef.current || modeRef.current !== 'auto') break;
          setCountdownMs(left);
          await sleep(Math.min(100, left));
        }
        setCountdownMs(0);
        if (loopStopRef.current || overlayBlockedRef.current || modeRef.current !== 'auto') break;

        const applied = await window.workbenchApi.zhixue.applyScore({
          scoreText: suggested,
          autoSubmit: true,
          scoreRoi: sessionScoreRoiRef.current ?? undefined,
          scoreGroupSelector: profileRef.current.scoreGroupSelector,
          scoreGroupFrameUrl: profileRef.current.scoreGroupFrameUrl,
          submitSelector: profileRef.current.submitSelector,
          submitFrameUrl: profileRef.current.submitFrameUrl,
          inferredMax: controlsRef.current?.inferredMax ?? null,
        });
        if (!applied.ok || !applied.submitted) {
          playGentleAlert();
          setGradingError(applied.detail);
          stopLoop(applied.detail);
          onNotify(applied.detail, 'err');
          break;
        }

        setGradedCount((c) => c + 1);
        setLoopStatus(`已自动给 ${suggested} 分并提交，等待下一份答卷加载…`);

        // Wait up to 15s for the next student's answer sheet to render cleanly
        const deadline = Date.now() + 15_000;
        let changed = false;
        while (!loopStopRef.current && Date.now() < deadline) {
          await sleep(650);
          if (loopStopRef.current) break;
          const ch = await window.workbenchApi.zhixue.checkPaperChanged(roi());
          if (ch.stableChanged) {
            changed = true;
            await sleep(250);
            break;
          }
        }
        if (!changed && !loopStopRef.current) {
          playGentleAlert();
          stopLoop('15 秒内未检测到新答卷（可能已批完本批），已自动暂停');
          onNotify('未检测到下一份答卷，已自动暂停');
          break;
        }
      }
    } finally {
      if (loopStopRef.current) {
        setLoopRunning(false);
        setCountdownMs(0);
      }
    }
  }

  const aiSuggestedNum = aiResult ? Number(formatScore(aiResult.totalUnits)) : null;
  const step1Done = Boolean(sessionRoi);
  const step2Done = Boolean(controls && (controls.scoreOptions.length || controls.scoreInputs.length));
  const step34Done = Boolean(activeRubric.rubric && activeRubric.rubric.criteria.length > 0);
  const setupStepStatus = [
    { step: 1 as const, label: '① 答题区', shortLabel: '1 答题区', done: step1Done, err: Boolean(step1Error) },
    { step: 2 as const, label: '② 得分区', shortLabel: '2 得分区', done: step2Done, err: Boolean(step2Error) },
    { step: 3 as const, label: '③ 题与答案', shortLabel: '3 题与答案', done: step34Done, err: false },
    { step: 4 as const, label: '④ 考点细则', shortLabel: '4 考点细则', done: step34Done, err: false },
  ];

  return (
    <div className="flex flex-col h-full gap-2 min-h-0">
      {/* Row 1: Browser Navigation + Platform Shortcuts */}
      <Card className="px-3 py-1.5 flex items-center gap-2 shrink-0 flex-wrap">
        <div className="flex items-center gap-0.5 shrink-0">
          <Button
            size="xs"
            variant="ghost"
            disabled={!viewState.canGoBack}
            onClick={() => void window.workbenchApi.zhixue.goBack()}
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={!viewState.canGoForward}
            onClick={() => void window.workbenchApi.zhixue.goForward()}
          >
            <ArrowRight className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void window.workbenchApi.zhixue.reload()}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${viewState.loading ? 'animate-spin' : ''}`} />
          </Button>
        </div>

        <form
          className="flex-1 min-w-[200px] flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (urlInput.trim()) void window.workbenchApi.zhixue.navigate(urlInput.trim());
          }}
        >
          <Globe className="w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0" />
          <Input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入智学网或任意网阅平台网址…"
            className="h-7 text-xs"
          />
          <Button size="xs" type="submit">
            打开
          </Button>
        </form>

        <div className="flex items-center gap-1 shrink-0">
          {PLATFORM_PRESETS.map((p) => (
            <Button
              key={p.label}
              size="xs"
              variant="soft"
              onClick={() => {
                setUrlInput(p.url);
                void window.workbenchApi.zhixue.navigate(p.url);
              }}
            >
              {p.label}
            </Button>
          ))}
        </div>

        <div className="h-4 w-px bg-[var(--border-subtle)] shrink-0 hidden sm:block" />

        {/* Webpage Zoom & Fit-to-Width Controls */}
        <div className="flex items-center gap-1 shrink-0">
          <div className="inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)]/70 p-0.5">
            <button
              type="button"
              title="缩小网页画面 (-10%)"
              aria-label="缩小网页"
              disabled={overlayBlocked || viewState.zoomFactor <= 0.36}
              onClick={() =>
                void window.workbenchApi.zhixue.setZoom(
                  Math.max(0.35, Math.round((viewState.zoomFactor - 0.1) * 100) / 100),
                )
              }
              className="p-1 rounded-md text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-40 cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="点击恢复 100% 原始缩放"
              disabled={overlayBlocked}
              onClick={() => void window.workbenchApi.zhixue.setZoom(1)}
              className="px-1.5 text-[11px] font-medium tabular-nums text-[var(--ink-primary)] hover:text-[var(--accent)] cursor-pointer min-w-[40px] text-center"
            >
              {Math.round((viewState.zoomFactor || 1) * 100)}%
            </button>
            <button
              type="button"
              title="放大网页画面 (+10%)"
              aria-label="放大网页"
              disabled={overlayBlocked || viewState.zoomFactor >= 1.49}
              onClick={() =>
                void window.workbenchApi.zhixue.setZoom(
                  Math.min(1.5, Math.round((viewState.zoomFactor + 0.1) * 100) / 100),
                )
              }
              className="p-1 rounded-md text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-40 cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
          <Button
            size="xs"
            variant={viewState.autoFitWidth ? 'soft' : 'ghost'}
            disabled={overlayBlocked}
            title="自动缩放网页，使宽屏登录页/阅卷页完整适应左侧视口宽度"
            onClick={async () => {
              const next = !viewState.autoFitWidth;
              await window.workbenchApi.zhixue.setAutoFitWidth(next);
              onNotify(next ? '已开启网页自适应左侧宽度' : '已切回 100% 原始网页比例');
            }}
          >
            <Maximize2 className="w-3.5 h-3.5" /> 适应宽度
          </Button>
        </div>
      </Card>

      {/* Row 2: 4-Step Flow Status Pills + Box Toggle + Settings */}
      <Card className="px-3 py-1.5 flex items-center justify-between gap-2 shrink-0 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[11px] font-medium text-[var(--ink-muted)] mr-0.5">阅卷流程：</span>
          {setupStepStatus.map((s) => {
            const active = consolePhase === 'setup' && setupStep === s.step;
            return (
              <button
                key={s.step}
                type="button"
                disabled={overlayBlocked}
                onClick={() => {
                  if (panelCollapsed) handleTogglePanelCollapsed();
                  setConsolePhase('setup');
                  setSetupStep(s.step);
                }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium border transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--accent)] text-[var(--accent-ink)] border-[var(--accent)]'
                    : s.err
                      ? 'bg-[var(--danger-soft)] text-[var(--danger)] border-[var(--danger)]/40'
                      : s.done
                        ? 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok)]/30'
                        : 'bg-[var(--bg-muted)] text-[var(--ink-secondary)] border-[var(--border-subtle)] hover:border-[var(--accent)]'
                }`}
              >
                {s.done && !active && <CheckCircle2 className="w-3 h-3" />}
                {s.err && !active && <AlertTriangle className="w-3 h-3" />}
                <span>{s.label}</span>
              </button>
            );
          })}

          {(sessionRoi || sessionScoreRoi) && (
            <button
              type="button"
              title={showRoiFrame ? '隐藏网页虚线框' : '显示网页虚线框'}
              onClick={() => setShowRoiFrame((v) => !v)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] bg-[var(--bg-muted)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] border border-[var(--border-subtle)] cursor-pointer"
            >
              {showRoiFrame ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
              <span>{showRoiFrame ? '框线显示中' : '框线已隐藏'}</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {controls && (controls.scoreOptions.length > 0 || controls.scoreInputs.length > 0) && (
            <Badge tone="ok">
              {controls.scoreOptions.length
                ? `已爬取 ${controls.scoreOptions.length} 个分值`
                : `${controls.scoreInputs.length} 个输入框`}
            </Badge>
          )}
          <Button size="xs" variant="ghost" onClick={onOpenAiSettings}>
            <Settings className="w-3.5 h-3.5" /> 统一 AI 模型设置
          </Button>
          <Button
            size="xs"
            variant={panelCollapsed ? 'primary' : 'ghost'}
            onClick={handleTogglePanelCollapsed}
            title={panelCollapsed ? '展开右侧 AI 网阅控制台' : '收起右侧 AI 控制台，全宽浏览左侧网页'}
          >
            {panelCollapsed ? (
              <>
                <PanelRightOpen className="w-3.5 h-3.5" /> 展开 AI 控制台
              </>
            ) : (
              <>
                <PanelRightClose className="w-3.5 h-3.5" /> 收起侧栏
              </>
            )}
          </Button>
        </div>
      </Card>

      {/* Main Split: Left Native WebContentsView | Draggable Splitter | Right AI Companion Panel */}
      <div
        ref={splitRef}
        className={`flex-1 min-h-0 flex ${draggingSplit ? 'select-none cursor-col-resize' : ''}`}
      >
        {/* Left Host Slot for Electron WebContentsView */}
        <div
          ref={hostRef}
          className="flex-1 min-w-[260px] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-muted)] flex items-center justify-center text-xs text-[var(--ink-muted)] relative overflow-hidden"
        >
          {overlayBlocked ? (
            <span>弹窗打开中，关闭弹窗后自动恢复网阅页面</span>
          ) : (
            <span>正在加载内嵌网阅浏览器（持久保持登录态，无需安装任何浏览器扩展）…</span>
          )}
        </div>

        {panelCollapsed ? (
          /* Compact Expand Rail when Right Console is Collapsed */
          <button
            type="button"
            onClick={handleTogglePanelCollapsed}
            title="点击展开右侧 AI 网阅控制台"
            aria-label="展开右侧 AI 控制台"
            className="ml-2 w-10 shrink-0 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] hover:border-[var(--accent)] flex flex-col items-center justify-center gap-2.5 text-[var(--ink-secondary)] hover:text-[var(--accent)] transition-colors cursor-pointer shadow-[var(--shadow-sm)]"
          >
            <PanelRightOpen className="w-4 h-4 shrink-0" />
            {loopRunning && (
              <span className="w-2 h-2 rounded-full bg-[var(--ok)] animate-pulse" title="自动/半自动运行中" />
            )}
            <span
              className="text-[11.5px] font-semibold tracking-widest"
              style={{ writingMode: 'vertical-rl' }}
            >
              AI 控制台
            </span>
            {gradedCount > 0 && (
              <span className="text-[10px] px-1 py-0.5 rounded-full bg-[var(--ok-soft)] text-[var(--ok)] font-bold tabular-nums">
                {gradedCount}
              </span>
            )}
          </button>
        ) : (
          <>
            {/* Interactive Drag-Resize Splitter */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整 AI 控制台宽度"
              title="左右拖拽调整 AI 控制台宽度 · 双击恢复默认宽度"
              onPointerDown={handleSplitterPointerDown}
              onPointerMove={handleSplitterPointerMove}
              onPointerUp={finishSplitterDrag}
              onPointerCancel={finishSplitterDrag}
              onDoubleClick={handleSplitterDoubleClick}
              className="w-3 shrink-0 cursor-col-resize flex items-center justify-center group select-none touch-none"
            >
              <div
                className={`w-1 h-12 rounded-full transition-colors ${
                  draggingSplit
                    ? 'bg-[var(--accent)] h-20'
                    : 'bg-[var(--border-strong)] group-hover:bg-[var(--accent)]'
                }`}
              />
            </div>

            {/* Right AI Grading Companion Panel */}
            <Card
              style={{ width: effectivePanelWidth }}
              className="shrink-0 flex flex-col overflow-hidden"
            >
              {/* Panel Header + Phase Tabs (Setup 4-Step Wizard vs Live Grading) */}
              <div className="px-3 py-2.5 border-b border-[var(--border-subtle)] flex flex-col gap-2 shrink-0">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Sparkles className="w-4 h-4 text-[var(--accent)] shrink-0" />
                    <h3 className="text-[13.5px] font-semibold truncate">AI 网阅控制台</h3>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {gradedCount > 0 && <Badge tone="ok">已批 {gradedCount} 份</Badge>}
                    <button
                      type="button"
                      onClick={handleTogglePanelCollapsed}
                      title="收起 AI 控制台"
                      aria-label="收起 AI 控制台"
                      className="p-1 rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <PanelRightClose className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Primary 2-Tab Switcher */}
                <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-[var(--bg-muted)]">
                  <button
                    type="button"
                    onClick={() => setConsolePhase('setup')}
                    className={`py-1 rounded-md text-xs font-medium cursor-pointer transition-colors flex items-center justify-center gap-1 ${
                      consolePhase === 'setup'
                        ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-[var(--shadow-sm)] font-semibold'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    <SquareMousePointer className="w-3.5 h-3.5" />
                    <span>准备配置（4步）</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConsolePhase('grade')}
                    className={`py-1 rounded-md text-xs font-medium cursor-pointer transition-colors flex items-center justify-center gap-1.5 ${
                      consolePhase === 'grade'
                        ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-[var(--shadow-sm)] font-semibold'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    <ClipboardCheck className="w-3.5 h-3.5" />
                    <span>开始批阅</span>
                    {step1Done && step34Done && (
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--ok)]" title="基础配置已就绪" />
                    )}
                  </button>
                </div>

                {/* Sub-bar: 4-Step Pills (Setup) OR 3-Mode Switch (Grade) */}
                {consolePhase === 'setup' ? (
                  <div className="grid grid-cols-4 gap-1">
                    {setupStepStatus.map((s) => {
                      const active = setupStep === s.step;
                      return (
                        <button
                          key={s.step}
                          type="button"
                          onClick={() => setSetupStep(s.step)}
                          className={`py-1 px-1 rounded-md text-[11px] font-medium border cursor-pointer transition-colors flex items-center justify-center gap-0.5 truncate ${
                            active
                              ? 'bg-[var(--accent)] text-[var(--accent-ink)] border-[var(--accent)] font-semibold'
                              : s.err
                                ? 'bg-[var(--danger-soft)] text-[var(--danger)] border-[var(--danger)]/40'
                                : s.done
                                  ? 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok)]/30'
                                  : 'bg-[var(--bg-canvas)] text-[var(--ink-secondary)] border-[var(--border-subtle)] hover:border-[var(--accent)]'
                          }`}
                        >
                          {s.done && !active && <CheckCircle2 className="w-2.5 h-2.5 shrink-0" />}
                          <span className="truncate">{s.shortLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg bg-[var(--bg-muted)]">
                    {(
                      [
                        ['manual', '手动模式'],
                        ['semi-auto', '半自动模式'],
                        ['auto', '自动模式'],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => {
                          if (loopRunningRef.current && k === 'manual') stopLoop('已切回手动模式');
                          setMode(k);
                        }}
                        className={`py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                          mode === k
                            ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-[var(--shadow-sm)] font-semibold'
                            : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Scrollable Body */}
              <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2.5">
                {/* STEP 1: Answer Region Calibration */}
                {consolePhase === 'setup' && setupStep === 1 && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 flex flex-col gap-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
                          第 1 步：框选学生答题区
                        </div>
                        <p className="text-[11px] text-[var(--ink-muted)] mt-0.5 leading-snug">
                          仅在你主动框选或点击「沿用上次」后才在左侧显示绿色框线，不会自动套用旧题历史框。
                        </p>
                      </div>
                      <Badge tone={sessionRoi ? 'ok' : 'neutral'}>
                        {sessionRoi ? `${sessionRoi.width}×${sessionRoi.height}` : '未框选'}
                      </Badge>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Button
                        size="sm"
                        variant={pickingRoi && pickingKind === 'answer' ? 'danger' : 'primary'}
                        disabled={overlayBlocked}
                        onClick={() => void handlePickRegion('answer')}
                      >
                        <Crop className="w-3.5 h-3.5" />
                        {pickingRoi && pickingKind === 'answer'
                          ? '取消框选 (Esc)'
                          : sessionRoi
                            ? '重新框选答题区'
                            : '框选答题区'}
                      </Button>

                      {profile.roi && !sessionRoi && (
                        <Button
                          size="xs"
                          variant="soft"
                          disabled={overlayBlocked}
                          onClick={() => void handleUseSavedRoi()}
                        >
                          沿用上次答题区（{profile.roi.width}×{profile.roi.height}）
                        </Button>
                      )}

                      {sessionRoi && (
                        <>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setShowRoiFrame((v) => !v)}
                          >
                            {showRoiFrame ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                            {showRoiFrame ? '隐藏框线' : '显示框线'}
                          </Button>
                          <Button size="xs" variant="ghost" onClick={() => void handleClearRegion()}>
                            <X className="w-3 h-3" /> 清除
                          </Button>
                        </>
                      )}
                    </div>

                    {step1PreviewUrl ? (
                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 flex flex-col gap-1">
                        <div className="text-[11px] font-medium text-[var(--ink-secondary)] flex items-center justify-between">
                          <span>即时截取预览（确认是否完整框住手写区域）</span>
                          <button
                            type="button"
                            onClick={() => setExpandShot((v) => !v)}
                            className="text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            {expandShot ? '收起' : '放大查看'}
                          </button>
                        </div>
                        <img
                          src={step1PreviewUrl}
                          alt="答题区截取预览"
                          onClick={() => setExpandShot((v) => !v)}
                          className={`w-full object-contain rounded bg-black/5 cursor-pointer transition-all ${
                            expandShot ? 'max-h-72' : 'max-h-32'
                          }`}
                        />
                      </div>
                    ) : (
                      <div className="rounded-lg border border-dashed border-[var(--border-strong)] p-3 text-[11px] text-[var(--ink-muted)] text-center">
                        点击上方「框选答题区」，在左侧学生试卷答案处按住左键拖出矩形框
                      </div>
                    )}

                    {step1Error && (
                      <div className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-2.5 py-2 text-[11.5px] text-[var(--danger)] flex items-start gap-2">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span className="flex-1 break-words">{step1Error}</span>
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-1 border-t border-[var(--border-subtle)]">
                      <Button
                        size="xs"
                        variant="primary"
                        onClick={() => {
                          if (!sessionRoi) {
                            const msg = '请先框选本题答题区（或点击「沿用上次答题区」），再进入第 2 步';
                            setStep1Error(msg);
                            onNotify(msg, 'err');
                            return;
                          }
                          setStep1Error(null);
                          setSetupStep(2);
                        }}
                      >
                        下一步：框选得分区 <ArrowRight className="w-3 h-3" />
                      </Button>
                    </div>
                  </div>
                )}

                {/* STEP 2: Score Region Calibration & Control Discovery */}
                {consolePhase === 'setup' && setupStep === 2 && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 flex flex-col gap-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
                          第 2 步：框选网页得分区
                        </div>
                        <p className="text-[11px] text-[var(--ink-muted)] mt-0.5 leading-snug">
                          框住左侧网页的「分值按钮 / 打分输入框」（可顺带框入提交按钮），避免整页误抓题号或页码。
                        </p>
                      </div>
                      <Badge tone={step2Done ? 'ok' : step2Error ? 'warn' : 'neutral'}>
                        {controls?.scoreOptions.length
                          ? `${controls.scoreOptions.length} 个分值`
                          : controls?.scoreInputs.length
                            ? `${controls.scoreInputs.length} 个输入框`
                            : '待识别'}
                      </Badge>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Button
                        size="sm"
                        variant={pickingRoi && pickingKind === 'score' ? 'danger' : 'primary'}
                        disabled={overlayBlocked || crawling}
                        onClick={() => void handlePickRegion('score')}
                      >
                        <ScanSearch className="w-3.5 h-3.5" />
                        {pickingRoi && pickingKind === 'score'
                          ? '取消框选 (Esc)'
                          : sessionScoreRoi
                            ? '重新框选得分区'
                            : '框选得分区'}
                      </Button>

                      {profile.scoreRoi && !sessionScoreRoi && (
                        <Button
                          size="xs"
                          variant="soft"
                          disabled={overlayBlocked || crawling}
                          onClick={() => void handleUseSavedScoreRoi()}
                        >
                          沿用上次得分区（{profile.scoreRoi.width}×{profile.scoreRoi.height}）
                        </Button>
                      )}

                      <Button
                        size="xs"
                        variant="soft"
                        disabled={crawling || overlayBlocked}
                        onClick={() => void handleCrawlControls({ scoreRoi: null })}
                      >
                        <Target className={`w-3.5 h-3.5 ${crawling ? 'animate-spin' : ''}`} />
                        {crawling ? '探测中…' : '全页自动探测'}
                      </Button>

                      <Button
                        size="xs"
                        variant={pickingRole === 'score-group' ? 'danger' : 'ghost'}
                        disabled={overlayBlocked}
                        onClick={() => void handlePickElement('score-group')}
                      >
                        <Crosshair className="w-3 h-3" />
                        {pickingRole === 'score-group' ? '取消拾取' : '拾取得分框'}
                      </Button>

                      <Button
                        size="xs"
                        variant={pickingRole === 'submit' ? 'danger' : 'ghost'}
                        disabled={overlayBlocked}
                        onClick={() => void handlePickElement('submit')}
                      >
                        <Send className="w-3 h-3" />
                        {pickingRole === 'submit' ? '取消拾取' : '拾取提交键'}
                      </Button>

                      {sessionScoreRoi && (
                        <Button size="xs" variant="ghost" onClick={() => void handleClearScoreRegion()}>
                          <X className="w-3 h-3" /> 清除框限制
                        </Button>
                      )}
                    </div>

                    {/* Preview crawled score buttons/inputs & submit button */}
                    {controls && (controls.scoreOptions.length > 0 || controls.scoreInputs.length > 0) && (
                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1.5">
                        <div className="flex items-center justify-between text-[11px] text-[var(--ink-secondary)]">
                          <span className="font-medium text-[var(--ok)]">
                            {controls.scoreOptions.length
                              ? `已锁定 ${controls.scoreOptions.length} 个分值按钮（可点击测试联动）：`
                              : `已定位打分输入框（${controls.scoreInputs[0]?.label || '评分框'}）`}
                          </span>
                          <span className="text-[var(--ink-muted)] truncate max-w-[140px]">
                            {controls.submitButton ? `提交：「${controls.submitButton.label}」` : '未检测到提交键'}
                          </span>
                        </div>
                        {controls.scoreOptions.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {controls.scoreOptions.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                disabled={overlayBlocked}
                                onClick={() =>
                                  void applyScoreToPage({
                                    scoreText: opt.value !== null ? String(opt.value) : opt.label,
                                    optionId: opt.id,
                                    frameUrl: opt.frameUrl,
                                    autoSubmit: false,
                                  })
                                }
                                className="min-w-[30px] h-6 px-2 rounded border border-[var(--border-strong)] bg-[var(--bg-canvas)] hover:border-[var(--accent)] hover:text-[var(--accent)] text-[11px] font-semibold tabular-nums cursor-pointer"
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {step2Error && (
                      <div className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] p-2.5 flex flex-col gap-1.5">
                        <div className="flex items-start gap-1.5 text-[11.5px] text-[var(--danger)]">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span className="break-words">{step2Error}</span>
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={diagnosing || overlayBlocked}
                            onClick={() => void handleDiagnosePage()}
                          >
                            <Copy className="w-3 h-3" />
                            {diagnosing ? '生成诊断中…' : '复制页面结构诊断'}
                          </Button>
                        </div>
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border-subtle)] flex-wrap">
                      <Button size="xs" variant="ghost" onClick={() => setSetupStep(1)}>
                        <ArrowLeft className="w-3 h-3" /> 返回第 1 步
                      </Button>
                      <div className="flex items-center gap-2">
                        {!step2Done && (
                          <button
                            type="button"
                            onClick={() => {
                              setStep2Error(null);
                              setSetupStep(3);
                            }}
                            className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] underline cursor-pointer"
                          >
                            暂不联动网页打分，继续第 3 步
                          </button>
                        )}
                        <Button
                          size="xs"
                          variant="primary"
                          onClick={() => {
                            if (!step2Done) {
                              const msg =
                                '尚未探测到网页得分按钮或输入框；请先点击「框选得分区」或「全页自动探测」（也可点左侧跳过）';
                              setStep2Error(msg);
                              onNotify(msg, 'err');
                              return;
                            }
                            setStep2Error(null);
                            setSetupStep(3);
                          }}
                        >
                          下一步：上传原题与答案 <ArrowRight className="w-3 h-3" />
                        </Button>
                      </div>
                    </div>
                  </div>
                )}

                {/* STEP 3 & 4: Always-Mounted Rubric Card (prevents losing uploaded images/criteria across tab switches) */}
                <div className={consolePhase === 'setup' && (setupStep === 3 || setupStep === 4) ? '' : 'hidden'}>
                  <ZhixueRubricCard
                    exams={exams}
                    inferredMax={controls?.inferredMax ?? null}
                    inferredStep={controls?.inferredStep ?? null}
                    guidedStep={setupStep === 4 ? 4 : 3}
                    onRequestStep={(s) => setSetupStep(s)}
                    onDoneSetup={() => setConsolePhase('grade')}
                    onChange={setActiveRubric}
                    onNotify={onNotify}
                  />
                </div>

                {/* GRADE VIEW */}
                {consolePhase === 'grade' && (
                  <>
                    {/* Prerequisite Missing Alert Bar */}
                    {(!step1Done || !step34Done) && (
                      <div className="rounded-xl border border-[var(--warn)]/40 bg-[var(--warn-soft)] p-2.5 flex flex-col gap-1.5 text-[11.5px] text-[var(--warn)]">
                        <div className="font-semibold flex items-center gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          <span>开始批阅前请先完成以下配置步骤：</span>
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {!step1Done && (
                            <Button
                              size="xs"
                              variant="soft"
                              onClick={() => {
                                setConsolePhase('setup');
                                setSetupStep(1);
                              }}
                            >
                              去第 1 步框选答题区
                            </Button>
                          )}
                          {!step34Done && (
                            <Button
                              size="xs"
                              variant="soft"
                              onClick={() => {
                                setConsolePhase('setup');
                                setSetupStep(3);
                              }}
                            >
                              去第 3/4 步上传原题与答案
                            </Button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Extracted Knowledge Points Pill Reminder */}
                    {activeRubric.knowledgePoints && activeRubric.knowledgePoints.length > 0 && (
                      <div className="px-2.5 py-1.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex items-center gap-1 flex-wrap">
                        <span className="text-[11px] font-medium text-[var(--ink-secondary)] inline-flex items-center gap-1 mr-0.5">
                          <Tag className="w-3 h-3 text-[var(--accent)]" /> 考点：
                        </span>
                        {activeRubric.knowledgePoints.map((kp) => (
                          <span
                            key={kp}
                            className="px-1.5 py-0.5 rounded-full text-[10.5px] bg-[var(--accent-soft)] text-[var(--accent)]"
                          >
                            {kp}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Mode-Specific Controls (Semi-Auto & Auto) */}
                    {mode !== 'manual' && (
                      <div className="p-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex flex-col gap-2">
                        {/* Confidence Power Threshold + 4 Presets */}
                        <div className="flex items-center gap-2 text-xs">
                          <span className="text-[var(--ink-muted)] whitespace-nowrap">把关阈值</span>
                          <div className="flex-1">
                            <Slider value={threshold} min={65} max={100} onChange={setThreshold} />
                          </div>
                          <Badge tone={threshold >= 100 ? 'ok' : threshold >= 85 ? 'info' : 'warn'}>
                            {threshold >= 100 ? '纯把关' : `${threshold}%`}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-1 flex-wrap">
                          {POWER_PRESETS.map((p) => (
                            <button
                              key={p.threshold}
                              type="button"
                              onClick={() => setThreshold(p.threshold)}
                              title={p.desc}
                              className={`px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer ${
                                threshold === p.threshold
                                  ? 'bg-[var(--accent)] text-[var(--accent-ink)]'
                                  : 'bg-[var(--bg-muted)] text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              {p.short}
                            </button>
                          ))}
                        </div>

                        {/* User-Selectable Auto-Submit Interval (Auto Mode) */}
                        {mode === 'auto' ? (
                          <div className="pt-1.5 border-t border-[var(--border-subtle)] flex flex-col gap-1.5">
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="text-[var(--ink-secondary)] font-medium">
                                自动提交间隔（可按 Esc 拦截）
                              </span>
                              <div className="flex items-center gap-1">
                                <Input
                                  type="number"
                                  min={0.5}
                                  max={15}
                                  step={0.1}
                                  value={autoDelayInput}
                                  onChange={(e) => {
                                    setAutoDelayInput(e.target.value);
                                    const v = Number(e.target.value);
                                    if (Number.isFinite(v) && v >= 0.5 && v <= 15) {
                                      void updateAutoDelay(v);
                                    }
                                  }}
                                  className="h-6 w-14 text-xs text-center tabular-nums"
                                />
                                <span className="text-[11px] text-[var(--ink-muted)]">秒</span>
                              </div>
                            </div>
                            <div className="flex items-center gap-1 flex-wrap">
                              {AUTO_DELAY_PRESETS.map((sec) => (
                                <button
                                  key={sec}
                                  type="button"
                                  onClick={() => void updateAutoDelay(sec)}
                                  className={`px-2 py-0.5 rounded text-[11px] tabular-nums cursor-pointer ${
                                    Math.abs(autoDelaySec - sec) < 0.05
                                      ? 'bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent)] font-semibold'
                                      : 'bg-[var(--bg-muted)] text-[var(--ink-secondary)] border border-transparent hover:bg-[var(--bg-hover)]'
                                  }`}
                                >
                                  {sec}s
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <label className="pt-1 border-t border-[var(--border-subtle)] flex items-center gap-2 text-xs text-[var(--ink-secondary)] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={semiPreselect}
                              onChange={(e) => setSemiPreselect(e.target.checked)}
                              className="accent-[var(--accent)]"
                            />
                            识图完成后自动在左侧预选分值（绝不自动提交，换卷自动续扫）
                          </label>
                        )}

                        {/* Start / Stop Automation Button */}
                        <div className="flex items-center gap-2 pt-0.5">
                          {loopRunning ? (
                            <Button
                              size="sm"
                              variant="danger"
                              className="w-full"
                              onClick={() => {
                                stopLoop('已手动暂停');
                                onNotify('已暂停自动/半自动阅卷');
                              }}
                            >
                              <Pause className="w-3.5 h-3.5" /> 紧急暂停 (Esc)
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="primary"
                              className="w-full"
                              disabled={busy || overlayBlocked}
                              onClick={() => void startAutomationLoop()}
                            >
                              <Play className="w-3.5 h-3.5" />
                              {mode === 'auto'
                                ? `开始自动批阅（${autoDelaySec}s 倒计时提交）`
                                : '开始半自动监听（换卷自动识图）'}
                            </Button>
                          )}
                        </div>

                        {loopStatus && (
                          <div className="text-[11px] text-[var(--ink-secondary)] bg-[var(--bg-muted)] px-2 py-1 rounded-lg leading-snug">
                            {loopStatus}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Auto-Submit Interceptable Countdown Banner */}
                    {countdownMs > 0 && (
                      <div className="p-2.5 rounded-xl bg-[var(--ok-soft)] border border-[var(--ok)]/40 text-[var(--ok)] text-xs font-semibold flex items-center justify-between gap-2">
                        <span>高置信自动提交倒计时 {(countdownMs / 1000).toFixed(1)}s…</span>
                        <Button
                          size="xs"
                          variant="danger"
                          onClick={() => {
                            stopLoop('已拦截本次自动提交');
                            onNotify('已拦截自动提交，改为人工把关');
                          }}
                        >
                          拦截 (Esc)
                        </Button>
                      </div>
                    )}

                    {/* Live 4-Stage Dual-Model Pipeline Monitor */}
                    <div className="p-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--ink-primary)]">
                          双模型交叉检验执行监控
                        </span>
                        {busy && (
                          <Button
                            size="xs"
                            variant="danger"
                            onClick={() => void window.workbenchApi.ai.cancelActive()}
                          >
                            取消识别
                          </Button>
                        )}
                      </div>
                      <div className="flex flex-col gap-1">
                        {(
                          [
                            ['capture', '① 截取答题区'],
                            ['vlm', '② 主视觉盲识图'],
                            ['ocr', '③ 辅助 OCR 交叉检验'],
                            ['scoring', '④ 逐点核对判分'],
                          ] as const
                        ).map(([key, label]) => {
                          const st = pipelineStages[key];
                          return (
                            <div
                              key={key}
                              className="flex items-center justify-between gap-2 text-[11px] px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                {st.status === 'running' ? (
                                  <Loader2 className="w-3 h-3 animate-spin text-[var(--accent)] shrink-0" />
                                ) : st.status === 'done' ? (
                                  <CheckCircle2 className="w-3 h-3 text-[var(--ok)] shrink-0" />
                                ) : st.status === 'error' ? (
                                  <XCircle className="w-3 h-3 text-[var(--danger)] shrink-0" />
                                ) : st.status === 'skipped' ? (
                                  <AlertTriangle className="w-3 h-3 text-[var(--warn)] shrink-0" />
                                ) : (
                                  <span className="w-2 h-2 rounded-full bg-[var(--border-strong)] mx-0.5 shrink-0" />
                                )}
                                <span className="font-medium text-[var(--ink-primary)] shrink-0">{label}</span>
                                {st.model && (
                                  <span className="px-1 rounded bg-[var(--bg-muted)] text-[10px] text-[var(--ink-muted)] truncate max-w-[110px]">
                                    {st.model}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 min-w-0 justify-end">
                                {typeof st.elapsedMs === 'number' && st.elapsedMs > 0 && (
                                  <span className="font-mono text-[10px] text-[var(--ink-muted)] shrink-0">
                                    {(st.elapsedMs / 1000).toFixed(1)}s
                                  </span>
                                )}
                                {st.detail && (
                                  <span
                                    title={st.detail}
                                    className={`truncate max-w-[130px] ${
                                      st.status === 'error'
                                        ? 'text-[var(--danger)] font-medium'
                                        : st.status === 'done'
                                          ? 'text-[var(--ok)]'
                                          : 'text-[var(--ink-muted)]'
                                    }`}
                                  >
                                    {st.detail}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Persistent Inline Stage Failure Error Banner */}
                    {gradingError && (
                      <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--danger-soft)] p-2.5 flex flex-col gap-1.5">
                        <div className="flex items-start gap-1.5 text-[11.5px] font-medium text-[var(--danger)]">
                          <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                          <span className="break-words">{gradingError}</span>
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Button
                            size="xs"
                            variant="primary"
                            disabled={busy || overlayBlocked}
                            onClick={() => void gradeCurrentPaper()}
                          >
                            重试本份
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => void window.workbenchApi.ai.openDiagnosticLog()}
                          >
                            查看诊断日志
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Persistent OCR Error Banner when Stage 2 VLM succeeded but Stage 3 OCR failed/timed out */}
                    {ocrErrorNote && !gradingError && (
                      <div className="rounded-xl border border-[var(--warn)]/40 bg-[var(--warn-soft)] p-2.5 flex flex-col gap-1.5 text-[11.5px] text-[var(--warn)]">
                        <div className="flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span className="break-words">
                            辅助 OCR 交叉检验失败：{ocrErrorNote}（已保留主视觉识别文本继续判分，建议核对数字公式或检查 OCR 模型配置）
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => void window.workbenchApi.ai.openDiagnosticLog()}
                          >
                            查看诊断日志
                          </Button>
                          <Button size="xs" variant="ghost" onClick={onOpenAiSettings}>
                            统一 AI 模型设置
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Crawled Webpage Score Options Panel */}
                    <div className="p-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-semibold shrink-0">网页得分选项</span>
                          <button
                            type="button"
                            disabled={crawling || overlayBlocked}
                            title="重新探测当前页面得分控件"
                            onClick={() => void handleCrawlControls()}
                            className="p-0.5 rounded text-[var(--ink-muted)] hover:text-[var(--accent)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40"
                          >
                            <RefreshCw className={`w-3 h-3 ${crawling ? 'animate-spin' : ''}`} />
                          </button>
                        </div>
                        <span className="text-[11px] text-[var(--ink-muted)] truncate">
                          {controls?.submitButton
                            ? `提交键：「${controls.submitButton.label}」`
                            : '未定位提交键'}
                        </span>
                      </div>

                      {controls && controls.scoreOptions.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {controls.scoreOptions.map((opt) => {
                            const isAiPick =
                              aiSuggestedNum !== null &&
                              opt.value !== null &&
                              Math.round(opt.value * 100) === Math.round(aiSuggestedNum * 100);
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                disabled={overlayBlocked}
                                onClick={() => {
                                  if (opt.value !== null) setManualScore(String(opt.value));
                                  void applyScoreToPage({
                                    scoreText: opt.value !== null ? String(opt.value) : opt.label,
                                    optionId: opt.id,
                                    frameUrl: opt.frameUrl,
                                    autoSubmit: false,
                                  });
                                }}
                                className={`min-w-[34px] h-7 px-2 rounded-lg text-xs font-semibold tabular-nums border cursor-pointer transition-all ${
                                  isAiPick
                                    ? 'bg-[var(--accent)] text-[var(--accent-ink)] border-[var(--accent)] ring-2 ring-[var(--accent)]/30'
                                    : 'bg-[var(--bg-surface)] text-[var(--ink-primary)] border-[var(--border-strong)] hover:border-[var(--accent)] hover:text-[var(--accent)]'
                                }`}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      ) : controls && controls.scoreInputs.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          <div className="text-[11px] text-[var(--ok)] font-medium">
                            已定位打分输入框（{controls.scoreInputs[0].label}），点下方分值即可快速填入左侧：
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {(() => {
                              const totalU =
                                activeRubric.rubric?.criteria.reduce((s, c) => s + c.maxUnits, 0) || 600;
                              const rawSteps =
                                activeRubric.rubric?.criteria.map((c) => c.stepUnits).filter((u) => u > 0) || [];
                              const baseStep = rawSteps.length ? Math.min(...rawSteps) : 100;
                              const stepU =
                                totalU / baseStep <= 16
                                  ? baseStep
                                  : totalU / 100 <= 16
                                    ? 100
                                    : Math.max(100, Math.ceil(totalU / 12 / 100) * 100);
                              const vals: string[] = [];
                              for (let u = 0; u <= totalU; u += stepU) vals.push(formatScore(u));
                              if (vals[vals.length - 1] !== formatScore(totalU)) vals.push(formatScore(totalU));
                              return vals.map((s) => {
                                const isAiPick =
                                  aiSuggestedNum !== null && s === formatScore(Math.round(aiSuggestedNum * 100));
                                return (
                                  <button
                                    key={s}
                                    type="button"
                                    disabled={overlayBlocked}
                                    onClick={() => {
                                      setManualScore(s);
                                      void applyScoreToPage({
                                        scoreText: s,
                                        frameUrl: controls.scoreInputs[0]?.frameUrl,
                                        autoSubmit: false,
                                      });
                                    }}
                                    className={`min-w-[34px] h-7 px-2 rounded-lg text-xs font-semibold tabular-nums border cursor-pointer transition-all ${
                                      isAiPick
                                        ? 'bg-[var(--accent)] text-[var(--accent-ink)] border-[var(--accent)] ring-2 ring-[var(--accent)]/30'
                                        : 'bg-[var(--bg-surface)] text-[var(--ink-primary)] border-[var(--border-strong)] hover:border-[var(--accent)] hover:text-[var(--accent)]'
                                    }`}
                                  >
                                    {s}
                                  </button>
                                );
                              });
                            })()}
                          </div>
                        </div>
                      ) : (
                        <div className="text-[11.5px] text-[var(--ink-muted)] leading-relaxed flex items-center justify-between gap-2">
                          <span>尚未绑定网页得分按钮/输入框</span>
                          <Button
                            size="xs"
                            variant="soft"
                            onClick={() => {
                              setConsolePhase('setup');
                              setSetupStep(2);
                            }}
                          >
                            去第 2 步配置
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* Recognition Content & Snapshot Verification Box */}
                    <div className="p-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">识别内容与核对框</span>
                        <div className="flex items-center gap-1">
                          {aiResult && aiResult.scan.ocr.conflicts.length > 0 && (
                            <Button
                              size="xs"
                              onClick={() => setEditableScan(aiResult.scan.ocr.ocrText)}
                            >
                              采用 OCR 原文
                            </Button>
                          )}
                          {aiResult && (
                            <Button
                              size="xs"
                              variant="soft"
                              disabled={busy}
                              onClick={() => void reScoreWithEditedText()}
                            >
                              按修正重算
                            </Button>
                          )}
                        </div>
                      </div>

                      {/* Captured ROI Preview */}
                      {capturedUrl ? (
                        <div className="rounded-lg overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-muted)] p-1 relative">
                          <img
                            src={capturedUrl}
                            alt="截取答卷区"
                            onClick={() => setExpandShot((v) => !v)}
                            title="点击展开/收起原图预览"
                            className={`w-full object-contain rounded cursor-pointer transition-all ${
                              expandShot ? 'max-h-72' : 'max-h-28'
                            }`}
                          />
                        </div>
                      ) : (
                        <div className="px-2.5 py-3 rounded-lg border border-dashed border-[var(--border-strong)] text-[11.5px] text-[var(--ink-muted)] text-center">
                          完成第 1–4 步配置后，点击下方「单次抓图 → AI 识图判分」开始批阅
                        </div>
                      )}

                      {/* Objective Confidence Banner */}
                      {aiResult && (
                        <div
                          className={`p-2 rounded-lg text-xs border ${
                            aiResult.confidence.redlines.length
                              ? 'bg-[var(--danger-soft)] border-[var(--danger)]/40 text-[var(--danger)]'
                              : aiResult.confidence.decision === 'auto'
                                ? 'bg-[var(--ok-soft)] border-[var(--ok)]/40 text-[var(--ok)]'
                                : 'bg-[var(--warn-soft)] border-[var(--warn)]/40 text-[var(--warn)]'
                          }`}
                        >
                          <div className="font-semibold flex items-center justify-between gap-1">
                            <span className="inline-flex items-center gap-1">
                              {aiResult.confidence.redlines.length ? (
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                              ) : (
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              )}
                              客观置信度 {aiResult.confidence.total}%
                            </span>
                            <span className="text-[11px]">
                              {LEGIBILITY_LABELS[aiResult.scan.legibility]} · OCR {aiResult.confidence.ocrScore}/40
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px]">{aiResult.confidence.summary}</div>
                        </div>
                      )}

                      {/* OCR Conflict Highlight Strip */}
                      {aiResult && aiResult.scan.ocr.conflicts.length > 0 && (
                        <div className="p-2 rounded-lg bg-[var(--bg-muted)] text-xs leading-relaxed whitespace-pre-wrap max-h-24 overflow-y-auto">
                          {highlightScanSegments(editableScan, aiResult.scan.ocr.conflicts).map((s, i) =>
                            s.conflict ? (
                              <mark key={i} className="ocr-diff" title={s.conflict.reason}>
                                {s.text}
                              </mark>
                            ) : (
                              <span key={i}>{s.text}</span>
                            ),
                          )}
                        </div>
                      )}

                      {/* Editable Recognition Text Box */}
                      <Textarea
                        value={editableScan}
                        onChange={(e) => setEditableScan(e.target.value)}
                        placeholder="AI 识图后将在此实时显示学生手写文字与公式；如有识别误差可直接修改后点「按修正重算」…"
                        className="min-h-[84px] text-xs leading-relaxed"
                      />

                      {/* Per-Criterion Reasons */}
                      {aiResult && aiResult.adoptions.length > 0 && (
                        <div className="flex flex-col gap-1">
                          {aiResult.adoptions.map((a, idx) => (
                            <div
                              key={a.criterionId}
                              className="text-[11.5px] px-2 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex justify-between gap-2"
                            >
                              <span className="min-w-0 leading-snug">
                                <strong>点 {idx + 1}：</strong>
                                {a.reason || a.quote || '—'}
                              </span>
                              <strong className="tabular-nums text-[var(--accent)] shrink-0">
                                +{a.suggestedValue}
                              </strong>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>

              {/* Fixed Bottom Action Bar (only in Grade View) */}
              {consolePhase === 'grade' && (
                <div className="p-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 flex flex-col gap-2 shrink-0">
                  <Button
                    size="sm"
                    variant="soft"
                    disabled={busy || overlayBlocked}
                    onClick={() => void gradeCurrentPaper()}
                    className="w-full"
                  >
                    {busy ? (
                      <>
                        <ScanEye className="w-4 h-4 animate-pulse" /> 正在执行双模型识别与判分…
                      </>
                    ) : (
                      <>
                        <Camera className="w-4 h-4" /> 单次抓图 → AI 识图判分
                      </>
                    )}
                  </Button>

                  <div className="flex items-center flex-wrap gap-1.5">
                    <Input
                      value={manualScore}
                      onChange={(e) => setManualScore(e.target.value)}
                      placeholder="分值"
                      className="h-8 tabular-nums font-bold text-center w-16 shrink-0"
                    />
                    <Button
                      size="sm"
                      className="flex-1 min-w-[84px]"
                      disabled={!manualScore.trim() || overlayBlocked}
                      onClick={() =>
                        void applyScoreToPage({ scoreText: manualScore, autoSubmit: false })
                      }
                    >
                      <CornerDownLeft className="w-3.5 h-3.5" /> 选分/填分
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      className="flex-1 min-w-[92px]"
                      disabled={!manualScore.trim() || overlayBlocked}
                      onClick={() =>
                        void applyScoreToPage({ scoreText: manualScore, autoSubmit: true })
                      }
                    >
                      <Send className="w-3.5 h-3.5" /> 打分并提交
                    </Button>
                  </div>
                </div>
              )}
            </Card>
          </>
        )}
      </div>
    </div>
  );
}
