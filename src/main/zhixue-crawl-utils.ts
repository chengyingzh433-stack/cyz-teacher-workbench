export interface ParsedScoreLabel {
  label: string;
  value: number | null;
  isFullMark?: boolean;
  isZeroMark?: boolean;
  isDelta?: boolean;
}

export interface ScoreLabelAttrs {
  valueAttr?: string;
  dataScore?: string;
  ariaLabel?: string;
  title?: string;
}

export interface ScoreClusterItemMeta {
  value: number | null;
  isFullMark?: boolean;
  isZeroMark?: boolean;
  isDelta?: boolean;
}

export interface ScoreClusterMeta {
  items: ScoreClusterItemMeta[];
  containerHint: string;
  isFixedOrSticky?: boolean;
  leftRatio?: number;
  bottomPx?: number;
  uniformGrid?: boolean;
}

/**
 * Shared pure-JS helper definitions compiled once into Node helpers AND embedded
 * verbatim into injected WebFrameMain scripts so unit tests and browser execution
 * share one single source of truth with zero bundler-transform drift.
 */
const SHARED_CRAWL_HELPERS_JS = `
function cleanScoreCandidateText(raw) {
  var s = String(raw || '').replace(/\\r/g, '\\n').trim();
  if (!s) return '';
  // Strip trailing keyboard shortcut lines or inline badges like "3\\n快捷键3", "3(F3)", "3 [3]", "3 · K3"
  for (var pass = 0; pass < 4; pass++) {
    var next = s
      .replace(/[\\n\\t ]+(?:快捷键|热键|shortcut|hotkey)[^\\n]*$/i, '')
      .replace(/(?:快捷键|热键)[^\\n]*$/i, '')
      .replace(/[\\n\\t ]*(?:[·|]\\s*(?:F\\d{1,2}|K\\d+|Alt\\+\\S+|Ctrl\\+\\S+))$/i, '')
      .replace(/[\\n\\t ]*[(（]\\s*(?:Alt|Ctrl|Shift)\\s*\\+\\s*(?:F?\\d{1,2}|[A-Za-z0-9]+)\\s*[)）]$/i, '')
      .replace(/[\\n\\t ]*[(（]\\s*(?:F\\d{1,2}|K\\d+|Space|Enter|空格)\\s*[)）]$/i, '')
      .replace(/[\\n\\t ]*\\[\\s*(?:(?:Alt|Ctrl|Shift)\\s*\\+\\s*)?(?:F\\d{1,2}|K\\d+|\\d{1,2}|Space|Enter)\\s*\\]$/i, '')
      .replace(/\\n+\\s*(?:F\\d{1,2}|K\\d+)$/i, '')
      .trim();
    if (next === s && !/^(?:给?满分|全对)/.test(s)) {
      next = s.replace(/[\\n\\t ]*[(（]\\s*\\d{1,2}\\s*[)）]$/i, '').trim();
    }
    if (next === s) break;
    s = next;
  }
  return s.replace(/\\s+/g, ' ').trim();
}

function parseSingleScoreCandidate(raw) {
  var cleaned = cleanScoreCandidateText(raw);
  if (!cleaned) return null;
  var compact = cleaned.replace(/\\s+/g, '');
  if (!compact || compact.length > 18) return null;

  // Strictly reject non-score UI text (question numbers, percentages, ratios, dates, counts)
  if (/[题页份人%年月日时秒条次班号卷张\\/]/.test(compact)) return null;
  if (/\\d[:：]\\d/.test(compact)) return null;
  if (/^第\\d/.test(compact)) return null;

  // 1. Explicit zero buttons
  if (/^(?:零分|0分|给零分|全错|清零)$/i.test(compact)) {
    return { label: compact, value: 0, isZeroMark: true };
  }

  // 2. Explicit full-mark buttons: "满分", "全对", "满分(6)", "满分6分", "给满分"
  var fullMatch = compact.match(/^(?:给?满分|全对)(?:[:：(（]*(\\d+(?:\\.\\d+)?)分?[)）]?)?$/i);
  if (fullMatch) {
    var fullVal = fullMatch[1] ? Number(fullMatch[1]) : null;
    if (fullVal !== null && (!Number.isFinite(fullVal) || fullVal < 0 || fullVal > 150)) {
      fullVal = null;
    }
    return { label: compact, value: fullVal, isFullMark: true };
  }

  // 3. Explicit half-mark buttons
  if (/^(?:半对|给半对|一半)$/i.test(compact)) {
    return { label: compact, value: null };
  }

  // 4. Negative deduction buttons: "-0.5", "-1", "-2分"
  var negMatch = compact.match(/^-(\\d+(?:\\.\\d+)?|\\.\\d+)分?$/);
  if (negMatch) {
    var negRaw = negMatch[1].charAt(0) === '.' ? '0' + negMatch[1] : negMatch[1];
    var negVal = Number(negRaw);
    if (!Number.isFinite(negVal) || negVal <= 0 || negVal > 50) return null;
    return { label: compact, value: -negVal, isDelta: true };
  }

  // 5. Positive numeric score buttons: "0", ".5", "0.5", "+1", "3", "3分", "得3分", "给3分"
  var posMatch = compact.match(/^(?:[得给])?\\+?(\\d+(?:\\.\\d+)?|\\.\\d+)分?$/);
  if (posMatch) {
    var rawDigits = posMatch[1];
    // Standalone 4+ digit integers without decimal point are years/IDs, not scores
    if (/^\\d{4,}$/.test(rawDigits)) return null;
    var normDigits = rawDigits.charAt(0) === '.' ? '0' + rawDigits : rawDigits;
    var num = Number(normDigits);
    if (!Number.isFinite(num) || num < 0 || num > 150) return null;
    return {
      label: compact,
      value: num,
      isZeroMark: num === 0 ? true : undefined,
    };
  }

  return null;
}

function parseScoreButtonLabel(rawText, attrs) {
  var direct = parseSingleScoreCandidate(rawText);
  if (direct) return direct;
  if (!attrs || typeof attrs !== 'object') return null;

  var rawTrim = String(rawText || '').replace(/\\s+/g, ' ').trim();
  // Only fall back to attributes if visible text is empty/icon-like or short non-conflicting
  var fallbacks = [attrs.valueAttr, attrs.dataScore, attrs.ariaLabel, attrs.title];
  if (rawTrim.length > 0 && /[\\u4e00-\\u9fa5A-Za-z0-9]/.test(rawTrim) && !attrs.dataScore && !attrs.valueAttr) {
    return null;
  }
  for (var i = 0; i < fallbacks.length; i++) {
    var fb = fallbacks[i];
    if (!fb) continue;
    var parsed = parseSingleScoreCandidate(fb);
    if (parsed) return parsed;
  }
  return null;
}

function scoreOptionCluster(meta) {
  var items = Array.isArray(meta && meta.items) ? meta.items : [];
  if (items.length < 2) return -999;

  var hint = String((meta && meta.containerHint) || '');
  var numVals = [];
  var hasZero = false;
  var hasHalfStep = false;
  var hasSpecialMark = false;

  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (!it) continue;
    if (it.isZeroMark || it.value === 0) hasZero = true;
    if (it.isFullMark || it.isZeroMark) hasSpecialMark = true;
    if (typeof it.value === 'number' && Number.isFinite(it.value)) {
      numVals.push(it.value);
      if (Math.round(Math.abs(it.value) * 10) % 10 === 5) {
        hasHalfStep = true;
      }
    }
  }

  if (numVals.length < 2 && !hasSpecialMark) return -999;

  var hasPosHint = /(?:score|mark|grade|point|fen|keypad|keyboard|board|panel|rating|打分|给分|评分|分值|得分|小键盘)/i.test(hint);
  var hasNegHint = /(?:pagination|pager|el-pagination|ant-pagination|page-nav|breadcrumb|navbar|top-nav|question-list|topic-list|paper-list|student-list|zoom|分页|页码|题号|导航)/i.test(hint);

  if (hasNegHint && !hasPosHint && !hasZero && !hasSpecialMark) {
    return -100;
  }

  // Detect uniform arithmetic series starting at 0 (e.g. 0, 1, 2... or 0, 0.5, 1...)
  var nonNegUnique = [];
  var seenNums = {};
  for (var j = 0; j < numVals.length; j++) {
    var v = numVals[j];
    if (v >= 0 && !seenNums[v]) {
      seenNums[v] = true;
      nonNegUnique.push(v);
    }
  }
  nonNegUnique.sort(function (a, b) { return a - b; });
  var startsAtZeroArith = false;
  if (nonNegUnique.length >= 3 && nonNegUnique[0] === 0) {
    var step0 = nonNegUnique[1] - nonNegUnique[0];
    if (step0 > 0) {
      startsAtZeroArith = true;
      for (var k = 2; k < nonNegUnique.length; k++) {
        if (Math.abs((nonNegUnique[k] - nonNegUnique[k - 1]) - step0) > 0.02) {
          startsAtZeroArith = false;
          break;
        }
      }
    }
  }

  var score = items.length * 3;
  if (hasZero) score += 18;
  if (hasHalfStep) score += 15;
  if (hasSpecialMark) score += 14;
  if (startsAtZeroArith) score += 16;
  if (hasPosHint) score += 16;
  if (hasNegHint) score -= 24;
  if (meta && (meta.isFixedOrSticky || (typeof meta.leftRatio === 'number' && meta.leftRatio >= 0.45))) {
    score += 6;
  }
  if (meta && typeof meta.bottomPx === 'number' && meta.bottomPx > 0 && meta.bottomPx <= 56 && !hasPosHint) {
    score -= 10;
  }
  if (meta && meta.uniformGrid) {
    score += 6;
  }
  if (items.length > 35) {
    score -= (items.length - 35) * 2;
  }
  return score;
}
`;

