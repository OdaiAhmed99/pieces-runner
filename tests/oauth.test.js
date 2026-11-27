// OAuth2 endpoints against a local mock OAuth server. The first group uses a fake runner (no
// engine); the last group runs the real engine to prove an exchanged token works in /run-action
// and that /validate-auth reaches the piece's own check.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { buildServer } = require('../dist/server')
const { errors } = require('../dist/errors')
const { isExpired } = require('../dist/oauth/oauth2')

const TOKEN = 't'
const H = { authorization: `Bearer ${TOKEN}` }
const SECRET = 'very-secret-client-secret'

let oauthServer, oauthUrl
const tokenRequests = []
let nextTokenResponse = null

test.before(async () => {
  oauthServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(body))
      tokenRequests.push({ url: req.url, headers: req.headers, form })
      res.setHeader('content-type', 'application/json')
      if (nextTokenResponse) {
        const { status, json } = nextTokenResponse
        nextTokenResponse = null
        res.statusCode = status
        return res.end(JSON.stringify(json))
      }
      if (form.grant_type === 'refresh_token') {
        // Like most vendors: no new refresh_token on refresh.
        return res.end(JSON.stringify({ access_token: 'access-2', expires_in: 3600, token_type: 'Bearer' }))
      }
      if (req.url.startsWith('/acme/token') || req.url.startsWith('/token')) {
        return res.end(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, token_type: 'Bearer', scope: 'read write', team: { id: 'T1' } }))
      }
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise((r) => oauthServer.listen(0, '127.0.0.1', r))
  oauthUrl = `http://127.0.0.1:${oauthServer.address().port}`
})

test.after(() => oauthServer.close())

function pieceWith(shortName, auth) {
  return { shortName, packageName: `@activepieces/piece-${shortName}`, version: '1.0.0', metadata: { auth } }
}

function app(pieces, env = {}) {
  const map = Object.fromEntries(pieces.map((p) => [p.shortName, p]))
  const runner = {
    runAction: async () => ({}), runFlow: async () => ({}), validateAuth: async () => ({ ok: true, valid: true }),
    registry: {
      list: () => pieces, manifest: {},
      get: (n) => { const p = map[n]; if (!p) throw errors.notFound(`Piece "${n}" is not installed in this runner`); return p },
    },
    engine: { stats: () => ({}) },
  }
  return buildServer(runner, TOKEN, { env })
}

const basic = () => pieceWith('acme', {
  type: 'OAUTH2', authUrl: `${oauthUrl}/authorize`, tokenUrl: `${oauthUrl}/token`, scope: ['read', 'write'], extra: { audience: 'api' },
})

async function post(a, url, payload) {
  const res = await a.inject({ method: 'POST', url, headers: H, payload })
  return { status: res.statusCode, body: res.json(), raw: res.body }
}

test('authorize-url: default params, piece extra, caller state', async () => {
  const a = app([basic()])
  const { status, body } = await post(a, '/oauth/authorize-url', { piece: 'acme', clientId: 'cid', redirectUrl: 'https://django.test/cb', state: 'st-1' })
  assert.equal(status, 200, JSON.stringify(body))
  const u = new URL(body.url)
  assert.equal(u.origin + u.pathname, `${oauthUrl}/authorize`)
  const q = Object.fromEntries(u.searchParams)
  assert.deepEqual(q, { response_type: 'code', client_id: 'cid', redirect_uri: 'https://django.test/cb', access_type: 'offline', state: 'st-1', prompt: 'consent', scope: 'read write', audience: 'api' })
  assert.equal(body.codeVerifier, undefined)
  await a.close()
})

