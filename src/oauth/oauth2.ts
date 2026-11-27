/*
 * OAuth2 authorize / exchange / refresh, ported from the Activepieces server.
 *
 * Source (Activepieces 0.91.0, commit da4410d1bf6212054e55805a98d566ff1b9310b2, MIT licence):
 *   packages/server/api/src/app/app-connection/app-connection-service/oauth2/oauth2-util.ts
 *   packages/server/api/src/app/app-connection/app-connection-service/oauth2/services/credentials-oauth2-service.ts
 *   packages/core/shared/src/lib/automation/app-connection/app-connection.ts (resolveValueFromProps)
 *
 * The server code depends on server-only modules (piece metadata DB, secret managers, axios,
 * Fastify logger), so the logic is copied here instead of built from the tag. Behaviour kept:
 * default query params (access_type=offline, prompt=consent), piece `extra` params, `prompt`
 * override/omit, PKCE plain|S256, {placeholder} props in authUrl/tokenUrl/scope, BODY vs HEADER
 * client authentication, authorization_code and client_credentials grants, the 15-minute
 * refresh window and the non-null merge on refresh. Changes: client id/secret come from the
 * caller (no secret manager), `state` comes from the caller, native fetch instead of axios,
 * and nothing is logged.
 */
import { createHash, randomBytes } from 'node:crypto'
import { errors, RunnerError } from '../errors'

export const BOTH_GRANTS = 'both_client_credentials_and_authorization_code'
const REFRESH_WINDOW_SECONDS = 15 * 60
const DEFAULT_EXPIRES_IN_SECONDS = 60 * 60
const TOKEN_TIMEOUT_MS = 20_000

export type OAuth2PieceAuth = {
    type: 'OAUTH2'
    authUrl: string
    tokenUrl: string
    scope: string[]
    prompt?: 'none' | 'consent' | 'login' | 'omit'
    pkce?: boolean
    pkceMethod?: 'plain' | 'S256'
    authorizationMethod?: 'HEADER' | 'BODY'
    grantType?: 'authorization_code' | 'client_credentials' | typeof BOTH_GRANTS
    extra?: Record<string, string>
    props?: Record<string, { displayName?: string, required?: boolean }>
}

export type OAuth2ConnectionValue = {
    type: 'OAUTH2'
    access_token: string
    refresh_token?: string
    expires_in?: number
    claimed_at: number
    token_type?: string
    scope?: string
    data: Record<string, unknown>
    token_url: string
    client_id: string
    client_secret: string
    redirect_url: string
    grant_type: string
    authorization_method: string
    props?: Record<string, unknown>
    [key: string]: unknown
}

export function resolveValueFromProps(props: Record<string, unknown> | undefined, value: string): string {
    let resolved = value
    for (const [key, v] of Object.entries(props ?? {})) {
        resolved = resolved.replaceAll(`{${key}}`, () => String(v))
    }
    return resolved
}

// A {placeholder} that names a declared auth prop must have a value (e.g. {subdomain}).
function assertPlaceholdersResolved(templates: string[], props: Record<string, unknown> | undefined, authProps: OAuth2PieceAuth['props']): void {
    const declared = authProps ?? {}
    const missing = [...new Set(templates.flatMap((t) => [...t.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1])))]
        .filter((key) => declared[key] !== undefined && declared[key] !== null)
        .filter((key) => {
            const value = props?.[key]
            return value === undefined || value === null || String(value).trim() === ''
        })
    if (missing.length > 0) {
        const labels = missing.map((key) => declared[key]?.displayName ?? key).join(', ')
        throw errors.badRequest(`missing required connection settings: ${labels}`)
    }
}

function selectScopes(requested: string[] | undefined, allowed: string[]): string[] {
    if (requested === undefined) {
        return allowed
    }
    const invalid = requested.filter((s) => !allowed.includes(s))
    if (invalid.length > 0) {
        throw errors.badRequest(`requested scopes are not declared by the piece: ${invalid.join(', ')}`)
    }
    if (requested.length === 0) {
        throw errors.badRequest('at least one scope must be selected')
    }
    return requested
}

