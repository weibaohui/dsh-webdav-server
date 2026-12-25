// dsh-webdav-server 启动时序回归测试（批次 7）：
// 配置的端口/token 首次绑定即生效（不先绑默认 19087、不覆盖显式 token），
// token 跨重启稳定，未配置 token 时首次生成并持久化，reconcile 串行合并。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const plugin = (await import('../src/index.js')).default
const engine = (await import('../src/server.js')).default
const { isVolatileRef, unrefConfigValue, saneConfigValues } = plugin.__internals

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
function volatileRef(value) {
  let current = value
  return Object.freeze({
    get: () => current,
    [VOLATILE_WRITE]: (next) => { current = next },
  })
}

function makeHost() {
  const listeners = new Map()
  const cleanups = []
  const updates = []
  const routes = []
  const state = { describe: undefined }
  const ctx = {
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => undefined },
    settings: {
      describe: () => state.describe || [],
      update: async (ns, patch) => {
        updates.push({ ns, patch })
        const desc = state.describe && state.describe.find((x) => x.ns === ns)
        if (desc && desc.value) Object.assign(desc.value, patch)
      },
    },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    effect: (fn) => {
      const cleanup = fn && fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  return {
    ctx,
    routes,
    updates,
    state,
    emit(event, ...args) { for (const fn of [...(listeners.get(event) || [])]) fn(...args) },
    dispose() {
      for (const cleanup of cleanups.splice(0)) { try { cleanup() } catch {} }
    },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('waitFor timed out')
}

function mockRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

async function withStubbedEngine(fn) {
  const originalCreate = engine.createWebdavApp
  const originalStart = engine.startListener
  try {
    await fn()
  } finally {
    engine.createWebdavApp = originalCreate
    engine.startListener = originalStart
  }
}

function stubEngine(calls, options = {}) {
  engine.createWebdavApp = async (cfg) => ({ app: { cfg } })
  engine.startListener = async (_app, cfg) => {
    calls.push({ port: cfg.port, token: cfg.token, root: cfg.root })
    if (options.onStart) await options.onStart(cfg)
    return { close(cb) { if (cb) cb() } }
  }
}

function fullConfig(dataDir, values) {
  return {
    enabled: volatileRef(values.enabled),
    root: volatileRef(values.root),
    host: volatileRef(values.host),
    port: volatileRef(values.port),
    token: volatileRef(values.token),
    authMode: volatileRef(values.authMode),
    readOnly: volatileRef(values.readOnly),
    followLinks: volatileRef(values.followLinks),
  }
}

test('显式端口/token：首次绑定即目标端口，不先绑 19087、不覆盖配置 token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const host = makeHost()
  const calls = []
  host.state.describe = undefined // DSH 0.3 apply 时 describe 尚未就绪
  const values = {
    enabled: true, root, host: '127.0.0.1', port: 19143, token: 'explicit-token-fix7',
    authMode: 'token', readOnly: false, followLinks: true,
  }
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls)
      plugin.apply(host.ctx, fullConfig(root, values))
      await waitFor(() => calls.length > 0)
      await sleep(20)
      assert.deepEqual(calls.map((c) => c.port), [19143], '拆出 volatile 引用后首次绑定直接用配置端口（不等 settings 事件）')
      assert.ok(!calls.some((c) => c.port === 19087), '绝不能先绑默认 19087')
      assert.equal(calls[0].token, 'explicit-token-fix7')
      assert.equal(host.updates.length, 0, '显式 token 不应被覆盖写回')

      host.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values } }]
      host.emit('settings/document-updated', 'dsh-webdav-server')
      await sleep(30)
      assert.equal(calls.length, 1, '配置一致时不应重建监听器')

      const res = mockRes()
      await host.routes[0].handler({ method: 'GET', url: '/dsh-webdav-server/api/status', headers: {} }, res)
      const status = JSON.parse(res.body)
      assert.equal(status.port, 19143)
      assert.equal(status.token, 'explicit-token-fix7')
      assert.equal(status.running, true)
    })
  } finally {
    host.dispose()
  }
})