test('authorize-url: {subdomain} placeholder filled from props, missing one is a 400', async () => {
  const p = pieceWith('zen', {
    type: 'OAUTH2', authUrl: 'https://{subdomain}.zendesk.test/oauth/authorizations/new', tokenUrl: `${oauthUrl}/{tenant}/token`,
    scope: ['read'], prompt: 'omit', props: { subdomain: { displayName: 'Subdomain', required: true }, tenant: { displayName: 'Tenant' } },
  })
  const a = app([p])
  const ok = await post(a, '/oauth/authorize-url', { piece: 'zen', clientId: 'c', redirectUrl: 'https://d/cb', state: 's', props: { subdomain: 'acme' } })
  assert.equal(ok.status, 200, ok.raw)
  const u = new URL(ok.body.url)
  assert.equal(u.host, 'acme.zendesk.test')
  assert.equal(u.searchParams.has('prompt'), false)
  const missing = await post(a, '/oauth/authorize-url', { piece: 'zen', clientId: 'c', redirectUrl: 'https://d/cb', state: 's' })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /missing required connection settings: Subdomain/)
  // tokenUrl placeholder is resolved on exchange
  const ex = await post(a, '/oauth/exchange', { piece: 'zen', clientId: 'c', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'k', props: { subdomain: 'acme', tenant: 'acme' } })
  assert.equal(ex.status, 200, ex.raw)
  assert.equal(tokenRequests.at(-1).url, '/acme/token')
  assert.equal(ex.body.connection.token_url, `${oauthUrl}/acme/token`)
  await a.close()
})

test('PKCE S256: challenge matches the verifier, which is sent on exchange', async () => {
  const p = pieceWith('pk', { type: 'OAUTH2', authUrl: `${oauthUrl}/authorize`, tokenUrl: `${oauthUrl}/token`, scope: ['x'], pkce: true, pkceMethod: 'S256' })
  const a = app([p])
  const { body } = await post(a, '/oauth/authorize-url', { piece: 'pk', clientId: 'c', redirectUrl: 'https://d/cb', state: 's' })
  assert.ok(body.codeVerifier)
  const q = new URL(body.url).searchParams
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.equal(q.get('code_challenge'), crypto.createHash('sha256').update(body.codeVerifier).digest('base64url'))
  const ex = await post(a, '/oauth/exchange', { piece: 'pk', clientId: 'c', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'k', codeVerifier: body.codeVerifier })
  assert.equal(ex.status, 200, ex.raw)
  assert.equal(tokenRequests.at(-1).form.code_verifier, body.codeVerifier)
  await a.close()
})

test('exchange (authorization_code, BODY): sends code + client in body, returns the engine connection value', async () => {
  const a = app([basic()])
  const ex = await post(a, '/oauth/exchange', { piece: 'acme', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'the-code' })
  assert.equal(ex.status, 200, ex.raw)
  const sent = tokenRequests.at(-1)
  assert.deepEqual(sent.form, { grant_type: 'authorization_code', redirect_uri: 'https://d/cb', code: 'the-code', client_id: 'cid', client_secret: SECRET })
  assert.equal(sent.headers.authorization, undefined)
  const c = ex.body.connection
  assert.equal(c.type, 'OAUTH2')
  assert.equal(c.access_token, 'access-1')
  assert.equal(c.refresh_token, 'refresh-1')
  assert.equal(c.expires_in, 3600)
  assert.equal(c.scope, 'read write')
  assert.equal(c.token_type, 'Bearer')
  assert.deepEqual(c.data, { team: { id: 'T1' } })
  assert.equal(c.token_url, `${oauthUrl}/token`)
  assert.equal(c.client_id, 'cid')
  assert.equal(c.grant_type, 'authorization_code')
  assert.equal(c.authorization_method, 'BODY')
  assert.ok(Math.abs(c.claimed_at - Date.now() / 1000) < 5)
  await a.close()
})

