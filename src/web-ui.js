/**
 * Built-in local Web GUI for configuring dsh-remote-bridge without editing
 * profile YAML files by hand. Zero runtime dependencies.
 */

import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';

import {
  defaultConfigFilePath,
  loadStoredConfig,
  resolveConfig,
  saveStoredConfig,
} from './config.js';

function readBody(req, limitBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 8) return '********';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

function healthzUrlFromServerUrl(serverUrl, tlsMode) {
  const parsed = new URL(serverUrl);
  if (tlsMode === 'http' || parsed.protocol === 'ws:') parsed.protocol = 'http:';
  else parsed.protocol = 'https:';
  parsed.pathname = '/healthz';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function probeRelay({ serverUrl, tlsMode, tlsCaFile, tlsCaPem, allowInsecureTls }) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(healthzUrlFromServerUrl(serverUrl, tlsMode));
    } catch (error) {
      resolve({ ok: false, error: `无效的中继地址: ${error.message}` });
      return;
    }

    const isHttps = target.protocol === 'https:';
    const options = {
      method: 'GET',
      timeout: 8000,
    };

    if (isHttps) {
      options.rejectUnauthorized = !allowInsecureTls;
      const pemParts = [];
      if (tlsCaPem && tlsCaPem.trim()) pemParts.push(tlsCaPem.trim());
      if (tlsCaFile && tlsCaFile.trim()) {
        try {
          pemParts.push(readFileSync(tlsCaFile.trim(), 'utf8'));
        } catch (error) {
          resolve({ ok: false, error: `无法读取 CA 文件 ${tlsCaFile}: ${error.message}` });
          return;
        }
      }
      if (pemParts.length > 0) {
        options.ca = pemParts.join('\n');
      }
    }

    const client = isHttps ? https : http;
    const req = client.request(target, options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let health = null;
        try {
          health = JSON.parse(raw);
        } catch {
          /* non-json */
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ ok: true, status: res.statusCode, health, url: target.toString() });
        } else {
          resolve({
            ok: false,
            status: res.statusCode,
            error: `HTTP ${res.statusCode}: ${raw.slice(0, 200)}`,
          });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('连接超时 (8s)'));
    });
    req.on('error', (error) => {
      resolve({ ok: false, error: error.message });
    });
    req.end();
  });
}

