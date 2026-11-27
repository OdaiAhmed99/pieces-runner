import { errors } from '../errors'
import { PieceRegistry, RegisteredPiece } from '../registry'
import { buildAuthorizationUrl, exchange, OAuth2ConnectionValue, OAuth2PieceAuth, refresh } from './oauth2'

type Body = Record<string, unknown>

export type OAuthDeps = {
    registry: Pick<PieceRegistry, 'get'>
    env?: NodeJS.ProcessEnv
    fetcher?: typeof fetch
}

// OAUTH_GOOGLE_DRIVE_CLIENT_ID / OAUTH_GOOGLE_DRIVE_CLIENT_SECRET for piece "google-drive".
export function envCredentials(shortName: string, env: NodeJS.ProcessEnv = process.env): { clientId?: string, clientSecret?: string } {
    const key = shortName.toUpperCase().replace(/[^A-Z0-9]/g, '_')
    return { clientId: env[`OAUTH_${key}_CLIENT_ID`] || undefined, clientSecret: env[`OAUTH_${key}_CLIENT_SECRET`] || undefined }
}

export function oauthAuthOf(piece: RegisteredPiece): OAuth2PieceAuth {
    const auth = piece.metadata?.auth
    const list = (Array.isArray(auth) ? auth : auth ? [auth] : []) as Array<{ type: string }>
    const oauth = list.find((a) => a.type === 'OAUTH2')
    if (!oauth) {
        throw errors.badRequest(`Piece "${piece.shortName}" does not use OAuth2 (auth: ${list.map((a) => a.type).join(', ') || 'none'})`)
    }
    return oauth as unknown as OAuth2PieceAuth
}

function str(body: Body, key: string, required: boolean): string | undefined {
    const value = body[key]
    if (value === undefined || value === null || value === '') {
        if (required) {
            throw errors.badRequest(`${key} is required`)
        }
        return undefined
    }
    if (typeof value !== 'string') {
        throw errors.badRequest(`${key} must be a string`)
    }
    return value
}

function obj(body: Body, key: string): Record<string, unknown> | undefined {
    const value = body[key]
    if (value === undefined || value === null) {
        return undefined
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw errors.badRequest(`${key} must be an object`)
    }
    return value as Record<string, unknown>
}

function requireBody(body: unknown): Body {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw errors.badRequest('JSON body required')
    }
    return body as Body
}

export function oauthHandlers(deps: OAuthDeps) {
    const env = deps.env ?? process.env
    const fetcher = deps.fetcher ?? fetch

    return {
        authorizeUrl: async (raw: unknown) => {
            const body = requireBody(raw)
            const piece = deps.registry.get(str(body, 'piece', true)!)
            const auth = oauthAuthOf(piece)
            const clientId = str(body, 'clientId', false) ?? envCredentials(piece.shortName, env).clientId
            if (!clientId) {
                throw errors.badRequest(`clientId is required (or set OAUTH_${piece.shortName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_CLIENT_ID)`)
            }
            const scopes = body.scopes
            if (scopes !== undefined && (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string'))) {
                throw errors.badRequest('scopes must be an array of strings')
            }
            const result = buildAuthorizationUrl(auth, {
                clientId,
                redirectUrl: str(body, 'redirectUrl', true)!,
                state: str(body, 'state', true)!,
                props: obj(body, 'props'),
                scopes: scopes as string[] | undefined,
            })
            return { ok: true, ...result, grantType: auth.grantType ?? 'authorization_code' }
        },

        exchange: async (raw: unknown) => {
            const body = requireBody(raw)
            const piece = deps.registry.get(str(body, 'piece', true)!)
            const auth = oauthAuthOf(piece)
            const fallback = envCredentials(piece.shortName, env)
            const clientId = str(body, 'clientId', false) ?? fallback.clientId
            const clientSecret = str(body, 'clientSecret', false) ?? fallback.clientSecret
            if (!clientId || !clientSecret) {
                throw errors.badRequest('clientId and clientSecret are required (in the body or as OAUTH_<PIECE>_CLIENT_ID / _CLIENT_SECRET)')
            }
            const connection = await exchange(auth, {
                clientId,
                clientSecret,
                redirectUrl: str(body, 'redirectUrl', false),
                code: str(body, 'code', false),
                codeVerifier: str(body, 'codeVerifier', false),
                props: obj(body, 'props'),
                grantType: str(body, 'grantType', false),
            }, fetcher)
            return { ok: true, connection }
        },

        refresh: async (raw: unknown) => {
            const body = requireBody(raw)
            const piece = deps.registry.get(str(body, 'piece', true)!)
            oauthAuthOf(piece)
            const connection = obj(body, 'connection') as OAuth2ConnectionValue | undefined
            if (!connection) {
                throw errors.badRequest('connection is required')
            }
            const fallback = envCredentials(piece.shortName, env)
            const result = await refresh(connection, {
                clientId: str(body, 'clientId', false) ?? fallback.clientId,
                clientSecret: str(body, 'clientSecret', false) ?? fallback.clientSecret,
                force: body.force === true,
            }, fetcher)
            return { ok: true, ...result }
        },
    }
}