test('exchange (HEADER): client goes in a Basic header, not the body', async () => {
  const p = pieceWith('hdr', { type: 'OAUTH2', authUrl: `${oauthUrl}/authorize`, tokenUrl: `${oauthUrl}/token`, scope: ['x'], authorizationMethod: 'HEADER' })
  const a = app([p])
  const ex = await post(a, '/oauth/exchange', { piece: 'hdr', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'k' })
  assert.equal(ex.status, 200, ex.raw)
  const sent = tokenRequests.at(-1)
  assert.equal(sent.headers.authorization, `Basic ${Buffer.from(`cid:${SECRET}`).toString('base64')}`)
  assert.equal(sent.form.client_secret, undefined)
  assert.equal(sent.form.client_id, undefined)
  assert.equal(ex.body.connection.authorization_method, 'HEADER')
  await a.close()
})

test('exchange (client_credentials): no code, scope + props in the body; refresh re-runs the grant', async () => {
  const p = pieceWith('cc', { type: 'OAUTH2', authUrl: '', tokenUrl: `${oauthUrl}/token`, scope: ['api.{region}'], grantType: 'client_credentials', props: { region: { displayName: 'Region' } } })
  const a = app([p])
  const ex = await post(a, '/oauth/exchange', { piece: 'cc', clientId: 'cid', clientSecret: SECRET, props: { region: 'eu' } })
  assert.equal(ex.status, 200, ex.raw)
  assert.deepEqual(tokenRequests.at(-1).form, { grant_type: 'client_credentials', scope: 'api.eu', region: 'eu', client_id: 'cid', client_secret: SECRET })
  assert.equal(ex.body.connection.grant_type, 'client_credentials')
  const rf = await post(a, '/oauth/refresh', { piece: 'cc', connection: ex.body.connection, force: true })
  assert.equal(rf.status, 200, rf.raw)
  assert.equal(rf.body.refreshed, true)
  assert.equal(tokenRequests.at(-1).form.grant_type, 'client_credentials')
  await a.close()
})

test('refresh: skipped while fresh, refreshes when inside the 15-minute window, keeps the old refresh_token', async () => {
  const a = app([basic()])
  const { body } = await post(a, '/oauth/exchange', { piece: 'acme', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'k' })
  const before = tokenRequests.length
  const fresh = await post(a, '/oauth/refresh', { piece: 'acme', connection: body.connection })
  assert.equal(fresh.body.refreshed, false)
  assert.equal(tokenRequests.length, before)

  const stale = { ...body.connection, claimed_at: Math.round(Date.now() / 1000) - 3000 } // 10 min left
  assert.equal(isExpired(stale), true)
  const rf = await post(a, '/oauth/refresh', { piece: 'acme', connection: stale })
  assert.equal(rf.status, 200, rf.raw)
  assert.equal(rf.body.refreshed, true)
  assert.deepEqual(tokenRequests.at(-1).form, { grant_type: 'refresh_token', refresh_token: 'refresh-1', client_id: 'cid', client_secret: SECRET })
  assert.equal(rf.body.connection.access_token, 'access-2')
  assert.equal(rf.body.connection.refresh_token, 'refresh-1')
  assert.ok(rf.body.connection.claimed_at > stale.claimed_at)

  const noRefreshToken = await post(a, '/oauth/refresh', { piece: 'acme', connection: { ...stale, refresh_token: undefined } })
  assert.equal(noRefreshToken.body.refreshed, false)
  await a.close()
})

test('vendor errors come back as {ok:false} with the OAuth code and never the secret', async () => {
  const a = app([basic()])
  nextTokenResponse = { status: 400, json: { error: 'invalid_grant', error_description: 'Code expired' } }
  const bad = await post(a, '/oauth/exchange', { piece: 'acme', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'old' })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.ok, false)
  assert.equal(bad.body.error, 'Token request failed (invalid_grant): Code expired')
  assert.deepEqual(bad.body.details, { oauthError: 'invalid_grant', vendorStatus: 400 })
  assert.doesNotMatch(bad.raw, new RegExp(SECRET))

  nextTokenResponse = { status: 401, json: { error: 'invalid_client' } }
  const client = await post(a, '/oauth/exchange', { piece: 'acme', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'k' })
  assert.equal(client.status, 502)
  assert.equal(client.body.ok, false)
  await a.close()
})

