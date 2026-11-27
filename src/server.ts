import { timingSafeEqual } from 'node:crypto'
import Fastify, { FastifyInstance } from 'fastify'
import { loadConfig } from './config'
import { errors, RunnerError } from './errors'
import { oauthHandlers } from './oauth/routes'
import { Runner, RunActionInput, RunFlowInput, ValidateAuthInput } from './runner'

export type RunnerLike = Pick<Runner, 'runAction' | 'runFlow' | 'validateAuth'> & {
    registry: Pick<Runner['registry'], 'list' | 'manifest' | 'get'>
    engine: Pick<Runner['engine'], 'stats'>
}

export function checkBearer(header: string | undefined, token: string): boolean {
    if (!token || !header || !header.startsWith('Bearer ')) {
        return false
    }
    const given = Buffer.from(header.slice(7))
    const expected = Buffer.from(token)
    return given.length === expected.length && timingSafeEqual(given, expected)
}

export function buildServer(runner: RunnerLike, token: string, options: { fetcher?: typeof fetch, env?: NodeJS.ProcessEnv } = {}): FastifyInstance {
    if (!token) {
        throw new Error('RUNNER_TOKEN must be set')
    }
    // Request bodies carry credentials, so Fastify's request logging stays off; we log
    // method, path, status and duration only.
    const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 })

    app.addHook('onRequest', async (req) => {
        if (!checkBearer(req.headers.authorization, token)) {
            throw errors.unauthorized()
        }
    })
    app.addHook('onResponse', async (req, reply) => {
        console.log(`${req.method} ${req.url.split('?')[0]} ${reply.statusCode} ${Math.round(reply.elapsedTime)}ms`)
    })

    app.setErrorHandler((error, _req, reply) => {
        if (error instanceof RunnerError) {
            return reply.code(error.statusCode).send({
                ok: false,
                error: error.message,
                step: error.step ?? null,
                ...(error.details !== undefined ? { details: error.details } : {}),
            })
        }
        const status = (error as { statusCode?: number }).statusCode
        if (status && status >= 400 && status < 500) {
            return reply.code(status).send({ ok: false, error: error.message, step: null })
        }
        console.error(`unhandled error: ${error.message}`)
        return reply.code(500).send({ ok: false, error: 'Internal runner error', step: null })
    })

    app.get('/health', async () => ({
        ok: true,
        engines: runner.engine.stats(),
        manifest: runner.registry.manifest,
    }))

    app.get('/pieces', async () => ({
        ok: true,
        pieces: runner.registry.list().map((p) => ({
            name: p.shortName,
            package: p.packageName,
            version: p.version,
            displayName: p.metadata?.displayName,
            auth: p.metadata?.auth,
            actions: p.metadata?.actions ?? {},
            triggers: p.metadata?.triggers ?? {},
        })),
    }))

    app.post('/run-action', async (req) => runner.runAction(req.body as RunActionInput))
    app.post('/run-flow', async (req) => runner.runFlow(req.body as RunFlowInput))
    app.post('/validate-auth', async (req) => runner.validateAuth(req.body as ValidateAuthInput))

    // OAuth2: stateless. Django keeps client secrets and tokens; nothing here is stored or logged.
    const oauth = oauthHandlers({ registry: runner.registry, env: options.env, fetcher: options.fetcher })
    app.post('/oauth/authorize-url', async (req) => oauth.authorizeUrl(req.body))
    app.post('/oauth/exchange', async (req) => oauth.exchange(req.body))
    app.post('/oauth/refresh', async (req) => oauth.refresh(req.body))

    return app
}

async function main(): Promise<void> {
    const config = loadConfig()
    if (!config.token) {
        console.error('RUNNER_TOKEN is required')
        process.exit(1)
    }
    const runner = new Runner(config, (m) => console.log(m))
    await runner.start()
    const app = buildServer(runner, config.token)
    await app.listen({ host: config.host, port: config.port })
    console.log(`pieces-runner listening on ${config.host}:${config.port} (${runner.registry.list().length} pieces, ref ${runner.registry.manifest.activepiecesRef})`)
    const shutdown = async (): Promise<void> => {
        await app.close()
        await runner.stop()
        process.exit(0)
    }
    process.on('SIGTERM', () => void shutdown())
    process.on('SIGINT', () => void shutdown())
}

if (require.main === module) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e)
        process.exit(1)
    })
}
