export class RunnerError extends Error {
    constructor(
        readonly statusCode: number,
        message: string,
        readonly step?: string,
        readonly details?: unknown,
    ) {
        super(message)
        this.name = 'RunnerError'
    }
}

export const errors = {
    badRequest: (message: string, step?: string) => new RunnerError(400, message, step),
    unauthorized: () => new RunnerError(401, 'Missing or invalid bearer token'),
    notFound: (message: string, step?: string) => new RunnerError(404, message, step),
    stepFailed: (message: string, step?: string, details?: unknown) => new RunnerError(422, message, step, details),
    engine: (message: string, step?: string) => new RunnerError(500, message, step),
    busy: () => new RunnerError(503, 'All engines are busy; retry later'),
    timeout: (ms: number, step?: string) => new RunnerError(504, `Job timed out after ${ms} ms`, step),
}

const SECRET_KEYS = /secret|token|password|auth|key|credential|cookie/i

// Strips anything that looks like a credential before a value is logged.
export function redact(value: unknown, depth = 0): unknown {
    if (depth > 6 || value === null || typeof value !== 'object') {
        return value
    }
    if (Array.isArray(value)) {
        return value.map((v) => redact(v, depth + 1))
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = SECRET_KEYS.test(k) ? '[REDACTED]' : redact(v, depth + 1)
    }
    return out
}
