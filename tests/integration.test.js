// Runs the real engine + http piece against a local mock server.
// Needs a completed scripts/build.sh (engine/main.js + build-manifest.json).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { loadConfig } = require('../dist/config')
const { Runner } = require('../dist/runner')
const { buildServer } = require('../dist/server')

const ROOT = path.resolve(__dirname, '..')
const built = fs.existsSync(path.join(ROOT, 'build-manifest.json')) && fs.existsSync(path.join(ROOT, 'engine', 'main.js'))
const TOKEN = 'integration-token'

let mock, baseUrl, runner, app
const received = []

test.before(async () => {
  if (!built) return
  mock = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body })
      res.setHeader('content-type', 'application/json')
      if (req.url.startsWith('/users/')) {
        res.end(JSON.stringify({ id: req.url.split('/')[2], name: 'Ada' }))
      } else if (req.url === '/greetings') {
        res.statusCode = 201
        res.end(JSON.stringify({ saved: JSON.parse(body || '{}') }))
      } else if (req.url === '/fail') {
        res.statusCode = 500
        res.end(JSON.stringify({ error: 'upstream broke' }))
      } else {
        res.end(JSON.stringify({ ok: true, path: req.url }))
      }
    })
  })
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  baseUrl = `http://127.0.0.1:${mock.address().port}`
  runner = new Runner(loadConfig({ root: ROOT, poolSize: 2, jobTimeoutMs: 30000, token: TOKEN }))
  await runner.start()
  app = buildServer(runner, TOKEN)
})

test.after(async () => {
  if (!built) return
  await app.close()
  await runner.stop()
  mock.close()
})

const auth = { authorization: `Bearer ${TOKEN}` }

test('GET /pieces lists installed pieces with actions', { skip: !built }, async () => {
  const res = await app.inject({ method: 'GET', url: '/pieces', headers: auth })
  assert.equal(res.statusCode, 200)
  const httpPiece = res.json().pieces.find((p) => p.name === 'http')
  assert.ok(httpPiece.actions.send_request)
})

test('POST /run-action runs the http piece against a mock server', { skip: !built }, async () => {
  const res = await app.inject({
    method: 'POST', url: '/run-action', headers: auth,
    payload: { piece: 'http', action: 'send_request', props: {
      method: 'GET', url: `${baseUrl}/ping`, headers: { 'X-Test': '1' }, queryParams: { a: 'b' }, body_type: 'none', response_is_binary: false } },
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().ok, true)
  assert.equal(res.json().output.status, 200)
  assert.deepEqual(res.json().output.body, { ok: true, path: '/ping?a=b' })
  assert.equal(received.at(-1).headers['x-test'], '1')
})

test('POST /run-action returns 422 with the step when the action fails', { skip: !built }, async () => {
  const res = await app.inject({
    method: 'POST', url: '/run-action', headers: auth,
    payload: { piece: 'http', action: 'send_request', props: {
      method: 'GET', url: `${baseUrl}/fail`, headers: {}, queryParams: {}, body_type: 'none', response_is_binary: false } },
  })
  assert.equal(res.statusCode, 422, res.body)
  assert.equal(res.json().ok, false)
  assert.equal(res.json().step, 'send_request')
})

test('POST /run-action rejects pieces that are not installed', { skip: !built }, async () => {
  const res = await app.inject({ method: 'POST', url: '/run-action', headers: auth, payload: { piece: 'stripe', action: 'x', props: {} } })
  assert.equal(res.statusCode, 404)
  assert.equal(res.json().ok, false)
})

test('POST /run-flow runs a two-step flow end to end', { skip: !built }, async () => {
  const flow = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'two-step-flow.json'), 'utf8'))
  const res = await app.inject({
    method: 'POST', url: '/run-flow', headers: auth,
    payload: { flow, triggerPayload: { body: { baseUrl, userId: '42' } }, connections: {}, runId: 'run-e2e-1' },
  })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.equal(body.status, 'SUCCEEDED', JSON.stringify(body))
  assert.equal(body.ok, true)
  assert.equal(body.runId, 'run-e2e-1')
  assert.deepEqual(body.steps.step_1.output.body, { id: '42', name: 'Ada' })
  assert.equal(body.steps.step_2.output.status, 201)
  assert.deepEqual(body.steps.step_2.output.body, { saved: { message: 'Hello Ada' } })
})

test('POST /run-flow reports a failed step', { skip: !built }, async () => {
  const flow = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'two-step-flow.json'), 'utf8'))
  flow.trigger.nextAction.settings.input.url = `${baseUrl}/fail`
  const res = await app.inject({ method: 'POST', url: '/run-flow', headers: auth, payload: { flow, triggerPayload: { body: { baseUrl } } } })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().ok, false)
  assert.equal(res.json().status, 'FAILED')
  assert.equal(res.json().failedStep.name, 'step_1')
  assert.doesNotMatch(res.json().failedStep.message, /__apErrorVersion/)
})

test('a flow cannot use a connection that was not sent with the run', { skip: !built }, async () => {
  const flow = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'two-step-flow.json'), 'utf8'))
  // Point step_1 at a Twilio action that needs a connection we do not provide.
  flow.trigger.nextAction.settings = {
    ...flow.trigger.nextAction.settings,
    pieceName: '@activepieces/piece-twilio', actionName: 'send_sms',
    input: { auth: "{{connections['other-client-twilio']}}", from: '+1', to: '+2', body: 'x' },
  }
  const res = await app.inject({ method: 'POST', url: '/run-flow', headers: auth, payload: { flow, triggerPayload: { body: {} }, connections: {} } })
  assert.equal(res.json().ok, false, res.body)
  assert.equal(res.json().failedStep?.name, 'step_1')
  assert.match(JSON.stringify(res.json()), /other-client-twilio/)
})