export function buildAuthorizationUrl(auth: OAuth2PieceAuth, input: {
    clientId: string
    redirectUrl: string
    state: string
    props?: Record<string, unknown>
    scopes?: string[]
}): { url: string, codeVerifier?: string } {
    const scopes = selectScopes(input.scopes, auth.scope)
    assertPlaceholdersResolved([auth.authUrl, ...scopes], input.props, auth.props)
    const query: Record<string, string> = {
        response_type: 'code',
        client_id: input.clientId,
        redirect_uri: input.redirectUrl,
        access_type: 'offline',
        state: input.state,
        prompt: 'consent',
        scope: resolveValueFromProps(input.props, scopes.join(' ')),
        ...(auth.extra ?? {}),
    }
    if (auth.prompt === 'omit') {
        delete query.prompt
    }
    else if (auth.prompt !== undefined && auth.prompt !== null) {
        query.prompt = auth.prompt
    }
    let codeVerifier: string | undefined
    if (auth.pkce) {
        codeVerifier = randomBytes(32).toString('base64url').slice(0, 43)
        const method = auth.pkceMethod ?? 'plain'
        query.code_challenge_method = method
        query.code_challenge = method === 'S256'
            ? createHash('sha256').update(codeVerifier).digest('base64url')
            : codeVerifier
    }
    const url = new URL(resolveValueFromProps(input.props, auth.authUrl))
    for (const [key, value] of Object.entries(query)) {
        if (value !== '') {
            url.searchParams.append(key, value)
        }
    }
    return { url: url.toString(), ...(codeVerifier ? { codeVerifier } : {}) }
}

export type TokenFields = { access_token: string, expires_in?: number, data: Record<string, unknown>, claimed_at: number, [key: string]: unknown }

export function formatTokenResponse(response: Record<string, unknown>): TokenFields {
    const expiresIn = Number(response.expires_in)
    const data: Record<string, unknown> = { ...response }
    for (const key of ['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type']) {
        delete data[key]
    }
    return {
        ...response,
        access_token: String(response.access_token ?? ''),
        expires_in: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : undefined,
        data,
        claimed_at: Math.round(Date.now() / 1000),
    }
}

export function isExpired(connection: Pick<OAuth2ConnectionValue, 'grant_type' | 'refresh_token' | 'expires_in' | 'claimed_at'>, nowSeconds = Math.round(Date.now() / 1000)): boolean {
    const grantType = connection.grant_type ?? 'authorization_code'
    if (grantType === 'authorization_code' && !connection.refresh_token) {
        return false
    }
    const parsedExpiresIn = Number(connection.expires_in)
    const expiresIn = Number.isFinite(parsedExpiresIn) && parsedExpiresIn > 0 ? parsedExpiresIn : DEFAULT_EXPIRES_IN_SECONDS
    const parsedClaimedAt = Number(connection.claimed_at)
    const claimedAt = Number.isFinite(parsedClaimedAt) && parsedClaimedAt > 0 ? parsedClaimedAt : 0
    return nowSeconds + REFRESH_WINDOW_SECONDS >= claimedAt + expiresIn
}

