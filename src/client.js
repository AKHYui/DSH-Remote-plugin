window.__ModuleLoader__.load({
  id: 'dsh-remote-bridge',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    function inferMode(cfg) {
      if (cfg.tlsMode === 'public' || cfg.tlsMode === 'self-signed' || cfg.tlsMode === 'http') {
        return cfg.tlsMode;
      }
      const url = String(cfg.serverUrl || '');
      if (url.startsWith('http://') || url.startsWith('ws://') || cfg.allowInsecure) return 'http';
      if (cfg.tlsCaFile || cfg.tlsCaPem || cfg.allowInsecureTls) return 'self-signed';
      return 'public';
    }

    function normalizeUrl(raw, mode) {
      let v = String(raw || '').trim();
      if (!v) return '';
      if (!/^[a-zA-Z]+:\/\//.test(v)) {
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

    const cardStyle = {
      border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.22))',
      borderRadius: '12px',
      padding: '16px',
      marginBottom: '14px',
      background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,0.05))',
    };

    const inputStyle = {
      width: '100%',
      padding: '8px 10px',
      borderRadius: '8px',
      border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.28))',
      background: 'var(--dsw-alias-bg-primary, transparent)',
      color: 'inherit',
      fontSize: '13px',
      boxSizing: 'border-box',
    };

    const labelStyle = {
      display: 'block',
      fontSize: '12px',
      fontWeight: 600,
      marginBottom: '5px',
      opacity: 0.88,
    };

    function RemoteBridgeSection(props) {
      const form = props.form;
      const subscribe = React.useCallback(
        (cb) => (form ? form.subscribe(cb) : () => {}),
        [form],
      );
      const getSnapshot = React.useCallback(
        () => (form ? form.getSnapshot() : { status: 'unavailable', value: {}, writable: false }),
        [form],
      );
      const snap = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      const val = (snap && snap.value) || {};
      const userLayer = (snap && snap.user) || {};
      const tokenSet = Boolean(val.connectorToken) || Object.prototype.hasOwnProperty.call(userLayer, 'connectorToken');

      const [tlsMode, setTlsMode] = React.useState(() => inferMode(val));
      const [serverUrl, setServerUrl] = React.useState(() => String(val.serverUrl || ''));
      const [connectorToken, setConnectorToken] = React.useState('');
      const [deviceId, setDeviceId] = React.useState(() => String(val.deviceId || ''));
      const [deviceName, setDeviceName] = React.useState(() => String(val.deviceName || ''));
      const [tlsCaPem, setTlsCaPem] = React.useState(() => String(val.tlsCaPem || ''));
      const [tlsCaFile, setTlsCaFile] = React.useState(() => String(val.tlsCaFile || ''));
      const [allowInsecureTls, setAllowInsecureTls] = React.useState(() => Boolean(val.allowInsecureTls));
      const [autoConnect, setAutoConnect] = React.useState(() => val.autoConnect !== false);
      const [reconnect, setReconnect] = React.useState(() => val.reconnect !== false);
      const [hideArchived, setHideArchived] = React.useState(() => val.hideArchivedSessions !== false);
      const [allowedSessions, setAllowedSessions] = React.useState(() =>
        Array.isArray(val.allowedSessions) ? val.allowedSessions.join(', ') : '',
      );
      const [saving, setSaving] = React.useState(false);
      const [feedback, setFeedback] = React.useState(null);

      React.useEffect(() => {
        if (!snap || !snap.value) return;
        const v = snap.value;
        setTlsMode(inferMode(v));
        setServerUrl(String(v.serverUrl || ''));
        setDeviceId(String(v.deviceId || ''));
        setDeviceName(String(v.deviceName || ''));
        setTlsCaPem(String(v.tlsCaPem || ''));
        setTlsCaFile(String(v.tlsCaFile || ''));
        setAllowInsecureTls(Boolean(v.allowInsecureTls));
        setAutoConnect(v.autoConnect !== false);
        setReconnect(v.reconnect !== false);
        setHideArchived(v.hideArchivedSessions !== false);
        setAllowedSessions(Array.isArray(v.allowedSessions) ? v.allowedSessions.join(', ') : '');
      }, [snap && snap.revision]);

      async function onSave() {
        if (!form) {
          setFeedback({ ok: false, text: '配置表单尚未就绪' });
          return;
        }
        setSaving(true);
        setFeedback(null);
        try {
          const ops = [
            { op: 'set', path: ['tlsMode'], value: tlsMode },
            { op: 'set', path: ['serverUrl'], value: normalizeUrl(serverUrl, tlsMode) },
            { op: 'set', path: ['deviceId'], value: deviceId.trim() },
            { op: 'set', path: ['deviceName'], value: deviceName.trim() || deviceId.trim() },
            { op: 'set', path: ['tlsCaPem'], value: tlsCaPem.trim() },
            { op: 'set', path: ['tlsCaFile'], value: tlsCaFile.trim() },
            { op: 'set', path: ['allowInsecureTls'], value: tlsMode === 'self-signed' ? allowInsecureTls : false },
            { op: 'set', path: ['autoConnect'], value: autoConnect },
            { op: 'set', path: ['reconnect'], value: reconnect },
            { op: 'set', path: ['hideArchivedSessions'], value: hideArchived },
            {
              op: 'set',
              path: ['allowedSessions'],
              value: allowedSessions
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            },
          ];
          if (connectorToken.trim()) {
            ops.push({ op: 'set', path: ['connectorToken'], value: connectorToken.trim() });
          }
          const accepted = await form.mutate(ops);
          if (accepted === false) {
            setFeedback({ ok: false, text: 'Host 拒绝了此次配置修改，请检查填写内容' });
          } else {
            setConnectorToken('');
            setFeedback({ ok: true, text: '已保存并实时生效' });
          }
        } catch (err) {
          setFeedback({ ok: false, text: '保存失败: ' + (err && err.message ? err.message : String(err)) });
        } finally {
          setSaving(false);
        }
      }

      const modeBtn = (mode, title, desc) => {
        const active = tlsMode === mode;
        return h(
          'button',
          {
            type: 'button',
            onClick: () => setTlsMode(mode),
            style: {
              flex: 1,
              textAlign: 'left',
              padding: '10px 12px',
              borderRadius: '10px',
              cursor: 'pointer',
              border: active
                ? '1.5px solid var(--dsw-alias-accent-primary, #10a37f)'
                : '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.25))',
              background: active ? 'rgba(16,163,127,0.10)' : 'transparent',
              color: 'inherit',
            },
          },
          h('div', { style: { fontSize: '13px', fontWeight: 600 } }, title),
          h('div', { style: { fontSize: '11px', opacity: 0.72, marginTop: '2px' } }, desc),
        );
      };

      const checkRow = (checked, onChange, label) =>
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', margin: '6px 0', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked, onChange: (e) => onChange(e.target.checked) }),
          h('span', null, label),
        );

      return h(
        'div',
        { style: { paddingBottom: '24px' } },
        h('div', { style: { fontSize: '18px', fontWeight: 600, marginBottom: '4px' } }, '远程桥接 (DSH Remote)'),
        h(
          'div',
          { style: { fontSize: '12.5px', opacity: 0.72, marginBottom: '16px' } },
          '配置桌面端主动连接中继服务器的方式，保存后立即写入 profile 并热生效。',
        ),

        h(
          'div',
          { style: cardStyle },
          h('div', { style: { fontSize: '13.5px', fontWeight: 600, marginBottom: '10px' } }, '1. 连接方式与证书'),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' } },
            modeBtn('public', '公网正规证书', 'WSS · 系统信任库'),
            modeBtn('self-signed', '自签 / 私有 CA', 'WSS · 粘贴或指定 CA'),
            modeBtn('http', '明文 HTTP / WS', '仅限内网 / 本地调试'),
          ),
          tlsMode === 'http'
            ? h(
                'div',
                {
                  style: {
                    padding: '9px 11px',
                    borderRadius: '8px',
                    fontSize: '12px',
                    background: 'rgba(245, 158, 11, 0.14)',
                    border: '1px solid rgba(245, 158, 11, 0.4)',
                  },
                },
                '警告：明文 WS/HTTP 模式下令牌与会话内容不会加密，请仅在可信局域网或本机调试中使用。',
              )
            : null,
          tlsMode === 'self-signed'
            ? h(
                'div',
                { style: { marginTop: '10px' } },
                h('div', { style: { marginBottom: '10px' } },
                  h('label', { style: labelStyle }, 'CA 证书内容（PEM 格式，可直接粘贴）'),
                  h('textarea', {
                    value: tlsCaPem,
                    onChange: (e) => setTlsCaPem(e.target.value),
                    placeholder: '-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----',
                    rows: 3,
                    style: { ...inputStyle, fontFamily: 'monospace', fontSize: '11.5px', resize: 'vertical' },
                  }),
                ),
                h('div', { style: { marginBottom: '8px' } },
                  h('label', { style: labelStyle }, '或指定本地 CA 证书文件路径（可选）'),
                  h('input', {
                    type: 'text',
                    value: tlsCaFile,
                    onChange: (e) => setTlsCaFile(e.target.value),
                    placeholder: '例如 E:/DSH-Remote/DSH-Remote-backend/certs/ca.crt',
                    style: inputStyle,
                  }),
                ),
                checkRow(allowInsecureTls, setAllowInsecureTls, '允许不安全 TLS（跳过证书校验，仅临时测试用）'),
              )
            : null,
        ),

        h(
          'div',
          { style: cardStyle },
          h('div', { style: { fontSize: '13.5px', fontWeight: 600, marginBottom: '10px' } }, '2. 中继与设备身份'),
          h('div', { style: { marginBottom: '10px' } },
            h('label', { style: labelStyle }, '中继地址 (serverUrl)'),
            h('input', {
              type: 'text',
              value: serverUrl,
              onChange: (e) => setServerUrl(e.target.value),
              placeholder: tlsMode === 'http' ? 'ws://127.0.0.1:8787/api/v1/attach' : 'wss://relay.example.com:58443/api/v1/attach',
              style: inputStyle,
            }),
          ),
          h('div', { style: { marginBottom: '10px' } },
            h('label', { style: labelStyle }, tokenSet ? '连接器令牌（已配置，留空保持不变）' : '连接器令牌 (connectorToken)'),
            h('input', {
              type: 'password',
              value: connectorToken,
              onChange: (e) => setConnectorToken(e.target.value),
              placeholder: tokenSet ? '••••••••（留空不修改）' : '填写 issue-connector 签发的令牌',
              style: inputStyle,
            }),
          ),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' } },
            h('div', null,
              h('label', { style: labelStyle }, '设备 ID (deviceId)'),
              h('input', {
                type: 'text',
                value: deviceId,
                onChange: (e) => setDeviceId(e.target.value),
                placeholder: 'home-pc',
                style: inputStyle,
              }),
            ),
            h('div', null,
              h('label', { style: labelStyle }, '设备显示名称'),
              h('input', {
                type: 'text',
                value: deviceName,
                onChange: (e) => setDeviceName(e.target.value),
                placeholder: 'home-pc',
                style: inputStyle,
              }),
            ),
          ),
        ),

        h(
          'div',
          { style: cardStyle },
          h('div', { style: { fontSize: '13.5px', fontWeight: 600, marginBottom: '8px' } }, '3. 行为选项'),
          checkRow(autoConnect, setAutoConnect, '插件启动后自动连接中继'),
          checkRow(reconnect, setReconnect, '断线后自动指数退避重连'),
          checkRow(hideArchived, setHideArchived, '在手机端隐藏已归档会话'),
          h('div', { style: { marginTop: '8px' } },
            h('label', { style: labelStyle }, '会话白名单（逗号分隔，留空为全部放行）'),
            h('input', {
              type: 'text',
              value: allowedSessions,
              onChange: (e) => setAllowedSessions(e.target.value),
              placeholder: 'session-1, session-2',
              style: inputStyle,
            }),
          ),
        ),

        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '12px' } },
          h(
            'button',
            {
              type: 'button',
              disabled: saving,
              onClick: onSave,
              style: {
                padding: '9px 18px',
                borderRadius: '9px',
                border: 0,
                background: 'var(--dsw-alias-accent-primary, #10a37f)',
                color: '#fff',
                fontWeight: 600,
                fontSize: '13px',
                cursor: saving ? 'not-allowed' : 'pointer',
                opacity: saving ? 0.6 : 1,
              },
            },
            saving ? '保存中…' : '保存并应用',
          ),
          feedback
            ? h(
                'span',
                {
                  style: {
                    fontSize: '12.5px',
                    color: feedback.ok ? '#10a37f' : '#ef4444',
                  },
                },
                feedback.text,
              )
            : null,
        ),
      );
    }

    const inject = ['slots', 'configForms'];

    function apply(ctx) {
      const form = ctx.configForms.get('remote-bridge');
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'remote-bridge',
            order: 60,
            label: () => '远程桥接',
            inject: () => ({ form }),
          },
          RemoteBridgeSection,
        ),
      );
    }

    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
