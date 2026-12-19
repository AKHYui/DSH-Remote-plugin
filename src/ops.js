/**
 * Op dispatch onto the DSH Remote gateway.
 *
 * Every op is mapped to one exact `namespace.method` pair from `OP_TABLE`;
 * nothing else can be reached from the relay.
 */

import { readFileSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ERROR, LOCAL_OPS, OP_TABLE, STREAM_OPS } from './protocol.js';

export class OpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OpError';
    this.code = code;
  }
}

/** Extract the session a request targets, when it names one. */
export function targetedSessionId(op, args = {}) {
  if (typeof args.sessionId === 'string') return args.sessionId;
  const address = args.address;
  if (address && typeof address === 'object') {
    if (typeof address.sessionId === 'string') return address.sessionId;
    if (typeof address.childSessionId === 'string') return address.childSessionId;
    if (typeof address.parentSessionId === 'string') return address.parentSessionId;
  }
  return undefined;
}

function mapGatewayError(error, signal) {
  if (error instanceof OpError) return error;
  if (signal?.aborted || error?.name === 'AbortError') {
    return new OpError(ERROR.CANCELLED, 'cancelled');
  }
  const code = typeof error?.code === 'string' && error.code ? error.code : undefined;
  const message = error?.message ? String(error.message) : String(error);
  return new OpError(ERROR.REMOTE_ERROR, code ? `${code}: ${message}` : message);
}

/**
 * Wrap a request object in the Remote's declared parameter name.
 *
 * The typert gateway validates argument keys against the descriptor and rejects
 * anything that does not match, so this must mirror DSH exactly. Methods with no
 * declared parameters receive an empty object.
 *
 * Some Remotes declare **several** wire parameters rather than one request
 * object — `userQuestions.answer` takes `agentId`, `callId` and `request`. Those
 * entries list their wire names in `wires`, and the caller supplies a map keyed
 * by wire name, which is passed through (reduced to the declared keys, so an
 * extra field cannot leak in).
 */
export function wireArgs(entry, args) {
  if (Array.isArray(entry.wires)) {
    const source = args ?? {};
    const out = {};
    for (const wire of entry.wires) {
      if (Object.prototype.hasOwnProperty.call(source, wire)) out[wire] = source[wire];
    }
    return out;
  }
  if (!entry.param) return {};
  return { [entry.param]: args ?? {} };
}

