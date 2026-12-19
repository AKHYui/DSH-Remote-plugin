import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../src/config.js';
import { createOps } from '../src/ops.js';
import { startConfigUi } from '../src/web-ui.js';

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

test('resolveConfig supports tlsMode=http and gui storedConfig priority', () => {
  const { config, fatal, sources } = resolveConfig(
    { serverUrl: 'https://profile.example:58443/api/v1/attach', connectorToken: 'p', deviceId: 'pc' },
    { DSH_REMOTE_BRIDGE_DEVICE_ID: 'env-pc' },
    { tlsMode: 'http', serverUrl: 'http://192.168.1.10:8787/api/v1/attach', connectorToken: 'gui-tok' },
  );
  assert.equal(fatal.length, 0);
  assert.equal(config.tlsMode, 'http');
  assert.equal(config.allowInsecure, true);
  assert.equal(config.serverUrl, 'ws://192.168.1.10:8787/api/v1/attach');
  assert.equal(config.connectorToken, 'gui-tok');
  assert.equal(config.deviceId, 'env-pc');
  assert.equal(sources.connectorToken, 'gui');
  assert.equal(sources.deviceId, 'env');
});

test('model.catalog falls back to ctx.llm when gateway lacks session/modelCatalog', async () => {
  const ops = createOps({
    gateway: {
      async invoke() {
        const err = new Error('typert gateway: session/modelCatalog: no active Remote method exports this endpoint');
        err.code = 'gateway/invocation-unavailable';
        throw err;
      },
    },
    config: {},
    log: silentLog,
    llm: {
      async listProviders() {
        return [{ id: 'wb', displayName: 'WB Proxy' }];
      },
      async listModels(id) {
        assert.equal(id, 'wb');
        return [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }];
      },
    },
    agentDefaultModel: {
      currentSelection() {
        return { provider: 'wb', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' };
      },
    },
  });

  const result = await ops.run('model.catalog', {});
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].id, 'wb');
  assert.equal(result.groups[0].name, 'WB Proxy');
  assert.equal(result.groups[0].models[0].id, 'deepseek-v4.1-flash');
  assert.deepEqual(result.default, {
    provider: 'wb',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  });
});

test('startConfigUi serves status and saves validated config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ui-test-'));
  const configFile = join(dir, 'config.json');
  let reloaded = null;

  const ui = startConfigUi({
    host: '127.0.0.1',
    port: 0,
    configFilePath: configFile,
    getStatus: () => ({ link: { state: 'idle' } }),
    onReload: (res) => {
      reloaded = res.config;
    },
    log: silentLog,
  });

  try {
    const baseUrl = await ui.ready;
    assert.ok(baseUrl.startsWith('http://127.0.0.1:'));

    const statusRes = await fetch(`${baseUrl}/api/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.configured, false);

    const saveRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tlsMode: 'http',
        serverUrl: 'http://127.0.0.1:8787/api/v1/attach',
        connectorToken: 'tok-123',
        deviceId: 'test-pc',
      }),
    });
    const saveJson = await saveRes.json();
    assert.equal(saveJson.ok, true);
    assert.equal(reloaded?.deviceId, 'test-pc');
    assert.equal(reloaded?.serverUrl, 'ws://127.0.0.1:8787/api/v1/attach');
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