const compiledHelpers = new Function(
  `${SHARED_CRAWL_HELPERS_JS}
  return { parseScoreButtonLabel: parseScoreButtonLabel, scoreOptionCluster: scoreOptionCluster };`,
)() as {
  parseScoreButtonLabel: (rawText: string, attrs?: ScoreLabelAttrs) => ParsedScoreLabel | null;
  scoreOptionCluster: (meta: ScoreClusterMeta) => number;
};

/** Parses a button/cell text and optional element attributes into a normalized score option. */
export function parseScoreButtonLabel(
  rawText: string,
  attrs?: ScoreLabelAttrs,
): ParsedScoreLabel | null {
  return compiledHelpers.parseScoreButtonLabel(rawText, attrs);
}

/** Scores a candidate cluster of buttons so real marking pads always outrank pagination/question navs. */
export function scoreOptionCluster(meta: ScoreClusterMeta): number {
  return compiledHelpers.scoreOptionCluster(meta);
}

export interface CrawlFrameScriptOptions {
  frameKey: string;
  scoreGroupSelector?: string;
  submitSelector?: string;
  clipRect?: { x: number; y: number; width: number; height: number } | null;
  includeDiagnostics?: boolean;
}

/**
 * Builds a self-contained script executed inside each WebFrameMain (light DOM + open Shadow DOM)
 * to discover score option buttons, modern framework score inputs (Element-UI / AntD / contenteditable),
 * and submit/next action buttons without mutating the webpage.
 */
