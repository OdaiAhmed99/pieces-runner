import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { toConnectionValue } from './auth'
import { CallbackServer } from './callbacks'
import { RunnerConfig } from './config'
import { EngineClient, EngineResponse } from './engine-client'
import { errors, RunnerError } from './errors'
import { PieceMetadata, PieceRegistry } from './registry'

const PLATFORM_ID = 'pieces-runner'
const ACTION_AUTH_CONNECTION = 'runner_auth'
const CONNECTION_REF = /connections\[\s*['"]([^'"]+)['"]\s*\]/

export type RunActionInput = { piece: string, action: string, props?: Record<string, unknown>, auth?: unknown, clientId?: string }
export type RunFlowInput = { flow: unknown, triggerPayload?: unknown, connections?: Record<string, unknown>, runId?: string, clientId?: string }

export type ValidateAuthInput = { piece: string, auth?: unknown }
export type ValidateAuthResult = { ok: true, valid: boolean, error?: string }

export type RunActionResult = { ok: true, output: unknown, durationMs: number }
export type RunFlowResult = {
    ok: boolean
    runId: string
    status: string
    steps: Record<string, unknown>
    failedStep?: { name: string, displayName?: string, message?: string }
    durationMs: number
}

export class Runner {
    readonly engine: EngineClient
    readonly callbacks: CallbackServer
    readonly registry: PieceRegistry

    constructor(private readonly config: RunnerConfig, private readonly log: (m: string) => void = () => undefined) {
        this.registry = new PieceRegistry(config.root)
        this.engine = new EngineClient({
            enginePath: path.join(config.root, 'engine', 'main.js'),
            piecesRoot: config.root,
            poolSize: config.poolSize,
            maxJobsPerEngine: config.maxJobsPerEngine,
            jobTimeoutMs: config.jobTimeoutMs,
            engineMemoryMb: config.engineMemoryMb,
            log,
        })
        this.callbacks = new CallbackServer({
            port: config.callbackPort,
            store: config.djangoStoreUrl ? { url: config.djangoStoreUrl, token: config.djangoStoreToken } : undefined,
            log,
        })
    }

    async start(): Promise<void> {
        await this.callbacks.start()
        await this.engine.start()
        await this.registry.loadAll(async ({ packageName, version }) => {
            const res = await this.engine.execute<PieceMetadata>('EXTRACT_PIECE_METADATA', {
                packageType: 'REGISTRY',
                pieceType: 'OFFICIAL',
                pieceName: packageName,
                pieceVersion: version,
                platformId: PLATFORM_ID,
                timeoutInSeconds: Math.ceil(this.config.jobTimeoutMs / 1000),
            })
            if (res.status !== 'OK' || !res.response) {
                throw new Error(`Failed to load piece ${packageName}@${version}: ${res.error ?? res.status}`)
            }
            return res.response
        })
    }

    async stop(): Promise<void> {
        await this.engine.close()
        await this.callbacks.close()
    }

    async runAction(input: RunActionInput): Promise<RunActionResult> {
        if (!input || typeof input.piece !== 'string' || typeof input.action !== 'string') {
            throw errors.badRequest('piece and action are required')
        }
        if (input.props !== undefined && (typeof input.props !== 'object' || input.props === null || Array.isArray(input.props))) {
            throw errors.badRequest('props must be an object')
        }
        const { piece, action } = this.registry.action(input.piece, input.action)
        const connections = new Map<string, { value: unknown, pieceName?: string }>()
        const stepInput: Record<string, unknown> = { ...(input.props ?? {}) }
        const authTypes = this.registry.authTypes(piece)
        if (input.auth !== undefined && input.auth !== null) {
            connections.set(ACTION_AUTH_CONNECTION, { value: toConnectionValue(input.auth, authTypes), pieceName: piece.packageName })
            stepInput.auth = `{{connections['${ACTION_AUTH_CONNECTION}']}}`
        }
        else if (action.requireAuth !== false && authTypes.length > 0) {
            throw errors.badRequest(`auth is required for ${piece.shortName}.${input.action}`, input.action)
        }
        const stepName = 'step_1'
        const projectId = input.clientId ?? 'default'
        const { token } = this.callbacks.openRun({ runId: randomUUID(), projectId, flowId: 'run-action', connections })
        const started = Date.now()
        try {
            const res = await this.engine.execute<{ success: boolean, output: unknown, message?: string }>('EXECUTE_ACTION', {
                ...this.baseOperation(projectId, token),
                step: {
                    name: stepName,
                    displayName: action.displayName,
                    type: 'PIECE',
                    valid: true,
                    lastUpdatedDate: new Date().toISOString(),
                    settings: {
                        pieceName: piece.packageName,
                        pieceVersion: piece.version,
                        actionName: input.action,
                        input: stepInput,
                        propertySettings: {},
                        errorHandlingOptions: { continueOnFailure: { value: false }, retryOnFailure: { value: false } },
                    },
                },
            })
            this.assertEngineOk(res, input.action)
            if (!res.response.success) {
                const failure = parsePieceError(res.response.message)
                throw errors.stepFailed(failure.message, input.action, failure.details)
            }
            return { ok: true, output: res.response.output, durationMs: Date.now() - started }
        }
        finally {
            this.callbacks.closeRun(token)
        }
    }

