import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, clipboard, nativeImage, safeStorage } from 'electron';

// Keep headless/occluded macOS compositor responsive for screenshot capture
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const projectRoot = path.resolve(import.meta.dirname, '..');
const shotsDir = path.join(projectRoot, 'test-results', 'zhixue-check');
fs.rmSync(shotsDir, { recursive: true, force: true });
fs.mkdirSync(shotsDir, { recursive: true });

// Minimal valid 1x1 PNG buffer (we can also reuse app icon if present, so image gate passes trivially)
const appIconPath = path.join(projectRoot, 'build', 'icon.png');
const samplePngBuffer = fs.existsSync(appIconPath)
  ? fs.readFileSync(appIconPath)
  : Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAASklEQVR42u3PMREAAAgEIDD/oS2Bz4ZgJ7VqVQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAdcW7YEBAYQ0f3oAAAAASUVORK5CYII=',
      'base64',
    );

// Server B: Cross-origin marking iframe (different port -> strictly cross-origin!)
const iframeHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>跨域子框架网阅页面</title>
  <style>
    body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:#fff; color:#0f172a; padding:16px; display:flex; gap:16px; }
    .sheet { flex:1; border:2px dashed #94a3b8; border-radius:10px; padding:18px; min-height:260px; }
    .panel { width:260px; border:1px solid #cbd5e1; border-radius:10px; padding:12px; display:flex; flex-direction:column; gap:12px; }
    .score-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:6px; }
    .score-key { border:1px solid #cbd5e1; border-radius:8px; background:#f8fafc; padding:6px 4px; cursor:pointer; display:flex; flex-direction:column; align-items:center; }
    .score-key .val { font-size:14px; font-weight:700; }
    .score-key small { font-size:10px; color:#64748b; }
    .score-key.active { background:#059669; color:#fff; border-color:#059669; }
    .score-key.active small { color:#d1fae5; }
    .el-input__inner { width:100%; box-sizing:border-box; height:32px; border:1px solid #cbd5e1; border-radius:6px; padding:0 8px; }
    .submit-btn { height:38px; border:none; border-radius:8px; background:#2563eb; color:#fff; font-weight:700; cursor:pointer; }
  </style>
</head>
<body>
  <div class="sheet">
    <h3 id="paper-title">跨域 iframe 答卷 #1</h3>
    <p>解：由牛顿第二定律 F = ma，得 a = 4 m/s²。</p>
  </div>
  <div class="panel grade-panel">
    <div id="board-host"></div>
    <div>
      <div style="font-size:12px;color:#475569;margin-bottom:4px;">当前小题得分</div>
      <div class="el-input" style="width:110px;">
        <input class="el-input__inner" type="text" />
      </div>
    </div>
    <button class="submit-btn" id="submit-next" type="button">提交并下一份 (Enter)</button>
    <div id="frame-status" style="font-size:12px;color:#059669;">等待评分</div>
  </div>
  <script>
    window.__frameState = { paper: 1, lastScore: '', submittedCount: 0, rebuildCount: 0, inputVal: '' };
    const host = document.getElementById('board-host');
    const input = document.querySelector('.el-input__inner');
    const status = document.getElementById('frame-status');
    input.addEventListener('input', () => {
      window.__frameState.inputVal = input.value;
    });

    function renderBoard() {
      // Rebuild entire DOM subtree (wiping data-cyz-* markers cleanly, simulating Vue/React re-render!)
      host.innerHTML = '';
      const grid = document.createElement('div');
      grid.className = 'score-grid';
      const items = [
        { val: '0', key: 'F0' },
        { val: '0.5', key: 'Alt+1' },
        { val: '1', key: 'F1' },
        { val: '1.5', key: 'K1' },
        { val: '2', key: 'F2' },
        { val: '3\\n快捷键3', key: '快捷键3', text: '3', tip: '快捷键3' },
        { val: '满分(6)', key: 'F9' },
      ];
      items.forEach((it) => {
        const btn = document.createElement('div');
        btn.setAttribute('role', 'button');
        btn.className = 'score-key';
        btn.innerHTML = '<span class="val">' + (it.text || it.val) + '</span><small class="hotkey">' + it.key + '</small>';
        btn.addEventListener('click', () => {
          grid.querySelectorAll('.score-key').forEach((x) => x.classList.remove('active'));
          btn.classList.add('active');
          window.__frameState.lastScore = it.text || it.val;
          input.value = it.val === '满分(6)' ? '6' : (it.text || it.val);
          window.__frameState.inputVal = input.value;
          status.textContent = '已选中：' + window.__frameState.lastScore;
        });
        grid.appendChild(btn);
      });
      host.appendChild(grid);
    }
    renderBoard();

    document.getElementById('submit-next').addEventListener('click', () => {
      window.__frameState.submittedCount += 1;
      window.__frameState.paper += 1;
      window.__frameState.rebuildCount += 1;
      document.getElementById('paper-title').textContent = '跨域 iframe 答卷 #' + window.__frameState.paper;
      status.textContent = '已提交，切换到第 ' + window.__frameState.paper + ' 份';
      input.value = '';
      renderBoard();
    });
  </script>
</body>
</html>`;

const serverB = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(iframeHtml);
});
await new Promise((r) => serverB.listen(0, '127.0.0.1', r));
const portB = serverB.address().port;

let lastVisionPayload = '';
const serverA = http.createServer((req, res) => {
  if (req.url === '/cross-origin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>模拟智学网跨域嵌帧页</title>
  <style>
    body { margin:0; font-family:system-ui,sans-serif; background:#f1f5f9; display:flex; flex-direction:column; height:100vh; }
    .top-bar { display:flex; align-items:center; justify-content:space-between; padding:8px 14px; background:#fff; border-bottom:1px solid #e2e8f0; }
    .el-pagination { display:flex; gap:4px; }
    .el-pagination button { min-width:26px; height:26px; border:1px solid #cbd5e1; background:#fff; border-radius:4px; cursor:pointer; }
    .noise { display:flex; gap:8px; font-size:12px; color:#64748b; }
    iframe { flex:1; border:none; width:100%; }
  </style>
</head>
<body>
  <div class="top-bar">
    <div class="noise"><span>第3题</span><span>1/45</span><span>30%</span></div>
    <div class="el-pagination">
      ${Array.from({ length: 12 }, (_, i) => `<button type="button">${i + 1}</button>`).join('')}
    </div>
  </div>
  <iframe id="marking-iframe" src="http://127.0.0.1:${portB}/marking-frame"></iframe>
</body>
</html>`);
    return;
  }

  if (req.url === '/shadow-table') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Shadow DOM + 表格打分页</title></head>
<body style="margin:0;padding:24px;font-family:system-ui,sans-serif;background:#f8fafc;">
  <h3>Web Component Shadow DOM 阅卷页</h3>
  <cyz-shadow-scorer id="scorer"></cyz-shadow-scorer>
  <script>
    window.__shadowState = { score: '', submitted: false };
    class ShadowScorer extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = \`
          <style>
            .score-pad { background:#fff; padding:16px; border-radius:10px; border:1px solid #cbd5e1; display:inline-flex; flex-direction:column; gap:10px; }
            table { border-collapse:collapse; }
            td { width:44px; height:36px; border:1px solid #cbd5e1; text-align:center; cursor:pointer; font-weight:700; }
            td.sel { background:#059669; color:#fff; }
            button { height:34px; border:none; border-radius:6px; background:#0284c7; color:#fff; font-weight:700; cursor:pointer; }
          </style>
          <div class="score-pad">
            <table><tr><td>0</td><td>2</td><td>4</td><td>6</td></tr></table>
            <button type="button" id="sub">提交打分(Enter)</button>
          </div>
        \`;
        const tds = Array.from(root.querySelectorAll('td'));
        tds.forEach((td) => td.addEventListener('click', () => {
          tds.forEach((x) => x.classList.remove('sel'));
          td.classList.add('sel');
          window.__shadowState.score = td.textContent.trim();
        }));
        root.getElementById('sub').addEventListener('click', () => {
          window.__shadowState.submitted = true;
        });
      }
    }
    customElements.define('cyz-shadow-scorer', ShadowScorer);
  </script>
</body>
</html>`);
    return;
  }

  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastVisionPayload = body;
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = {};
      }
      const modelName = String(parsed.model || '');

      // Simulate PaddleOCR-VL failing quickly so E2E verifies immediate OCR error visibility
      // while VLM restored text + scoring continue gracefully without hanging!
      if (/paddleocr/i.test(modelName)) {
        assert.ok(
          Number(parsed.max_tokens || 0) <= 4096,
          'PaddleOCR-VL request max_tokens must be <= 4096',
        );
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: '模拟 OCR 网关 500 报错（测试即时可见报错）' } }));
        return;
      }

      const serialized = JSON.stringify(parsed.messages || []);
      let replyJson;
      if (serialized.includes('盲识图复原员')) {
        replyJson = {
          restoredText: '① 由动能定理 W = 1/2 mv²（2分）\n② F = ma = 6 N（2分）',
          formulas: ['W = 1/2 mv²', 'F = ma'],
          legibility: 'clear',
          legibilityNote: '手写字迹清晰可辨',
        };
      } else if (serialized.includes('得分点采纳评审器')) {
        let judgeCriteria = [];
        try {
          const judgeInput = JSON.parse(String(parsed.messages?.[1]?.content || '{}'));
          judgeCriteria = Array.isArray(judgeInput.criteria) ? judgeInput.criteria : [];
        } catch {
          judgeCriteria = [];
        }
        const mockRows = [
          { status: 'full', suggestedScore: '2', quote: 'W = 1/2 mv²', reason: '已写出动能定理表达式' },
          { status: 'full', suggestedScore: '2', quote: 'F = ma = 6 N', reason: '计算得到 F = 6 N' },
          { status: 'none', suggestedScore: '0', quote: '', reason: '未求出位移 x = 8 m' },
        ];
        replyJson = {
          adoptions: judgeCriteria.map((c, idx) => ({
            criterionId: c.criterionId,
            ...(mockRows[idx] || { status: 'none', suggestedScore: '0', quote: '', reason: '未作答' }),
          })),
          overallComment: '前两步正确，缺少第三问求解过程',
        };
      } else {
        replyJson = {
          questionText: '如图所示，质量 m = 2kg 的物体在恒力 F 作用下从静止开始加速运动…',
          knowledgePoints: ['动能定理', '牛顿第二定律'],
          referenceAnswer:
            '① 由动能定理 W = 1/2 mv² - 0（2分）\n② 结合牛顿第二定律 F = ma 得 F = 6 N（2分）\n③ 求得位移 x = 8 m（2分）',
          criteria: [
            { unitLabel: '第1问', unitMax: '6', description: '列出动能定理表达式', maxScore: '2', stepScore: '1' },
            { unitLabel: '第1问', unitMax: '6', description: '由牛顿第二定律求 F = 6 N', maxScore: '2', stepScore: '1' },
            { unitLabel: '第1问', unitMax: '6', description: '解得最终位移 x = 8 m', maxScore: '2', stepScore: '1' },
          ],
        };
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify(replyJson),
              },
            },
          ],
        }),
      );
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('ok');
});
await new Promise((r) => serverA.listen(0, '127.0.0.1', r));
const portA = serverA.address().port;