export function createOps({
  gateway,
  config,
  log,
  harness = {},
  connection = null,
  llm = null,
  agentDefaultModel = null,
  getService = null,
}) {
  const startedAt = Date.now();
  let gatewayFailureLogged = false;
  let peer = null;

  /**
   * The in-process Peer this plugin's gateway calls speak for.
   *
   * DSH 0.2 changed `typertGateway.invoke`/`stream` from a direct Host API into
   * the wire gateway: every request now carries a `PeerScope`, and the gateway
   * reads `peer.signal` before dispatching. Without one the first call dies with
   * `Cannot read properties of undefined (reading 'signal')` — which the phone
   * sees as a `remote_error` on `session.list`.
   *
   * `ctx.connection.createPeer` is the documented way for a Host plugin to get
   * an independent in-process Peer. It is resolved lazily through `ctx.get`
   * because the service may not be active yet when the plugin loads, and old
   * builds do not have it at all: there, no peer is added and the old direct
   * gateway contract still works.
   */
  function connectionService() {
    try {
      return typeof connection === 'function' ? connection() : connection;
    } catch (error) {
      log.debug(`connection service unavailable: ${error.message}`);
      return null;
    }
  }

  function ownerPeer() {
    if (peer !== null) {
      // A disposed Peer can never speak again; a fresh one is cheaper than a
      // permanently broken bridge if the connection service restarted.
      const aborted = peer.signal?.aborted === true || peer.disposed === true;
      if (!aborted) return peer;
      peer = null;
    }
    const service = connectionService();
    if (!service || typeof service.createPeer !== 'function') return null;
    try {
      peer = service.createPeer({ principal: { kind: 'owner' }, interactions: 'none' });
      return peer;
    } catch (error) {
      log.warn(`could not create an in-process Peer: ${error.message}`);
      return null;
    }
  }

  /** A gateway request in the shape the running DSH understands. */
  function gatewayRequest(entry, args, signal) {
    const request = {
      namespace: entry.namespace,
      method: entry.method,
      args,
      signal,
    };
    const scope = ownerPeer();
    if (scope !== null) request.peer = scope;
    return request;
  }

  function dispose() {
    const scope = peer;
    peer = null;
    if (scope === null) return;
    try {
      // Owning contexts dispose this too; `dispose()` is idempotent.
      void scope.dispose?.();
    } catch (error) {
      log.debug(`peer dispose failed: ${error.message}`);
    }
  }

  /**
   * How long to wait for the Workspace baseline before giving up on it.
   *
   * The frame is produced synchronously by the Host, so this only ever bites when
   * the gateway itself is wedged — and then a session list that arrives without
   * archived filtering beats one that never arrives.
   */
  const WORKSPACE_BASELINE_TIMEOUT_MS = 2_500;

  function sessionAllowed(sessionId) {
    const allow = config.allowedSessions ?? [];
    if (allow.length === 0) return true;
    if (!sessionId) return false;
    return allow.includes(String(sessionId));
  }

  function assertSessionAllowed(op, args) {
    const sessionId = targetedSessionId(op, args);
    if (sessionId !== undefined && !sessionAllowed(sessionId)) {
      throw new OpError(
        ERROR.SESSION_NOT_ALLOWED,
        `session ${sessionId} is not in allowedSessions for this desktop`,
      );
    }
  }

  function filterList(value) {
    const allow = config.allowedSessions ?? [];
    if (allow.length === 0 || !value || typeof value !== 'object') return value;
    if (!Array.isArray(value.items)) return value;
    return { ...value, items: value.items.filter((item) => sessionAllowed(item?.sessionId)) };
  }

  /**
   * The Sessions the desktop has archived.
   *
   * `session.list` hands them out like any other row, and the phone cannot tell:
   * the archived set lives in the Host's Workspace registry and is published only
   * as the **first frame** of `workspace.follow`
   * (`{type:'baseline', value:{items, archivedSessionIds, pinnedSessionIds}}`).
   * One frame is all this needs, so the stream is read once and closed again —
   * which also keeps archiving immediate, because there is no cache to go stale.
   *
   * Returns `null` whenever the set cannot be read (no streaming gateway, an
   * error, a timeout, a build without the Workspace feed). Every caller then
   * behaves exactly as it did before: show everything. An unavailable archived
   * list must not cost the phone its session list.
   *
   * @returns {Promise<Set<string>|null>} archived Session ids.
   */
  async function archivedSessionIds(signal) {
    if (!gateway || typeof gateway.stream !== 'function') return null;

    const controller = new AbortController();
    const forward = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', forward, { once: true });
    }

    let timer = null;
    try {
      const iterable = await gateway.stream(
        gatewayRequest({ namespace: 'workspace', method: 'follow' }, {}, controller.signal),
      );

      const read = (async () => {
        for await (const frame of iterable) {
          if (frame && frame.type === 'baseline') {
            const ids = frame.value?.archivedSessionIds ?? [];
            return new Set(ids.map(String));
          }
        }
        return null;
      })();
      // The race below may already have answered by the time this settles, so a
      // late rejection must not surface as an unhandled one.
      read.catch(() => {});

      // Racing rather than relying on the abort: a stream that ignores its signal
      // would otherwise hang `session.list`, and a phone waiting on a frozen
      // session list is a far worse failure than a list that shows archived rows.
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), WORKSPACE_BASELINE_TIMEOUT_MS);
      });
      return await Promise.race([read, timeout]);
    } catch (error) {
      log.debug(`workspace.follow baseline unavailable: ${error.message}`);
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', forward);
      // Leaving the loop already closes the DSH stream; aborting also covers the
      // path where the very first `await` is what we are unwinding from.
      controller.abort();
    }
  }

  /** Drops archived rows from a `session.list` value. */
  function withoutArchived(value, archived) {
    if (!archived || archived.size === 0) return value;
    if (!value || !Array.isArray(value.items)) return value;
    return {
      ...value,
      items: value.items.filter((item) => !archived.has(String(item?.sessionId ?? ''))),
    };
  }
  function localInfo() {
    return {
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      version: harness.version ?? null,
      platform: harness.platform ?? process.platform,
      node: process.version,
      uptimeMs: Date.now() - startedAt,
      gateway: Boolean(gateway),
      allowedSessions: config.allowedSessions ?? [],
      hideArchivedSessions: config.hideArchivedSessions !== false,
      reconnect: {
        autoConnect: config.autoConnect,
        reconnect: config.reconnect,
        heartbeatMs: config.heartbeatMs,
      },
    };
  }

  function noteGatewayFailure(error) {
    if (gatewayFailureLogged) return;
    gatewayFailureLogged = true;
    log.warn(
      `a Remote call failed (${error.message}). If this is a "not found" error, this DSH build ` +
        'does not expose the expected "session" Remote namespace; the bridge is otherwise inert.',
    );
  }

  async function fallbackModelCatalog() {
    const llmService = typeof llm === 'function' ? llm() : llm;
    if (!llmService || typeof llmService.listProviders !== 'function' || typeof llmService.listModels !== 'function') {
      return null;
    }
    const providers = await llmService.listProviders();
    const groups = [];
    for (const provider of providers ?? []) {
      const id = String(provider?.id ?? '');
      if (!id) continue;
      const models = await llmService.listModels(id);
      if (!Array.isArray(models) || models.length === 0) continue;
      const detailedModels = await Promise.all(
        models.map(async (m) => {
          let reasoning;
          if (typeof llmService.resolveModelInfo === 'function') {
            try {
              const info = await llmService.resolveModelInfo(id, String(m.id));
              if (info?.reasoning) reasoning = info.reasoning;
            } catch {
              /* optional metadata */
            }
          }
          return {
            id: String(m.id),
            name: String(m.name || m.id),
            ...(m.description ? { description: m.description } : {}),
            ...(m.inputModalities ? { inputModalities: m.inputModalities } : {}),
            ...(m.badge ? { badge: m.badge } : {}),
            ...(reasoning ? { reasoning } : {}),
          };
        }),
      );
      groups.push({
        id,
        name: String(provider.displayName || provider.name || id),
        models: detailedModels,
      });
    }
    const defaultService = typeof agentDefaultModel === 'function' ? agentDefaultModel() : agentDefaultModel;
    let defaultSelection = null;
    if (defaultService && typeof defaultService.currentSelection === 'function') {
      try {
        defaultSelection = defaultService.currentSelection();
      } catch {
        defaultSelection = null;
      }
    }
    return {
      groups,
      ...(defaultSelection ? { default: defaultSelection } : {}),
    };
  }

  const MAX_READ_BYTES = 5 * 1024 * 1024;

  function guessMimeType(filePath) {
    const ext = extname(filePath).toLowerCase();
    switch (ext) {
      case '.png': return 'image/png';
      case '.jpg':
      case '.jpeg': return 'image/jpeg';
      case '.webp': return 'image/webp';
      case '.gif': return 'image/gif';
      case '.bmp': return 'image/bmp';
      case '.pdf': return 'application/pdf';
      case '.md': return 'text/markdown';
      case '.json': return 'application/json';
      case '.csv': return 'text/csv';
      case '.html':
      case '.htm': return 'text/html';
      case '.xml': return 'text/xml';
      case '.txt':
      case '.log':
      case '.yaml':
      case '.yml':
      case '.toml':
      case '.ini':
      case '.py':
      case '.js':
      case '.ts':
      case '.dart':
      case '.sh':
      case '.ps1':
      case '.css':
      case '.sql':
        return 'text/plain';
      case '.zip': return 'application/zip';
      default: return 'application/octet-stream';
    }
  }

  function readWorkspaceFile(args = {}) {
    assertSessionAllowed('workspace.readFile', args);
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!rawPath) {
      throw new OpError(ERROR.BAD_ARGS, 'path is required');
    }
    const baseCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
    const targetPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseCwd, rawPath);

    let st;
    try {
      st = statSync(targetPath);
    } catch (error) {
      throw new OpError(ERROR.BAD_ARGS, `file not found: ${rawPath} (${error.message})`);
    }
    if (!st.isFile()) {
      throw new OpError(ERROR.BAD_ARGS, `not a regular file: ${rawPath}`);
    }
    const limit = Math.min(Number(args.maxBytes) || MAX_READ_BYTES, MAX_READ_BYTES);
    if (st.size > limit) {
      throw new OpError(
        ERROR.BAD_ARGS,
        `file is too large (${st.size} bytes; max ${limit} bytes)`,
      );
    }

    const buf = readFileSync(targetPath);
    return {
      name: basename(targetPath),
      path: targetPath,
      size: buf.length,
      mimeType: guessMimeType(targetPath),
      encoding: 'base64',
      data: buf.toString('base64'),
    };
  }

  async function loadSessionExportMod() {
    try {
      return await import('@deepseek-ai/dsh-session-log-export');
    } catch {
      /* not in plugin node_modules */
    }
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
      const asarPath = join(
        process.resourcesPath,
        'app.asar',
        'dsh',
        'node_modules',
        '@deepseek-ai',
        'dsh-session-log-export',
        'lib',
        'index.js',
      );
      return await import(pathToFileURL(asarPath).href);
    }
    return null;
  }

  async function exportSessionLog(args = {}, signal) {
    assertSessionAllowed('session.exportLog', args);
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!sessionId) throw new OpError(ERROR.BAD_ARGS, 'sessionId is required');

    const svc = typeof getService === 'function' ? getService : () => null;
    const sessionPersistence = svc('sessionPersistence');
    const sessionQuery = svc('sessionQuery');
    const attachments = svc('attachments');
    const sessions = svc('sessions');
    if (!sessionPersistence || !sessionQuery || !sessions) {
      throw new OpError(ERROR.GATEWAY_INTERNAL, 'session log export services are unavailable');
    }

    let mod;
    try {
      mod = await loadSessionExportMod();
    } catch (error) {
      throw new OpError(ERROR.GATEWAY_INTERNAL, `cannot load session export helper: ${error.message}`);
    }
    if (!mod) {
      throw new OpError(ERROR.GATEWAY_INTERNAL, 'session log export helper is unavailable');
    }

    const deps = { sessionQuery, sessionPersistence, attachments, sessions };
    const abortSig = signal ?? new AbortController().signal;
    await mod.flushLiveSessionLog(deps, sessionId, abortSig);
    const rootContent = await mod.readSessionLogText(sessionPersistence, sessionId, abortSig);
    if (rootContent === undefined) {
      throw new OpError(ERROR.BAD_ARGS, `session ${sessionId} not found`);
    }

    const stream = mod.streamSessionLogZip(
      deps,
      rootContent,
      sessionId,
      args.descendants === true,
      mod.DEFAULT_SESSION_LOG_COMPRESSION_LEVEL ?? 6,
      abortSig,
    );
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_READ_BYTES) {
        await reader.cancel();
        throw new OpError(ERROR.BAD_ARGS, `exported zip exceeds max size (${MAX_READ_BYTES} bytes)`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    const buf = Buffer.concat(chunks, total);
    return {
      name: mod.sessionLogZipFilename(sessionId),
      size: buf.length,
      mimeType: 'application/zip',
      encoding: 'base64',
      data: buf.toString('base64'),
    };
  }

  async function run(op, args = {}, signal) {
    if (op === 'harness.info') return localInfo();
    if (op === 'workspace.readFile') return readWorkspaceFile(args);
    if (op === 'session.exportLog') return await exportSessionLog(args, signal);
    if (LOCAL_OPS.has(op)) return localInfo();

    const entry = OP_TABLE[op];
    if (!entry) throw new OpError(ERROR.OP_NOT_SUPPORTED, `op ${op} is not supported`);
    if (entry.stream || STREAM_OPS.has(op)) {
      throw new OpError(ERROR.BAD_ARGS, `op ${op} is streaming; use the stream path`);
    }
    if (!gateway) {
      throw new OpError(ERROR.GATEWAY_INTERNAL, 'the host gateway is unavailable in this composition');
    }
    assertSessionAllowed(op, args);

    // `includeArchived` belongs to this bridge, not to the Host. `session.list`
    // declares only `{cursor?}` and the gateway validates strictly, so our own key
    // is dropped before the request is wrapped. It exists so a verification — or a
    // human debugging by hand — can ask for the unfiltered list and prove the
    // archived filter removed something rather than that the list was short.
    // Nothing in the phone app sends it.
    const forwarded = { ...(args ?? {}) };
    const includeArchived = forwarded.includeArchived === true;
    delete forwarded.includeArchived;

    try {
      const value = await gateway.invoke(
        gatewayRequest(entry, wireArgs(entry, forwarded), signal),
      );
      if (op !== 'session.list') return value;

      const listed = filterList(value);
      // Archived Sessions are a phone-side non-concept: the desktop keeps them
      // behind its own archive UI, and the phone has no way to restore one. Sent
      // as ordinary rows they were just noise in a list the phone scrolls with a
      // thumb — and they looked identical to live conversations.
      //
      // `includeArchived` turns off only the *removal*: the set is still read and
      // reported, so one call answers both "what is there" and "what is hidden" —
      // which is what makes the verification a comparison rather than a count.
      // Turning the feature off in config skips the read entirely.
      const archived =
          config.hideArchivedSessions === false ? null : await archivedSessionIds(signal);
      const filtered = includeArchived ? listed : withoutArchived(listed, archived);

      // A value that is not a list envelope (a Host that answered something else
      // entirely) is passed through as it came.
      if (!filtered || typeof filtered !== 'object' || Array.isArray(filtered)) return filtered;
      if (!archived) return filtered;
      // The set is reported whenever it could be read — **including when it is
      // empty**. That is what makes it a signal: a response without the field means
      // this build never looked, which is how a verification tells "the filter had
      // nothing to remove" apart from "the new code is not running yet".
      return { ...filtered, archivedSessionIds: [...archived].sort() };
    } catch (error) {
      if (op === 'model.catalog') {
        const msg = String(error?.code ?? '') + ' ' + String(error?.message ?? '');
        if (/invocation-unavailable|not found|no active Remote method/i.test(msg)) {
          try {
            const fallback = await fallbackModelCatalog();
            if (fallback !== null) return fallback;
          } catch (fallbackErr) {
            log.debug(`fallback model.catalog failed: ${fallbackErr.message}`);
          }
        }
      }
      const mapped = mapGatewayError(error, signal);
      if (mapped.code === ERROR.REMOTE_ERROR) noteGatewayFailure(mapped);
      throw mapped;
    }
  }

  async function openStream(op, args = {}, signal) {
    const entry = OP_TABLE[op];
    if (!entry || !entry.stream) {
      throw new OpError(ERROR.OP_NOT_SUPPORTED, `op ${op} is not a streaming op`);
    }
    if (!gateway) {
      throw new OpError(ERROR.GATEWAY_INTERNAL, 'the host gateway is unavailable in this composition');
    }
    assertSessionAllowed(op, args);

    try {
      const iterable = await gateway.stream(
        gatewayRequest(entry, wireArgs(entry, args), signal),
      );
      return iterable;
    } catch (error) {
      throw mapGatewayError(error, signal);
    }
  }

  return { run, openStream, sessionAllowed, localInfo, dispose };
}