    async runFlow(input: RunFlowInput): Promise<RunFlowResult> {
        if (!input || input.flow === undefined || input.flow === null || typeof input.flow !== 'object') {
            throw errors.badRequest('flow is required')
        }
        const trigger = extractTrigger(input.flow)
        if (!trigger) {
            throw errors.badRequest('flow JSON has no trigger (expected flow.trigger, flow.template.trigger or flow.version.trigger)')
        }
        const runId = input.runId ?? randomUUID()
        const projectId = input.clientId ?? 'default'
        const usedConnections = this.pinPiecesAndCollectConnections(trigger)
        const connections = new Map<string, { value: unknown, pieceName?: string }>()
        for (const [externalId, raw] of Object.entries(input.connections ?? {})) {
            const pieceName = usedConnections.get(externalId)
            const piece = pieceName ? this.registry.getByPackage(pieceName) : undefined
            connections.set(externalId, { value: toConnectionValue(raw, piece ? this.registry.authTypes(piece) : []), pieceName })
        }
        const flowId = String((input.flow as { id?: unknown }).id ?? 'flow')
        const now = new Date().toISOString()
        const flowVersion = {
            id: `${flowId}-version`,
            created: now,
            updated: now,
            flowId,
            displayName: String((input.flow as { displayName?: unknown }).displayName ?? flowId),
            trigger,
            updatedBy: null,
            valid: true,
            schemaVersion: null,
            agentIds: [],
            state: 'LOCKED',
            connectionIds: [...connections.keys()],
            backupFiles: null,
            notes: [],
        }
        const { token, run } = this.callbacks.openRun({ runId, projectId, flowId, connections })
        const logsFileId = `logs-${runId}`
        const started = Date.now()
        try {
            const res = await this.engine.execute('EXECUTE_FLOW', {
                ...this.baseOperation(projectId, token),
                flowVersion,
                flowRunId: runId,
                executionType: 'BEGIN',
                runEnvironment: 'PRODUCTION',
                workerHandlerId: null,
                httpRequestId: null,
                streamStepProgress: 'NONE',
                stepNameToTest: null,
                logsFileId,
                triggerPayload: { type: 'inline', value: normalizeTriggerPayload(input.triggerPayload) },
                executeTrigger: false,
            })
            this.assertEngineOk(res)
            const state = await this.callbacks.readExecutionState(run, logsFileId)
            const logs = run.runLogs ?? {}
            const status = String(logs.status ?? 'UNKNOWN')
            const rawFailed = logs.failedStep as RunFlowResult['failedStep']
            const failedStep = rawFailed ? { ...rawFailed, message: parsePieceError(rawFailed.message).message } : undefined
            return {
                ok: status === 'SUCCEEDED',
                runId,
                status,
                steps: stripSecrets(state?.steps ?? {}) as Record<string, unknown>,
                ...(failedStep ? { failedStep } : {}),
                durationMs: Date.now() - started,
            }
        }
        finally {
            this.callbacks.closeRun(token)
        }
    }

    /** Runs the piece's own auth check (EXECUTE_VALIDATE_AUTH). Pieces without one answer valid. */
    async validateAuth(input: ValidateAuthInput): Promise<ValidateAuthResult> {
        if (!input || typeof input.piece !== 'string') {
            throw errors.badRequest('piece is required')
        }
        if (input.auth === undefined || input.auth === null) {
            throw errors.badRequest('auth is required')
        }
        const piece = this.registry.get(input.piece)
        const auth = toConnectionValue(input.auth, this.registry.authTypes(piece))
        const { token } = this.callbacks.openRun({ runId: randomUUID(), projectId: 'validate-auth', flowId: 'validate-auth', connections: new Map() })
        try {
            const base = this.baseOperation('validate-auth', token)
            delete base.projectId
            const res = await this.engine.execute<{ valid: boolean, error?: string }>('EXECUTE_VALIDATE_AUTH', {
                ...base,
                piece: {
                    packageType: 'REGISTRY',
                    pieceType: 'OFFICIAL',
                    pieceName: piece.packageName,
                    pieceVersion: piece.version,
                    platformId: PLATFORM_ID,
                },
                auth,
            })
            this.assertEngineOk(res)
            const valid = res.response?.valid === true
            return { ok: true, valid, ...(valid ? {} : { error: parsePieceError(res.response?.error).message }) }
        }
        finally {
            this.callbacks.closeRun(token)
        }
    }

