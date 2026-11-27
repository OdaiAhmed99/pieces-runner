import { ChildProcess, fork } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Server, Socket } from 'socket.io'
import { errors, RunnerError } from './errors'

// The engine (packages/server/engine at the pinned ref) is a socket.io CLIENT. It dials
// ws://127.0.0.1:$AP_SANDBOX_WS_PORT/worker/ws with auth {sandboxId, connectionToken} and then
// serves one RPC method, executeOperation, on the 'rpc' event. See NOTES.md.

type EngineSlot = {
    id: string
    token: string
    child: ChildProcess
    socket?: Socket
    ready: Promise<void>
    jobs: number
    busy: boolean
    dead: boolean
}

export type EngineResponse<T = unknown> = {
    status: 'OK' | 'INTERNAL_ERROR' | 'TIMEOUT' | 'MEMORY_ISSUE' | 'LOG_SIZE_EXCEEDED' | string
    response: T
    error?: string
}

export type EngineClientOptions = {
    enginePath: string
    piecesRoot: string
    poolSize: number
    maxJobsPerEngine: number
    jobTimeoutMs: number
    engineMemoryMb: number
    log?: (msg: string) => void
}

const CONNECT_TIMEOUT_MS = 30_000

export class EngineClient {
    private io?: Server
    private httpServer?: http.Server
    private port = 0
    private slots: EngineSlot[] = []
    private waiters: Array<() => void> = []
    private closed = false
    private readonly codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pieces-runner-codes-'))

    constructor(private readonly opts: EngineClientOptions) {}

    async start(): Promise<void> {
        if (!fs.existsSync(this.opts.enginePath)) {
            throw new Error(`Engine bundle not found at ${this.opts.enginePath}; run scripts/build.sh`)
        }
        this.httpServer = http.createServer()
        this.io = new Server(this.httpServer, { path: '/worker/ws', transports: ['websocket'], serveClient: false, maxHttpBufferSize: 50 * 1024 * 1024 })
        this.io.use((socket, next) => {
            const { sandboxId, connectionToken } = socket.handshake.auth as { sandboxId?: string, connectionToken?: string }
            const slot = this.slots.find((s) => s.id === sandboxId)
            if (!slot || slot.dead || slot.token !== connectionToken || slot.socket) {
                next(new Error('unauthorized'))
                return
            }
            next()
        })
        this.io.on('connection', (socket) => this.onConnection(socket))
        await new Promise<void>((resolve) => this.httpServer!.listen(0, '127.0.0.1', resolve))
        this.port = (this.httpServer.address() as AddressInfo).port
        for (let i = 0; i < Math.max(1, this.opts.poolSize); i++) {
            this.spawn()
        }
        await Promise.all(this.slots.map((s) => s.ready.catch(() => undefined)))
    }

    stats(): { size: number, ready: number, busy: number } {
        const live = this.slots.filter((s) => !s.dead)
        return { size: live.length, ready: live.filter((s) => s.socket && !s.busy).length, busy: live.filter((s) => s.busy).length }
    }

    async execute<T = unknown>(operationType: string, operation: unknown, timeoutMs = this.opts.jobTimeoutMs): Promise<EngineResponse<T>> {
        if (this.closed) {
            throw errors.engine('Engine client is closed')
        }
        const slot = await this.acquire(timeoutMs)
        slot.busy = true
        slot.jobs++
        try {
            const result = await slot.socket!.timeout(timeoutMs).emitWithAck('rpc', {
                method: 'executeOperation',
                payload: { operationType, operation },
            }) as EngineResponse<T> & { __rpcError?: string }
            if (result && typeof result === 'object' && '__rpcError' in result) {
                throw errors.engine(`Engine RPC failed: ${result.__rpcError}`)
            }
            return result
        }
        catch (error) {
            if (error instanceof RunnerError) {
                throw error
            }
            // socket.io timeout or the engine died mid-job: never reuse that process.
            this.kill(slot)
            if (slot.dead && slot.child.exitCode !== null && slot.child.exitCode !== 0) {
                throw errors.engine(`Engine exited with code ${slot.child.exitCode}`)
            }
            throw errors.timeout(timeoutMs)
        }
        finally {
            slot.busy = false
            if (!slot.dead && slot.jobs >= this.opts.maxJobsPerEngine && this.opts.maxJobsPerEngine > 0) {
                this.kill(slot)
            }
            this.refill()
            this.wake()
        }
    }