function clientAuth(method: string, clientId: string, clientSecret: string, body: Record<string, string>, headers: Record<string, string>): void {
    switch (method) {
        case 'BODY':
            body.client_id = clientId
            body.client_secret = clientSecret
            return
        case 'HEADER':
            headers.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`
            return
        default:
            throw errors.badRequest(`Unknown authorization method: ${method}`)
    }
}

async function postToken(tokenUrl: string, body: Record<string, string>, headers: Record<string, string>, fetcher: typeof fetch): Promise<Record<string, unknown>> {
    let response: Response
    try {
        response = await fetcher(tokenUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...headers },
            body: new URLSearchParams(body),
            signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        })
    }
    catch (e) {
        throw new RunnerError(502, `Token endpoint unreachable: ${(e as Error).message}`)
    }
    const text = await response.text()
    let parsed: Record<string, unknown> = {}
    try {
        parsed = JSON.parse(text) as Record<string, unknown>
    }
    catch {
        // Some vendors answer form-encoded (e.g. GitHub without accept). Fall back to that.
        parsed = Object.fromEntries(new URLSearchParams(text))
    }
    if (!response.ok || parsed.error !== undefined && parsed.access_token === undefined) {
        // Only the OAuth error code and description go back; never the request or tokens.
        const code = typeof parsed.error === 'string' ? parsed.error : `http_${response.status}`
        const description = typeof parsed.error_description === 'string' ? `: ${parsed.error_description}` : ''
        const status = code === 'invalid_grant' ? 400 : 502
        throw new RunnerError(status, `Token request failed (${code})${description}`, undefined, { oauthError: code, vendorStatus: response.status })
    }
    if (typeof parsed.access_token !== 'string' || parsed.access_token === '') {
        throw new RunnerError(502, 'Token response has no access_token')
    }
    return parsed
}

export async function exchange(auth: OAuth2PieceAuth, input: {
    clientId: string
    clientSecret: string
    redirectUrl?: string
    code?: string
    codeVerifier?: string
    props?: Record<string, unknown>
    grantType?: string
}, fetcher: typeof fetch = fetch): Promise<OAuth2ConnectionValue> {
    const grantType = pickGrantType(auth, input)
    assertPlaceholdersResolved([auth.tokenUrl, ...auth.scope], input.props, auth.props)
    const tokenUrl = resolveValueFromProps(input.props, auth.tokenUrl)
    const body: Record<string, string> = { grant_type: grantType }
    if (grantType === 'authorization_code') {
        if (!input.code) {
            throw errors.badRequest('code is required for the authorization_code grant')
        }
        if (!input.redirectUrl) {
            throw errors.badRequest('redirectUrl is required for the authorization_code grant')
        }
        body.redirect_uri = input.redirectUrl
        body.code = input.code
    }
    else {
        const scope = auth.scope.join(' ')
        if (scope) {
            body.scope = resolveValueFromProps(input.props, scope)
        }
        for (const [key, value] of Object.entries(input.props ?? {})) {
            body[key] = String(value)
        }
    }
    if (input.codeVerifier) {
        body.code_verifier = input.codeVerifier
    }
    const headers: Record<string, string> = {}
    const authorizationMethod = auth.authorizationMethod ?? 'BODY'
    clientAuth(authorizationMethod, input.clientId, input.clientSecret, body, headers)
    const response = await postToken(tokenUrl, body, headers, fetcher)
    return {
        type: 'OAUTH2',
        ...formatTokenResponse(response),
        token_url: tokenUrl,
        client_id: input.clientId,
        client_secret: input.clientSecret,
        redirect_url: input.redirectUrl ?? '',
        grant_type: grantType,
        props: input.props,
        authorization_method: authorizationMethod,
    }
}

export async function refresh(connection: OAuth2ConnectionValue, input: {
    clientId?: string
    clientSecret?: string
    force?: boolean
}, fetcher: typeof fetch = fetch): Promise<{ refreshed: boolean, connection: OAuth2ConnectionValue }> {
    if (!connection || typeof connection.token_url !== 'string' || connection.token_url === '') {
        throw errors.badRequest('connection must be the value returned by /oauth/exchange (token_url missing)')
    }
    const grantType = connection.grant_type ?? 'authorization_code'
    if (grantType === 'authorization_code' && !connection.refresh_token) {
        return { refreshed: false, connection }
    }
    if (!input.force && !isExpired(connection)) {
        return { refreshed: false, connection }
    }
    const clientId = input.clientId || connection.client_id
    const clientSecret = input.clientSecret || connection.client_secret
    if (!clientId || !clientSecret) {
        throw errors.badRequest('clientId and clientSecret are required to refresh')
    }
    const body: Record<string, string> = {}
    if (grantType === 'authorization_code') {
        body.grant_type = 'refresh_token'
        body.refresh_token = String(connection.refresh_token)
    }
    else if (grantType === 'client_credentials') {
        body.grant_type = 'client_credentials'
        if (connection.scope) {
            body.scope = resolveValueFromProps(connection.props, connection.scope)
        }
        for (const [key, value] of Object.entries(connection.props ?? {})) {
            body[key] = String(value)
        }
    }
    else {
        throw errors.badRequest(`Unknown grant type: ${grantType}`)
    }
    const headers: Record<string, string> = {}
    clientAuth(connection.authorization_method || 'BODY', clientId, clientSecret, body, headers)
    const response = await postToken(connection.token_url, body, headers, fetcher)
    const fresh = Object.fromEntries(Object.entries(formatTokenResponse(response)).filter(([, v]) => v !== undefined && v !== null))
    return {
        refreshed: true,
        connection: { ...connection, ...fresh, client_id: clientId, client_secret: clientSecret, props: connection.props } as OAuth2ConnectionValue,
    }
}

function pickGrantType(auth: OAuth2PieceAuth, input: { code?: string, grantType?: string }): string {
    const declared = auth.grantType ?? 'authorization_code'
    if (declared === BOTH_GRANTS) {
        if (input.grantType === 'client_credentials' || input.grantType === 'authorization_code') {
            return input.grantType
        }
        return input.code ? 'authorization_code' : 'client_credentials'
    }
    if (input.grantType && input.grantType !== declared) {
        throw errors.badRequest(`This piece only supports the ${declared} grant`)
    }
    return declared
}
