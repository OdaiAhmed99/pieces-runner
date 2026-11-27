import path from 'node:path'

const ROOT = path.resolve(__dirname, '..')

function int(name: string, fallback: number): number {
    const raw = process.env[name]
    if (raw === undefined || raw === '') {
        return fallback
    }
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 0) {
        throw new Error(`${name} must be a non-negative integer, got "${raw}"`)
    }
    return value
}

export type RunnerConfig = {
    root: string
    host: string
    port: number
    token: string
    poolSize: number
    maxJobsPerEngine: number
    jobTimeoutMs: number
    engineMemoryMb: number
    callbackPort: number
    djangoStoreUrl: string | undefined
    djangoStoreToken: string | undefined
    publicUrl: string
}

export function loadConfig(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
    const token = overrides.token ?? process.env.RUNNER_TOKEN ?? ''
    return {
        root: overrides.root ?? process.env.RUNNER_ROOT ?? ROOT,
        host: overrides.host ?? process.env.HOST ?? '0.0.0.0',
        port: overrides.port ?? int('PORT', 8080),
        token,
        poolSize: overrides.poolSize ?? int('ENGINE_POOL_SIZE', 2),
        maxJobsPerEngine: overrides.maxJobsPerEngine ?? int('ENGINE_MAX_JOBS', 1),
        jobTimeoutMs: overrides.jobTimeoutMs ?? int('JOB_TIMEOUT_MS', 60_000),
        engineMemoryMb: overrides.engineMemoryMb ?? int('ENGINE_MEMORY_MB', 256),
        callbackPort: overrides.callbackPort ?? int('CALLBACK_PORT', 0),
        djangoStoreUrl: overrides.djangoStoreUrl ?? process.env.DJANGO_STORE_URL,
        djangoStoreToken: overrides.djangoStoreToken ?? process.env.DJANGO_STORE_TOKEN,
        publicUrl: overrides.publicUrl ?? process.env.PUBLIC_URL ?? 'http://localhost/api/',
    }
}