test('未配置 token：首次生成并持久化，同进程与重启后均稳定被采纳', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const isolatedHome = mkdtempSync(join(tmpdir(), 'dws-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = isolatedHome // 避免读到本机 ~/.dsh 的 token 文件
  const values = {
    enabled: true, root, host: '127.0.0.1', port: 19144, token: '',
    authMode: 'token', readOnly: false, followLinks: true,
  }
  // 第一次启动：token 为空 → 生成并写回 settings
  const host1 = makeHost()
  const calls1 = []
  host1.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values } }]
  let generated = ''
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls1)
      plugin.apply(host1.ctx, fullConfig(root, values))
      await waitFor(() => calls1.length > 0)
      await sleep(20)
      assert.equal(calls1.length, 1)
      generated = calls1[0].token
      assert.ok(generated.length >= 16, '应生成非空 token')
      assert.deepEqual(host1.updates.map((u) => Object.keys(u.patch)), [['token']])
      assert.equal(host1.updates[0].patch.token, generated)
      assert.equal(host1.state.describe[0].value.token, generated)

      // 写回触发的 document-updated 到达：不应再生成新 token 或重建监听器
      host1.emit('settings/document-updated', 'dsh-webdav-server')
      await sleep(30)
      assert.equal(calls1.length, 1, 'token 持久化后不应重复启动')
      const res = mockRes()
      await host1.routes[0].handler({ method: 'GET', url: '/dsh-webdav-server/api/status', headers: {} }, res)
      assert.equal(JSON.parse(res.body).token, generated)
    })
  } finally {
    host1.dispose()
  }

  // 模拟重启：持久化的 token 作为最终配置传入 → 必须原样采纳，不再写回
  const host2 = makeHost()
  const calls2 = []
  host2.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values, token: generated } }]
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls2)
      plugin.apply(host2.ctx, fullConfig(root, { ...values, token: generated }))
      await waitFor(() => calls2.length > 0)
      await sleep(20)
      assert.equal(calls2.length, 1)
      assert.equal(calls2[0].token, generated, '重启后必须采用已持久化 token')
      assert.equal(host2.updates.length, 0, '重启不应重写 token')
    })
  } finally {
    host2.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('毒化配置（无 .get 的 {}）时等待 settings 就绪，不先绑默认 19087', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const host = makeHost()
  const calls = []
  host.state.describe = undefined
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls)
      plugin.apply(host.ctx, {
        enabled: {}, root: {}, host: {}, port: {}, token: {},
        authMode: {}, readOnly: {}, followLinks: {},
      })
      await sleep(60)
      assert.deepEqual(calls, [], 'settings 未就绪时不得绑定默认端口')
      host.state.describe = [{
        ns: 'dsh-webdav-server',
        value: {
          enabled: true, root, host: '127.0.0.1', port: 19145, token: 'ready-token',
          authMode: 'token', readOnly: false, followLinks: true,
        },
      }]
      host.emit('settings/document-updated', 'dsh-webdav-server')
      await waitFor(() => calls.length > 0)
      await sleep(20)
      assert.deepEqual(calls.map((c) => c.port), [19145])
      assert.equal(calls[0].token, 'ready-token')
    })
  } finally {
    host.dispose()
  }
})

test('毒化配置 + settings 晚到且无事件：1.5s 兜底先重读 settings，直接用最终配置', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const host = makeHost()
  const calls = []
  host.state.describe = undefined
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls)
      plugin.apply(host.ctx, {
        enabled: {}, root: {}, host: {}, port: {}, token: {},
        authMode: {}, readOnly: {}, followLinks: {},
      })
      await sleep(120)
      // settings 就绪但不主动发 document-updated
      host.state.describe = [{
        ns: 'dsh-webdav-server',
        value: {
          enabled: true, root, host: '127.0.0.1', port: 19146, token: 'ready-token-46',
          authMode: 'token', readOnly: false, followLinks: true,
        },
      }]
      await waitFor(() => calls.length > 0, 2600)
      await sleep(20)
      assert.deepEqual(calls.map((c) => c.port), [19146], '1.5s 兜底必须先重读 liveSettings')
      assert.equal(calls[0].token, 'ready-token-46')
      assert.equal(host.updates.length, 0, '不得把显式 token 覆盖成新生成值')
      assert.ok(!calls.some((c) => c.port === 19087))
    })
  } finally {
    host.dispose()
  }
})