    private baseOperation(projectId: string, engineToken: string): Record<string, unknown> {
        return {
            projectId,
            platformId: PLATFORM_ID,
            engineToken,
            internalApiUrl: this.callbacks.internalApiUrl,
            publicApiUrl: this.config.publicUrl,
            timeoutInSeconds: Math.ceil(this.config.jobTimeoutMs / 1000),
        }
    }

    private assertEngineOk(res: EngineResponse<unknown>, step?: string): void {
        if (res.status === 'OK') {
            return
        }
        if (res.status === 'TIMEOUT') {
            throw errors.timeout(this.config.jobTimeoutMs, step)
        }
        throw new RunnerError(500, `Engine returned ${res.status}: ${summarizeEngineError(res.error)}`, step)
    }

    /**
     * Every piece step must use an installed piece; its version is pinned to the installed one so
     * a flow exported from Activepieces Cloud (pieceVersion "~0.13.0") runs on this build.
     * Returns externalId -> pieceName for each connection the flow references.
     */
    private pinPiecesAndCollectConnections(trigger: Record<string, unknown>): Map<string, string> {
        const used = new Map<string, string>()
        walkSteps(trigger, (step) => {
            const settings = step.settings as { pieceName?: string, pieceVersion?: string, input?: Record<string, unknown> } | undefined
            // Trigger pieces must be installed too: on BEGIN the engine calls the trigger's onStart
            // hook (e.g. the webhook piece) even though the trigger itself is not executed here.
            if (!settings?.pieceName || (step.type !== 'PIECE' && step.type !== 'PIECE_TRIGGER')) {
                return
            }
            const piece = this.registry.getByPackage(settings.pieceName)
            if (!piece) {
                throw errors.notFound(`Piece ${settings.pieceName} is not installed in this runner`, String(step.name))
            }
            settings.pieceVersion = piece.version
            const authRef = typeof settings.input?.auth === 'string' ? CONNECTION_REF.exec(settings.input.auth) : null
            if (authRef) {
                used.set(authRef[1], piece.packageName)
            }
        })
        return used
    }
}

function extractTrigger(flow: unknown): Record<string, unknown> | undefined {
    const f = flow as Record<string, any>
    const candidate = f.trigger ?? f.template?.trigger ?? f.version?.trigger ?? f.flows?.[0]?.trigger ?? f.flowVersion?.trigger
    return candidate && typeof candidate === 'object' ? structuredClone(candidate) : undefined
}

function walkSteps(step: unknown, visit: (s: Record<string, any>) => void): void {
    if (!step || typeof step !== 'object') {
        return
    }
    const s = step as Record<string, any>
    visit(s)
    walkSteps(s.nextAction, visit)
    walkSteps(s.firstLoopAction, visit)
    for (const child of s.children ?? []) {
        walkSteps(child, visit)
    }
    for (const branch of s.branches ?? []) {
        walkSteps(branch?.firstAction ?? branch, visit)
    }
    walkSteps(s.onSuccessAction, visit)
    walkSteps(s.onFailureAction, visit)
}

function normalizeTriggerPayload(payload: unknown): unknown {
    if (payload && typeof payload === 'object' && 'body' in (payload as object)) {
        return { headers: {}, queryParams: {}, ...(payload as object) }
    }
    return { body: payload ?? {}, headers: {}, queryParams: {} }
}

// Resolved step inputs contain the credential the step used; never return it to the caller.
export function stripSecrets(value: unknown, depth = 0): unknown {
    if (depth > 20 || value === null || typeof value !== 'object') {
        return value
    }
    if (Array.isArray(value)) {
        return value.map((v) => stripSecrets(v, depth + 1))
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === 'input' && v && typeof v === 'object' && !Array.isArray(v) && 'auth' in (v as object)) {
            out[k] = { ...(stripSecrets(v, depth + 1) as object), auth: '[REDACTED]' }
        }
        else {
            out[k] = stripSecrets(v, depth + 1)
        }
    }
    return out
}

// Piece errors arrive as a JSON string ({__apErrorVersion, message, errorName, status, responseBody, raw}).
// Return the readable message plus a small, safe subset; never the raw stack or the vendor body.
export function parsePieceError(message: string | undefined): { message: string, details?: Record<string, unknown> } {
    if (!message) {
        return { message: 'Action failed' }
    }
    try {
        const parsed = JSON.parse(message) as { message?: unknown, errorName?: unknown, status?: unknown }
        if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
            const details: Record<string, unknown> = {}
            if (typeof parsed.errorName === 'string') details.errorName = parsed.errorName
            if (typeof parsed.status === 'number') details.status = parsed.status
            return { message: parsed.message, ...(Object.keys(details).length ? { details } : {}) }
        }
    }
    catch {
        // plain-text message
    }
    return { message: message.slice(0, 2000) }
}

function summarizeEngineError(error: string | undefined): string {
    if (!error) {
        return 'unknown error'
    }
    try {
        const parsed = JSON.parse(error) as { message?: string }
        return parsed.message ?? error.slice(0, 500)
    }
    catch {
        return error.slice(0, 500)
    }
}
