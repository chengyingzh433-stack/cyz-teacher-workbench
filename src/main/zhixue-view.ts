import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, WebContentsView, type NativeImage, type WebFrameMain } from 'electron';
import type {
  ZhixueApplyScoreResult,
  ZhixueCrawledControls,
  ZhixuePaperChangeResult,
  ZhixueRoiRect,
  ZhixueScoreInputInfo,
  ZhixueScoreOption,
  ZhixueSiteProfile,
  ZhixueState,
  ZhixueSubmitControl,
} from '../shared/types';
import { buildCrawlFrameScript } from './zhixue-crawl-utils';

export const ZHIXUE_DEFAULT_URL = 'https://www.zhixue.com/login.html';

function originKeyOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.origin;
  } catch {
    return 'default';
  }
}

function clampZoom(factor: number): number {
  const n = Number(factor);
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.max(0.35, Math.min(1.5, n)) * 100) / 100;
}

function imageToGrayscale32(img: NativeImage): Uint8Array {
  const resized = img.resize({ width: 32, height: 32, quality: 'good' });
  const buf = resized.toBitmap();
  const totalPixels = Math.floor(buf.length / 4);
  if (totalPixels <= 0) return new Uint8Array(0);
  // Sample down to at most 1024 pixels evenly so 1x and 2x Retina bitmaps produce consistent lengths
  const sampleCount = Math.min(1024, totalPixels);
  const out = new Uint8Array(sampleCount);
  const step = totalPixels / sampleCount;
  for (let i = 0; i < sampleCount; i++) {
    const px = Math.min(totalPixels - 1, Math.floor(i * step));
    const o = px * 4;
    // Electron toBitmap() is BGRA on macOS/Windows
    const b = buf[o] ?? 0;
    const g = buf[o + 1] ?? 0;
    const r = buf[o + 2] ?? 0;
    out[i] = Math.round(r * 0.299 + g * 0.587 + b * 0.114);
  }
  return out;
}

function normalizedMad(a: Uint8Array | null, b: Uint8Array | null): number {
  if (!a || !b || a.length === 0 || b.length === 0) return 0;
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / (len * 255);
}

/**
 * Clean-room Electron WebContentsView companion for 智学网 and any online marking platform.
 * Uses an isolated persistent session partition ("persist:zhixue") so teacher login stays alive,
 * supports interactive ROI region picking, automatic score-option & submit-button crawling,
 * manual element calibration, perceptual paper-change detection, and safe interceptable scoring.
 */
export class ZhixueCompanionManager {
  private view: WebContentsView | null = null;
  private attached = false;
  private currentUrl = ZHIXUE_DEFAULT_URL;
  private profilesPath: string;
  private profiles: Record<string, ZhixueSiteProfile> = {};
  private baselineGray: Uint8Array | null = null;
  private prevPollGray: Uint8Array | null = null;
  private autoFitWidth = true;
  private detectedDesignWidth: number | null = null;
  private lastAppliedOrigin = '';
  private lastBounds: { x: number; y: number; width: number; height: number } | null = null;
  private fitTimer: ReturnType<typeof setTimeout> | null = null;
  private settleFitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRoiHighlight: {
    rect: ZhixueRoiRect | null;
    visible: boolean;
    scoreRect?: ZhixueRoiRect | null;
  } = {
    rect: null,
    visible: false,
    scoreRect: null,
  };

  constructor(
    private getMainWindow: () => BrowserWindow | null,
    private emitState: (state: ZhixueState) => void,
    userDataDir: string,
    private emitEscape?: () => void,
  ) {
    fs.mkdirSync(userDataDir, { recursive: true });
    this.profilesPath = path.join(userDataDir, 'zhixue-profiles.json');
    this.profiles = this.loadProfiles();
  }