process.env.CYZ_DISABLE_STARTUP_UPDATE = '1';

let asyncKeychainCalls = 0;
if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
  const orig = safeStorage.isAsyncEncryptionAvailable.bind(safeStorage);
  safeStorage.isAsyncEncryptionAvailable = (...args) => {
    asyncKeychainCalls += 1;
    return orig(...args);
  };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-zhixue-e2e-'));
const tmpUserData = path.join(tmpRoot, 'userData');
const tmpVault = path.join(tmpRoot, 'vault');
fs.mkdirSync(tmpUserData, { recursive: true });
fs.mkdirSync(tmpVault, { recursive: true });
app.setPath('userData', tmpUserData);
fs.writeFileSync(
  path.join(tmpUserData, 'preferences.json'),
  JSON.stringify({
    themeId: 'studio-light',
    vaultPath: tmpVault,
    sidebarCollapsed: false,
    recentVaults: [tmpVault],
  }),
);

const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('uncaughtException', (e) => errors.push(`[main:uncaughtException] ${e?.stack || e}`));
process.on('unhandledRejection', (r) => errors.push(`[main:unhandledRejection] ${r}`));

async function capture(win, name) {
  await win.webContents.executeJavaScript(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))))`,
  );
  const img = await win.webContents.capturePage();
  const out = path.join(shotsDir, name);
  fs.writeFileSync(out, img.toPNG());
  console.log(`[ZHIXUE SHOT] ${name} (${img.getSize().width}x${img.getSize().height})`);
}

let attached = false;
app.on('browser-window-created', (_ev, win) => {
  win.webContents.on('console-message', (details) => {
    const level = typeof details === 'object' && details !== null ? details.level : 'info';
    const message = typeof details === 'object' && details !== null ? details.message : String(details);
    if (level === 'error' || /uncaught|failed|error/i.test(message)) {
      errors.push(`[renderer:${level}] ${message}`);
    }
  });
  win.webContents.on('render-process-gone', (_e, d) => errors.push(`[renderer:gone] ${JSON.stringify(d)}`));
  if (attached) return;
  attached = true;

  win.webContents.once('did-finish-load', async () => {
    try {
      await sleep(900);
      // 1. Seed mock Vision OpenAI endpoint + PaddleOCR-VL OCR endpoint via real IPC
      await win.webContents.executeJavaScript(`window.workbenchApi.ai.saveConfig({
        general: { provider: 'custom', url: 'http://127.0.0.1:${portA}/v1', model: 'mock-vision-vl', key: 'mock-key' },
        vision: { mode: 'inherit', url: '', model: '' },
        judge: { mode: 'inherit', url: '', model: '' },
        ocr: { mode: 'vision-model', url: 'http://127.0.0.1:${portA}/v1', model: 'PaddlePaddle/PaddleOCR-VL-1.5', key: 'mock-key' },
      })`);

      // Load demo class so main workspace opens cleanly, then enter 智学网伴侣
      const hasDemoBtn = await win.webContents.executeJavaScript(
        `Boolean(Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('一键载入演示班级')))`,
      );
      if (hasDemoBtn) {
        await win.webContents.executeJavaScript(
          `Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('一键载入演示班级')).click()`,
        );
        await sleep(1100);
      }

      // Pre-seed a saved ROI on cross-origin origin BEFORE opening 智学网伴侣 to confirm
      // stale historical ROI is NEVER auto-drawn just by entering marking mode!
      await win.webContents.executeJavaScript(`window.workbenchApi.zhixue.saveSiteProfile({
        url: 'http://127.0.0.1:${portA}/cross-origin',
        roi: { x: 16, y: 16, width: 280, height: 180 },
      })`);

      await win.webContents.executeJavaScript(`(() => {
        const btn = Array.from(document.querySelectorAll('aside button')).find((b) => (b.textContent || '').includes('智学网伴侣'));
        if (!btn) throw new Error('智学网伴侣 sidebar button not found');
        btn.click();
      })()`);
      await sleep(750);

      // Navigate WebContentsView to cross-origin iframe test page
      const crossUrl = `http://127.0.0.1:${portA}/cross-origin`;
      await win.webContents.executeJavaScript(`(() => {
        const input = document.querySelector('main form input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(crossUrl)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('main form button[type="submit"]').click();
      })()`);
      await sleep(1200);

      const childView = win.contentView.children[0];
      const staleDrawnOnEntry = await childView.webContents.executeJavaScript(
        `Boolean(document.getElementById('__cyz_roi_frame__'))`,
      );
      assert.equal(staleDrawnOnEntry, false, 'Must NOT auto-draw saved ROI on entering marking mode');

      // Step 1: Click 「沿用上次答题区」 -> confirm preview & green overlay appear -> Next to Step 2
      await win.webContents.executeJavaScript(`(() => {
        const btn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('沿用上次答题区'));
        if (!btn) throw new Error('沿用上次答题区 button not found on Step 1');
        btn.click();
      })()`);
      await sleep(600);
      const drawnAfterExplicitReuse = await childView.webContents.executeJavaScript(
        `Boolean(document.getElementById('__cyz_roi_frame__'))`,
      );
      assert.equal(drawnAfterExplicitReuse, true, 'Green ROI highlight must draw after explicit confirmation');

      await win.webContents.executeJavaScript(`(() => {
        const nextBtn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('下一步：框选得分区'));
        if (!nextBtn) throw new Error('Step 1 -> Step 2 button not found');
        nextBtn.click();
      })()`);
      await sleep(300);

      // Step 2: Trigger 全页自动探测 across mainFrame + cross-origin iframe
      await win.webContents.executeJavaScript(`(() => {
        const btn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('全页自动探测'));
        if (!btn) throw new Error('全页自动探测 button not found on Step 2');
        btn.click();
      })()`);
      await sleep(600);

      const crossCheck = await win.webContents.executeJavaScript(`(() => {
        const text = document.body.innerText;
        const buttons = Array.from(document.querySelectorAll('main button')).map((b) => (b.textContent || '').replace(/\\s+/g, ' ').trim());
        return {
          hasCount: text.includes('已爬取 7 个分值'),
          hasSubmit: text.includes('提交并下一份'),
          hasHalf: buttons.includes('0.5'),
          hasFull: buttons.includes('满分(6)'),
          ignoredPager12: !buttons.includes('12'),
        };
      })()`);
      assert.equal(crossCheck.hasCount, true, 'Must crawl 7 score options across cross-origin iframe');
      assert.equal(crossCheck.hasSubmit, true, 'Must detect 提交并下一份 in cross-origin iframe');
      assert.equal(crossCheck.hasHalf, true, 'Must crawl 0.5 decimal score button');
      assert.equal(crossCheck.hasFull, true, 'Must crawl 满分(6) button');
      assert.equal(crossCheck.ignoredPager12, true, 'Must NOT confuse top 1..12 pagination buttons as scores');

      // Test clicking "3" on Step 2 preview AND jumping to Grade view to test applyScore + SPA self-heal
      await win.webContents.executeJavaScript(`(() => {
        const gradeTab = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').trim().startsWith('开始批阅'));
        gradeTab.click();
      })()`);
      await sleep(250);
      await win.webContents.executeJavaScript(`(() => {
        const b3 = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').trim() === '3');
        if (!b3) throw new Error('Score 3 option button not found');
        b3.click();
      })()`);
      await sleep(250);
      await win.webContents.executeJavaScript(`(() => {
        const sub = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('打分并提交'));
        sub.click();
      })()`);
      await sleep(550);

      const subFrame = childView.webContents.mainFrame.framesInSubtree.find((f) => f.url.includes(String(portB)));
      assert.ok(subFrame, 'Cross-origin subframe must exist in framesInSubtree');
      const frameAfterFirst = await subFrame.executeJavaScript('window.__frameState');
      assert.equal(frameAfterFirst.lastScore, '3', 'Must click score 3 in cross-origin iframe');
      assert.equal(frameAfterFirst.submittedCount, 1, 'Must click submit button in cross-origin iframe');
      assert.equal(frameAfterFirst.rebuildCount, 1, 'Iframe rebuilt DOM after submit');

      // Now DOM markers were wiped by rebuild! Click "满分(6)" WITHOUT re-crawling -> test auto-heal!
      await win.webContents.executeJavaScript(`(() => {
        const bFull = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').trim() === '满分(6)');
        if (!bFull) throw new Error('Score 满分(6) button not found');
        bFull.click();
      })()`);
      await sleep(550);
      const frameAfterHeal = await subFrame.executeJavaScript('window.__frameState');
      assert.equal(frameAfterHeal.lastScore, '满分(6)', 'Must self-heal after SPA DOM rebuild and click 满分(6)');

      // Also verify diagnosePage works cleanly across cross-origin frames
      const diagText = await win.webContents.executeJavaScript(`window.workbenchApi.zhixue.diagnosePage()`);
      assert.ok(diagText.includes('活跃 Frame 数: 2'), 'diagnosePage must inspect both main & cross-origin frames');
      await capture(win, '01-cross-origin-crawled.png');

      // Switch back to Step 2 and reuse saved ROI after origin change check for Shadow DOM page
      await win.webContents.executeJavaScript(`(() => {
        const step2Btn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('② 得分区'));
        step2Btn.click();
      })()`);
      await sleep(200);

      // 3. Test Shadow DOM + table cell marking page on Step 2
      const shadowUrl = `http://127.0.0.1:${portA}/shadow-table`;
      await win.webContents.executeJavaScript(`(() => {
        const input = document.querySelector('main form input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(shadowUrl)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('main form button[type="submit"]').click();
      })()`);
      await sleep(950);
      await win.webContents.executeJavaScript(`(() => {
        const btn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('全页自动探测'));
        if (!btn) throw new Error('全页自动探测 button not found for shadow-table');
        btn.click();
      })()`);
      await sleep(550);
      const shadowCheck = await win.webContents.executeJavaScript(`(() => {
        const t = document.body.innerText;
        return t.includes('已爬取 4 个分值') && t.includes('提交打分');
      })()`);
      assert.equal(shadowCheck, true, 'Must crawl Shadow DOM table score cells & shadow submit button');

      // Switch to Grade view, click 4 + submit
      await win.webContents.executeJavaScript(`(() => {
        const gradeTab = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').trim().startsWith('开始批阅'));
        gradeTab.click();
      })()`);
      await sleep(200);
      await win.webContents.executeJavaScript(`(() => {
        const b4 = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').trim() === '4');
        b4.click();
      })()`);
      await sleep(250);
      await win.webContents.executeJavaScript(`(() => {
        const sub = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('打分并提交'));
        sub.click();
      })()`);
      await sleep(500);
      const shadowDomState = await childView.webContents.executeJavaScript('window.__shadowState');
      assert.equal(shadowDomState.score, '4', 'Must click Shadow DOM table cell 4');
      assert.equal(shadowDomState.submitted, true, 'Must click Shadow DOM submit button');
      await capture(win, '02-shadow-table-crawled.png');

      // 4. Test Step 3 (Question + Reference Answer images) & Step 4 (AI Knowledge Points + Criteria)
      const clipImg = nativeImage.createFromBuffer(samplePngBuffer);
      assert.equal(clipImg.isEmpty(), false, 'Sample PNG for clipboard must decode cleanly');
      const electronMod = await import('electron');
      if (typeof clipboard.write === 'function' && typeof electronMod.ClipboardItem === 'function') {
        await clipboard.write([
          new electronMod.ClipboardItem({
            'image/png': new Blob([clipImg.toPNG()], { type: 'image/png' }),
          }),
        ]);
      }

      // Open Step 3 directly from top stepper pill
      await win.webContents.executeJavaScript(`(() => {
        const step3Btn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('③ 题与答案'));
        if (!step3Btn) throw new Error('③ 题与答案 step button not found');
        step3Btn.click();
      })()`);
      await sleep(250);

      // Verify empty quick-rubric badge accurately reads 待填答案 (NOT 已就绪)
      const emptyBadgeOk = await win.webContents.executeJavaScript(`(() => {
        const text = document.querySelector('main')?.innerText || '';
        return text.includes('待填答案');
      })()`);
      assert.equal(emptyBadgeOk, true, 'Empty quick rubric badge must show 待填答案 instead of 已就绪');

      // Verify pasting images into BOTH 原题 textarea and 参考答案 textarea, then trigger Step 4 AI breakdown!
      await win.webContents.executeJavaScript(`(() => {
        const bytes = new Uint8Array(${JSON.stringify(Array.from(samplePngBuffer))});
        const qTa = Array.from(document.querySelectorAll('main textarea')).find((el) => (el.placeholder || '').includes('粘贴原题'));
        const rTa = Array.from(document.querySelectorAll('main textarea')).find((el) => (el.placeholder || '').includes('粘贴参考答案'));
        if (!qTa || !rTa) throw new Error('Question or reference answer textarea not found on Step 3');

        const qDt = new DataTransfer();
        qDt.items.add(new File([bytes], 'question-clipboard.png', { type: 'image/png' }));
        qTa.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: qDt }));

        const rDt = new DataTransfer();
        rDt.items.add(new File([bytes], 'answer-clipboard.png', { type: 'image/png' }));
        rTa.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: rDt }));
      })()`);
      await sleep(450);

      // Click 「下一步：AI 识别考点并拆得分点」 to enter Step 4 & invoke breakdown
      await win.webContents.executeJavaScript(`(() => {
        const nextBtn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('AI 识别考点并拆得分点'));
        if (!nextBtn) throw new Error('AI 识别考点并拆得分点 button not found');
        nextBtn.click();
      })()`);

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const ok = await win.webContents.executeJavaScript(`(() => {
          const t = document.body.innerText;
          const inputs = Array.from(document.querySelectorAll('main input')).map((i) => i.value || '');
          return (
            inputs.some((v) => v.includes('列出动能定理表达式')) &&
            t.includes('动能定理') &&
            t.includes('牛顿第二定律') &&
            t.includes('3个得分点')
          );
        })()`);
        if (ok) break;
        await sleep(200);
      }

      const step4Check = await win.webContents.executeJavaScript(`(() => {
        const t = document.body.innerText;
        const inputs = Array.from(document.querySelectorAll('main input')).map((i) => i.value || '');
        return {
          hasKp1: t.includes('动能定理'),
          hasKp2: t.includes('牛顿第二定律'),
          hasPoint1: inputs.some((v) => v.includes('列出动能定理表达式')),
          hasPoint3: inputs.some((v) => v.includes('解得最终位移')),
          hasSummaryBadge: t.includes('3个得分点') && t.includes('满分6分'),
        };
      })()`);
      assert.equal(step4Check.hasKp1, true, 'Step 4 must display extracted knowledgePoint 动能定理');
      assert.equal(step4Check.hasKp2, true, 'Step 4 must display extracted knowledgePoint 牛顿第二定律');
      assert.equal(step4Check.hasPoint1, true, 'Must extract rubric criterion #1 from pasted image');
      assert.equal(step4Check.hasPoint3, true, 'Must extract rubric criterion #3 from pasted image');
      assert.equal(step4Check.hasSummaryBadge, true, 'Badge must summarize 3个得分点 · 满分6分');
      assert.ok(lastVisionPayload.includes('data:image/png;base64,'), 'Main AI proxy must receive pasted image_url');

      // Switch back to Step 3 briefly to confirm pasted question/answer thumbnails survived, then proceed to Grade view
      const thumbsCheck = await win.webContents.executeJavaScript(`(() => {
        const step3Btn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('③ 题与答案'));
        step3Btn.click();
        return true;
      })()`);
      assert.equal(thumbsCheck, true);
      await sleep(200);
      const imgCheck = await win.webContents.executeJavaScript(`(() => {
        const qThumb = document.querySelector('main img[alt="原题图片 1"]');
        const rThumb = document.querySelector('main img[alt="参考答案图片 1"]');
        return {
          hasQThumb: Boolean(qThumb && qThumb.src.startsWith('data:image/png;base64,')),
          hasRThumb: Boolean(rThumb && rThumb.src.startsWith('data:image/png;base64,')),
        };
      })()`);
      assert.equal(imgCheck.hasQThumb, true, 'Pasted original question thumbnail must render and stay mounted');
      assert.equal(imgCheck.hasRThumb, true, 'Pasted reference answer thumbnail must render and stay mounted');
      await capture(win, '03-rubric-paste-image.png');

      // Jump to Step 4 -> click 「完成配置，进入批阅」 -> run dual-model blind scan + scoring!
      await win.webContents.executeJavaScript(`(() => {
        const step4Btn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('④ 考点细则'));
        step4Btn.click();
      })()`);
      await sleep(200);
      await win.webContents.executeJavaScript(`(() => {
        const doneBtn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('完成配置，进入批阅'));
        if (!doneBtn) throw new Error('完成配置，进入批阅 button not found');
        doneBtn.click();
      })()`);
      await sleep(250);

      // Run AI grading and verify Stage 3 OCR 500 error surfaces IMMEDIATELY while VLM + Scoring still succeed!
      await win.webContents.executeJavaScript(`(() => {
        const runBtn = Array.from(document.querySelectorAll('main button')).find((b) => (b.textContent || '').includes('单次抓图'));
        if (!runBtn) throw new Error('单次抓图 → AI 识图判分 button not found');
        runBtn.click();
      })()`);

      const gradeDeadline = Date.now() + 10000;
      while (Date.now() < gradeDeadline) {
        const done = await win.webContents.executeJavaScript(`(() => {
          const t = document.body.innerText;
          return t.includes('已写出动能定理表达式') && t.includes('辅助 OCR 交叉检验失败');
        })()`);
        if (done) break;
        await sleep(200);
      }

      const gradeCheck = await win.webContents.executeJavaScript(`(() => {
        const t = document.body.innerText;
        const scanBox = Array.from(document.querySelectorAll('main textarea')).find((el) => (el.placeholder || '').includes('AI 识图后'));
        return {
          hasRestoredText: Boolean(scanBox && scanBox.value.includes('动能定理')),
          hasCriterionReason: t.includes('已写出动能定理表达式'),
          hasOcrErrorVisible: t.includes('辅助 OCR 交叉检验失败'),
          hasMonitorCard: t.includes('双模型交叉检验执行监控') && t.includes('③ 辅助 OCR 交叉检验'),
        };
      })()`);
      assert.equal(gradeCheck.hasRestoredText, true, 'Stage 2 VLM restored text must still populate when OCR fails');
      assert.equal(gradeCheck.hasCriterionReason, true, 'Stage 4 scoring must still complete when OCR fails');
      assert.equal(gradeCheck.hasOcrErrorVisible, true, 'OCR failure must surface immediately in inline error banner');
      assert.equal(gradeCheck.hasMonitorCard, true, '4-stage pipeline monitor card must stay visible');
      await capture(win, '04-grade-dual-model-ocr-error.png');

      // Also directly verify main-process readClipboardImage IPC works cleanly in Electron 45
      const clipReadRes = await win.webContents.executeJavaScript(`window.workbenchApi.readClipboardImage()`);
      assert.ok(clipReadRes && clipReadRes.dataUrl.startsWith('data:image/png;base64,'), 'Electron 45 clipboard image reader must return valid PNG dataUrl');

      assert.equal(asyncKeychainCalls, 0, 'Must never trigger passive macOS Keychain prompts');
      assert.equal(errors.length, 0, `Unexpected runtime errors:\n${errors.join('\n')}`);
      console.log('[ZHIXUE PASS] 4-step workflow, Cross-origin/Shadow crawler, question+answer image breakdown, and immediate OCR error surfacing passed with 0 errors!');
      serverA.close();
      serverB.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      app.exit(0);
    } catch (err) {
      console.error('[ZHIXUE FAIL]', err);
      if (errors.length) console.error('[CAPTURED ERRORS]\n' + errors.join('\n'));
      serverA.close();
      serverB.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      app.exit(1);
    }
  });
});

await import(pathToFileURL(path.join(projectRoot, 'out/main/index.js')).toString());
