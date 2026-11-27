import { randomBytes } from 'node:crypto'
import { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

// The engine calls back into "the worker API" at internalApiUrl for everything that needs
// state. This module is that API, bound to 127.0.0.1 only and keyed by a per-run engine token.
// Each run sees only the connections, files and store entries registered for that run.
// The full list of endpoints and why each is stubbed is in NOTES.md.

const zstdDecompress = promisify(zlib.zstdDecompress)

export type RunConnections = Record<string, unknown>

export type RunContext = {
    runId: string
    projectId: string
    flowId: string
    connections: Map<string, { value: unknown, pieceName?: string }>
    files: Map<string, { data: Buffer, type?: string, encoding?: string }>
    store: Map<string, unknown>
    stepProgress: unknown[]
    runProgress: unknown[]
    runLogs: Record<string, unknown> | undefined
    flowResponse: unknown
}

export type StoreForwarder = {
    url: string
    token?: string
}

export class CallbackServer {
    private app?: FastifyInstance
    private runs = new Map<string, RunContext>()
    private port = 0

    constructor(private readonly opts: { port: number, store?: StoreForwarder, log?: (m: string) => void }) {}

    get internalApiUrl(): string {
        return `http://127.0.0.1:${this.port}/api/`
    }

    async start(): Promise<void> {
        const app = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024 })
        app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
        app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
        app.decorateRequest('run', null)
        app.addHook('preHandler', async (req, reply) => {
            const run = this.runFor(req)
            if (!run) {
                reply.code(401).send({ message: 'unknown engine token' })
                return reply
            }
            (req as FastifyRequest & { run: RunContext }).run = run
            return undefined
        })
        this.registerRoutes(app)
        await app.listen({ port: this.opts.port, host: '127.0.0.1' })
        this.port = (app.server.address() as AddressInfo).port
        this.app = app
    }

    async close(): Promise<void> {
        await this.app?.close()
    }

    /** Opens a run scope and returns the engine token that unlocks it. */
    openRun(input: { runId: string, projectId: string, flowId: string, connections: Map<string, { value: unknown, pieceName?: string }> }): { token: string, run: RunContext } {
        const token = randomBytes(24).toString('hex')
        const run: RunContext = {
            ...input,
            files: new Map(),
            store: new Map(),
            stepProgress: [],
            runProgress: [],
            runLogs: undefined,
            flowResponse: undefined,
        }
        this.runs.set(token, run)
        return { token, run }
    }

    /** Drops the run scope, and with it every credential it held. */
    closeRun(token: string): void {
        const run = this.runs.get(token)
        run?.connections.clear()
        this.runs.delete(token)
    }

    async readExecutionState(run: RunContext, fileId: string | undefined): Promise<{ steps: Record<string, unknown>, tags: string[] } | undefined> {
        if (!fileId) {
            return undefined
        }
        const file = run.files.get(fileId)
        if (!file) {
            return undefined
        }
        let raw = file.data
        if (file.encoding === 'zstd' || isZstd(raw)) {
            raw = await zstdDecompress(raw)
        }
        const parsed = JSON.parse(raw.toString('utf8'))
        return parsed.executionState ?? parsed
    }

    private runFor(req: FastifyRequest): RunContext | undefined {
        const header = req.headers.authorization
        const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined
        const query = (req.query as Record<string, string> | undefined)?.token
        const token = bearer ?? query
        return token ? this.runs.get(token) : undefined
    }

    private registerRoutes(app: FastifyInstance): void {
        const run = (req: FastifyRequest): RunContext => (req as FastifyRequest & { run: RunContext }).run

        // --- run results --------------------------------------------------------------
        app.post('/api/v1/engine/run-progress', async (req) => { run(req).runProgress.push(req.body); return {} })
        app.post('/api/v1/engine/step-progress', async (req) => { run(req).stepProgress.push(req.body); return {} })
        app.post('/api/v1/engine/run-logs', async (req) => { run(req).runLogs = req.body as Record<string, unknown>; return {} })
        app.post('/api/v1/engine/flow-response', async (req) => { run(req).flowResponse = req.body; return {} })

        // --- files (run logs, trigger payload refs, step file outputs) -------------------
        app.put('/api/v1/files/:fileId', async (req: FastifyRequest<{ Params: { fileId: string } }>, reply: FastifyReply) => {
            const body = req.body as Buffer
            run(req).files.set(req.params.fileId, {
                data: Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)),
                type: req.headers['x-ap-file-type'] as string | undefined,
                encoding: req.headers['content-encoding'] as string | undefined,
            })
            const readUrl = `${this.internalApiUrl}v1/files/${encodeURIComponent(req.params.fileId)}`
            reply.header('x-ap-file-read-url', readUrl)
            return { readUrl }
        })
        app.get('/api/v1/files/:fileId', async (req: FastifyRequest<{ Params: { fileId: string } }>, reply: FastifyReply) => {
            const file = run(req).files.get(req.params.fileId)
            if (!file) {
                return reply.code(404).send({ message: 'file not found' })
            }
            if (file.encoding === 'zstd') {
                return reply.type('application/octet-stream').send(await zstdDecompress(file.data))
            }
            return reply.type('application/octet-stream').send(file.data)
        })

        // --- connections: only the ones Django sent with THIS run ------------------------
        app.get('/api/v1/worker/app-connections/:externalId', async (req: FastifyRequest<{ Params: { externalId: string } }>, reply: FastifyReply) => {
            const r = run(req)
            const conn = r.connections.get(req.params.externalId)
            if (!conn) {
                return reply.code(404).send({ message: 'connection not found' })
            }
            const now = new Date().toISOString()
            return {
                id: req.params.externalId,
                externalId: req.params.externalId,
                displayName: req.params.externalId,
                pieceName: conn.pieceName ?? '',
                type: (conn.value as { type?: string }).type,
                status: 'ACTIVE',
                value: conn.value,
                projectIds: [r.projectId],
                created: now,
                updated: now,
            }
        })

        app.get('/api/v1/worker/project', async (req) => ({ id: run(req).projectId, externalId: run(req).projectId, displayName: 'pieces-runner' }))
        app.get('/api/v1/worker/variables/:name', async (_req, reply) => reply.code(404).send({ message: 'variables are not supported' }))
        app.post('/api/v1/worker/oidc-token', async (_req, reply) => reply.code(404).send({ message: 'OIDC is not supported' }))
        app.get('/api/v1/engine/populated-flows', async () => ({ data: [], next: null, previous: null }))
        app.post('/api/v1/engine/ai-router', async (_req, reply) => reply.code(400).send({ message: 'AI router is not available in pieces-runner' }))
        app.post('/api/v1/waitpoints', async (_req, reply) => reply.code(400).send({ message: 'Paused / approval flows are not supported by pieces-runner' }))

        // --- store piece / ctx.store --------------------------------------------------
        app.get('/api/v1/store-entries', async (req: FastifyRequest<{ Querystring: { key: string } }>, reply: FastifyReply) => {
            const key = req.query.key
            if (this.opts.store) {
                return this.forwardStore(reply, 'GET', run(req), { key })
            }
            const r = run(req)
            if (!r.store.has(key)) {
                return reply.code(404).send({ message: 'not found' })
            }
            return { key, value: r.store.get(key), projectId: r.projectId }
        })
        app.post('/api/v1/store-entries', async (req: FastifyRequest<{ Body: { key: string, value: unknown } }>, reply: FastifyReply) => {
            if (this.opts.store) {
                return this.forwardStore(reply, 'POST', run(req), req.body)
            }
            const r = run(req)
            r.store.set(req.body.key, req.body.value)
            return { key: req.body.key, value: req.body.value, projectId: r.projectId }
        })
        app.delete('/api/v1/store-entries', async (req: FastifyRequest<{ Querystring: { key: string } }>, reply: FastifyReply) => {
            if (this.opts.store) {
                return this.forwardStore(reply, 'DELETE', run(req), { key: req.query.key })
            }
            run(req).store.delete(req.query.key)
            return null
        })

        app.setNotFoundHandler(async (req, reply) => {
            this.opts.log?.(`callback: unhandled ${req.method} ${req.url.split('?')[0]}`)
            return reply.code(404).send({ message: 'not supported by pieces-runner' })
        })
    }

    // Persistent store entries belong to Django: POST/GET/DELETE <DJANGO_STORE_URL> with
    // {projectId, key[, value]}. projectId is the client the run belongs to.
    private async forwardStore(reply: FastifyReply, method: 'GET' | 'POST' | 'DELETE', r: RunContext, body: { key: string, value?: unknown }): Promise<unknown> {
        const store = this.opts.store!
        const url = new URL(store.url)
        url.searchParams.set('projectId', r.projectId)
        url.searchParams.set('key', body.key)
        const res = await fetch(url, {
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(store.token ? { Authorization: `Bearer ${store.token}` } : {}),
            },
            body: method === 'POST' ? JSON.stringify({ projectId: r.projectId, key: body.key, value: body.value }) : undefined,
        })
        const text = await res.text()
        reply.code(res.status)
        return text.length ? JSON.parse(text) : null
    }
}

function isZstd(buf: Buffer): boolean {
    return buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd
}
