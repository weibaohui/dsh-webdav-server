'use strict'

/**
 * @weibaohui/dsh-webdav-server — Host half（cordis 宿主接线）。
 *
 * 三件事：
 *  1. settings 服务注册 schema（settings.yaml 的 dsh-webdav-server 节 +
 *     设置 UI 可覆盖，3s 内热生效——reconciler 指纹比对自动重建监听器）；
 *  2. 独立 WebDAV 监听器生命周期：配置/令牌/根目录任一变化 → 重建
 *     （express + nephele 装配在 src/server.js，这里只做协调）；
 *  3. 同源路由 /dsh-webdav-server/api/*（status/settings/token）给宿主
 *     设置页用——认证由宿主 web 门禁负责，此处不重复做。
 *
 * 共享根目录是「固定目录」语义（挂载盘需要稳定根），默认
 * dshHome()/dsh-webdav-server/share，settings.root 一条配置可指到任意
 * 绝对路径（支持 ~）。访问令牌首次启动自动生成并持久化。
 */

const fs = require('node:fs')
const path = require('node:path')

const engine = require('./server')
const { createUmAuth } = require('./um-auth')

const name = engine.PLUGIN_ID
const inject = ['webServer', 'settings', 'connection']
const API_PREFIX = '/' + engine.PLUGIN_ID + '/api'
const SETTINGS_NS = engine.PLUGIN_ID

// ── schemastery：从宿主 dsh 全局安装的 vendored 副本同步加载（0.1.7 起
//    settings 服务通过 entry.fiber.runtime.Config 自动发现 schema，不再支持
//    ctx.settings.register，故必须在模块顶层同步构建导出的 Config）。加载
//    失败则 Config 缺席，插件仍可运行（退回 token 文件 + 进程内兜底）。

const os = require('node:os')

// 宿主 dsh 全局安装里的 vendored 副本。跟随 dsh bin 真实位置：
// <prefix>/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/<pkg>/…
function hostCandidatePaths(pkgName, rel) {
  const prefixes = [process.env.DSH_GLOBAL_PREFIX, os.homedir() + '/.local'].filter(Boolean)
  return prefixes.map((prefix) =>
    path.join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', pkgName, rel),
  )
}

// 同步加载 schemastery（CJS 副本优先，与宿主 settings 服务同源）。
function loadSchemaSync() {
  for (const target of hostCandidatePaths('schemastery', 'lib/index.cjs')) {
    try { return require(target) } catch {}
  }
  try { return require('@deepseek-ai/schemastery') } catch {}
  return null
}

// 测试缝隙：预先注入 Schema，让单测不依赖本机宿主安装
let __schemaOverride = null
function __seedSchema(Schema) { __schemaOverride = Schema }

// 兼容旧调用方（单测）：异步解析到同一份 Schema 或 null
async function resolveSchema() {
  const S = __schemaOverride || loadSchemaSync()
  return S && typeof S.object === 'function' ? S : null
}

function settingsSchema(S) {
  if (!S || typeof S.object !== 'function') return null
  // 字段标 .volatile()：0.1.7 settings 服务只把 volatile 字段投进设置 UI，
  // 且只有 volatile 字段可经 ctx.settings.update 在线写回。
  return S.object({
    enabled: S.boolean().default(engine.DEFAULTS.enabled).volatile(),
    root: S.string().default(engine.DEFAULTS.root).volatile(),
    host: S.string().default(engine.DEFAULTS.host).volatile(),
    port: S.number().step(1).min(engine.NUM_RANGES.port[0]).max(engine.NUM_RANGES.port[1]).default(engine.DEFAULTS.port).volatile(),
    token: S.string().default(engine.DEFAULTS.token).volatile(),
    authMode: S.string().default(engine.DEFAULTS.authMode).volatile(),
    readOnly: S.boolean().default(engine.DEFAULTS.readOnly).volatile(),
    followLinks: S.boolean().default(engine.DEFAULTS.followLinks).volatile(),
  })
}

// 0.1.7 settings 服务自动发现模块导出的 Config（entry.fiber.runtime.Config）。
// settingsSchema 降级返回 null，导出必须归一成 undefined——宿主 schema() 只排除
// undefined，"toJSON" in null 会炸 settings.describe()（同 dsh-continue#4）。
const Schema = __schemaOverride || loadSchemaSync()
const Config = settingsSchema(Schema) ?? undefined