test('设置页显式 token 覆盖 token 文件兜底：同进程立即重建生效，不被 memoryPatch 压住', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const isolatedHome = mkdtempSync(join(tmpdir(), 'dws-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = isolatedHome
  mkdirSync(dirname(engine.tokenFile()), { recursive: true })
  writeFileSync(engine.tokenFile(), 'file-token-old\n')
  const host = makeHost()
  const calls = []
  const values = {
    enabled: true, root, host: '127.0.0.1', port: 19147, token: '',
    authMode: 'token', readOnly: false, followLinks: true,
  }
  host.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values } }]
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls)
      plugin.apply(host.ctx, fullConfig(root, values))
      await waitFor(() => calls.length > 0)
      await sleep(20)
      assert.equal(calls[0].token, 'file-token-old', '未配置 token 时先采纳已有 token 文件')

      // 用户在设置页显式改 token：settings 文档更新并触发 document-updated
      host.state.describe[0].value.token = 'user-explicit-token'
      host.emit('settings/document-updated', 'dsh-webdav-server')
      await waitFor(() => calls.length > 1)
      await sleep(20)
      assert.deepEqual(calls.map((c) => c.token), ['file-token-old', 'user-explicit-token'])
      const res = mockRes()
      await host.routes[0].handler({ method: 'GET', url: '/dsh-webdav-server/api/status', headers: {} }, res)
      assert.equal(JSON.parse(res.body).token, 'user-explicit-token')
      assert.equal(host.updates.length, 0, '显式 token 不应被生成/写回覆盖')
    })
  } finally {
    host.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('写回失败后内存兜底 token 不永久压制设置页显式 token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const isolatedHome = mkdtempSync(join(tmpdir(), 'dws-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = isolatedHome
  const host = makeHost()
  const calls = []
  const values = {
    enabled: true, root, host: '127.0.0.1', port: 19150, token: '',
    authMode: 'token', readOnly: false, followLinks: true,
  }
  host.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values } }]
  host.ctx.settings.update = async () => { throw new Error('settings 暂不可写') }
  let generated = ''
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls)
      plugin.apply(host.ctx, fullConfig(root, values))
      await waitFor(() => calls.length > 0)
      await sleep(20)
      generated = calls[0].token
      assert.ok(generated.length >= 16)
      assert.equal(readFileSync(engine.tokenFile(), 'utf8').trim(), generated, 'settings 不可写时 token 落文件')

      // 之后 settings 文档里出现显式 token（如用户在设置页直接保存成功）
      host.ctx.settings.update = async (ns, patch) => { Object.assign(host.state.describe[0].value, patch) }
      host.state.describe[0].value.token = 'user-explicit-token'
      host.emit('settings/document-updated', 'dsh-webdav-server')
      await waitFor(() => calls.length > 1)
      await sleep(20)
      assert.deepEqual(calls.map((c) => c.token), [generated, 'user-explicit-token'])
    })
  } finally {
    host.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('token 写回挂起期间 document-updated 到达：只生成 1 个 token、只写回 1 次', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const isolatedHome = mkdtempSync(join(tmpdir(), 'dws-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = isolatedHome
  const host = makeHost()
  const calls = []
  const values = {
    enabled: true, root, host: '127.0.0.1', port: 19148, token: '',
    authMode: 'token', readOnly: false, followLinks: true,
  }
  host.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values } }]
  const updates = []
  let releaseUpdate
  host.ctx.settings.update = async (ns, patch) => {
    updates.push({ ns, patch })
    if (updates.length === 1) {
      host.emit('settings/document-updated', 'dsh-webdav-server')
      await new Promise((resolve) => { releaseUpdate = resolve })
      Object.assign(host.state.describe[0].value, patch)
    }
  }
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls)
      plugin.apply(host.ctx, fullConfig(root, values))
      await waitFor(() => typeof releaseUpdate === 'function')
      await sleep(20)
      releaseUpdate()
      await waitFor(() => calls.length > 0)
      await sleep(60)
      assert.equal(updates.length, 1, '挂起期间的事件不得导致再次生成 token')
      assert.equal(calls.length, 1, '同一 token 不应触发重复重建')
      assert.equal(calls[0].token, updates[0].patch.token)
    })
  } finally {
    host.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('毒化配置等待期间卸载：取消 1.5s 兜底定时器，不启动监听', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const host = makeHost()
  const calls = []
  host.state.describe = undefined
  try {
    await withStubbedEngine(async () => {
      stubEngine(calls)
      plugin.apply(host.ctx, {
        enabled: {}, root: {}, host: {}, port: {}, token: {},
        authMode: {}, readOnly: {}, followLinks: {},
      })
      await sleep(30)
      host.dispose()
      await sleep(1650)
      assert.deepEqual(calls, [], '卸载后兜底定时器不得再触发启动')
    })
  } finally {
    host.dispose()
  }
})

test('监听启动在途时卸载：迟到的 server 立即关闭，不再保留旧实例', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const host = makeHost()
  const values = {
    enabled: true, root, host: '127.0.0.1', port: 19149, token: 'tk',
    authMode: 'token', readOnly: false, followLinks: true,
  }
  host.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values } }]
  let releaseStart
  let closed = 0
  try {
    await withStubbedEngine(async () => {
      engine.createWebdavApp = async (cfg) => ({ app: { cfg } })
      engine.startListener = async () => {
        await new Promise((resolve) => { releaseStart = resolve })
        return { close(cb) { closed += 1; if (cb) cb() } }
      }
      plugin.apply(host.ctx, fullConfig(root, values))
      await waitFor(() => typeof releaseStart === 'function')
      host.dispose()
      releaseStart()
      await sleep(40)
      assert.equal(closed, 1, '卸载后迟到的 listener 必须被关闭')
      const res = mockRes()
      await host.routes[0].handler({ method: 'GET', url: '/dsh-webdav-server/api/status', headers: {} }, res)
      assert.equal(JSON.parse(res.body).running, false)
    })
  } finally {
    host.dispose()
  }
})