test('client id/secret fall back to OAUTH_<PIECE>_CLIENT_ID / _CLIENT_SECRET', async () => {
  const p = pieceWith('google-drive', { type: 'OAUTH2', authUrl: `${oauthUrl}/authorize`, tokenUrl: `${oauthUrl}/token`, scope: ['x'] })
  const a = app([p], { OAUTH_GOOGLE_DRIVE_CLIENT_ID: 'env-id', OAUTH_GOOGLE_DRIVE_CLIENT_SECRET: 'env-secret' })
  const url = await post(a, '/oauth/authorize-url', { piece: 'google-drive', redirectUrl: 'https://d/cb', state: 's' })
  assert.equal(new URL(url.body.url).searchParams.get('client_id'), 'env-id')
  const ex = await post(a, '/oauth/exchange', { piece: 'google-drive', redirectUrl: 'https://d/cb', code: 'k' })
  assert.equal(ex.status, 200, ex.raw)
  assert.equal(tokenRequests.at(-1).form.client_secret, 'env-secret')
  await a.close()
})

test('input errors: non-OAuth piece, missing fields, unknown piece, no bearer', async () => {
  const a = app([basic(), pieceWith('tg', { type: 'SECRET_TEXT' })])
  const notOauth = await post(a, '/oauth/authorize-url', { piece: 'tg', clientId: 'c', redirectUrl: 'https://d/cb', state: 's' })
  assert.equal(notOauth.status, 400)
  assert.match(notOauth.body.error, /does not use OAuth2/)
  const noState = await post(a, '/oauth/authorize-url', { piece: 'acme', clientId: 'c', redirectUrl: 'https://d/cb' })
  assert.equal(noState.status, 400)
  const noCode = await post(a, '/oauth/exchange', { piece: 'acme', clientId: 'c', clientSecret: 's', redirectUrl: 'https://d/cb' })
  assert.equal(noCode.status, 400)
  assert.match(noCode.body.error, /code is required/)
  const unknown = await post(a, '/oauth/exchange', { piece: 'nope' })
  assert.equal(unknown.status, 404)
  const anon = await a.inject({ method: 'POST', url: '/oauth/exchange', payload: {} })
  assert.equal(anon.statusCode, 401)
  await a.close()
})

test('nothing secret is logged', async () => {
  const lines = []
  const orig = { log: console.log, error: console.error, warn: console.warn }
  console.log = console.error = console.warn = (...args) => lines.push(args.join(' '))
  try {
    const a = app([basic()])
    const ex = await post(a, '/oauth/exchange', { piece: 'acme', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'the-code' })
    await post(a, '/oauth/refresh', { piece: 'acme', connection: ex.body.connection, force: true })
    nextTokenResponse = { status: 400, json: { error: 'invalid_grant' } }
    await post(a, '/oauth/exchange', { piece: 'acme', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'the-code' })
    await a.close()
  }
  finally {
    Object.assign(console, orig)
  }
  const all = lines.join('\n')
  assert.ok(lines.length > 0)
  for (const s of [SECRET, 'the-code', 'access-1', 'access-2', 'refresh-1']) {
    assert.doesNotMatch(all, new RegExp(s))
  }
})

// ---- real engine ---------------------------------------------------------------------------

const ROOT = path.resolve(__dirname, '..')
const built = fs.existsSync(path.join(ROOT, 'build-manifest.json')) && fs.existsSync(path.join(ROOT, 'engine', 'main.js'))

