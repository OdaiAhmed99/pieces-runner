import { errors } from './errors'

const CONNECTION_TYPES = new Set(['OAUTH2', 'PLATFORM_OAUTH2', 'CLOUD_OAUTH2', 'SECRET_TEXT', 'BASIC_AUTH', 'CUSTOM_AUTH', 'OIDC', 'NO_AUTH'])

/**
 * Turns the credential Django sends into the AppConnectionValue the engine expects.
 * Django may send the typed value itself ({type: 'SECRET_TEXT', secret_text}) or the bare value,
 * which is shaped using the piece's declared auth type:
 *   SECRET_TEXT  "sk_..."                      -> {type, secret_text}
 *   BASIC_AUTH   {username, password}          -> {type, username, password}
 *   CUSTOM_AUTH  {apiKey, region}              -> {type, props}
 *   OAUTH2       {access_token, ...}           -> {type: 'OAUTH2', ...}  (Django refreshes tokens)
 */
export function toConnectionValue(auth: unknown, pieceAuthTypes: string[]): Record<string, unknown> {
    if (auth && typeof auth === 'object' && !Array.isArray(auth)) {
        const typed = (auth as { type?: unknown }).type
        if (typeof typed === 'string' && CONNECTION_TYPES.has(typed)) {
            return auth as Record<string, unknown>
        }
    }
    const declared = pieceAuthTypes[0]
    switch (declared) {
        case 'SECRET_TEXT':
            if (typeof auth !== 'string') {
                throw errors.badRequest('auth must be a string for this piece (SECRET_TEXT)')
            }
            return { type: 'SECRET_TEXT', secret_text: auth }
        case 'BASIC_AUTH': {
            const a = auth as { username?: string, password?: string } | undefined
            if (!a || typeof a.username !== 'string') {
                throw errors.badRequest('auth must be {username, password} for this piece (BASIC_AUTH)')
            }
            return { type: 'BASIC_AUTH', username: a.username, password: a.password ?? '' }
        }
        case 'CUSTOM_AUTH':
            if (!auth || typeof auth !== 'object') {
                throw errors.badRequest('auth must be an object of the piece\'s auth fields (CUSTOM_AUTH)')
            }
            return { type: 'CUSTOM_AUTH', props: auth }
        case 'OAUTH2':
        case 'PLATFORM_OAUTH2':
        case 'CLOUD_OAUTH2': {
            const a = auth as { access_token?: string } | undefined
            if (!a || typeof a.access_token !== 'string') {
                throw errors.badRequest('auth must include access_token for this piece (OAUTH2)')
            }
            return { type: 'OAUTH2', token_type: 'Bearer', data: {}, scope: '', client_id: '', refresh_token: '', token_url: '', claimed_at: Math.floor(Date.now() / 1000), client_secret: '', redirect_url: '', ...a }
        }
        case undefined:
            return { type: 'NO_AUTH' }
        default:
            if (auth && typeof auth === 'object') {
                return { type: declared, ...(auth as Record<string, unknown>) }
            }
            throw errors.badRequest(`Unsupported auth type ${declared}`)
    }
}