    async close(): Promise<void> {
        this.closed = true
        for (const slot of this.slots) {
            this.kill(slot)
        }
        this.io?.close()
        await new Promise<void>((resolve) => this.httpServer ? this.httpServer.close(() => resolve()) : resolve())
        fs.rmSync(this.codeDir, { recursive: true, force: true })
    }

    private spawn(): EngineSlot {
        const id = randomUUID()
        const token = randomBytes(24).toString('hex')
        // Minimal env: the engine never sees RUNNER_TOKEN or any other runner secret.
        const child = fork(this.opts.enginePath, [], {
            silent: true,
            execArgv: ['--no-node-snapshot', '--expose-gc', `--max-old-space-size=${this.opts.engineMemoryMb}`],
            env: {
                PATH: process.env.PATH,
                HOME: os.tmpdir(),
                NODE_ENV: 'production',
                SANDBOX_ID: id,
                AP_SANDBOX_WS_PORT: String(this.port),
                AP_SANDBOX_WS_TOKEN: token,
                AP_CUSTOM_PIECES_PATHS: this.opts.piecesRoot,
                AP_EXECUTION_MODE: 'UNSANDBOXED',
                AP_BASE_CODE_DIRECTORY: this.codeDir,
                AP_PAUSED_FLOW_TIMEOUT_DAYS: '30',
            },
        })
        let resolveReady!: () => void
        let rejectReady!: (e: Error) => void
        const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej })
        const slot: EngineSlot = { id, token, child, ready, jobs: 0, busy: false, dead: false }
        ;(slot as EngineSlot & { resolveReady: () => void }).resolveReady = resolveReady
        const connectTimer = setTimeout(() => {
            rejectReady(new Error('engine did not connect in time'))
            this.kill(slot)
        }, CONNECT_TIMEOUT_MS)
        ready.then(() => clearTimeout(connectTimer), () => clearTimeout(connectTimer))
        child.stdout?.on('data', (d: Buffer) => this.opts.log?.(`[engine ${id.slice(0, 8)}] ${d.toString().trimEnd()}`))
        child.stderr?.on('data', (d: Buffer) => this.opts.log?.(`[engine ${id.slice(0, 8)}] ${d.toString().trimEnd()}`))
        child.on('exit', () => {
            slot.dead = true
            rejectReady(new Error('engine exited before connecting'))
            this.slots = this.slots.filter((s) => s !== slot)
            if (!this.closed) {
                this.refill()
            }
        })
        this.slots.push(slot)
        return slot
    }

    private onConnection(socket: Socket): void {
        const { sandboxId } = socket.handshake.auth as { sandboxId: string }
        const slot = this.slots.find((s) => s.id === sandboxId)
        if (!slot) {
            socket.disconnect(true)
            return
        }
        slot.socket = socket
        // Engine → worker RPC (forceReinstallPiece). Pieces are baked into the image; refuse.
        socket.on('rpc', (_msg: unknown, ack?: (r: unknown) => void) => ack?.({ __rpcError: 'not supported by pieces-runner' }))
        // Engine → worker notifications (stdout/stderr). Already captured from the child's pipes.
        socket.on('rpc-notify', () => undefined)
        socket.on('disconnect', () => this.kill(slot))
        ;(slot as EngineSlot & { resolveReady: () => void }).resolveReady()
        this.wake()
    }

    private kill(slot: EngineSlot): void {
        if (slot.dead) {
            return
        }
        slot.dead = true
        slot.socket?.disconnect(true)
        slot.child.kill('SIGKILL')
        this.slots = this.slots.filter((s) => s !== slot)
    }

    private refill(): void {
        if (this.closed) {
            return
        }
        const live = this.slots.filter((s) => !s.dead).length
        for (let i = live; i < Math.max(1, this.opts.poolSize); i++) {
            const slot = this.spawn()
            slot.ready.then(() => this.wake(), () => undefined)
        }
    }

    private wake(): void {
        const waiters = this.waiters
        this.waiters = []
        waiters.forEach((w) => w())
    }

    private async acquire(timeoutMs: number): Promise<EngineSlot> {
        const deadline = Date.now() + timeoutMs
        for (;;) {
            const free = this.slots.find((s) => !s.dead && !s.busy && s.socket)
            if (free) {
                return free
            }
            const remaining = deadline - Date.now()
            if (remaining <= 0) {
                throw errors.busy()
            }
            await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, Math.min(remaining, 1000))
                this.waiters.push(() => { clearTimeout(t); resolve() })
            })
        }
    }
}