const HTML_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DSH Remote Bridge 配置中心</title>
  <style>
    :root {
      --bg: #f6f7f9; --card: #ffffff; --text: #111827; --muted: #6b7280;
      --border: #e5e7eb; --accent: #10a37f; --accent-dark: #0e8a6b;
      --warn-bg: #fffbeb; --warn-border: #fde68a; --warn-text: #92400e;
      --err-bg: #fef2f2; --err-border: #fecaca; --err-text: #991b1b;
      --ok-bg: #ecfdf5; --ok-border: #a7f3d0; --ok-text: #065f46;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg); color: var(--text); line-height: 1.5;
    }
    .wrap { max-width: 760px; margin: 28px auto; padding: 0 16px 48px; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
    h1 { font-size: 20px; margin: 0; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 2px; }
    .badge {
      padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 600;
      border: 1px solid var(--border); background: var(--card); white-space: nowrap;
    }
    .badge.ok { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }
    .badge.warn { background: var(--warn-bg); border-color: var(--warn-border); color: var(--warn-text); }
    .badge.bad { background: var(--err-bg); border-color: var(--err-border); color: var(--err-text); }
    .card {
      background: var(--card); border: 1px solid var(--border); border-radius: 14px;
      padding: 20px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(0,0,0,0.03);
    }
    .card h2 { font-size: 15px; margin: 0 0 14px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    @media (max-width: 640px) { .grid { grid-template-columns: 1fr; } }
    .field { margin-bottom: 14px; }
    .field label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 5px; }
    .hint { font-size: 12px; color: var(--muted); margin-top: 4px; }
    input[type="text"], input[type="password"], input[type="number"], textarea {
      width: 100%; padding: 9px 11px; border: 1px solid var(--border); border-radius: 9px;
      font-size: 13px; font-family: inherit; background: #fff;
    }
    textarea { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; min-height: 88px; resize: vertical; }
    .modes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 14px; }
    @media (max-width: 640px) { .modes { grid-template-columns: 1fr; } }
    .mode-card {
      border: 1.5px solid var(--border); border-radius: 10px; padding: 11px 12px; cursor: pointer;
      transition: border-color .15s, background .15s;
    }
    .mode-card.active { border-color: var(--accent); background: #f0fdf9; }
    .mode-card input { display: none; }
    .mode-title { font-size: 13px; font-weight: 600; }
    .mode-desc { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
    .check { display: flex; align-items: center; gap: 8px; font-size: 13px; margin: 8px 0; cursor: pointer; }
    .banner {
      padding: 10px 13px; border-radius: 9px; font-size: 12.5px; margin-bottom: 14px;
      border: 1px solid var(--border); display: none;
    }
    .banner.show { display: block; }
    .banner.warn { background: var(--warn-bg); border-color: var(--warn-border); color: var(--warn-text); }
    .banner.bad { background: var(--err-bg); border-color: var(--err-border); color: var(--err-text); }
    .banner.ok { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    button {
      border: 0; border-radius: 9px; padding: 10px 18px; font-size: 13px; font-weight: 600;
      cursor: pointer; transition: opacity .15s;
    }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: var(--accent-dark); }
    .btn-secondary { background: #fff; color: var(--text); border: 1px solid var(--border); }
    details summary { cursor: pointer; font-size: 13px; font-weight: 600; color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div>
        <h1>DSH Remote Bridge 配置中心</h1>
        <div class="sub">保存后立即热生效，无需手动修改 YAML 或重启 DeepSeek Harness</div>
      </div>
      <div id="statusBadge" class="badge">加载中…</div>
    </div>

    <div id="feedback" class="banner"></div>

    <div class="card">
      <h2>1. 连接模式与证书</h2>
      <div class="modes" id="modeGroup">
        <label class="mode-card" data-mode="public">
          <input type="radio" name="tlsMode" value="public" />
          <div class="mode-title">公网正规证书</div>
          <div class="mode-desc">WSS · Let's Encrypt / 系统 CA</div>
        </label>
        <label class="mode-card" data-mode="self-signed">
          <input type="radio" name="tlsMode" value="self-signed" />
          <div class="mode-title">自签 / 私有 CA</div>
          <div class="mode-desc">WSS · 粘贴或指定 CA 证书</div>
        </label>
        <label class="mode-card" data-mode="http">
          <input type="radio" name="tlsMode" value="http" />
          <div class="mode-title">明文 HTTP / WS</div>
          <div class="mode-desc">仅限内网 / 本地调试</div>
        </label>
      </div>

      <div id="httpWarn" class="banner warn">
        注意：明文 WS/HTTP 模式下，连接器令牌与会话流量将不经过加密传输，请仅在可信局域网或本机调试时使用。
      </div>

      <div id="selfSignedBox" style="display:none;">
        <div class="field">
          <label for="tlsCaPem">CA 证书内容（PEM 格式，推荐直接粘贴）</label>
          <textarea id="tlsCaPem" placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----"></textarea>
        </div>
        <div class="field">
          <label for="tlsCaFile">或指定本地 CA 证书文件路径（可选）</label>
          <input id="tlsCaFile" type="text" placeholder="例如 E:/DSH-Remote/DSH-Remote-backend/certs/ca.crt" />
        </div>
        <label class="check">
          <input id="allowInsecureTls" type="checkbox" />
          <span>允许不安全 TLS（跳过证书校验，仅建议在临时测试时勾选）</span>
        </label>
      </div>
    </div>

    <div class="card">
      <h2>2. 中继服务器与设备身份</h2>
      <div class="field">
        <label for="serverUrl">中继服务器地址</label>
        <input id="serverUrl" type="text" placeholder="wss://relay.example.com:58443/api/v1/attach" />
        <div class="hint">可填写 https:// / wss:// / http:// 地址（如缺失路径会自动补全 /api/v1/attach）</div>
      </div>
      <div class="field">
        <label for="connectorToken">连接器令牌（connectorToken）</label>
        <input id="connectorToken" type="password" placeholder="已配置时留空表示保持当前令牌不变" />
        <div class="hint" id="tokenHint">在中继服务器通过 issue-connector 签发</div>
      </div>
      <div class="grid">
        <div class="field">
          <label for="deviceId">设备 ID（唯一标识）</label>
          <input id="deviceId" type="text" placeholder="home-pc" />
        </div>
        <div class="field">
          <label for="deviceName">设备显示名称</label>
          <input id="deviceName" type="text" placeholder="home-pc" />
        </div>
      </div>
    </div>

    <div class="card">
      <details>
        <summary>3. 高级选项</summary>
        <div style="margin-top:14px;">
          <label class="check"><input id="autoConnect" type="checkbox" /><span>插件启动后自动连接中继</span></label>
          <label class="check"><input id="reconnect" type="checkbox" /><span>断线后自动指数退避重连</span></label>
          <label class="check"><input id="hideArchivedSessions" type="checkbox" /><span>在手机端隐藏已归档的会话</span></label>
          <div class="grid" style="margin-top:10px;">
            <div class="field">
              <label for="heartbeatMs">心跳间隔 (ms，最小 5000)</label>
              <input id="heartbeatMs" type="number" min="5000" step="1000" />
            </div>
            <div class="field">
              <label for="approvalTimeoutMs">手机审批超时 (ms，最小 1000)</label>
              <input id="approvalTimeoutMs" type="number" min="1000" step="1000" />
            </div>
          </div>
          <div class="field">
            <label for="allowedSessions">允许访问的会话白名单（逗号分隔，留空为全部放行）</label>
            <input id="allowedSessions" type="text" placeholder="session-1, session-2" />
          </div>
          <div class="field">
            <label for="debugLog">诊断日志文件路径（可选）</label>
            <input id="debugLog" type="text" placeholder="例如 E:/DSH-Remote/.tools/dsh-remote-bridge.log" />
          </div>
        </div>
      </details>
    </div>

    <div class="actions">
      <button id="testBtn" class="btn-secondary" type="button">测试中继连接</button>
      <button id="saveBtn" class="btn-primary" type="button">保存并立即生效</button>
    </div>
    <div class="hint mono" id="fileHint" style="margin-top:12px;"></div>
  </div>

  <script>
    const $ = (id) => document.getElementById(id);
    let currentTokenSet = false;

    function selectedMode() {
      const el = document.querySelector('input[name="tlsMode"]:checked');
      return el ? el.value : 'public';
    }

    function setMode(mode) {
      document.querySelectorAll('.mode-card').forEach((card) => {
        const m = card.getAttribute('data-mode');
        const radio = card.querySelector('input');
        const active = m === mode;
        radio.checked = active;
        card.classList.toggle('active', active);
      });
      $('selfSignedBox').style.display = mode === 'self-signed' ? 'block' : 'none';
      $('httpWarn').classList.toggle('show', mode === 'http');
    }

    document.querySelectorAll('.mode-card').forEach((card) => {
      card.addEventListener('click', () => setMode(card.getAttribute('data-mode')));
    });

    function showFeedback(kind, text) {
      const box = $('feedback');
      box.className = 'banner show ' + kind;
      box.textContent = text;
    }

    function normalizeAttachUrl(raw, mode) {
      let v = (raw || '').trim();
      if (!v) return '';
      if (!/^[a-zA-Z]+:\\/\\//.test(v)) {
        v = (mode === 'http' ? 'ws://' : 'wss://') + v;
      }
      try {
        const u = new URL(v);
        if (mode === 'http') {
          if (u.protocol === 'https:' || u.protocol === 'wss:') u.protocol = 'ws:';
        } else {
          if (u.protocol === 'http:' || u.protocol === 'ws:') u.protocol = 'wss:';
        }
        if (!u.pathname || u.pathname === '/') u.pathname = '/api/v1/attach';
        return u.toString();
      } catch {
        return v;
      }
    }

    function collectPayload() {
      const mode = selectedMode();
      const tokenVal = $('connectorToken').value.trim();
      return {
        tlsMode: mode,
        serverUrl: normalizeAttachUrl($('serverUrl').value, mode),
        connectorToken: tokenVal || undefined,
        deviceId: $('deviceId').value.trim(),
        deviceName: $('deviceName').value.trim(),
        tlsCaPem: $('tlsCaPem').value.trim(),
        tlsCaFile: $('tlsCaFile').value.trim(),
        allowInsecureTls: $('allowInsecureTls').checked,
        allowInsecure: mode === 'http',
        autoConnect: $('autoConnect').checked,
        reconnect: $('reconnect').checked,
        hideArchivedSessions: $('hideArchivedSessions').checked,
        heartbeatMs: Number($('heartbeatMs').value) || 30000,
        approvalTimeoutMs: Number($('approvalTimeoutMs').value) || 90000,
        allowedSessions: $('allowedSessions').value.split(',').map((s) => s.trim()).filter(Boolean),
        debugLog: $('debugLog').value.trim(),
      };
    }

    async function refreshStatus() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();
        const badge = $('statusBadge');
        const linkState = data.link?.state || 'unconfigured';
        if (linkState === 'ready') {
          badge.className = 'badge ok';
          badge.textContent = '已连接 (' + (data.config.deviceId || 'online') + ')';
        } else if (linkState === 'connecting' || linkState === 'handshaking') {
          badge.className = 'badge warn';
          badge.textContent = '正在连接…';
        } else if (!data.configured) {
          badge.className = 'badge warn';
          badge.textContent = '待配置';
        } else {
          badge.className = 'badge bad';
          badge.textContent = '未连接: ' + (data.link?.terminalReason || linkState);
        }
        return data;
      } catch (e) {
        $('statusBadge').className = 'badge bad';
        $('statusBadge').textContent = 'UI 服务异常';
        return null;
      }
    }

    async function init() {
      const data = await refreshStatus();
      if (!data) return;
      const c = data.config;
      setMode(c.tlsMode || 'public');
      $('serverUrl').value = c.serverUrl || '';
      currentTokenSet = Boolean(c.hasConnectorToken);
      $('tokenHint').textContent = currentTokenSet
        ? '当前已配置令牌 (' + c.connectorTokenMasked + ')，留空表示不修改'
        : '必填：在中继服务器通过 issue-connector 签发';
      $('deviceId').value = c.deviceId || '';
      $('deviceName').value = c.deviceName || '';
      $('tlsCaPem').value = c.tlsCaPem || '';
      $('tlsCaFile').value = c.tlsCaFile || '';
      $('allowInsecureTls').checked = Boolean(c.allowInsecureTls);
      $('autoConnect').checked = c.autoConnect !== false;
      $('reconnect').checked = c.reconnect !== false;
      $('hideArchivedSessions').checked = c.hideArchivedSessions !== false;
      $('heartbeatMs').value = c.heartbeatMs || 30000;
      $('approvalTimeoutMs').value = c.approvalTimeoutMs || 90000;
      $('allowedSessions').value = (c.allowedSessions || []).join(', ');
      $('debugLog').value = c.debugLog || '';
      $('fileHint').textContent = '配置文件路径: ' + data.configFilePath;
      setInterval(refreshStatus, 4000);
    }

    $('testBtn').addEventListener('click', async () => {
      $('testBtn').disabled = true;
      showFeedback('warn', '正在测试中继连接…');
      try {
        const res = await fetch('/api/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(collectPayload()),
        });
        const data = await res.json();
        if (data.ok) {
          showFeedback('ok', '中继可达 (' + data.url + ')：v' + (data.health?.version || '?') + '，在线桌面 ' + (data.health?.devices?.online ?? 0));
        } else {
          showFeedback('bad', '连接测试失败：' + (data.error || '未知错误'));
        }
      } catch (e) {
        showFeedback('bad', '测试请求失败：' + e.message);
      } finally {
        $('testBtn').disabled = false;
      }
    });

    $('saveBtn').addEventListener('click', async () => {
      $('saveBtn').disabled = true;
      showFeedback('warn', '正在保存并应用配置…');
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(collectPayload()),
        });
        const data = await res.json();
        if (data.ok) {
          $('connectorToken').value = '';
          showFeedback('ok', '配置已保存并热生效！');
          await refreshStatus();
        } else {
          showFeedback('bad', '配置校验失败：' + (data.fatal || [data.error]).join('；'));
        }
      } catch (e) {
        showFeedback('bad', '保存失败：' + e.message);
      } finally {
        $('saveBtn').disabled = false;
      }
    });

    init();
  </script>