  private loadProfiles(): Record<string, ZhixueSiteProfile> {
    try {
      if (!fs.existsSync(this.profilesPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.profilesPath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed as Record<string, ZhixueSiteProfile>;
      return {};
    } catch {
      return {};
    }
  }

  private persistProfiles() {
    try {
      fs.writeFileSync(this.profilesPath, JSON.stringify(this.profiles, null, 2), 'utf8');
    } catch {
      // ignore write errors in restricted environments
    }
  }

  private getLiveWebContents() {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed()) return null;
    return wc;
  }

  private getLiveFrames(): WebFrameMain[] {
    const wc = this.getLiveWebContents();
    if (!wc) return [];
    try {
      const list = wc.mainFrame?.framesInSubtree || (wc.mainFrame ? [wc.mainFrame] : []);
      return list.filter((f) => f && !f.isDestroyed() && !f.detached);
    } catch {
      return wc.mainFrame && !wc.mainFrame.isDestroyed() ? [wc.mainFrame] : [];
    }
  }

  private frameMatchesUrl(frameUrl: string, targetUrl?: string): boolean {
    if (!targetUrl) return false;
    if (frameUrl === targetUrl) return true;
    try {
      const a = new URL(frameUrl);
      const b = new URL(targetUrl);
      return a.origin === b.origin && a.pathname === b.pathname;
    } catch {
      return false;
    }
  }

  private ensureView(): WebContentsView {
    if (this.view && this.getLiveWebContents()) return this.view;
    const view = new WebContentsView({
      webPreferences: {
        partition: 'persist:zhixue',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const wc = view.webContents;
    const push = () => {
      if (this.getLiveWebContents()) this.emitState(this.getState());
    };
    wc.on('did-start-loading', push);
    wc.on('did-stop-loading', () => {
      const live = this.getLiveWebContents();
      if (!live) return;
      this.syncZoomProfileForUrl(live.getURL() || this.currentUrl, false);
      push();
      if (this.autoFitWidth) {
        this.scheduleAutoFit(80, true);
      }
    });
    const onNav = () => {
      const live = this.getLiveWebContents();
      if (!live) return;
      this.detectedDesignWidth = null;
      this.syncZoomProfileForUrl(live.getURL() || this.currentUrl, true);
      push();
    };
    wc.on('did-navigate', onNav);
    wc.on('did-navigate-in-page', onNav);
    wc.on('page-title-updated', push);
    // Forward Escape keypresses from inside the embedded webpage to emergency-stop auto-grading!
    wc.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        this.emitEscape?.();
      }
    });
    // Keep popups (e.g., exam paper windows opened by Zhixuewang) inside the same view!
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        void wc.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    });
    this.view = view;
    return view;
  }

  getState(): ZhixueState {
    const wc = this.getLiveWebContents();
    if (!wc) {
      return {
        attached: false,
        url: this.currentUrl,
        title: '智学网 / 网阅伴侣',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        autoFitWidth: this.autoFitWidth,
      };
    }
    return {
      attached: this.attached,
      url: wc.getURL() || this.currentUrl,
      title: wc.getTitle() || '智学网 / 网阅伴侣',
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      zoomFactor: clampZoom(wc.getZoomFactor()),
      autoFitWidth: this.autoFitWidth,
    };
  }

  getSiteProfile(url?: string): ZhixueSiteProfile {
    const key = originKeyOf(url || this.getState().url);
    const existing = this.profiles[key];
    if (existing) return { ...existing };
    return { origin: key, roi: null, scoreRoi: null, autoDelaySec: 1.5, zoomMode: 'fit' };
  }

  saveSiteProfile(patch: Partial<ZhixueSiteProfile> & { url?: string }): ZhixueSiteProfile {
    const key = patch.origin || originKeyOf(patch.url || this.getState().url);
    const prev = this.profiles[key] || { origin: key, roi: null, scoreRoi: null, autoDelaySec: 1.5, zoomMode: 'fit' };
    const next: ZhixueSiteProfile = {
      origin: key,
      roi: patch.roi !== undefined ? patch.roi : prev.roi,
      scoreRoi: patch.scoreRoi !== undefined ? patch.scoreRoi : prev.scoreRoi ?? null,
      scoreGroupSelector:
        patch.scoreGroupSelector !== undefined ? patch.scoreGroupSelector : prev.scoreGroupSelector,
      scoreGroupFrameUrl:
        patch.scoreGroupFrameUrl !== undefined ? patch.scoreGroupFrameUrl : prev.scoreGroupFrameUrl,
      submitSelector: patch.submitSelector !== undefined ? patch.submitSelector : prev.submitSelector,
      submitFrameUrl:
        patch.submitFrameUrl !== undefined ? patch.submitFrameUrl : prev.submitFrameUrl,
      autoDelaySec:
        patch.autoDelaySec !== undefined
          ? Math.max(0.5, Math.min(15, Number(patch.autoDelaySec) || 1.5))
          : prev.autoDelaySec ?? 1.5,
      zoomMode: patch.zoomMode !== undefined ? patch.zoomMode : prev.zoomMode ?? 'fit',
      zoomFactor:
        patch.zoomFactor !== undefined ? clampZoom(patch.zoomFactor) : prev.zoomFactor,
    };
    this.profiles[key] = next;
    this.persistProfiles();
    return { ...next };
  }

  private clearFitTimers() {
    if (this.fitTimer) {
      clearTimeout(this.fitTimer);
      this.fitTimer = null;
    }
    if (this.settleFitTimer) {
      clearTimeout(this.settleFitTimer);
      this.settleFitTimer = null;
    }
  }

  private syncZoomProfileForUrl(url: string, resetIfFit: boolean) {
    const wc = this.getLiveWebContents();
    if (!wc) return;
    const origin = originKeyOf(url);
    const profile = this.getSiteProfile(url);
    this.autoFitWidth = profile.zoomMode !== 'manual';
    if (!this.autoFitWidth) {
      const target = clampZoom(profile.zoomFactor ?? 1);
      if (Math.abs(wc.getZoomFactor() - target) >= 0.01) {
        wc.setZoomFactor(target);
      }
    } else if (resetIfFit || origin !== this.lastAppliedOrigin) {
      if (Math.abs(wc.getZoomFactor() - 1) >= 0.01) {
        wc.setZoomFactor(1);
      }
    }
    this.lastAppliedOrigin = origin;
  }

  private scheduleAutoFit(delayMs = 100, withFollowUp = false) {
    this.clearFitTimers();
    this.fitTimer = setTimeout(() => {
      this.fitTimer = null;
      void this.fitWidthNow();
    }, delayMs);
    if (withFollowUp) {
      // Follow-up pass after SPA frameworks (Vue/React on Zhixuewang) finish mounting login/marking forms
      this.settleFitTimer = setTimeout(() => {
        this.settleFitTimer = null;
        if (this.autoFitWidth) void this.fitWidthNow();
      }, delayMs + 420);
    }
  }

  async setZoom(factor: number): Promise<ZhixueState> {
    const wc = this.getLiveWebContents();
    const clamped = clampZoom(factor);
    this.autoFitWidth = false;
    this.clearFitTimers();
    if (wc) {
      wc.setZoomFactor(clamped);
      this.saveSiteProfile({ url: wc.getURL() || this.currentUrl, zoomMode: 'manual', zoomFactor: clamped });
      if (this.lastRoiHighlight.visible && (this.lastRoiHighlight.rect || this.lastRoiHighlight.scoreRect)) {
        void this.setRoiHighlight(this.lastRoiHighlight.rect, true, this.lastRoiHighlight.scoreRect ?? null);
      }
    }
    const st = this.getState();
    this.emitState(st);
    return st;
  }

  async setAutoFitWidth(enabled: boolean): Promise<ZhixueState> {
    const wc = this.getLiveWebContents();
    this.autoFitWidth = Boolean(enabled);
    this.clearFitTimers();
    if (wc) {
      this.saveSiteProfile({
        url: wc.getURL() || this.currentUrl,
        zoomMode: this.autoFitWidth ? 'fit' : 'manual',
        zoomFactor: this.autoFitWidth ? undefined : 1,
      });
      if (this.autoFitWidth) {
        this.detectedDesignWidth = null;
        wc.setZoomFactor(1);
        return this.fitWidthNow();
      }
      wc.setZoomFactor(1);
      if (this.lastRoiHighlight.visible && (this.lastRoiHighlight.rect || this.lastRoiHighlight.scoreRect)) {
        void this.setRoiHighlight(this.lastRoiHighlight.rect, true, this.lastRoiHighlight.scoreRect ?? null);
      }
    }
    const st = this.getState();
    this.emitState(st);
    return st;
  }

  /**
   * Measures horizontal layout width of the loaded webpage (including min-width & overflow:hidden clipped containers)
   * and scales WebContentsView zoomFactor cleanly to fit inside the left slot without horizontal cut-off.
   */
  async fitWidthNow(): Promise<ZhixueState> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached || !this.autoFitWidth) {
      return this.getState();
    }
    const bounds = this.view?.getBounds() || this.lastBounds;
    const viewportW = bounds?.width || 0;
    if (viewportW < 120) return this.getState();

    try {
      const metrics = (await wc.executeJavaScript(`(() => {
        const vw = window.innerWidth || 1;
        const docEl = document.documentElement;
        const body = document.body;
        const scrollWidth = Math.max(docEl ? docEl.scrollWidth : 0, body ? body.scrollWidth : 0);
        let maxMinW = 0;
        let maxOverflowRight = 0;
        const els = document.querySelectorAll(
          'body, body > div, body > section, main, header, form, table, [class*="login" i], [class*="container" i], [class*="wrapper" i], [class*="content" i], [class*="main" i], [class*="box" i]'
        );
        const limit = Math.min(els.length, 90);
        for (let i = 0; i < limit; i++) {
          const el = els[i];
          if (!el || el.id === '__cyz_roi_picker__' || el.id === '__cyz_roi_frame__' || el.id === '__cyz_score_roi_frame__' || el.id === '__cyz_el_picker__') continue;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          const mw = parseFloat(st.minWidth || '0');
          if (Number.isFinite(mw) && mw > maxMinW && mw <= 2200) maxMinW = mw;
          const r = el.getBoundingClientRect();
          if (r.width > 120 && r.height > 40 && r.width <= 2400) {
            const rightEdge = r.right + window.scrollX;
            if (rightEdge > vw + 6 && rightEdge > maxOverflowRight && rightEdge <= 2400) {
              maxOverflowRight = rightEdge;
            }
          }
        }
        return {
          innerWidth: vw,
          scrollWidth: Math.round(scrollWidth),
          maxMinW: Math.round(maxMinW),
          maxOverflowRight: Math.round(maxOverflowRight),
        };
      })()`)) as {
        innerWidth: number;
        scrollWidth: number;
        maxMinW: number;
        maxOverflowRight: number;
      };

      const overflowW =
        metrics.scrollWidth > metrics.innerWidth + 6 ? metrics.scrollWidth : 0;
      const measuredRequired = Math.max(overflowW, metrics.maxMinW, metrics.maxOverflowRight);
      const curZoom = wc.getZoomFactor() || 1;

      if (measuredRequired > 0) {
        this.detectedDesignWidth =
          curZoom >= 0.99
            ? measuredRequired
            : Math.max(this.detectedDesignWidth || 0, measuredRequired);
      } else if (curZoom >= 0.99) {
        this.detectedDesignWidth = null;
      }

      const requiredW = this.detectedDesignWidth;
      const targetZoom =
        requiredW && requiredW > viewportW + 6
          ? clampZoom(Math.min(1, viewportW / (requiredW + 12)))
          : 1;

      if (Math.abs(curZoom - targetZoom) >= 0.01) {
        wc.setZoomFactor(targetZoom);
        if (this.lastRoiHighlight.visible && this.lastRoiHighlight.rect) {
          void this.setRoiHighlight(this.lastRoiHighlight.rect, true);
        }
      }
    } catch {
      // ignore if page is mid-navigation or crashed
    }
    const st = this.getState();
    this.emitState(st);
    return st;
  }

  async attach(
    bounds: { x: number; y: number; width: number; height: number },
    url?: string,
  ): Promise<ZhixueState> {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) return this.getState();
    const view = this.ensureView();
    const wc = this.getLiveWebContents();
    if (!wc) return this.getState();
    if (!this.attached) {
      win.contentView.addChildView(view);
      this.attached = true;
    }
    const safeBounds = {
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(100, Math.round(bounds.width)),
      height: Math.max(100, Math.round(bounds.height)),
    };
    this.lastBounds = safeBounds;
    view.setBounds(safeBounds);
    const targetUrl = url?.trim();
    if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
      this.currentUrl = targetUrl;
      this.detectedDesignWidth = null;
      this.syncZoomProfileForUrl(targetUrl, true);
      void wc.loadURL(targetUrl).catch(() => {});
    } else if (!wc.getURL()) {
      this.detectedDesignWidth = null;
      this.syncZoomProfileForUrl(this.currentUrl, true);
      void wc.loadURL(this.currentUrl).catch(() => {});
    } else {
      this.syncZoomProfileForUrl(wc.getURL(), false);
      if (this.autoFitWidth) {
        this.scheduleAutoFit(80, false);
      }
    }
    const state = this.getState();
    this.emitState(state);
    return state;
  }

  resize(bounds: { x: number; y: number; width: number; height: number }) {
    const wc = this.getLiveWebContents();
    if (!this.view || !this.attached || !wc) return;
    const safeBounds = {
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(100, Math.round(bounds.width)),
      height: Math.max(100, Math.round(bounds.height)),
    };
    const widthChanged = !this.lastBounds || Math.abs(this.lastBounds.width - safeBounds.width) >= 2;
    this.lastBounds = safeBounds;
    this.view.setBounds(safeBounds);
    if (widthChanged && this.autoFitWidth) {
      if (this.detectedDesignWidth) {
        const fastZoom =
          this.detectedDesignWidth > safeBounds.width + 6
            ? clampZoom(Math.min(1, safeBounds.width / (this.detectedDesignWidth + 12)))
            : 1;
        if (Math.abs(wc.getZoomFactor() - fastZoom) >= 0.01) {
          wc.setZoomFactor(fastZoom);
          this.emitState(this.getState());
        }
      }
      this.scheduleAutoFit(140, false);
    }
  }

  detach() {
    this.clearFitTimers();
    const win = this.getMainWindow();
    if (win && !win.isDestroyed() && this.view && this.attached) {
      try {
        win.contentView.removeChildView(this.view);
      } catch {
        // ignore
      }
      this.attached = false;
      this.emitState(this.getState());
    }
  }

  async navigate(url: string): Promise<ZhixueState> {
    this.ensureView();
    const wc = this.getLiveWebContents();
    if (!wc) return this.getState();
    const normalized = /^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
    this.currentUrl = normalized;
    this.baselineGray = null;
    this.prevPollGray = null;
    void wc.loadURL(normalized).catch(() => {});
    const st = this.getState();
    this.emitState(st);
    return st;
  }

  goBack(): ZhixueState {
    const wc = this.getLiveWebContents();
    if (wc?.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    }
    return this.getState();
  }

  goForward(): ZhixueState {
    const wc = this.getLiveWebContents();
    if (wc?.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
    }
    return this.getState();
  }

  reload(): ZhixueState {
    this.getLiveWebContents()?.reload();
    return this.getState();
  }

  private clampRect(rect?: ZhixueRoiRect): ZhixueRoiRect | undefined {
    if (!rect) return undefined;
    const viewBounds = this.view?.getBounds();
    const maxW = Math.max(20, viewBounds?.width || 4000);
    const maxH = Math.max(20, viewBounds?.height || 4000);
    const x = Math.max(0, Math.min(maxW - 20, Math.round(rect.x)));
    const y = Math.max(0, Math.min(maxH - 20, Math.round(rect.y)));
    const width = Math.max(20, Math.min(maxW - x, Math.round(rect.width)));
    const height = Math.max(20, Math.min(maxH - y, Math.round(rect.height)));
    return { x, y, width, height };
  }

  async captureRegion(rect?: ZhixueRoiRect): Promise<{ dataUrl: string; width: number; height: number }> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) {
      throw new Error('请先打开网阅页面再抓取答卷画面');
    }
    const safeRect = this.clampRect(rect);
    const img = await wc.capturePage(safeRect);
    const size = img.getSize();
    return {
      dataUrl: img.toDataURL(),
      width: size.width,
      height: size.height,
    };
  }

  /**
   * Injects a Shadow-DOM isolated drag-selection overlay inside WebContentsView
   * so the teacher can draw the answer-sheet reading region or score control box directly on Zhixuewang.
   */
  async pickRegion(kind: 'answer' | 'score' = 'answer'): Promise<ZhixueRoiRect | null> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) {
      throw new Error('请先打开网阅页面再框选区域');
    }
    await this.cancelPickElement();
    const zoom = wc.getZoomFactor() || 1;
    const isScore = kind === 'score';
    const pickerMeta = JSON.stringify({
      color: isScore ? '#f59e0b' : '#10b981',
      fill: isScore ? 'rgba(245,158,11,0.12)' : 'rgba(16,185,129,0.12)',
      tagInk: isScore ? '#451a03' : '#052e16',
      bannerText: isScore
        ? '第二步：拖拽框选【网页得分区（分值按钮/输入框/提交键）】（回车确认 · Esc 取消）'
        : '第一步：拖拽框选【学生手写答题区】（回车确认 · Esc 取消）',
      okText: isScore ? '✓ 确认得分区' : '✓ 确认答题区',
    });
    const result = (await wc.executeJavaScript(`new Promise((resolve) => {
      const ZOOM = ${Number(zoom.toFixed(4))};
      const META = ${pickerMeta};
      const OLD = document.getElementById('__cyz_roi_picker__');
      if (OLD) {
        if (typeof OLD.__cyzCancel === 'function') OLD.__cyzCancel();
        OLD.remove();
      }
      const host = document.createElement('div');
      host.id = '__cyz_roi_picker__';
      host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:auto;';
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = \`
        <style>
          .mask { position:fixed; inset:0; background:rgba(15,23,42,0.34); cursor:crosshair; user-select:none; font-family:system-ui,-apple-system,sans-serif; }
          .banner { position:fixed; top:14px; left:50%; transform:translateX(-50%); background:#0f172a; color:#f8fafc; padding:8px 14px; border-radius:999px; font-size:12.5px; display:flex; align-items:center; gap:10px; box-shadow:0 8px 24px rgba(0,0,0,0.3); pointer-events:auto; max-width:92vw; }
          .banner button { border:none; border-radius:6px; padding:3px 9px; font-size:12px; cursor:pointer; background:rgba(255,255,255,0.16); color:#fff; flex-shrink:0; }
          .banner button:hover { background:rgba(255,255,255,0.28); }
          .box { position:fixed; border:2px solid \${META.color}; background:\${META.fill}; box-shadow:0 0 0 9999px rgba(15,23,42,0.22); pointer-events:none; display:none; }
          .size { position:absolute; top:-24px; left:0; background:\${META.color}; color:\${META.tagInk}; font-weight:700; font-size:11px; padding:2px 6px; border-radius:4px; white-space:nowrap; }
          .actions { position:fixed; display:none; gap:6px; background:#0f172a; padding:6px 8px; border-radius:10px; box-shadow:0 8px 24px rgba(0,0,0,0.35); pointer-events:auto; }
          .actions button { border:none; border-radius:6px; padding:5px 11px; font-size:12px; font-weight:600; cursor:pointer; }
          .ok { background:\${META.color}; color:\${META.tagInk}; }
          .ok:hover { filter:brightness(1.08); }
          .retry { background:rgba(255,255,255,0.15); color:#fff; }
          .cancel { background:rgba(239,68,68,0.25); color:#fecaca; }
        </style>
        <div class="mask" id="mask">
          <div class="banner" id="banner">
            <span id="bannerTxt"></span>
            <button type="button" id="topCancel">取消</button>
          </div>
          <div class="box" id="box"><span class="size" id="sizeTag"></span></div>
          <div class="actions" id="actions">
            <button type="button" class="ok" id="btnOk"></button>
            <button type="button" class="retry" id="btnRetry">重新框选</button>
            <button type="button" class="cancel" id="btnCancel">取消</button>
          </div>
        </div>
      \`;
      document.documentElement.appendChild(host);
      shadow.getElementById('bannerTxt').textContent = META.bannerText;
      shadow.getElementById('btnOk').textContent = META.okText;

      const mask = shadow.getElementById('mask');
      const box = shadow.getElementById('box');
      const sizeTag = shadow.getElementById('sizeTag');
      const actions = shadow.getElementById('actions');
      let start = null;
      let rect = null;
      let done = false;

      const finish = (val) => {
        if (done) return;
        done = true;
        window.removeEventListener('keydown', onKey, true);
        host.remove();
        resolve(val);
      };
      host.__cyzCancel = () => finish(null);

      const renderBox = (r) => {
        box.style.display = 'block';
        box.style.left = r.x + 'px';
        box.style.top = r.y + 'px';
        box.style.width = r.width + 'px';
        box.style.height = r.height + 'px';
        sizeTag.textContent = Math.round(r.width * ZOOM) + ' × ' + Math.round(r.height * ZOOM) + ' px';
      };

      const placeActions = (r) => {
        actions.style.display = 'flex';
        const top = Math.min(window.innerHeight - 48, r.y + r.height + 10);
        const left = Math.max(12, Math.min(window.innerWidth - 260, r.x));
        actions.style.top = top + 'px';
        actions.style.left = left + 'px';
      };

      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(null);
        } else if (e.key === 'Enter' && rect && rect.width >= 24 && rect.height >= 24) {
          e.preventDefault();
          e.stopPropagation();
          finish(rect);
        }
      };
      window.addEventListener('keydown', onKey, true);

      mask.addEventListener('pointerdown', (e) => {
        if (e.target.closest('#actions') || e.target.closest('#banner')) return;
        actions.style.display = 'none';
        start = { x: e.clientX, y: e.clientY };
        rect = { x: start.x, y: start.y, width: 0, height: 0 };
        renderBox(rect);
      });
      mask.addEventListener('pointermove', (e) => {
        if (!start) return;
        const x = Math.min(start.x, e.clientX);
        const y = Math.min(start.y, e.clientY);
        const width = Math.abs(e.clientX - start.x);
        const height = Math.abs(e.clientY - start.y);
        rect = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
        renderBox(rect);
      });
      mask.addEventListener('pointerup', () => {
        if (!start) return;
        start = null;
        if (rect && rect.width >= 24 && rect.height >= 24) {
          placeActions(rect);
        } else {
          rect = null;
          box.style.display = 'none';
        }
      });

      shadow.getElementById('btnOk').addEventListener('click', () => finish(rect));
      shadow.getElementById('btnRetry').addEventListener('click', () => {
        rect = null;
        box.style.display = 'none';
        actions.style.display = 'none';
      });
      shadow.getElementById('btnCancel').addEventListener('click', () => finish(null));
      shadow.getElementById('topCancel').addEventListener('click', () => finish(null));
    })`)) as ZhixueRoiRect | null;
    if (!result) return null;
    const dipRect: ZhixueRoiRect = {
      x: Math.round(result.x * zoom),
      y: Math.round(result.y * zoom),
      width: Math.round(result.width * zoom),
      height: Math.round(result.height * zoom),
    };
    return this.clampRect(dipRect) || null;
  }

  async cancelPickRegion(): Promise<void> {
    const wc = this.getLiveWebContents();
    if (!wc) return;
    try {
      await wc.executeJavaScript(`(() => {
        const el = document.getElementById('__cyz_roi_picker__');
        if (el) {
          if (typeof el.__cyzCancel === 'function') el.__cyzCancel();
          el.remove();
        }
      })()`);
    } catch {
      // ignore if page is navigating
    }
  }

  /**
   * Renders non-interactive dashed guide borders OUTSIDE the ROI coordinates
   * so capturePage(roi) contains 0 border pixels while the teacher sees active zones clearly.
   */
  async setRoiHighlight(
    rect: ZhixueRoiRect | null,
    visible: boolean,
    scoreRect: ZhixueRoiRect | null = null,
  ): Promise<void> {
    this.lastRoiHighlight = { rect, visible, scoreRect };
    const wc = this.getLiveWebContents();
    if (!wc) return;
    const zoom = wc.getZoomFactor() || 1;
    const toCss = (raw: ZhixueRoiRect | null | undefined) => {
      const clamped = raw ? this.clampRect(raw) : null;
      if (!clamped) return null;
      return {
        x: Math.round(clamped.x / zoom),
        y: Math.round(clamped.y / zoom),
        width: Math.round(clamped.width / zoom),
        height: Math.round(clamped.height / zoom),
        dipW: clamped.width,
        dipH: clamped.height,
      };
    };
    const payload = JSON.stringify({
      answerRect: toCss(rect),
      scoreRect: toCss(scoreRect),
      visible,
    });
    try {
      await wc.executeJavaScript(`(() => {
        const { answerRect, scoreRect, visible } = ${payload};
        const renderBox = (id, r, color, bgText, titlePrefix) => {
          let el = document.getElementById(id);
          if (!r || !visible) {
            if (el) el.remove();
            return;
          }
          if (!el) {
            el = document.createElement('div');
            el.id = id;
            document.documentElement.appendChild(el);
          }
          el.style.cssText = [
            'position:fixed',
            'pointer-events:none',
            'z-index:2147483640',
            'box-sizing:content-box',
            'border:2px dashed ' + color,
            'border-radius:4px',
            'left:' + Math.max(0, r.x - 2) + 'px',
            'top:' + Math.max(0, r.y - 2) + 'px',
            'width:' + r.width + 'px',
            'height:' + r.height + 'px',
          ].join(';');
          el.innerHTML = '<span style="position:absolute;top:-22px;left:-2px;background:' + color + ';color:' + bgText + ';font:700 10.5px/1 system-ui,sans-serif;padding:3px 6px;border-radius:4px;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.2);">' + titlePrefix + ' ' + r.dipW + '×' + r.dipH + '</span>';
        };
        renderBox('__cyz_roi_frame__', answerRect, '#10b981', '#052e16', '① 答题区');
        renderBox('__cyz_score_roi_frame__', scoreRect, '#f59e0b', '#451a03', '② 得分区');
      })()`);
    } catch {
      // ignore during navigation
    }
  }

  private async resolveFrameClipMap(
    wc: NonNullable<ReturnType<ZhixueCompanionManager['getLiveWebContents']>>,
    scoreRoi: ZhixueRoiRect,
  ): Promise<Map<WebFrameMain, { x: number; y: number; width: number; height: number } | null>> {
    const map = new Map<WebFrameMain, { x: number; y: number; width: number; height: number } | null>();
    const zoom = clampZoom(wc.getZoomFactor() || 1);
    const clamped = this.clampRect(scoreRoi) || scoreRoi;
    const topClip = {
      x: clamped.x / zoom,
      y: clamped.y / zoom,
      width: clamped.width / zoom,
      height: clamped.height / zoom,
    };
    const rootFrame = wc.mainFrame;
    if (!rootFrame || rootFrame.isDestroyed()) return map;
    map.set(rootFrame, topClip);

    type IframeBox = { src: string; name: string; left: number; top: number; width: number; height: number };
    const walk = async (
      parentFrame: WebFrameMain,
      parentClip: { x: number; y: number; width: number; height: number },
    ) => {
      const children = (parentFrame.frames || []).filter((f) => f && !f.isDestroyed() && !f.detached);
      if (!children.length) return;
      let boxes: IframeBox[] = [];
      try {
        boxes = (await parentFrame.executeJavaScript(`(() => {
          const out = [];
          const visit = (scope) => {
            if (!scope || !scope.querySelectorAll) return;
            for (const f of scope.querySelectorAll('iframe, frame')) {
              const r = f.getBoundingClientRect();
              if (r.width >= 8 && r.height >= 8) {
                out.push({
                  src: String(f.src || f.getAttribute('src') || ''),
                  name: String(f.getAttribute('name') || ''),
                  left: r.left,
                  top: r.top,
                  width: r.width,
                  height: r.height,
                });
              }
            }
            for (const n of scope.querySelectorAll('*')) {
              if (n && n.shadowRoot) visit(n.shadowRoot);
            }
          };
          visit(document);
          return out;
        })()`)) as IframeBox[];
      } catch {
        boxes = [];
      }

      const largeBoxes = boxes.filter((b) => b.width >= 100 && b.height >= 60);
      for (const child of children) {
        const matched =
          boxes.find((b) => b.src && b.src === child.url) ||
          boxes.find((b) => b.src && this.frameMatchesUrl(child.url, b.src)) ||
          boxes.find((b) => b.name && b.name === child.name) ||
          (largeBoxes.length === 1 ? largeBoxes[0] : undefined);

        if (!matched) {
          map.set(child, parentClip);
          await walk(child, parentClip);
          continue;
        }

        const ix1 = Math.max(parentClip.x, matched.left);
        const iy1 = Math.max(parentClip.y, matched.top);
        const ix2 = Math.min(parentClip.x + parentClip.width, matched.left + matched.width);
        const iy2 = Math.min(parentClip.y + parentClip.height, matched.top + matched.height);
        if (ix2 <= ix1 || iy2 <= iy1) {
          map.set(child, null);
          continue;
        }
        const childClip = {
          x: parentClip.x - matched.left,
          y: parentClip.y - matched.top,
          width: parentClip.width,
          height: parentClip.height,
        };
        map.set(child, childClip);
        await walk(child, childClip);
      }
    };

    await walk(rootFrame, topClip);
    return map;
  }

  private async runCrawlAcrossFrames(
    hints?: {
      scoreRoi?: ZhixueRoiRect | null;
      scoreGroupSelector?: string;
      scoreGroupFrameUrl?: string;
      submitSelector?: string;
      submitFrameUrl?: string;
    },
    includeDiagnostics = false,
  ): Promise<{
    crawled: ZhixueCrawledControls;
    diagnostics: Array<{
      url: string;
      origin: string;
      btnSamples: Array<{ tag: string; label: string; cls: string }>;
      inSamples: Array<{ tag: string; type: string; placeholder: string; cls: string; size: string }>;
      optionsCount: number;
      inputsCount: number;
      submitLabel: string;
      clusterScore: number;
    }>;
  }> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) {
      throw new Error('请先打开网阅页面再探测得分选项');
    }
    const frames = this.getLiveFrames();
    const scoreRoi = hints?.scoreRoi || null;
    const clipMap = scoreRoi ? await this.resolveFrameClipMap(wc, scoreRoi) : null;
    const scoreHint = scoreRoi ? '' : hints?.scoreGroupSelector?.trim() || '';
    const scoreHintFrame = scoreRoi ? '' : hints?.scoreGroupFrameUrl?.trim() || '';
    const submitHint = hints?.submitSelector?.trim() || '';
    const submitHintFrame = hints?.submitFrameUrl?.trim() || '';

    const hasMatchedScoreFrame =
      Boolean(scoreHintFrame) && frames.some((f) => this.frameMatchesUrl(f.url, scoreHintFrame));
    const hasMatchedSubmitFrame =
      Boolean(submitHintFrame) && frames.some((f) => this.frameMatchesUrl(f.url, submitHintFrame));

    type FrameCrawlRaw = {
      frameKey: string;
      frameUrl: string;
      clusterScore: number;
      scoreOptions: ZhixueScoreOption[];
      scoreInputs: ZhixueScoreInputInfo[];
      submitButton: ZhixueSubmitControl | null;
      submitRank: number;
      diagnostics: {
        url: string;
        origin: string;
        btnSamples: Array<{ tag: string; label: string; cls: string }>;
        inSamples: Array<{ tag: string; type: string; placeholder: string; cls: string; size: string }>;
      } | null;
    };

    const settled = await Promise.all(
      frames.map(async (frame, idx) => {
        const clipForFrame = clipMap ? clipMap.get(frame) : undefined;
        if (clipMap && clipForFrame === null) return null;
        const fUrl = frame.url || '';
        const passScoreSel =
          scoreHint && (!hasMatchedScoreFrame || this.frameMatchesUrl(fUrl, scoreHintFrame))
            ? scoreHint
            : '';
        const passSubmitSel =
          submitHint && (!hasMatchedSubmitFrame || this.frameMatchesUrl(fUrl, submitHintFrame))
            ? submitHint
            : '';
        const script = buildCrawlFrameScript({
          frameKey: `f${idx}`,
          scoreGroupSelector: passScoreSel,
          submitSelector: passSubmitSel,
          clipRect: clipForFrame || null,
          includeDiagnostics,
        });
        try {
          return (await frame.executeJavaScript(script)) as FrameCrawlRaw;
        } catch {
          return null;
        }
      }),
    );

    const valid = settled.filter((r): r is FrameCrawlRaw => Boolean(r));

    // Pick best score button cluster across all frames
    let winningOptionsFrameKey = '';
    let winningOptionsFrameUrl = '';
    let bestScoreOptions: ZhixueScoreOption[] = [];
    let bestClusterRank = -999;
    for (const r of valid) {
      if (!r.scoreOptions.length) continue;
      const boost =
        scoreHint && (!hasMatchedScoreFrame || this.frameMatchesUrl(r.frameUrl, scoreHintFrame)) ? 100 : 0;
      const rank = r.clusterScore + boost;
      if (rank > bestClusterRank) {
        bestClusterRank = rank;
        bestScoreOptions = r.scoreOptions;
        winningOptionsFrameKey = r.frameKey;
        winningOptionsFrameUrl = r.frameUrl;
      }
    }

    // Collect inputs across all frames, preferring the winning/calibrated score frame first
    const orderedForInputs = [...valid].sort((a, b) => {
      const aPri =
        (a.frameUrl === winningOptionsFrameUrl ? 2 : 0) +
        (scoreHintFrame && this.frameMatchesUrl(a.frameUrl, scoreHintFrame) ? 3 : 0);
      const bPri =
        (b.frameUrl === winningOptionsFrameUrl ? 2 : 0) +
        (scoreHintFrame && this.frameMatchesUrl(b.frameUrl, scoreHintFrame) ? 3 : 0);
      return bPri - aPri;
    });
    const scoreInputs: ZhixueScoreInputInfo[] = [];
    for (const r of orderedForInputs) {
      scoreInputs.push(...r.scoreInputs);
    }

    // Pick highest-ranking submit button across all frames
    let winningSubmitFrameKey = '';
    let submitButton: ZhixueSubmitControl | null = null;
    let bestSubmitRank = -999;
    for (const r of valid) {
      if (!r.submitButton) continue;
      const boost =
        submitHint && (!hasMatchedSubmitFrame || this.frameMatchesUrl(r.frameUrl, submitHintFrame)) ? 100 : 0;
      const rank = r.submitRank + boost;
      if (rank > bestSubmitRank) {
        bestSubmitRank = rank;
        submitButton = r.submitButton;
        winningSubmitFrameKey = r.frameKey;
      }
    }

    // Clear stale score/submit markers from non-winning frames so later applyScore calls stay 100% isolated
    await Promise.all(
      frames.map(async (frame, idx) => {
        const key = `f${idx}`;
        const clearScore = key !== winningOptionsFrameKey;
        const clearSubmit = key !== winningSubmitFrameKey;
        if (!clearScore && !clearSubmit) return;
        try {
          await frame.executeJavaScript(`(() => {
            const clearScope = (scope) => {
              if (!scope || typeof scope.querySelectorAll !== 'function') return;
              if (${clearScore}) {
                scope.querySelectorAll('[data-cyz-score-id]').forEach((n) => n.removeAttribute('data-cyz-score-id'));
              }
              if (${clearSubmit}) {
                scope.querySelectorAll('[data-cyz-submit-id]').forEach((n) => n.removeAttribute('data-cyz-submit-id'));
              }
              scope.querySelectorAll('*').forEach((node) => {
                if (node && node.shadowRoot) clearScope(node.shadowRoot);
              });
            };
            clearScope(document);
          })()`);
        } catch {
          // ignore
        }
      }),
    );

    // Infer max and step cleanly (ignoring negative deduction delta buttons)
    const numericSorted = Array.from(
      new Set(
        bestScoreOptions
          .filter((o) => o.value !== null && !o.isDelta && o.value >= 0)
          .map((o) => o.value as number),
      ),
    ).sort((a, b) => a - b);
    const inferredMax = numericSorted.length ? numericSorted[numericSorted.length - 1] : null;
    let inferredStep: number | null = null;
    if (numericSorted.length >= 2) {
      let minDiff = Infinity;
      for (let i = 1; i < numericSorted.length; i++) {
        const diff = Math.round((numericSorted[i] - numericSorted[i - 1]) * 100) / 100;
        if (diff > 0 && diff < minDiff) minDiff = diff;
      }
      if (Number.isFinite(minDiff)) inferredStep = minDiff;
    }

    const parts: string[] = [];
    if (bestScoreOptions.length) parts.push(`探测到 ${bestScoreOptions.length} 个得分选项`);
    if (scoreInputs.length) parts.push(`${scoreInputs.length} 个打分输入框`);
    if (submitButton) parts.push(`已定位「${submitButton.label}」`);
    const frameCount = frames.length;
    if (parts.length && frameCount > 1) {
      parts.push(`覆盖 ${frameCount} 个页面框架`);
    }
    const summary = parts.length
      ? parts.join(' · ')
      : scoreRoi
        ? '框选得分区内未发现得分按钮或输入框，请扩大框选范围或尝试「自动探测」'
        : `已扫描 ${frameCount} 个框架但未自动发现得分控件，请进入具体阅卷页后重试，或点击“拾取得分区”`;

    const crawled: ZhixueCrawledControls = {
      url: wc.getURL() || this.currentUrl,
      crawledAt: new Date().toISOString(),
      scoreOptions: bestScoreOptions,
      scoreInputs,
      submitButton,
      inferredMax,
      inferredStep,
      frameCount,
      summary,
    };

    const diagnostics = valid.map((r) => ({
      url: r.frameUrl,
      origin: r.diagnostics?.origin || originKeyOf(r.frameUrl),
      btnSamples: r.diagnostics?.btnSamples || [],
      inSamples: r.diagnostics?.inSamples || [],
      optionsCount: r.scoreOptions.length,
      inputsCount: r.scoreInputs.length,
      submitLabel: r.submitButton?.label || '',
      clusterScore: r.clusterScore,
    }));

    return { crawled, diagnostics };
  }

  /**
   * Automatically crawls visible score option buttons, score inputs, and submit/next buttons
   * across main frame and ALL child iframes (same-origin and cross-origin) + open Shadow DOM.
   */
  async crawlControls(hints?: {
    scoreRoi?: ZhixueRoiRect | null;
    scoreGroupSelector?: string;
    scoreGroupFrameUrl?: string;
    submitSelector?: string;
    submitFrameUrl?: string;
  }): Promise<ZhixueCrawledControls> {
    const { crawled } = await this.runCrawlAcrossFrames(hints, false);
    return crawled;
  }

  /**
   * Captures lightweight DOM control diagnostics across all frames (no images or long answer text)
   * so uncommon marking platforms can be adapted accurately.
   */
  async diagnosePage(): Promise<string> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) {
      throw new Error('请先打开网阅页面再生成诊断信息');
    }
    const { crawled, diagnostics } = await this.runCrawlAcrossFrames({}, true);
    const lines: string[] = [
      `URL: ${crawled.url}`,
      `缩放: ${Math.round(clampZoom(wc.getZoomFactor()) * 100)}% (${this.autoFitWidth ? '适应宽度' : '手动'})`,
      `扫描总结: ${crawled.summary}`,
      `活跃 Frame 数: ${diagnostics.length}`,
    ];
    diagnostics.forEach((d, idx) => {
      lines.push('');
      lines.push(`[Frame #${idx}] ${d.url}`);
      lines.push(
        `  命中: scoreOptions=${d.optionsCount} (clusterScore=${d.clusterScore}), scoreInputs=${d.inputsCount}, submit=${d.submitLabel || '无'}`,
      );
      if (d.inSamples.length) {
        lines.push(
          `  输入框样本: ${d.inSamples.map((x) => `${x.tag}[type=${x.type},w=${x.size},ph="${x.placeholder}",cls="${x.cls}"]`).join(' | ')}`,
        );
      }
      if (d.btnSamples.length) {
        lines.push(
          `  可点元素样本: ${d.btnSamples.map((b) => `${b.tag}("${b.label}",cls="${b.cls}")`).join(' | ')}`,
        );
      }
    });
    return lines.join('\n');
  }

  /**
   * Manual element calibration picker across ALL frames (including cross-origin iframes).
   * Teacher hovers and clicks the score button group / score input / submit button safely without submitting.
   */
  async pickElement(
    role: 'score-group' | 'submit',
  ): Promise<{ selector: string; label: string; frameUrl?: string } | null> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) {
      throw new Error('请先打开网阅页面再拾取控件');
    }
    await this.cancelPickRegion();
    await this.cancelPickElement();

    const frames = this.getLiveFrames();
    if (!frames.length) return null;

    const picked = await new Promise<{ selector: string; label: string; frameUrl?: string } | null>((resolve) => {
      let settled = false;
      let failedFrames = 0;

      const finish = (val: { selector: string; label: string; frameUrl?: string } | null) => {
        if (settled) return;
        settled = true;
        void this.cancelPickElement().finally(() => resolve(val));
      };

      for (const frame of frames) {
        const isTopFrame = frame === wc.mainFrame;
        const payload = JSON.stringify({ role, isTopFrame });
        frame
          .executeJavaScript(`new Promise((resolve) => {
            const { role, isTopFrame } = ${payload};
            const OLD = document.getElementById('__cyz_el_picker__');
            if (OLD) {
              if (typeof OLD.__cyzCancel === 'function') OLD.__cyzCancel();
              OLD.remove();
            }
            const host = document.createElement('div');
            host.id = '__cyz_el_picker__';
            host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
            const shadow = host.attachShadow({ mode: 'open' });
            shadow.innerHTML = \`
              <style>
                .bar { position:fixed; top:14px; left:50%; transform:translateX(-50%); background:#0f172a; color:#fff; padding:8px 14px; border-radius:999px; font:500 12.5px/1.3 system-ui,sans-serif; display:flex; align-items:center; gap:10px; box-shadow:0 8px 24px rgba(0,0,0,0.32); pointer-events:auto; z-index:2; }
                .bar button { border:none; border-radius:6px; padding:3px 9px; font-size:12px; cursor:pointer; background:rgba(255,255,255,0.18); color:#fff; }
                .hl { position:fixed; border:2px solid #f59e0b; background:rgba(245,158,11,0.16); border-radius:6px; pointer-events:none; display:none; transition:all 60ms linear; }
                .tag { position:absolute; top:-22px; left:0; background:#f59e0b; color:#451a03; font:700 11px/1 system-ui,sans-serif; padding:3px 6px; border-radius:4px; white-space:nowrap; }
              </style>
              \${isTopFrame ? '<div class="bar"><span id="hint"></span><button type="button" id="cancel">取消 (Esc)</button></div>' : ''}
              <div class="hl" id="hl"><span class="tag" id="tag"></span></div>
            \`;
            document.documentElement.appendChild(host);
            const hintEl = shadow.getElementById('hint');
            if (hintEl) {
              hintEl.textContent =
                role === 'score-group'
                  ? '请点击网页里的【任意分值按钮 / 得分选项区 / 打分输入框】（不会真的提交）'
                  : '请点击网页里的【提交 / 下一份】按钮锁定提交键（不会真的提交）';
            }
            const hl = shadow.getElementById('hl');
            const tag = shadow.getElementById('tag');

            const getParentAcrossShadow = (el) => {
              if (!el) return null;
              if (el.parentElement) return el.parentElement;
              const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
              if (root && root.host && root.host.nodeType === 1) return root.host;
              return null;
            };

            const buildSelector = (el) => {
              if (!el || el.nodeType !== 1) return '';
              if (el.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(el.id)) return '#' + el.id;
              const parts = [];
              let cur = el;
              let depth = 0;
              while (cur && cur.nodeType === 1 && cur.tagName !== 'BODY' && cur.tagName !== 'HTML' && depth < 5) {
                let seg = cur.tagName.toLowerCase();
                if (cur.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(cur.id)) {
                  parts.unshift('#' + cur.id);
                  break;
                }
                const parent = cur.parentElement;
                if (parent) {
                  const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
                  if (sibs.length > 1) seg += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
                }
                parts.unshift(seg);
                cur = parent;
                depth++;
              }
              return parts.join(' > ');
            };

            const resolveTarget = (rawEl) => {
              if (!rawEl || rawEl.id === '__cyz_el_picker__' || rawEl.closest?.('#__cyz_el_picker__')) return null;
              if (role === 'score-group') {
                if (rawEl.tagName === 'INPUT' || rawEl.tagName === 'TEXTAREA' || rawEl.getAttribute?.('contenteditable') === 'true') {
                  return rawEl;
                }
                const txt = (rawEl.textContent || '').replace(/\\s+/g, '').trim();
                if (/^[+-]?\\d+(?:\\.\\d+)?分?$|^(?:满分|零分|0分|全对|半对)/.test(txt)) {
                  let p = getParentAcrossShadow(rawEl);
                  for (let i = 0; i < 4 && p && p.tagName !== 'BODY'; i++, p = getParentAcrossShadow(p)) {
                    const numBtns = Array.from(p.querySelectorAll('button,[role="button"],[role="radio"],a,li,td,label,span,div,input[type="button"]')).filter((c) => {
                      if (c.children.length > 4) return false;
                      return /^[+-]?\\d+(?:\\.\\d+)?分?$|^(?:满分|零分|0分|全对|半对)/.test((c.textContent || c.value || '').replace(/\\s+/g, '').trim());
                    });
                    if (numBtns.length >= 2) return p;
                  }
                }
              }
              return rawEl;
            };

            let done = false;
            const cleanup = (val) => {
              if (done) return;
              done = true;
              window.removeEventListener('mousemove', onMove, true);
              window.removeEventListener('click', onClick, true);
              window.removeEventListener('keydown', onKey, true);
              host.remove();
              resolve(val);
            };
            host.__cyzCancel = () => cleanup(null);

            const onMove = (e) => {
              const t = resolveTarget(e.target);
              if (!t) {
                hl.style.display = 'none';
                return;
              }
              const r = t.getBoundingClientRect();
              hl.style.display = 'block';
              hl.style.left = r.left + 'px';
              hl.style.top = r.top + 'px';
              hl.style.width = r.width + 'px';
              hl.style.height = r.height + 'px';
              const isIn = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.getAttribute?.('contenteditable') === 'true';
              const preview = (isIn ? (t.getAttribute('placeholder') || '输入框') : (t.textContent || '')).replace(/\\s+/g, ' ').trim().slice(0, 18);
              tag.textContent = (role === 'score-group' ? (isIn ? '打分输入框' : '得分选项区') : '提交按钮') + (preview ? ' · ' + preview : '');
            };
            const onClick = (e) => {
              const cancelBtn = shadow.getElementById('cancel');
              if (cancelBtn && e.composedPath().includes(cancelBtn)) return;
              e.preventDefault();
              e.stopPropagation();
              e.stopImmediatePropagation();
              const t = resolveTarget(e.target);
              if (!t) return;
              const selector = buildSelector(t);
              const label = (t.tagName === 'INPUT' ? (t.getAttribute('placeholder') || '打分输入框') : (t.textContent || t.value || '')).replace(/\\s+/g, ' ').trim().slice(0, 20) || selector;
              cleanup({ selector, label, frameUrl: location.href });
            };
            const onKey = (e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cleanup(null);
              }
            };

            window.addEventListener('mousemove', onMove, true);
            window.addEventListener('click', onClick, true);
            window.addEventListener('keydown', onKey, true);
            shadow.getElementById('cancel')?.addEventListener('click', () => cleanup(null));
          })`)
          .then((res) => {
            if (settled) return;
            finish((res as { selector: string; label: string; frameUrl?: string } | null) || null);
          })
          .catch(() => {
            failedFrames += 1;
            if (failedFrames >= frames.length) finish(null);
          });
      }
    });
    return picked;
  }

  async cancelPickElement(): Promise<void> {
    const frames = this.getLiveFrames();
    await Promise.all(
      frames.map((frame) =>
        frame
          .executeJavaScript(`(() => {
            const el = document.getElementById('__cyz_el_picker__');
            if (el) {
              if (typeof el.__cyzCancel === 'function') el.__cyzCancel();
              el.remove();
            }
          })()`)
          .catch(() => {}),
      ),
    );
  }

  private async runApplyScoreInFrame(
    frame: WebFrameMain,
    params: {
      scoreText: string;
      optionId: string;
      inferredMax: number | null;
      allowInputFallback: boolean;
    },
  ): Promise<{
    applied: boolean;
    clickedOptionLabel?: string;
    filledInput?: boolean;
    hasCyzMarkers: boolean;
  }> {
    const payload = JSON.stringify(params);
    try {
      return (await frame.executeJavaScript(`(() => {
        const { scoreText, optionId, inferredMax, allowInputFallback } = ${payload};
        const queryAllDeep = (root, selector) => {
          const results = [];
          const seen = new Set();
          const visit = (scope) => {
            if (!scope || typeof scope.querySelectorAll !== 'function') return;
            let matched = [];
            try { matched = Array.from(scope.querySelectorAll(selector)); } catch { matched = []; }
            for (const el of matched) {
              if (!seen.has(el)) { seen.add(el); results.push(el); }
            }
            const all = scope.querySelectorAll ? Array.from(scope.querySelectorAll('*')) : [];
            for (const node of all) {
              if (node && node.shadowRoot) visit(node.shadowRoot);
            }
          };
          visit(root);
          return results;
        };
        const isVisible = (el) => {
          if (!el || el.nodeType !== 1 || el.disabled) return false;
          if (el.getAttribute?.('aria-disabled') === 'true') return false;
          const st = el.ownerDocument?.defaultView?.getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        };
        const fireClick = (el) => {
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          el.focus?.();
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          el.click();
        };

        const markedScoreEls = queryAllDeep(document, '[data-cyz-score-id]');
        const markedInputEls = queryAllDeep(document, '[data-cyz-input-id]');
        const hasCyzMarkers = markedScoreEls.length > 0;

        let targetBtn = null;
        if (optionId) {
          targetBtn = markedScoreEls.find((el) => el.getAttribute('data-cyz-score-id') === optionId && isVisible(el)) || null;
        } else if (scoreText) {
          const targetNum = Number(scoreText);
          const targetUnits = Number.isFinite(targetNum) ? Math.round(targetNum * 100) : null;
          for (const el of markedScoreEls) {
            if (!isVisible(el)) continue;
            const txt = (el.textContent || el.value || '').replace(/\\s+/g, '').trim();
            if (txt === scoreText || txt === scoreText + '分') {
              targetBtn = el;
              break;
            }
            const cleanNumMatch = txt.replace(/(?:快捷键|热键).*$/i, '').match(/^[+-]?(\\d+(?:\\.\\d+)?|\\.\\d+)分?$/);
            if (cleanNumMatch && targetUnits !== null) {
              const parsedU = Math.round(Number(cleanNumMatch[1].startsWith('.') ? '0' + cleanNumMatch[1] : cleanNumMatch[1]) * 100);
              if (parsedU === targetUnits && !txt.startsWith('-')) {
                targetBtn = el;
                break;
              }
            }
            if (targetUnits === 0 && /^(?:零分|0分|给零分|全错|清零)$/i.test(txt)) {
              targetBtn = el;
              break;
            }
            if (inferredMax !== null && targetUnits !== null && targetUnits === Math.round(inferredMax * 100) && /^(?:给?满分|全对)/i.test(txt)) {
              targetBtn = el;
              break;
            }
          }
        }

        if (targetBtn) {
          const label = (targetBtn.textContent || targetBtn.value || scoreText).replace(/\\s+/g, '').trim();
          fireClick(targetBtn);
          return { applied: true, clickedOptionLabel: label, hasCyzMarkers };
        }

        if (allowInputFallback) {
          const candidates = [...markedInputEls];
          if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
            candidates.push(document.activeElement);
          }
          for (const sel of [
            'input[placeholder*="分"]',
            'input[placeholder*="打分"]',
            'input[class*="score" i]',
            'input[id*="score" i]',
            '.el-input__inner',
            '.ant-input',
            'input[type="number"]',
          ]) {
            candidates.push(...queryAllDeep(document, sel));
          }
          const targetInput = candidates.find((el) => {
            if (!isVisible(el) || el.readOnly) return false;
            const type = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
            if (el.tagName === 'INPUT' && /^(?:hidden|checkbox|radio|password|file|button|submit|reset)$/.test(type)) return false;
            return true;
          });
          if (targetInput) {
            targetInput.focus();
            if (targetInput.getAttribute?.('contenteditable') === 'true') {
              targetInput.innerText = scoreText;
            } else {
              const win = targetInput.ownerDocument.defaultView;
              const proto =
                targetInput.tagName === 'TEXTAREA'
                  ? win.HTMLTextAreaElement.prototype
                  : win.HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(targetInput, scoreText);
              else targetInput.value = scoreText;
            }
            try {
              targetInput.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: scoreText }));
            } catch {
              targetInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            targetInput.dispatchEvent(new Event('change', { bubbles: true }));
            targetInput.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: '0' }));
            return { applied: true, filledInput: true, hasCyzMarkers };
          }
        }

        return { applied: false, hasCyzMarkers };
      })()`)) as {
        applied: boolean;
        clickedOptionLabel?: string;
        filledInput?: boolean;
        hasCyzMarkers: boolean;
      };
    } catch {
      return { applied: false, hasCyzMarkers: false };
    }
  }

  private async clickSubmitAcrossFrames(
    frames: WebFrameMain[],
    submitSelector: string,
    submitFrameUrl?: string,
  ): Promise<{ submitted: boolean; submitName: string }> {
    const ordered = [...frames].sort((a, b) => {
      const aPri = submitFrameUrl && this.frameMatchesUrl(a.url, submitFrameUrl) ? 1 : 0;
      const bPri = submitFrameUrl && this.frameMatchesUrl(b.url, submitFrameUrl) ? 1 : 0;
      return bPri - aPri;
    });
    const payload = JSON.stringify({ submitSelector });
    for (const frame of ordered) {
      try {
        const res = (await frame.executeJavaScript(`(() => {
          const { submitSelector } = ${payload};
          const queryAllDeep = (root, selector) => {
            const results = [];
            const seen = new Set();
            const visit = (scope) => {
              if (!scope || typeof scope.querySelectorAll !== 'function') return;
              let matched = [];
              try { matched = Array.from(scope.querySelectorAll(selector)); } catch { matched = []; }
              for (const el of matched) {
                if (!seen.has(el)) { seen.add(el); results.push(el); }
              }
              const all = scope.querySelectorAll ? Array.from(scope.querySelectorAll('*')) : [];
              for (const node of all) {
                if (node && node.shadowRoot) visit(node.shadowRoot);
              }
            };
            visit(root);
            return results;
          };
          const isVisible = (el) => {
            if (!el || el.nodeType !== 1 || el.disabled) return false;
            if (el.getAttribute?.('aria-disabled') === 'true') return false;
            const st = el.ownerDocument?.defaultView?.getComputedStyle(el);
            if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
            const r = el.getBoundingClientRect();
            return r.width > 4 && r.height > 4;
          };
          const marked = queryAllDeep(document, '[data-cyz-submit-id]').find(isVisible);
          const custom = !marked && submitSelector ? queryAllDeep(document, submitSelector).find(isVisible) : null;
          const btn = marked || custom;
          if (!btn) return { submitted: false, submitName: '' };
          btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          btn.focus?.();
          btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
          btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
          btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          btn.click();
          const submitName = (btn.textContent || btn.value || '提交').replace(/\\s+/g, '').trim();
          return { submitted: true, submitName };
        })()`)) as { submitted: boolean; submitName: string };
        if (res.submitted) return res;
      } catch {
        // ignore detached frame
      }
    }
    return { submitted: false, submitName: '' };
  }

  /**
   * Clicks the matching crawled score option button (or fills the score input if no button matches)
   * across any frame (including cross-origin iframes), auto-healing stale SPA markers once if needed.
   */
  async applyScore(params: {
    scoreText: string;
    optionId?: string;
    frameUrl?: string;
    autoSubmit?: boolean;
    scoreRoi?: ZhixueRoiRect | null;
    scoreGroupSelector?: string;
    scoreGroupFrameUrl?: string;
    submitSelector?: string;
    submitFrameUrl?: string;
    inferredMax?: number | null;
  }): Promise<ZhixueApplyScoreResult> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) {
      return { ok: false, submitted: false, detail: '网阅页面未打开' };
    }

    const scoreText = String(params.scoreText || '').trim();
    const optionId = params.optionId?.trim() || '';
    const inferredMax = params.inferredMax ?? null;
    const autoSubmit = Boolean(params.autoSubmit);

    const tryScoreButtonsAcrossFrames = async (useOptionId: string): Promise<{
      applied: boolean;
      clickedOptionLabel?: string;
      filledInput?: boolean;
      hasScoreMarkers: boolean;
      frame?: WebFrameMain;
    }> => {
      const frames = this.getLiveFrames();
      const ordered = [...frames].sort((a, b) => {
        const aPri =
          (params.frameUrl && this.frameMatchesUrl(a.url, params.frameUrl) ? 2 : 0) +
          (params.scoreGroupFrameUrl && this.frameMatchesUrl(a.url, params.scoreGroupFrameUrl) ? 1 : 0);
        const bPri =
          (params.frameUrl && this.frameMatchesUrl(b.url, params.frameUrl) ? 2 : 0) +
          (params.scoreGroupFrameUrl && this.frameMatchesUrl(b.url, params.scoreGroupFrameUrl) ? 1 : 0);
        return bPri - aPri;
      });
      let hasScoreMarkers = false;
      for (const frame of ordered) {
        const res = await this.runApplyScoreInFrame(frame, {
          scoreText,
          optionId: useOptionId,
          inferredMax,
          allowInputFallback: false,
        });
        if (res.hasCyzMarkers) hasScoreMarkers = true;
        if (res.applied) return { ...res, hasScoreMarkers, frame };
      }
      return { applied: false, hasScoreMarkers };
    };

    const tryInputsAcrossFrames = async (): Promise<{
      applied: boolean;
      clickedOptionLabel?: string;
      filledInput?: boolean;
      frame?: WebFrameMain;
    }> => {
      const frames = this.getLiveFrames();
      const ordered = [...frames].sort((a, b) => {
        const aPri =
          (params.frameUrl && this.frameMatchesUrl(a.url, params.frameUrl) ? 2 : 0) +
          (params.scoreGroupFrameUrl && this.frameMatchesUrl(a.url, params.scoreGroupFrameUrl) ? 1 : 0);
        const bPri =
          (params.frameUrl && this.frameMatchesUrl(b.url, params.frameUrl) ? 2 : 0) +
          (params.scoreGroupFrameUrl && this.frameMatchesUrl(b.url, params.scoreGroupFrameUrl) ? 1 : 0);
        return bPri - aPri;
      });
      for (const frame of ordered) {
        const res = await this.runApplyScoreInFrame(frame, {
          scoreText,
          optionId: '',
          inferredMax,
          allowInputFallback: true,
        });
        if (res.applied) return { ...res, frame };
      }
      return { applied: false };
    };

    // Pass 1: Try score option buttons first across all frames
    const btnAttempt = await tryScoreButtonsAcrossFrames(optionId);
    let attempt: {
      applied: boolean;
      clickedOptionLabel?: string;
      filledInput?: boolean;
      frame?: WebFrameMain;
    } = btnAttempt;

    // Self-heal BEFORE falling back to <input> if SPA DOM rebuild wiped button markers (or optionId vanished)
    let recrawled = false;
    if (!btnAttempt.applied && (Boolean(optionId) || !btnAttempt.hasScoreMarkers)) {
      recrawled = true;
      await this.crawlControls({
        scoreRoi: params.scoreRoi,
        scoreGroupSelector: params.scoreGroupSelector,
        scoreGroupFrameUrl: params.scoreGroupFrameUrl,
        submitSelector: params.submitSelector,
        submitFrameUrl: params.submitFrameUrl,
      });
      attempt = await tryScoreButtonsAcrossFrames(optionId);
      if (!attempt.applied && optionId) {
        attempt = await tryScoreButtonsAcrossFrames('');
      }
    }

    // Pass 2: Fall back to score input boxes across frames (re-crawling once if nothing matched)
    if (!attempt.applied) {
      attempt = await tryInputsAcrossFrames();
      if (!attempt.applied && !recrawled) {
        await this.crawlControls({
          scoreRoi: params.scoreRoi,
          scoreGroupSelector: params.scoreGroupSelector,
          scoreGroupFrameUrl: params.scoreGroupFrameUrl,
          submitSelector: params.submitSelector,
          submitFrameUrl: params.submitFrameUrl,
        });
        attempt = await tryScoreButtonsAcrossFrames('');
        if (!attempt.applied) {
          attempt = await tryInputsAcrossFrames();
        }
      }
    }

    if (!attempt.applied) {
      return {
        ok: false,
        submitted: false,
        detail: `未匹配到分值「${scoreText}」按钮或打分输入框，请先点“自动爬取得分选项”或“拾取得分区”`,
      };
    }

    let submitted = false;
    let submitName = '';
    if (autoSubmit) {
      await new Promise((r) => setTimeout(r, 180));
      const frames = this.getLiveFrames();
      const subRes = await this.clickSubmitAcrossFrames(
        frames,
        params.submitSelector?.trim() || '',
        params.submitFrameUrl || attempt.frame?.url,
      );
      submitted = subRes.submitted;
      submitName = subRes.submitName;
    }

    const actionDesc = attempt.clickedOptionLabel
      ? `已点选得分选项「${attempt.clickedOptionLabel}」`
      : `已填入分值 ${scoreText}`;
    const submitDesc = autoSubmit
      ? submitted
        ? `并触发「${submitName}」`
        : '（未定位到提交按钮，请手动提交或点“拾取提交键”校准）'
      : '（未自动提交，请核对后提交）';
    return {
      ok: true,
      clickedOptionLabel: attempt.clickedOptionLabel,
      filledInput: attempt.filledInput,
      submitted,
      detail: actionDesc + submitDesc,
    };
  }

  /** Backward-compatible wrapper for legacy callers. */
  async fillScore(
    scoreText: string,
    selectorHint?: string,
  ): Promise<{ ok: boolean; detail: string }> {
    const res = await this.applyScore({
      scoreText,
      autoSubmit: false,
      submitSelector: selectorHint,
    });
    return { ok: res.ok, detail: res.detail };
  }

  /** Marks current ROI frame as baseline for perceptual next-paper change detection. */
  async markPaperBaseline(rect?: ZhixueRoiRect): Promise<void> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) return;
    const safeRect = this.clampRect(rect);
    const img = await wc.capturePage(safeRect);
    const gray = imageToGrayscale32(img);
    this.baselineGray = gray;
    this.prevPollGray = gray;
  }

  /** Compares current ROI frame against last graded paper baseline + previous poll frame. */
  async checkPaperChanged(rect?: ZhixueRoiRect): Promise<ZhixuePaperChangeResult> {
    const wc = this.getLiveWebContents();
    if (!wc || !this.attached) {
      return { diffFromBaseline: 0, diffFromPrev: 0, stableChanged: false };
    }
    const safeRect = this.clampRect(rect);
    const img = await wc.capturePage(safeRect);
    const gray = imageToGrayscale32(img);
    if (!this.baselineGray) {
      this.baselineGray = gray;
      this.prevPollGray = gray;
      return { diffFromBaseline: 0, diffFromPrev: 0, stableChanged: false };
    }
    const diffFromBaseline = normalizedMad(this.baselineGray, gray);
    const diffFromPrev = normalizedMad(this.prevPollGray, gray);
    this.prevPollGray = gray;
    // New paper has loaded & settled when visibly different from previous paper and stable across consecutive frames
    const stableChanged = diffFromBaseline >= 0.035 && diffFromPrev <= 0.015;
    return {
      diffFromBaseline: Number(diffFromBaseline.toFixed(4)),
      diffFromPrev: Number(diffFromPrev.toFixed(4)),
      stableChanged,
    };
  }

  destroy() {
    this.detach();
    if (this.view) {
      try {
        this.view.webContents.close();
      } catch {
        // ignore
      }
      this.view = null;
    }
  }
}