test('reconcile 串行合并：并发配置变更不重叠监听，只按最新配置重建一次', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const host = makeHost()
  const events = []
  let active = 0
  let maxActive = 0
  let releaseFirst
  const values = {
    enabled: true, root, host: '127.0.0.1', port: 19151, token: 'tk',
    authMode: 'token', readOnly: false, followLinks: true,
  }
  host.state.describe = [{ ns: 'dsh-webdav-server', value: { ...values } }]
  try {
    await withStubbedEngine(async () => {
      engine.createWebdavApp = async (cfg) => ({ app: { cfg } })
      engine.startListener = async (_app, cfg) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        events.push(cfg.port)
        if (cfg.port === 19151) await new Promise((resolve) => { releaseFirst = resolve })
        active -= 1
        return { close(cb) { if (cb) cb() } }
      }
      plugin.apply(host.ctx, fullConfig(root, values))
      await waitFor(() => typeof releaseFirst === 'function')
      host.emit('settings/document-updated', 'dsh-webdav-server')
      host.state.describe[0].value.port = 19152
      host.emit('settings/document-updated', 'dsh-webdav-server')
      host.state.describe[0].value.port = 19153
      host.emit('settings/document-updated', 'dsh-webdav-server')
      releaseFirst()
      await waitFor(() => events.includes(19153))
      await sleep(30)
      assert.equal(maxActive, 1, 'reconcile 必须串行')
      assert.deepEqual(events, [19151, 19153], '合并期间多次变更只重建到最新配置')
    })
  } finally {
    host.dispose()
  }
})

test('启动失败（如 EADDRINUSE）会清指纹，后续可重试恢复', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-timing-'))
  const host = makeHost()
  const calls = []
  let fail = true
  host.state.describe = [{
    ns: 'dsh-webdav-server',
    value: {
      enabled: true, root, host: '127.0.0.1', port: 19161, token: 'tk',
      authMode: 'token', readOnly: false, followLinks: true,
    },
  }]
  try {
    await withStubbedEngine(async () => {
      engine.createWebdavApp = async (cfg) => ({ app: { cfg } })
      engine.startListener = async (_app, cfg) => {
        calls.push(cfg.port)
        if (fail) { const e = new Error('listen EADDRINUSE 127.0.0.1:19161'); e.code = 'EADDRINUSE'; throw e }
        return { close(cb) { if (cb) cb() } }
      }
      plugin.apply(host.ctx, fullConfig(root, { ...host.state.describe[0].value }))
      await waitFor(() => calls.length === 1)
      await sleep(20)
      const res1 = mockRes()
      await host.routes[0].handler({ method: 'GET', url: '/dsh-webdav-server/api/status', headers: {} }, res1)
      const st1 = JSON.parse(res1.body)
      assert.equal(st1.running, false)
      assert.match(st1.error, /已被占用/)

      fail = false
      // 配置不变时再次触发 reconcile（如 PUT settings 同值）应能重试成功
      const resPut = mockRes()
      await host.routes[0].handler({
        method: 'PUT', url: '/dsh-webdav-server/api/settings', headers: {},
        on: (event, fn) => { if (event === 'data') fn(Buffer.from('{}')); if (event === 'end') fn() },
      }, resPut)
      await waitFor(() => calls.length === 2)
      await sleep(20)
      const res2 = mockRes()
      await host.routes[0].handler({ method: 'GET', url: '/dsh-webdav-server/api/status', headers: {} }, res2)
      const st2 = JSON.parse(res2.body)
      assert.equal(st2.running, true)
      assert.equal(st2.error, null)
      assert.deepEqual(calls, [19161, 19161])
    })
  } finally {
    host.dispose()
  }
})

test('volatile 引用拆包工具：isVolatileRef / unrefConfigValue / saneConfigValues', () => {
  const ref = volatileRef(19143)
  assert.equal(isVolatileRef(ref), true)
  assert.equal(isVolatileRef({}), false)
  assert.equal(unrefConfigValue(ref), 19143)
  const sane = saneConfigValues({
    enabled: volatileRef(true),
    port: volatileRef(19143),
    token: volatileRef('tk'),
    host: {},
    junk: 'x',
  })
  assert.deepEqual(sane, { enabled: true, port: 19143, token: 'tk' })
  const throwingRef = { get() { throw new Error('boom') }, [VOLATILE_WRITE]: () => {} }
  assert.equal(unrefConfigValue(throwingRef), undefined)
  assert.deepEqual(
    saneConfigValues({ port: '19143', token: volatileRef('tk'), host: throwingRef }),
    { port: 19143, token: 'tk' },
  )
})