// ── DSH 0.3 宿主鉴权契约 ─────────────────────────────────────────────────
// 0.3.x 移除了 connection.requestRejection：webServer 按路由 auth:'required'
// 在进入 handler 前完成 Host/Origin + 凭据准入，并把准入的 Peer 作为末尾参数
// 传入。旧宿主（<= 0.2.2）只传 (req, res)，继续用 requestRejection 兜底。
// 任何拒绝都返回非空 JSON；访问/调用抛错一律 fail-closed 403。

function normalizeAuthStatus(status) {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403
}

function authErrorMessage(status) {
  if (status === 401) return 'unauthorized: connection trust check rejected the request'
  if (status === 503) return 'authentication unavailable: connection trust check failed'
  return 'forbidden: connection trust check rejected the request'
}

function sendAuthError(res, status, error) {
  const safe = normalizeAuthStatus(status)
  const message = typeof error === 'string' && error !== '' ? error : authErrorMessage(safe)
  try {
    res.writeHead(safe, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: message }))
  } catch { /* 客户端早断：响应写不回去就算了 */ }
}

function resolvePermissionRejection(ctx, req, hasPeerArg, peer) {
  // 宿主对象上的任何 getter（connection / requestRejection / admit / peer.principal
  // / peer.signal）抛错或 requestRejection 调用抛错，一律 fail-closed 403 JSON。
  try {
    if (hasPeerArg) {
      if (peer === null || typeof peer !== 'object') {
        return { status: 403, error: 'forbidden: authenticated peer required' }
      }
      const principal = peer.principal
      if (principal === null || typeof principal !== 'object' || principal.kind !== 'owner') {
        return { status: 403, error: 'forbidden: owner access required' }
      }
      const signal = peer.signal
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        return { status: 401, error: 'unauthorized: peer is no longer active' }
      }
      return undefined
    }
    const connection = ctx.connection
    if (connection === undefined || connection === null) return undefined
    const requestRejection = connection.requestRejection
    if (typeof requestRejection !== 'function') {
      // 只有 admit() 的过渡宿主本应经 webServer 传入 peer；没有 peer 就 fail-closed。
      // 两者都没有的更早宿主没有鉴权栅栏，保持放行。
      if (typeof connection.admit === 'function') {
        return { status: 403, error: 'forbidden: authenticated peer required' }
      }
      return undefined
    }
    const rejection = requestRejection.call(connection, req)
    if (rejection === undefined || rejection === null) return undefined
    const status = normalizeAuthStatus(rejection)
    return { status, error: authErrorMessage(status) }
  } catch {
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
}

// ── 插件 ─────────────────────────────────────────────────────────────────

// DSH 0.1.7+ 的 schemastery .volatile() 字段经 resolveConfig 后以引用对象传入
// apply(ctx, config)：JSON 序列化是 {}，真实值要经 .get() 读取（cosmokit
// volatile 协议）。不拆引用会把最终配置（profile patch 的端口/token/root）当
// 成空对象 → normalizeConfig 回落 DEFAULTS（0.0.0.0:19087、空 token），导致
// 首次 reconcile 绑默认端口 + 用空 token 触发生成并回写 settings，覆盖显式
// 配置的 token（每次重启都换 token）。
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function isVolatileRef(value) {
  try {
    return value !== null && typeof value === 'object' && VOLATILE_WRITE in value && typeof value.get === 'function'
  } catch {
    return false
  }
}

function unrefConfigValue(value) {
  try {
    return isVolatileRef(value) ? value.get() : value
  } catch {
    return undefined
  }
}

// 只收与 DEFAULTS 同类型的字段：拆引用后的最终配置与旧宿主明文配置都原样
// 通过，毒化后的 {} 占位对象被丢弃（base 保留 DEFAULTS，等 settings 就绪）。
function saneConfigValues(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [key, rawValue] of Object.entries(raw)) {
    const def = engine.DEFAULTS[key]
    if (def === undefined) continue
    let value = unrefConfigValue(rawValue)
    if (typeof def === 'number' && typeof value === 'string' && value.trim() !== '') {
      const n = Number(value)
      if (Number.isFinite(n)) value = n
    }
    if (typeof value !== typeof def) continue
    if (typeof value === 'number' && !Number.isFinite(value)) continue
    out[key] = value
  }
  return out
}