</body>
</html>`;

export function startConfigUi({
  host = '127.0.0.1',
  port = 18443,
  rawConfig = {},
  env = process.env,
  configFilePath = defaultConfigFilePath(env),
  getStatus = () => ({}),
  onReload = () => {},
  log,
}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(HTML_PAGE);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const stored = loadStoredConfig(configFilePath);
      const { config, fatal, sources } = resolveConfig(rawConfig, env, stored);
      const runtime = getStatus() || {};
      sendJson(res, 200, {
        ok: true,
        configured: fatal.length === 0,
        configFilePath,
        sources,
        config: {
          ...config,
          connectorToken: '',
          hasConnectorToken: Boolean(config.connectorToken),
          connectorTokenMasked: maskToken(config.connectorToken),
        },
        ...runtime,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/test') {
      try {
        const body = await readBody(req);
        if (!body.serverUrl) {
          sendJson(res, 400, { ok: false, error: '请先填写中继服务器地址' });
          return;
        }
        const result = await probeRelay(body);
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      try {
        const body = await readBody(req);
        const existingStored = loadStoredConfig(configFilePath);
        const existingResolved = resolveConfig(rawConfig, env, existingStored).config;

        const nextStored = {
          ...existingStored,
          tlsMode: body.tlsMode ?? existingStored.tlsMode ?? '',
          serverUrl: body.serverUrl ?? existingStored.serverUrl ?? '',
          connectorToken: body.connectorToken || existingStored.connectorToken || existingResolved.connectorToken || '',
          deviceId: body.deviceId ?? existingStored.deviceId ?? '',
          deviceName: body.deviceName ?? existingStored.deviceName ?? '',
          tlsCaPem: body.tlsCaPem ?? '',
          tlsCaFile: body.tlsCaFile ?? '',
          allowInsecureTls: Boolean(body.allowInsecureTls),
          allowInsecure: body.tlsMode === 'http' || Boolean(body.allowInsecure),
          autoConnect: body.autoConnect !== false,
          reconnect: body.reconnect !== false,
          hideArchivedSessions: body.hideArchivedSessions !== false,
          heartbeatMs: Number(body.heartbeatMs) || 30000,
          approvalTimeoutMs: Number(body.approvalTimeoutMs) || 90000,
          allowedSessions: Array.isArray(body.allowedSessions) ? body.allowedSessions : [],
          debugLog: body.debugLog ?? '',
        };

        const check = resolveConfig(rawConfig, env, nextStored);
        if (check.fatal.length > 0) {
          sendJson(res, 400, { ok: false, fatal: check.fatal });
          return;
        }

        saveStoredConfig(configFilePath, nextStored);
        onReload(check);
        sendJson(res, 200, { ok: true, problems: check.problems });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  });

  let actualPort = port;
  const listenPromise = new Promise((resolve) => {
    server.on('error', (error) => {
      if (error.code === 'EADDRINUSE' && actualPort !== 0) {
        actualPort = 0;
        server.listen(0, host);
      } else {
        log?.warn?.(`config Web UI failed to start: ${error.message}`);
        resolve(null);
      }
    });
    server.on('listening', () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : actualPort;
      const url = `http://${host}:${boundPort}`;
      log?.info?.(`configuration Web UI listening at ${url}`);
      resolve(url);
    });
    server.listen(actualPort, host);
  });

  return {
    server,
    ready: listenPromise,
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