test('real engine: OAuth exchange for a real piece, token works in /run-action, /validate-auth', { skip: !built }, async (t) => {
  const { loadConfig } = require('../dist/config')
  const { Runner } = require('../dist/runner')
  const runner = new Runner(loadConfig({ root: ROOT, poolSize: 1, jobTimeoutMs: 30000, token: TOKEN }))
  await runner.start()
  const api = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.headers.authorization === 'Bearer access-1') return res.end(JSON.stringify({ me: 'ada' }))
    res.statusCode = 401
    res.end(JSON.stringify({ error: 'bad token' }))
  })
  await new Promise((r) => api.listen(0, '127.0.0.1', r))
  const a = buildServer(runner, TOKEN)
  try {
    // Use the real slack piece metadata, with its token URL pointed at the mock OAuth server.
    const slack = runner.registry.get('slack')
    const slackAuth = (Array.isArray(slack.metadata.auth) ? slack.metadata.auth : [slack.metadata.auth]).find((x) => x.type === 'OAUTH2')
    assert.ok(slackAuth, 'slack declares OAuth2')
    const url = await post(a, '/oauth/authorize-url', { piece: 'slack', clientId: 'cid', redirectUrl: 'https://d/cb', state: 's' })
    assert.equal(url.status, 200, url.raw)
    assert.equal(new URL(url.body.url).origin + new URL(url.body.url).pathname, slackAuth.authUrl.split('?')[0])
    const realTokenUrl = slackAuth.tokenUrl
    slackAuth.tokenUrl = `${oauthUrl}/token`
    const ex = await post(a, '/oauth/exchange', { piece: 'slack', clientId: 'cid', clientSecret: SECRET, redirectUrl: 'https://d/cb', code: 'k' })
    slackAuth.tokenUrl = realTokenUrl
    assert.equal(ex.status, 200, ex.raw)
    const connection = ex.body.connection

    // The exchanged access token authenticates a real piece action against a mock API.
    const run = await post(a, '/run-action', { piece: 'http', action: 'send_request', props: {
      method: 'GET', url: `http://127.0.0.1:${api.address().port}/me`, headers: {}, queryParams: {}, body_type: 'none', response_is_binary: false,
      authType: 'BEARER_TOKEN', authFields: { token: connection.access_token } } })
    assert.equal(run.status, 200, run.raw)
    assert.deepEqual(run.body.output.body, { me: 'ada' })

    // The connection value is accepted by the engine for an OAuth2 piece (validate-auth).
    const v = await post(a, '/validate-auth', { piece: 'slack', auth: connection })
    assert.equal(v.status, 200, v.raw)
    assert.equal(typeof v.body.valid, 'boolean')
    t.diagnostic(`slack validate-auth on mock token: ${JSON.stringify(v.body)}`)

    const missing = await post(a, '/validate-auth', { piece: 'slack' })
    assert.equal(missing.status, 400)
  }
  finally {
    await a.close()
    await runner.stop()
    api.close()
  }
})

test('validate-auth maps the engine answer, including an invalid connection', async () => {
  const { Runner } = require('../dist/runner')
  const sent = []
  const r = Object.create(Runner.prototype)
  Object.assign(r, {
    config: { jobTimeoutMs: 1000, publicUrl: 'http://x/api/' },
    registry: { get: () => ({ shortName: 'acme', packageName: '@activepieces/piece-acme', version: '1.0.0' }), authTypes: () => ['SECRET_TEXT'] },
    callbacks: { internalApiUrl: 'http://127.0.0.1:1/', openRun: () => ({ token: 'tok' }), closeRun: () => undefined },
    engine: { execute: async (type, op) => { sent.push({ type, op }); return { status: 'OK', response: { valid: false, error: 'Invalid API key' } } } },
  })
  const res = await r.validateAuth({ piece: 'acme', auth: 'sk_bad' })
  assert.deepEqual(res, { ok: true, valid: false, error: 'Invalid API key' })
  assert.equal(sent[0].type, 'EXECUTE_VALIDATE_AUTH')
  assert.deepEqual(sent[0].op.auth, { type: 'SECRET_TEXT', secret_text: 'sk_bad' })
  assert.equal(sent[0].op.piece.pieceName, '@activepieces/piece-acme')
  assert.equal('projectId' in sent[0].op, false)
})
