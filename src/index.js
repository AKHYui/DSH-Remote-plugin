/**
 * DSH plugin entry.
 *
 * Configuration arrives from the profile patch row (`apply(ctx, config)`) and
 * may be overridden per key by `DSH_REMOTE_BRIDGE_*` environment variables —
 * see `src/config.js`. The environment path is the reliable one for the
 * connector token, which is a secret.
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createBridge } from './bridge.js';
import { defaultConfigFilePath, loadStoredConfig, resolveConfig } from './config.js';
import { createLogger } from './log.js';
import { PROTOCOL_VERSION, evtFrame } from './protocol.js';
import { startConfigUi } from './web-ui.js';

async function loadSchemastery() {
  try {
    return (await import('@deepseek-ai/schemastery')).default;
  } catch {
    /* not in plugin's own node_modules */
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    try {
      const asarPath = join(
        process.resourcesPath,
        'app.asar',
        'dsh',
        'node_modules',
        '@deepseek-ai',
        'schemastery',
        'lib',
        'index.js',
      );
      return (await import(pathToFileURL(asarPath).href)).default;
    } catch {
      /* not running inside packaged DSH */
    }
  }
  return null;
}

let Config;
const z = await loadSchemastery();
if (z) {
  Config = z.object({
    tlsMode: z
      .union([
        z.literal('public').description('公网正规证书 (WSS)'),
        z.literal('self-signed').description('自签 / 私有 CA (WSS)'),
        z.literal('http').description('明文 HTTP / WS (仅内网调试)'),
      ])
      .default('public')
      .description('连接方式与证书模式')
      .volatile(),
    serverUrl: z
      .string()
      .default('')
      .description('中继服务器地址 (例如 wss://relay.example.com:58443/api/v1/attach)')
      .volatile(),
    connectorToken: z
      .string()
      .default('')
      .role('secret')
      .description('连接器令牌 (connectorToken)')
      .volatile(),
    deviceId: z
      .string()
      .default('')
      .description('设备唯一 ID (例如 home-pc)')
      .volatile(),
    deviceName: z
      .string()
      .default('')
      .description('设备显示名称')
      .volatile(),
    tlsCaPem: z
      .string()
      .default('')
      .role('textarea')
      .description('自签 CA 证书 PEM 内容（可直接粘贴）')
      .volatile(),
    tlsCaFile: z
      .string()
      .default('')
      .description('自签 CA 证书文件路径（可选）')
      .volatile(),
    allowInsecureTls: z
      .boolean()
      .default(false)
      .description('允许不安全 TLS（跳过证书校验，仅临时测试用）')
      .volatile(),
    autoConnect: z
      .boolean()
      .default(true)
      .description('插件启动后自动连接中继')
      .volatile(),
    reconnect: z
      .boolean()
      .default(true)
      .description('断线后自动重连')
      .volatile(),
    hideArchivedSessions: z
      .boolean()
      .default(true)
      .description('在手机端隐藏已归档会话')
      .volatile(),
    allowedSessions: z
      .array(z.string())
      .default([])
      .description('允许访问的会话 ID 白名单（留空为全部放行）')
      .volatile(),
    heartbeatMs: z
      .number()
      .min(5000)
      .default(30000)
      .description('心跳保活间隔 (ms，最小 5000)')
      .volatile(),
    approvalTimeoutMs: z
      .number()
      .min(1000)
      .default(90000)
      .description('手机审批超时时间 (ms，最小 1000)')
      .volatile(),
    debugLog: z
      .string()
      .default('')
      .description('诊断日志文件路径（可选）')
      .volatile(),
  }).description('远程桥接 (DSH Remote)');
}

export { Config };

export const name = 'dsh-remote-bridge';

/**
 * Hard dependency: every op is dispatched through the Remote gateway. If this
 * DSH build does not provide it, the plugin stays inert rather than throwing
 * during tree construction.
 */
export const inject = ['typertGateway'];

export const CONFIG_SOURCES = 'Web UI, profile patch row or DSH_REMOTE_BRIDGE_* environment variables';

export function apply(ctx, rawConfig = {}) {
  const configFilePath = defaultConfigFilePath(process.env);
  const initial = resolveConfig(rawConfig, process.env, loadStoredConfig(configFilePath));
  let log = createLogger(initial.config.logLevel);
  let activeBridge = null;
  let stopped = false;

  const startBridge = (resolved) => {
    if (stopped) return;
    log = createLogger(resolved.config.logLevel);

    for (const problem of resolved.problems) {
      if (problem.startsWith('WARNING:')) log.warn(problem.slice('WARNING:'.length).trim());
      else log.error(problem);
    }

    if (resolved.fatal.length > 0) {
      log.warn(
        `waiting for configuration (${resolved.fatal.length} problem(s) above). ` +
          `Configure via Web UI or ${CONFIG_SOURCES}.`,
      );
      return;
    }

    const from = Object.entries(resolved.sources)
      .map(([key, origin]) => `${key}<-${origin}`)
      .join(' ');
    log.info(
      `starting (protocol v${PROTOCOL_VERSION}) deviceId=${resolved.config.deviceId} server=${resolved.config.serverUrl}` +
        (from ? ` [${from}]` : ' [defaults]'),
    );
    if ((resolved.config.allowedSessions ?? []).length > 0) {
      log.info(
        `restricted to ${resolved.config.allowedSessions.length} session(s): ${resolved.config.allowedSessions.join(', ')}`,
      );
    }

    activeBridge = createBridge({
      ctx,
      config: resolved.config,
      log,
      platform: process.platform,
      harness: { version: '0.1.3', node: process.version, gateway: Boolean(ctx?.typertGateway) },
    });
    activeBridge.start();
  };

  startBridge(initial);

  let uiHandle = null;
  if (initial.config.configUiEnabled === true) {
    uiHandle = startConfigUi({
      host: initial.config.configUiHost || '127.0.0.1',
      port: initial.config.configUiPort || 18443,
      rawConfig,
      env: process.env,
      configFilePath,
      getStatus: () => (activeBridge ? activeBridge.status() : { link: { state: 'unconfigured' } }),
      onReload: (nextResolved) => {
        if (activeBridge) {
          try {
            activeBridge.stop('reloaded from Web UI');
          } catch (error) {
            log.error(`stop before reload failed: ${error.message}`);
          }
          activeBridge = null;
        }
        startBridge(nextResolved);
      },
      log,
    });
  }

  const stop = (reason) => {
    if (stopped) return;
    stopped = true;
    log.info(`stopping (${reason})`);
    if (activeBridge) {
      try {
        activeBridge.stop(reason);
      } catch (error) {
        log.error(`shutdown failed: ${error.message}`);
      }
      activeBridge = null;
    }
    if (uiHandle) {
      void uiHandle.close();
      uiHandle = null;
    }
  };

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => stop('context disposed'));
  } else if (typeof ctx?.on === 'function') {
    ctx.on('dispose', () => stop('context disposed'));
  }

  return () => stop('disposer called');
}

export { createBridge } from './bridge.js';
export { resolveConfig } from './config.js';
export { PROTOCOL_VERSION };
export { evtFrame };