export function buildCrawlFrameScript(options: CrawlFrameScriptOptions): string {
  const payload = JSON.stringify({
    frameKey: options.frameKey,
    scoreGroupSelector: (options.scoreGroupSelector || '').trim(),
    submitSelector: (options.submitSelector || '').trim(),
    clipRect: options.clipRect || null,
    includeDiagnostics: Boolean(options.includeDiagnostics),
  });

  return `(() => {
    const { frameKey, scoreGroupSelector, submitSelector, clipRect, includeDiagnostics } = ${payload};
    ${SHARED_CRAWL_HELPERS_JS}

    const OVERLAY_IDS = new Set(['__cyz_roi_picker__', '__cyz_roi_frame__', '__cyz_score_roi_frame__', '__cyz_el_picker__']);

    const intersectsClip = (r) => {
      if (!clipRect) return true;
      if (!r || r.width <= 0 || r.height <= 0) return false;
      const pad = 8;
      const rx1 = clipRect.x - pad;
      const ry1 = clipRect.y - pad;
      const rx2 = clipRect.x + clipRect.width + pad;
      const ry2 = clipRect.y + clipRect.height + pad;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx >= rx1 && cx <= rx2 && cy >= ry1 && cy <= ry2) return true;
      const ix1 = Math.max(r.left, rx1);
      const iy1 = Math.max(r.top, ry1);
      const ix2 = Math.min(r.right, rx2);
      const iy2 = Math.min(r.bottom, ry2);
      if (ix2 <= ix1 || iy2 <= iy1) return false;
      return ((ix2 - ix1) * (iy2 - iy1)) / (r.width * r.height) >= 0.4;
    };

    const queryAllDeep = (root, selector) => {
      const results = [];
      const seen = new Set();
      const visit = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== 'function') return;
        let matched = [];
        try {
          matched = Array.from(scope.querySelectorAll(selector));
        } catch {
          matched = [];
        }
        for (const el of matched) {
          if (!el || OVERLAY_IDS.has(el.id)) continue;
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
        const all = scope.querySelectorAll ? Array.from(scope.querySelectorAll('*')) : [];
        for (const node of all) {
          if (node && !OVERLAY_IDS.has(node.id) && node.shadowRoot) {
            visit(node.shadowRoot);
          }
        }
      };
      visit(root);
      return results;
    };

    const queryOneDeep = (root, selector) => {
      const hits = queryAllDeep(root, selector);
      return hits[0] || null;
    };

    const getParentAcrossShadow = (el) => {
      if (!el) return null;
      if (el.parentElement) return el.parentElement;
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      if (root && root.host && root.host.nodeType === 1) return root.host;
      return null;
    };

    const isDisabledEl = (el) => {
      if (!el) return true;
      if (el.disabled) return true;
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
      const cls = String(el.className || '');
      return /\\b(?:disabled|is-disabled|ant-btn-disabled)\\b/i.test(cls);
    };

    const isVisible = (el, minW = 10, minH = 10) => {
      if (!el || el.nodeType !== 1 || OVERLAY_IDS.has(el.id)) return false;
      if (el.closest && (el.closest('#__cyz_roi_picker__') || el.closest('#__cyz_el_picker__'))) return false;
      const win = el.ownerDocument && el.ownerDocument.defaultView;
      const st = win ? win.getComputedStyle(el) : null;
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width >= minW && r.height >= minH;
    };

    const readCleanLabel = (el) => {
      if (!el) return '';
      if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit')) {
        return String(el.value || '').trim();
      }
      const chunks = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = String(node.nodeValue || '').trim();
          if (t) chunks.push(t);
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = node.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'KBD') return;
        const cls = String(node.className || '');
        if (/shortcut|hotkey|key-tip|key-hint|keycap|subscript/i.test(cls) && node !== el) return;
        for (const ch of Array.from(node.childNodes)) {
          walk(ch);
        }
      };
      walk(el);
      const joined = chunks.join(' ').trim();
      if (joined) return joined;
      return String(el.textContent || '').trim();
    };

    const readAttrs = (el) => ({
      valueAttr: el.tagName === 'INPUT' ? String(el.getAttribute('value') || el.value || '') : '',
      dataScore: String(
        el.getAttribute('data-score') ||
        el.getAttribute('data-value') ||
        el.getAttribute('data-point') ||
        ''
      ),
      ariaLabel: String(el.getAttribute('aria-label') || ''),
      title: String(el.getAttribute('title') || ''),
    });

    const isClickable = (el) => {
      const tag = el.tagName;
      if (tag === 'BUTTON' || tag === 'A' || tag === 'LABEL') return true;
      if (tag === 'INPUT' && (el.type === 'button' || el.type === 'submit')) return true;
      const role = el.getAttribute('role') || '';
      if (/^(?:button|radio|option|tab)$/i.test(role)) return true;
      const tabIdx = el.getAttribute('tabindex');
      if (tabIdx !== null && Number(tabIdx) >= 0) return true;
      if (typeof el.onclick === 'function') return true;
      const win = el.ownerDocument && el.ownerDocument.defaultView;
      const st = win ? win.getComputedStyle(el) : null;
      if (st && st.cursor === 'pointer') return true;
      const cls = String(el.className || '');
      if (/btn|button|score|mark|point|option|item|key|num|radio|tag|pill|chip|cell|grade|fen|pad|el-button|ant-btn/i.test(cls)) {
        return true;
      }
      if (tag === 'TD' || tag === 'LI') {
        const p = getParentAcrossShadow(el);
        const pCls = String(p?.className || '') + ' ' + String(getParentAcrossShadow(p)?.className || '');
        if (/score|mark|grade|point|fen|grid|pad|table|matrix/i.test(pCls)) return true;
      }
      return false;
    };

    const tagPriority = (el) => {
      const t = el.tagName;
      if (t === 'BUTTON' || t === 'INPUT' || t === 'A' || t === 'LABEL') return 4;
      const role = el.getAttribute('role') || '';
      if (/^(?:button|radio|option)$/i.test(role)) return 3;
      if (t === 'LI' || t === 'TD') return 2;
      return 1;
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

    // Clear previous markers inside this frame (including Shadow DOM roots)
    for (const n of queryAllDeep(document, '[data-cyz-score-id]')) n.removeAttribute('data-cyz-score-id');
    for (const n of queryAllDeep(document, '[data-cyz-input-id]')) n.removeAttribute('data-cyz-input-id');
    for (const n of queryAllDeep(document, '[data-cyz-submit-id]')) n.removeAttribute('data-cyz-submit-id');

    // 1. Collect clickable score candidates inside a root
    const collectCandidates = (root, relaxed) => {
      const selector = 'button, [role="button"], [role="radio"], [role="option"], a, li, td, label, span, div, input[type="button"], input[type="submit"]';
      const nodes = queryAllDeep(root, selector);
      const raw = [];
      for (const el of nodes) {
        if (!isVisible(el, 10, 10) || isDisabledEl(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 260 || rect.height > 120) continue;
        if (clipRect && !intersectsClip(rect)) continue;
        if (el.children.length > 4) continue;
        if (!relaxed) {
          if (!isClickable(el)) continue;
          const negAnc = el.closest?.('[class*="pagination" i], [class*="pager" i], [class*="breadcrumb" i], [class*="question-list" i], [class*="topic-list" i]');
          if (negAnc) {
            const pCls = String(el.parentElement?.className || '') + ' ' + String(el.className || '');
            if (!/(?:score|mark|grade|fen|打分|给分|评分)/i.test(pCls)) continue;
          }
        }
        const parsed = parseScoreButtonLabel(readCleanLabel(el), readAttrs(el));
        if (!parsed) continue;
        raw.push({ el, rect, ...parsed });
      }
      // Deduplicate ancestor/descendant pairs BEFORE clustering so wrappers keep the real clickable control
      const kept = [];
      for (let i = 0; i < raw.length; i++) {
        const cur = raw[i];
        let drop = false;
        for (let j = 0; j < raw.length; j++) {
          if (i === j) continue;
          const other = raw[j];
          if (other.el.contains(cur.el)) {
            if (tagPriority(other.el) >= tagPriority(cur.el)) {
              drop = true;
              break;
            }
          } else if (cur.el.contains(other.el)) {
            if (tagPriority(other.el) > tagPriority(cur.el)) {
              drop = true;
              break;
            }
          }
        }
        if (!drop) kept.push(cur);
      }
      return kept;
    };

    let bestGroup = [];
    let bestClusterScore = -999;

    if (clipRect) {
      const clippedItems = collectCandidates(document, true);
      const uniq = [];
      const seenLabels = new Set();
      for (const it of clippedItems) {
        if (uniq.some((u) => u.el === it.el || u.el.contains(it.el) || it.el.contains(u.el))) continue;
        if (seenLabels.has(it.label)) continue;
        seenLabels.add(it.label);
        uniq.push(it);
      }
      if (uniq.length >= 1) {
        bestGroup = uniq;
        bestClusterScore = Math.max(
          95,
          scoreOptionCluster({
            items: uniq,
            containerHint: 'score clipped-box',
          }),
        );
      }
    } else if (scoreGroupSelector) {
      const container = queryOneDeep(document, scoreGroupSelector);
      if (container && isVisible(container, 10, 10)) {
        if (container.tagName === 'INPUT' || container.tagName === 'TEXTAREA' || container.getAttribute('contenteditable') === 'true') {
          // Handled in input discovery with top priority
        } else {
          const items = collectCandidates(container, true);
          if (items.length >= 1) {
            bestGroup = items;
            bestClusterScore = Math.max(80, scoreOptionCluster({
              items,
              containerHint: String(container.className || '') + ' ' + String(container.id || '') + ' score',
            }));
          }
        }
      }
    }

    if (!bestGroup.length && !clipRect) {
      const allItems = collectCandidates(document, false);
      const buckets = new Map();
      for (const item of allItems) {
        let anc = getParentAcrossShadow(item.el);
        for (let depth = 0; depth < 5 && anc && anc.tagName !== 'BODY' && anc.tagName !== 'HTML'; depth++) {
          if (!buckets.has(anc)) buckets.set(anc, []);
          buckets.get(anc).push(item);
          anc = getParentAcrossShadow(anc);
        }
      }

      const vw = window.innerWidth || 1000;
      for (const [anc, list] of buckets.entries()) {
        const uniq = [];
        const seenLabels = new Set();
        for (const it of list) {
          if (uniq.some((u) => u.el === it.el || u.el.contains(it.el) || it.el.contains(u.el))) continue;
          if (seenLabels.has(it.label)) continue;
          seenLabels.add(it.label);
          uniq.push(it);
        }
        if (uniq.length < 2) continue;

        const ancRect = anc.getBoundingClientRect();
        if (ancRect.width > vw * 0.96 && ancRect.height > window.innerHeight * 0.78) continue;

        const win = anc.ownerDocument && anc.ownerDocument.defaultView;
        const ancStyle = win ? win.getComputedStyle(anc) : null;
        const isFixedOrSticky = Boolean(ancStyle && (ancStyle.position === 'fixed' || ancStyle.position === 'sticky'));

        // Gather ancestor class/id/aria + item direct parent class/id + short preceding heading text
        const hintParts = [anc.className, anc.id, anc.getAttribute && anc.getAttribute('aria-label')];
        if (uniq[0] && uniq[0].el) {
          const itemParent = getParentAcrossShadow(uniq[0].el);
          if (itemParent && itemParent !== anc) {
            hintParts.push(itemParent.className, itemParent.id);
          }
        }
        const prevTxt = String(anc.previousElementSibling?.textContent || '').replace(/\\s+/g, ' ').trim();
        if (prevTxt && prevTxt.length <= 24) hintParts.push(prevTxt);
        const gp = getParentAcrossShadow(anc);
        if (gp && gp.tagName !== 'BODY') {
          hintParts.push(gp.className, gp.id);
        }

        // Check geometric size uniformity across buttons (characteristic of scorepads)
        let uniformGrid = false;
        if (uniq.length >= 3) {
          const w0 = uniq[0].rect.width;
          const h0 = uniq[0].rect.height;
          let similarCount = 0;
          for (const u of uniq) {
            if (Math.abs(u.rect.width - w0) <= 22 && Math.abs(u.rect.height - h0) <= 12) {
              similarCount++;
            }
          }
          uniformGrid = similarCount >= uniq.length * 0.75;
        }

        const cScore = scoreOptionCluster({
          items: uniq,
          containerHint: hintParts.filter(Boolean).join(' '),
          isFixedOrSticky,
          leftRatio: vw > 0 ? ancRect.left / vw : 0,
          bottomPx: ancRect.bottom,
          uniformGrid,
        });
        if (cScore > bestClusterScore) {
          bestClusterScore = cScore;
          bestGroup = uniq;
        }
      }

      if (bestClusterScore < 12) {
        bestGroup = [];
        bestClusterScore = -999;
      }
    }

    bestGroup.sort((a, b) => {
      if (a.value !== null && b.value !== null) return a.value - b.value;
      if (a.value !== null) return -1;
      if (b.value !== null) return 1;
      return a.label.localeCompare(b.label, 'zh-CN');
    });

    const scoreOptions = bestGroup.map((it, idx) => {
      const id = frameKey + '-s' + idx;
      it.el.setAttribute('data-cyz-score-id', id);
      return {
        id,
        label: it.label,
        value: it.value,
        selector: buildSelector(it.el),
        frameUrl: location.href,
        ...(it.isFullMark ? { isFullMark: true } : {}),
        ...(it.isZeroMark ? { isZeroMark: true } : {}),
        ...(it.isDelta ? { isDelta: true } : {}),
      };
    });

    // 2. Modern Framework Score Input Discovery (Element-UI, AntD, React, contenteditable)
    const inputCandidates = [];
    const seenInputEls = new Set();

    const tryAddInput = (el, boost) => {
      if (!el || seenInputEls.has(el) || !isVisible(el, 20, 16) || isDisabledEl(el) || el.readOnly) return;
      const type = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
      if (el.tagName === 'INPUT' && /^(?:hidden|checkbox|radio|password|file|button|submit|reset|image)$/.test(type)) {
        return;
      }
      const rect = el.getBoundingClientRect();
      if (clipRect && !intersectsClip(rect)) return;
      if (el.getAttribute('contenteditable') === 'true' && (rect.width > 200 || rect.height > 60)) {
        return;
      }

      const ownAttrs = [
        el.getAttribute('placeholder'),
        el.id,
        el.getAttribute('name'),
        el.getAttribute('aria-label'),
        el.className,
      ].filter(Boolean).join(' ');

      const ancHints = [];
      let cur = el;
      for (let d = 0; d < 3 && cur; d++) {
        const p = getParentAcrossShadow(cur);
        if (!p || p.tagName === 'BODY' || p.tagName === 'HTML') break;
        ancHints.push(p.className, p.id);
        const prev = p.previousElementSibling;
        const prevT = String(prev?.textContent || '').replace(/\\s+/g, ' ').trim();
        if (prevT && prevT.length <= 28) ancHints.push(prevT);
        cur = p;
      }
      const sibPrevT = String(el.previousElementSibling?.textContent || '').replace(/\\s+/g, ' ').trim();
      if (sibPrevT && sibPrevT.length <= 28) ancHints.push(sibPrevT);

      const fullHint = (ownAttrs + ' ' + ancHints.filter(Boolean).join(' ')).trim();
      if (/(?:搜索|查找|账号|用户名|密码|手机|验证码|评语|批注|备注|search|login|user|pass|phone|email|comment|remark|url|keyword|filter)/i.test(fullHint)) {
        return;
      }

      let inScore = (boost || 0) + (clipRect ? 30 : 0);
      const positiveRe = /(?:score|mark|grade|point|fen|分|打分|给分|得分|评分|总分|小题)/i;
      if (positiveRe.test(ownAttrs)) inScore += 18;
      else if (positiveRe.test(fullHint)) inScore += 12;

      const inputMode = String(el.getAttribute('inputmode') || '').toLowerCase();
      if (type === 'number' || inputMode === 'numeric' || inputMode === 'decimal') inScore += 12;

      const isCompact = rect.width >= 24 && rect.width <= 180;
      if (isCompact) inScore += 8;
      if (rect.width > 240 && !positiveRe.test(ownAttrs) && !clipRect) return;
      if (inScore < 15) return;

      seenInputEls.add(el);
      const labelText = (sibPrevT || el.getAttribute('placeholder') || el.getAttribute('aria-label') || ('打分输入框 #' + (inputCandidates.length + 1)))
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, 24);
      inputCandidates.push({
        el,
        inScore,
        label: labelText,
        placeholder: el.getAttribute('placeholder') || '',
      });
    };

    if (scoreGroupSelector) {
      const customTarget = queryOneDeep(document, scoreGroupSelector);
      if (customTarget && (customTarget.tagName === 'INPUT' || customTarget.getAttribute('contenteditable') === 'true')) {
        tryAddInput(customTarget, 50);
      }
    }

    for (const el of queryAllDeep(document, 'input, [contenteditable="true"]')) {
      tryAddInput(el, 0);
    }

    inputCandidates.sort((a, b) => b.inScore - a.inScore);
    const scoreInputs = inputCandidates.map((item, idx) => {
      const id = frameKey + '-in' + idx;
      item.el.setAttribute('data-cyz-input-id', id);
      return {
        id,
        label: item.label,
        placeholder: item.placeholder,
        selector: buildSelector(item.el),
        frameUrl: location.href,
      };
    });

    // 3. Submit / Next Button Discovery
    let submitEl = null;
    let submitLabel = '';
    let submitRank = -1;

    if (submitSelector) {
      const custom = queryOneDeep(document, submitSelector);
      if (custom && isVisible(custom, 10, 10) && !isDisabledEl(custom)) {
        submitEl = custom;
        submitLabel = readCleanLabel(custom).replace(/\\s+/g, '').trim().slice(0, 16) || '已校准提交键';
        submitRank = 200;
      }
    }

    if (!submitEl) {
      const submitRules = [
        { re: /(?:提交并下一份|提交并进入下一份|提交下一份|保存并下一份|打分并下一份|给分并下一份)/, rank: 100 },
        { re: /(?:提交打分|确认打分|提交给分|提交分数|提交成绩|确认给分)/, rank: 92 },
        { re: /^(?:提交|确认提交|给分|保存打分|保存分数)$/, rank: 85 },
        { re: /^(?:下一份|下一张|下一题|下一个|下一卷)$/, rank: 78 },
        { re: /^(?:确定|保存)$/, rank: 50 },
      ];
      for (const el of queryAllDeep(document, 'button, [role="button"], input[type="submit"], input[type="button"], a, span, div')) {
        if (!isVisible(el, 10, 10) || isDisabledEl(el)) continue;
        if (el.children.length > 4) continue;
        if (!isClickable(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 280 || rect.height > 90) continue;
        const rawTxt = readCleanLabel(el)
          .replace(/\\s*[(（\\[]\\s*(?:Enter|Space|回车|空格)\\s*[)）\\]]$/i, '')
          .replace(/\\s+/g, '')
          .trim();
        if (!rawTxt || rawTxt.length > 16) continue;
        if (/^(?:首页|返回|退出|设置|帮助|登录)$/.test(rawTxt)) continue;

        const clipBoost = clipRect && intersectsClip(rect) ? 60 : 0;
        for (const rule of submitRules) {
          const totalRank = rule.rank + clipBoost;
          if (rule.re.test(rawTxt) && totalRank > submitRank) {
            submitRank = totalRank;
            submitEl = el;
            submitLabel = rawTxt;
          }
        }
      }
    }

    let submitButton = null;
    if (submitEl) {
      submitEl.setAttribute('data-cyz-submit-id', frameKey + '-submit');
      submitButton = {
        id: frameKey + '-submit',
        label: submitLabel || '提交',
        selector: buildSelector(submitEl),
        frameUrl: location.href,
      };
    }

    let diagnostics = null;
    if (includeDiagnostics) {
      const btnSamples = [];
      const seenBtnSample = new Set();
      for (const el of queryAllDeep(document, 'button, [role="button"], input[type="button"], input[type="submit"], a, li, td, span, div')) {
        if (!isVisible(el, 10, 10) || el.children.length > 4 || !isClickable(el)) continue;
        const lbl = readCleanLabel(el).replace(/\\s+/g, ' ').trim();
        if (!lbl || lbl.length > 20 || seenBtnSample.has(lbl + '@' + el.tagName)) continue;
        seenBtnSample.add(lbl + '@' + el.tagName);
        btnSamples.push({
          tag: el.tagName.toLowerCase(),
          label: lbl,
          cls: String(el.className || '').slice(0, 48),
        });
        if (btnSamples.length >= 25) break;
      }
      const inSamples = [];
      for (const el of queryAllDeep(document, 'input, [contenteditable="true"]')) {
        if (!isVisible(el, 16, 14)) continue;
        const r = el.getBoundingClientRect();
        inSamples.push({
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || '',
          placeholder: (el.getAttribute('placeholder') || '').slice(0, 20),
          cls: String(el.className || '').slice(0, 48),
          size: Math.round(r.width) + 'x' + Math.round(r.height),
        });
        if (inSamples.length >= 10) break;
      }
      diagnostics = {
        url: location.href,
        origin: location.origin,
        btnSamples,
        inSamples,
      };
    }

    return {
      frameKey,
      frameUrl: location.href,
      clusterScore: bestClusterScore,
      scoreOptions,
      scoreInputs,
      submitButton,
      submitRank,
      diagnostics,
    };
  })()`;
}
