// 宿主鉴权契约测试：新宿主 auth:'required' + owner peer；旧宿主
// requestRejection 回退；connection 缺失/异常路径。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = (await import('../src/index.js')).default

function makeHarness(options = {}) {
  const routes = []
  const cleanups = []
  const authCalls = { requestRejection: 0, admit: 0 }
  const mode = options.mode || 'legacy'
  let connection
  if (Object.prototype.hasOwnProperty.call(options, 'connection')) {
    connection = options.connection
  } else if (mode === 'new') {
    // 新宿主 fixture 显式挂上两个旧 API 探针：新宿主路径绝不能调用它们。
    connection = {
      requestRejection: () => { authCalls.requestRejection += 1; return 403 },
      admit: () => { authCalls.admit += 1; return { rejection: 403 } },
    }
  } else {
    connection = {
      requestRejection: () => {
        authCalls.requestRejection += 1
        return options.rejection
      },
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'dws-auth-'))
  const ctx = {
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    settings: { describe: () => [], update: async () => {} },
    on: () => () => {},
    effect: (fn) => {
      const cleanup = fn && fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  if (connection !== undefined) ctx.connection = connection
  plugin.apply(ctx, { enabled: false, root, token: 'test-token-123456' })
  const route = routes.find((item) => item.path === '/dsh-webdav-server/api')
  assert.ok(route, 'the API route must be registered')
  return {
    route,
    ctx,
    getAuthCalls: () => ({ ...authCalls }),
    dispose: () => {
      for (const cleanup of cleanups) try { cleanup() } catch {}
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = {}
      for (const [key, value] of Object.entries(headers || {})) this.headers[key.toLowerCase()] = value
    },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

async function call(route, url, options = {}) {
  const req = { method: options.method || 'GET', url, headers: {} }
  const res = mockRes()
  // 新宿主固定传 (req, res, peer)；旧宿主只传 (req, res)。
  if (options.mode === 'new') await route.handler(req, res, options.peer)
  else await route.handler(req, res)
  let json = null
  if (res.body) {
    try { json = JSON.parse(res.body) } catch { /* 非 JSON 由原始体断言负责 */ }
  }
  return { status: res.status, headers: res.headers, rawBody: res.body, json }
}

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function assertJsonError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.rawBody, '', '拒绝响应必须是非空 JSON')
  assert.ok(res.json && typeof res.json === 'object', '拒绝响应必须是 JSON 对象')
  assert.equal(typeof res.json.error, 'string')
  assert.ok(res.json.error.length > 0)
  if (pattern) assert.match(res.json.error, pattern)
}

test('新宿主：路由声明 auth required，owner peer 放行且不调用旧 connection API', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    assert.equal(env.route.auth, 'required')
    assert.equal(env.route.kind, 'prefix')
    assert.equal(env.route.path, '/dsh-webdav-server/api')

    const res = await call(env.route, '/dsh-webdav-server/api/status', { mode: 'new', peer: ownerPeer() })
    assert.equal(res.status, 200)
    assert.match(res.headers['content-type'], /^application\/json/)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.enabled, false)
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('新宿主：无 peer / 非 owner / 已中止 peer 返回非空 JSON 403/401', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    const cases = [
      { peer: undefined, status: 403, pattern: /peer/i },
      { peer: null, status: 403, pattern: /peer/i },
      { peer: {}, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'user' } }, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
    ]
    for (const item of cases) {
      const res = await call(env.route, '/dsh-webdav-server/api/status', {
        mode: 'new',
        peer: item.peer,
      })
      assertJsonError(res, item.status, item.pattern)
    }
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('新宿主：connection getter 抛错也不影响 owner peer 放行', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    Object.defineProperty(env.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    const res = await call(env.route, '/dsh-webdav-server/api/status', { mode: 'new', peer: ownerPeer() })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
  } finally {
    env.dispose()
  }
})

test('新宿主：peer.principal / peer.signal getter 抛错时 fail-closed 403 JSON', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    const badPrincipal = {}
    Object.defineProperty(badPrincipal, 'principal', {
      enumerable: true,
      get() { throw new Error('principal getter exploded') },
    })
    const badSignal = { principal: { kind: 'owner' } }
    Object.defineProperty(badSignal, 'signal', {
      enumerable: true,
      get() { throw new Error('signal getter exploded') },
    })
    for (const peer of [badPrincipal, badSignal]) {
      assertJsonError(
        await call(env.route, '/dsh-webdav-server/api/status', { mode: 'new', peer }),
        403,
        /trust check failed/i,
      )
    }
  } finally {
    env.dispose()
  }
})

test('旧宿主：requestRejection 状态码保留且拒绝返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = makeHarness({ rejection: status })
    try {
      const res = await call(env.route, '/dsh-webdav-server/api/status')
      assertJsonError(
        res,
        status,
        status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i,
      )
      assert.deepEqual(env.getAuthCalls(), { requestRejection: 1, admit: 0 })
    } finally {
      env.dispose()
    }
  }
  const allowed = makeHarness({ rejection: undefined })
  try {
    const ok = await call(allowed.route, '/dsh-webdav-server/api/status')
    assert.equal(ok.status, 200)
    assert.equal(ok.json.ok, true)
    assert.deepEqual(allowed.getAuthCalls(), { requestRejection: 1, admit: 0 })
  } finally {
    allowed.dispose()
  }
})

test('旧宿主：connection 缺失或无鉴权 API 时放行', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function' }]) {
    const env = makeHarness({ connection })
    try {
      const res = await call(env.route, '/dsh-webdav-server/api/status')
      assert.equal(res.status, 200)
      assert.match(res.headers['content-type'], /^application\/json/)
      assert.equal(res.json.ok, true)
    } finally {
      env.dispose()
    }
  }
})

test('旧宿主：connection 访问抛错或 requestRejection 抛错时 fail-closed 403 JSON', async () => {
  const throwingCall = makeHarness({
    connection: { requestRejection: () => { throw new Error('trust service exploded') } },
  })
  try {
    assertJsonError(
      await call(throwingCall.route, '/dsh-webdav-server/api/status'),
      403,
      /trust check failed/i,
    )
  } finally {
    throwingCall.dispose()
  }

  const throwingGetter = makeHarness()
  try {
    Object.defineProperty(throwingGetter.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    assertJsonError(
      await call(throwingGetter.route, '/dsh-webdav-server/api/status'),
      403,
      /trust check failed/i,
    )
  } finally {
    throwingGetter.dispose()
  }

  const admitOnly = makeHarness({ connection: { admit: () => ({}) } })
  try {
    assertJsonError(
      await call(admitOnly.route, '/dsh-webdav-server/api/status'),
      403,
      /peer/i,
    )
  } finally {
    admitOnly.dispose()
  }

  const throwingMember = makeHarness({
    connection: { get requestRejection() { throw new Error('requestRejection getter exploded') } },
  })
  try {
    assertJsonError(
      await call(throwingMember.route, '/dsh-webdav-server/api/status'),
      403,
      /trust check failed/i,
    )
  } finally {
    throwingMember.dispose()
  }

  const throwingAdmit = makeHarness({
    connection: { requestRejection: undefined, get admit() { throw new Error('admit getter exploded') } },
  })
  try {
    assertJsonError(
      await call(throwingAdmit.route, '/dsh-webdav-server/api/status'),
      403,
      /trust check failed/i,
    )
  } finally {
    throwingAdmit.dispose()
  }
})
