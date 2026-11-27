const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PieceRegistry } = require('../dist/registry')
const { toConnectionValue } = require('../dist/auth')
const { buildServer, checkBearer } = require('../dist/server')
const { errors } = require('../dist/errors')
const { stripSecrets } = require('../dist/runner')

function fakeRoot({ config, built }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-unit-'))
  fs.writeFileSync(path.join(dir, 'runner.config.json'), JSON.stringify({ activepiecesRef: '0.91.0', pieces: config }))
  const pieces = {}
  for (const n of built) pieces[n] = { package: `@activepieces/piece-${n}`, version: '1.0.0', dir: `pieces/x/${n}` }
  fs.writeFileSync(path.join(dir, 'build-manifest.json'), JSON.stringify({ activepiecesRef: '0.91.0', commit: 'abc', builtAt: 'now', node: 'v22', engine: null, pieces }))
  return dir
}

test('registry serves only pieces listed in runner.config.json', () => {
  const reg = new PieceRegistry(fakeRoot({ config: ['http'], built: ['http', 'slack'] }))
  assert.deepEqual(reg.list().map((p) => p.shortName), ['http'])
  assert.equal(reg.get('@activepieces/piece-http').shortName, 'http')
  assert.equal(reg.get('piece-http').shortName, 'http')
  assert.throws(() => reg.get('slack'), (e) => e.statusCode === 404)
})

test('registry fails fast when a configured piece was not built', () => {
  assert.throws(() => new PieceRegistry(fakeRoot({ config: ['http', 'gmail'], built: ['http'] })), /not built: gmail/)
})

test('registry rejects unknown actions with 404', async () => {
  const reg = new PieceRegistry(fakeRoot({ config: ['http'], built: ['http'] }))
  await reg.loadAll(async () => ({ actions: { send_request: { name: 'send_request', displayName: 'Send', props: {} } }, triggers: {} }))
  assert.equal(reg.action('http', 'send_request').action.name, 'send_request')
  assert.throws(() => reg.action('http', 'nope'), (e) => e.statusCode === 404 && e.step === 'nope')
})

test('bearer check is exact', () => {
  assert.equal(checkBearer('Bearer abc', 'abc'), true)
  assert.equal(checkBearer('Bearer abcd', 'abc'), false)
  assert.equal(checkBearer('abc', 'abc'), false)
  assert.equal(checkBearer(undefined, 'abc'), false)
  assert.equal(checkBearer('Bearer ', ''), false)
})

test('auth values are shaped from the piece auth type', () => {
  assert.deepEqual(toConnectionValue('sk', ['SECRET_TEXT']), { type: 'SECRET_TEXT', secret_text: 'sk' })
  assert.deepEqual(toConnectionValue({ username: 'u', password: 'p' }, ['BASIC_AUTH']), { type: 'BASIC_AUTH', username: 'u', password: 'p' })
  assert.deepEqual(toConnectionValue({ apiKey: 'k' }, ['CUSTOM_AUTH']), { type: 'CUSTOM_AUTH', props: { apiKey: 'k' } })
  assert.equal(toConnectionValue({ access_token: 'a' }, ['OAUTH2']).access_token, 'a')
  assert.deepEqual(toConnectionValue({ type: 'SECRET_TEXT', secret_text: 'x' }, ['OAUTH2']), { type: 'SECRET_TEXT', secret_text: 'x' })
  assert.throws(() => toConnectionValue(42, ['SECRET_TEXT']), (e) => e.statusCode === 400)
})

test('resolved step inputs never return credentials', () => {
  const out = stripSecrets({ step_1: { input: { auth: { secret_text: 's' }, url: 'u' }, output: { ok: 1 } } })
  assert.equal(out.step_1.input.auth, '[REDACTED]')
  assert.equal(out.step_1.input.url, 'u')
})

function fakeRunner(overrides = {}) {
  return {
    registry: { list: () => [], manifest: { activepiecesRef: 'x' } },
    engine: { stats: () => ({ size: 1, ready: 1, busy: 0 }) },
    runAction: async () => ({ ok: true, output: 1 }),
    runFlow: async () => ({ ok: true }),
    ...overrides,
  }
}

test('server requires the bearer token on every route', async () => {
  const app = buildServer(fakeRunner(), 'secret')
  for (const url of ['/health', '/pieces']) {
    const res = await app.inject({ method: 'GET', url })
    assert.equal(res.statusCode, 401)
    assert.deepEqual(res.json(), { ok: false, error: 'Missing or invalid bearer token', step: null })
  }
  const ok = await app.inject({ method: 'GET', url: '/health', headers: { authorization: 'Bearer secret' } })
  assert.equal(ok.statusCode, 200)
  await app.close()
})

test('runner errors map to {ok:false,error,step} with their status', async () => {
  const cases = [
    [errors.badRequest('bad', 's1'), 400],
    [errors.notFound('missing', 's2'), 404],
    [errors.stepFailed('boom', 's3'), 422],
    [errors.busy(), 503],
    [errors.timeout(10, 's4'), 504],
  ]
  for (const [err, status] of cases) {
    const app = buildServer(fakeRunner({ runAction: async () => { throw err } }), 't')
    const res = await app.inject({ method: 'POST', url: '/run-action', headers: { authorization: 'Bearer t' }, payload: {} })
    assert.equal(res.statusCode, status)
    assert.equal(res.json().ok, false)
    assert.equal(res.json().error, err.message)
    assert.equal(res.json().step, err.step ?? null)
    await app.close()
  }
})

test('unexpected errors are hidden behind a generic 500', async () => {
  const app = buildServer(fakeRunner({ runAction: async () => { throw new Error('db password=hunter2') } }), 't')
  const orig = console.error; console.error = () => {}
  const res = await app.inject({ method: 'POST', url: '/run-action', headers: { authorization: 'Bearer t' }, payload: {} })
  console.error = orig
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().error, 'Internal runner error')
  await app.close()
})

test('piece errors are reduced to a readable message without stack or vendor body', () => {
  const { parsePieceError } = require('../dist/runner')
  const raw = JSON.stringify({ __apErrorVersion: 1, message: 'Invalid Credentials', errorName: 'GaxiosError', status: 401, responseBody: { token: 'x' }, raw: 'stack...' })
  assert.deepEqual(parsePieceError(raw), { message: 'Invalid Credentials', details: { errorName: 'GaxiosError', status: 401 } })
  assert.deepEqual(parsePieceError('plain'), { message: 'plain' })
  assert.deepEqual(parsePieceError(undefined), { message: 'Action failed' })
})