module.exports = {
  name,
  inject,
  Config,
  version: engine.VERSION,
  __internals: {
    settingsSchema, loadSchemaSync, resolveSchema, __seedSchema, API_PREFIX, SETTINGS_NS,
    isVolatileRef, unrefConfigValue, saneConfigValues,
  },

  apply(ctx, config) {
    // 宿主可能过滤插件 logger 输出；console.error 走 stderr 保底可见（launchd 下进 err.log）
    const hostLogger = ctx.logger && typeof ctx.logger.warn === 'function' ? ctx.logger : null
    const logger = {
      info(m) { try { hostLogger && hostLogger.info && hostLogger.info(m) } catch {} console.error(m) },
      warn(m) { try { hostLogger && hostLogger.warn && hostLogger.warn(m) } catch {} console.error(m) },
      error(m) { try { hostLogger && hostLogger.error && hostLogger.error(m) } catch {} console.error(m) },
    }
    const webServer = ctx.webServer

    const initialConfig = saneConfigValues(config)
    const base = engine.normalizeConfig({ ...engine.DEFAULTS, ...initialConfig })
    let liveSettings = {} // 0.1.7：settings 文档里的实时 volatile 值（事件驱动刷新）
    let memoryPatch = {} // settings 写回失败时的进程内兜底
    let tokenFileCache = null
    let disposed = false

    const state = { server: null, fingerprint: '', error: null }

    // user-management 凭据桥（进程内单例：缓存跨重建保留）
    const umAuth = createUmAuth({})
    const warnThrottledAt = new Map()
    function warnThrottled(key, line, ttlMs = 60000) {
      const t = Date.now()
      if (t - (warnThrottledAt.get(key) || 0) < ttlMs) return
      warnThrottledAt.set(key, t)
      logger.warn(`dsh-webdav-server: ${line}`)
    }

    /**
     * 认证闭包（随重建刷新）：token 模式直查令牌；user-management 模式走
     * UM 凭据桥，用户库缺失/损坏时回退令牌兜底（不把人锁死在外面）。
     */
    function makeVerify(cfg) {
      if (cfg.authMode !== 'user-management') {
        return async (_username, password) => ({ ok: engine.timingSafeEqualStr(password, cfg.token) })
      }
      return async (username, password) => {
        const r = umAuth.check(username, password)
        if (r.unavailable) {
          warnThrottled('um-unavailable', 'user-management 用户库不可用（缺失或损坏），回退令牌认证')
          return { ok: engine.timingSafeEqualStr(password, cfg.token) }
        }
        if (!r.ok && r.reason) {
          warnThrottled(`um:${username}:${r.reason}`, `WebDAV 认证拒绝 user=${username} (${r.reason})`)
        }
        return r
      }
    }

    // 0.1.7：读取本命名空间在 settings 文档里的实时值（describe 投影后的 volatile 字段）。
    // 没有 Config 或 settings 服务缺席时返回 {}，effective() 退回 base + memoryPatch。
    function readLiveSettings() {
      try {
        if (!ctx.settings || typeof ctx.settings.describe !== 'function') return {}
        const d = ctx.settings.describe().find((x) => x.ns === SETTINGS_NS)
        return d && d.value ? d.value : {}
      } catch {
        return {}
      }
    }

    function readLiveSettingsHasNs() {
      try {
        if (!ctx.settings || typeof ctx.settings.describe !== 'function') return false
        const d = ctx.settings.describe().find((x) => x.ns === SETTINGS_NS)
        return Boolean(d && d.value && typeof d.value === 'object' && Object.keys(d.value).length > 0)
      } catch {
        return false
      }
    }

    const configUsable = Object.keys(initialConfig).length > 0

    function effective() {
      return engine.normalizeConfig({ ...base, ...liveSettings, ...memoryPatch })
    }

    /** 写回成功：settings 文档成为权威来源，立刻同步到 liveSettings 并撤掉本次兜底。 */
    function adoptPersistedPatch(patch) {
      liveSettings = { ...liveSettings, ...patch }
      for (const key of Object.keys(patch)) delete memoryPatch[key]
    }

    /** 令牌落盘兜底：settings 服务缺席时写 token 文件（重启仍可挂载）。 */
    function readTokenFile() {
      if (tokenFileCache !== null) return tokenFileCache
      try {
        tokenFileCache = fs.readFileSync(engine.tokenFile(), 'utf8').trim()
      } catch {
        tokenFileCache = ''
      }
      return tokenFileCache
    }

    function writeTokenFile(token) {
      try {
        fs.mkdirSync(path.dirname(engine.tokenFile()), { recursive: true })
        fs.writeFileSync(engine.tokenFile(), token + '\n', { mode: 0o600 })
        tokenFileCache = token
      } catch (e) {
        logger.warn(`dsh-webdav-server: token 文件写入失败: ${(e && e.message) || e}`)
      }
    }

    /** 确保令牌存在：settings → token 文件（已有的先采纳，别覆盖）→ 自动生成。 */
    async function ensureToken(cfg) {
      if (cfg.token) return
      // settings 可能刚就绪但 document-updated 尚未到达：先重读一次，避免把
      // 显式配置的 token 当成空值再生成一个新 token 写回覆盖。
      const fresh = readLiveSettings()
      if (fresh && typeof fresh.token === 'string' && fresh.token) {
        liveSettings = { ...liveSettings, ...fresh }
        cfg.token = fresh.token
        return
      }
      // token 文件里已有值必须采纳：否则每次重启都会重新生成，
      // 已挂载的客户端（记着旧令牌）全部静默掉线
      const fromFile = readTokenFile()
      if (fromFile) {
        cfg.token = fromFile
        return
      }
      const token = engine.generateToken()
      // 本进程内先记住生成值，避免 settings 更新回执（document-updated）到达前
      // 下一次 reconcile 又看到空 token 再生成一个。
      memoryPatch = { ...memoryPatch, token }
      let persisted = false
      if (ctx.settings && typeof ctx.settings.update === 'function') {
        try {
          await ctx.settings.update(SETTINGS_NS, { token })
          persisted = true
        } catch (e) {
          logger.warn(`dsh-webdav-server: 令牌写入 settings 失败，退回文件: ${(e && e.message) || e}`)
          writeTokenFile(token)
        }
      } else {
        writeTokenFile(token)
      }
      // 写回成功后不再用 memoryPatch 压住 settings：否则用户之后在设置页改的
      // 显式 token 会被这个兜底值盖住，直到重启才生效。
      if (persisted) adoptPersistedPatch({ token })
      cfg.token = token
    }

    async function setToken(token) {
      memoryPatch = { ...memoryPatch, token }
      if (ctx.settings && typeof ctx.settings.update === 'function') {
        try {
          await ctx.settings.update(SETTINGS_NS, { token })
          adoptPersistedPatch({ token })
        } catch (e) {
          logger.warn(`dsh-webdav-server: 令牌写入 settings 失败，退回文件: ${(e && e.message) || e}`)
          writeTokenFile(token)
        }
      } else {
        writeTokenFile(token)
      }
    }

    function status() {
      const cfg = effective()
      const token = cfg.token || readTokenFile()
      const root = engine.resolveRootDir(cfg.root)
      const lan = engine.lanIPv4()
      const openToLan = cfg.host === '0.0.0.0' || cfg.host === '::'
      const umMode = cfg.authMode === 'user-management'
      return {
        ok: true,
        running: Boolean(state.server),
        enabled: cfg.enabled,
        error: state.error,
        host: cfg.host,
        port: cfg.port,
        urlLocal: `http://127.0.0.1:${cfg.port}/`,
        urlLan: openToLan && lan ? `http://${lan}:${cfg.port}/` : null,
        root: root || cfg.root,
        rootIsDefault: Boolean(root) && root === engine.defaultRoot(),
        authMode: cfg.authMode,
        umAvailable: umMode ? umAuth.availability() === 'ok' : null,
        readOnly: cfg.readOnly,
        followLinks: cfg.followLinks,
        token,
        username: 'dsh',
      }
    }

    let initialReconcileTimer = null
    let reconcileRunning = null
    let reconcilePending = false

    /** 串行化 + 合并 reconcile：同一时刻只跑一次，期间到来多次请求只补跑一次最新配置。 */
    function requestReconcile() {
      if (disposed) return Promise.resolve(status())
      if (reconcileRunning) {
        reconcilePending = true
        return reconcileRunning
      }
      reconcileRunning = (async () => {
        try {
          do {
            reconcilePending = false
            if (disposed) break
            await reconcile()
          } while (reconcilePending && !disposed)
        } catch (e) {
          logger.error(`dsh-webdav-server: reconcile: ${(e && e.message) || e}`)
        } finally {
          reconcileRunning = null
        }
      })()
      return reconcileRunning
    }

    /** 配置协调器：指纹变化才重建；enabled=false 或配置非法则停机。 */
    async function reconcile() {
      if (disposed) return status()
      const cfg = effective()
      await ensureToken(cfg)
      if (disposed) return status()
      const token = cfg.token || readTokenFile()
      if (token !== cfg.token) cfg.token = token
      const fp = engine.serverFingerprint(cfg)
      if (fp === state.fingerprint) return status()

      if (!cfg.enabled) {
        await engine.closeServer(state.server)
        state.server = null
        state.fingerprint = fp
        state.error = null
        logger.info('dsh-webdav-server: 已停用，监听器关闭')
        return status()
      }

      const root = engine.resolveRootDir(cfg.root)
      if (!root) {
        await engine.closeServer(state.server)
        state.server = null
        state.fingerprint = fp
        state.error = `共享目录配置无效（需绝对路径）: ${cfg.root}`
        logger.warn('dsh-webdav-server: ' + state.error)
        return status()
      }
      const mkdirError = engine.ensureRootDir(root)
      if (mkdirError) {
        await engine.closeServer(state.server)
        state.server = null
        state.fingerprint = fp
        state.error = `共享目录创建失败: ${(mkdirError && mkdirError.message) || mkdirError}`
        logger.warn('dsh-webdav-server: ' + state.error)
        return status()
      }

      state.fingerprint = fp // 先记账防并发重建；失败时错误落在 state.error
      // 同端口重建必须先释放旧监听器，否则 EADDRINUSE（停顿仅毫秒级）
      await engine.closeServer(state.server)
      state.server = null
      try {
        const { app } = await engine.createWebdavApp({ ...cfg, root, verify: makeVerify(cfg) })
        state.server = await engine.startListener(app, cfg)
        // 卸载发生在创建/监听在途期间：清理函数当时还没拿到 listener，立即关掉。
        if (disposed) {
          await engine.closeServer(state.server).catch(() => {})
          state.server = null
          return status()
        }
        state.error = null
        logger.info(
          `dsh-webdav-server: WebDAV http://${cfg.host}:${cfg.port}/ root=${root}` +
            ` auth=${cfg.authMode === 'user-management' ? 'user-management' : 'token'}` +
            (cfg.readOnly ? ' [read-only]' : ''),
        )
      } catch (e) {
        state.fingerprint = '' // 清指纹让心跳下一跳重试重建
        state.error = engine.startErrorText(e)
        logger.error('dsh-webdav-server: ' + state.error)
      }
      return status()
    }

    // ── settings 接线（0.1.7：导出 Config 即自动注册 schema + 自动生成设置
    //    页面；这里只订阅文档变更刷新缓存，再 reconcile。settings 服务缺席或
    //    Config 未构建时退回 token 文件与进程内兜底，不阻塞宿主半其余功能。）
    ;(async () => {
      liveSettings = readLiveSettings()
      if (!Config) {
        logger.warn(
          `dsh-webdav-server: Config schema 未构建（schemastery 未加载）——令牌/配置退回 token 文件与进程内兜底`,
        )
      }
      if (ctx.on && typeof ctx.on === 'function') {
        ctx.effect(() => {
          const off = ctx.on('settings/document-updated', (ns) => {
            if (ns !== SETTINGS_NS) return
            liveSettings = readLiveSettings()
            // 文档里已有显式 token：撤掉旧的兜底覆盖（设置页改 token 立即生效）
            if (liveSettings && typeof liveSettings.token === 'string' && liveSettings.token) delete memoryPatch.token
            if (initialReconcileTimer) { clearTimeout(initialReconcileTimer); initialReconcileTimer = null }
            requestReconcile()
          })
          return () => { try { off() } catch {} }
        }, 'dsh-webdav-server: settings watch')
      }
      // 拆引用后 config 即可信（DSH 0.3 的最终 profile 配置），首次 reconcile 直接
      // 绑最终端口/token。只有 config 完全不可信（毒化占位对象且未拆出任何字段）
      // 时，才等待 settings 文档就绪；1.5s 兜底避免没有 settings 服务的旧宿主卡住。
      if (configUsable || readLiveSettingsHasNs()) {
        await requestReconcile()
      } else {
        initialReconcileTimer = setTimeout(() => {
          initialReconcileTimer = null
          liveSettings = readLiveSettings()
          requestReconcile()
        }, 1500)
        if (initialReconcileTimer.unref) initialReconcileTimer.unref()
      }
    })().catch((e) => logger.error(`dsh-webdav-server: init: ${(e && e.message) || e}`))

    // ── 同源 API：status / settings / token ─────────────────────────────
    function sendJson(res, statusCode, payload) {
      const body = JSON.stringify(payload)
      res.writeHead(statusCode, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      })
      res.end(body)
    }

    function readBody(req) {
      return new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', (c) => {
          size += c.length
          if (size > 64 * 1024) {
            reject(new Error('body too large'))
            req.destroy()
            return
          }
          chunks.push(c)
        })
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
      })
    }

    if (webServer && typeof webServer.register === 'function') {
      ctx.effect(() => {
        webServer.register({
          kind: 'prefix',
          path: API_PREFIX,
          // 新宿主（0.3.x）由 webServer 按 auth:'required' 完成准入并传入 owner
          // peer；旧宿主只传 (req, res)，由 resolvePermissionRejection 回退到
          // connection.requestRejection。新宿主路径绝不触碰 connection API。
          auth: 'required',
          handler: async (req, res, ...hostArgs) => {
            const authError = resolvePermissionRejection(
              ctx,
              req,
              hostArgs.length > 0,
              hostArgs[hostArgs.length - 1],
            )
            if (authError !== undefined) {
              sendAuthError(res, authError.status, authError.error)
              return
            }
            const url = new URL(req.url || '/', 'http://dsh.local')
            const rest = url.pathname.slice(API_PREFIX.length)
            try {
              if (req.method === 'GET' && (rest === '' || rest === '/' || rest === '/status')) {
                sendJson(res, 200, status())
                return
              }
              if (req.method === 'POST' && rest === '/token') {
                await setToken(engine.generateToken())
                await requestReconcile()
                sendJson(res, 200, status())
                return
              }
              if (req.method === 'PUT' && rest === '/settings') {
                let patchBody = null
                try {
                  patchBody = JSON.parse((await readBody(req)) || '{}')
                } catch {
                  sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
                  return
                }
                const patch = engine.sanitizePatch(patchBody, effective())
                memoryPatch = { ...memoryPatch, ...patch }
                if (ctx.settings && typeof ctx.settings.update === 'function') {
                  try {
                    await ctx.settings.update(SETTINGS_NS, patch)
                    adoptPersistedPatch(patch)
                  } catch (e) {
                    logger.warn(`dsh-webdav-server: settings update 失败（仅本次进程生效）: ${(e && e.message) || e}`)
                  }
                }
                await requestReconcile()
                sendJson(res, 200, status())
                return
              }
              sendJson(res, 404, { ok: false, error: 'not found' })
            } catch (e) {
              try { sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }) } catch {}
            }
          },
        })
      }, 'dsh-webdav-server: api route')
    } else {
      logger.warn('dsh-webdav-server: webServer 不可用，设置 API 未注册')
    }

    // ── 协调器心跳：兜住手改 settings.yaml / token 文件的外部变更 ────────
    ctx.effect(() => {
      const timer = setInterval(() => {
        requestReconcile()
      }, 3000)
      return () => {
        disposed = true
        clearInterval(timer)
        if (initialReconcileTimer) { clearTimeout(initialReconcileTimer); initialReconcileTimer = null }
        engine.closeServer(state.server).catch(() => {})
      }
    }, 'dsh-webdav-server: reconciler + listener')

    // 不 return 任何值——cordis-plugin-loader 把 apply 的返回值当作 disposable/effect。
  },
}
