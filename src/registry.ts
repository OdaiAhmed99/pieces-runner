import fs from 'node:fs'
import path from 'node:path'
import { errors } from './errors'

export type BuildManifest = {
    activepiecesRef: string
    commit: string
    builtAt: string
    node: string
    engine: string | null
    pieces: Record<string, { package: string, version: string, dir: string }>
}

export type PieceMetadata = {
    name: string
    displayName: string
    version: string
    auth?: { type: string } | Array<{ type: string }>
    actions: Record<string, { name: string, displayName: string, description?: string, props: Record<string, unknown>, requireAuth?: boolean }>
    triggers: Record<string, { name: string, displayName: string, description?: string, props: Record<string, unknown>, type?: string }>
    [key: string]: unknown
}

export type RegisteredPiece = {
    shortName: string
    packageName: string
    version: string
    metadata?: PieceMetadata
}

type MetadataLoader = (piece: { packageName: string, version: string }) => Promise<PieceMetadata>

export class PieceRegistry {
    private pieces = new Map<string, RegisteredPiece>()
    readonly manifest: BuildManifest
    readonly allowed: string[]

    constructor(root: string) {
        const manifestPath = path.join(root, 'build-manifest.json')
        if (!fs.existsSync(manifestPath)) {
            throw new Error(`build-manifest.json not found in ${root}; run scripts/build.sh`)
        }
        this.manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        const config = JSON.parse(fs.readFileSync(path.join(root, 'runner.config.json'), 'utf8')) as { pieces: string[] }
        this.allowed = config.pieces
        for (const [shortName, built] of Object.entries(this.manifest.pieces)) {
            // A piece that was built but later removed from the config is not served.
            if (!this.allowed.includes(shortName)) {
                continue
            }
            this.pieces.set(shortName, { shortName, packageName: built.package, version: built.version })
        }
        const missing = this.allowed.filter((n) => !this.pieces.has(n))
        if (missing.length) {
            throw new Error(`pieces in runner.config.json but not built: ${missing.join(', ')}; run scripts/build.sh`)
        }
    }

    /** Loads every piece once (through the engine) and caches its metadata. */
    async loadAll(loader: MetadataLoader): Promise<void> {
        for (const piece of this.pieces.values()) {
            piece.metadata = await loader(piece)
        }
    }

    list(): RegisteredPiece[] {
        return [...this.pieces.values()]
    }

    /** Accepts "http", "piece-http" or "@activepieces/piece-http". Throws 404 otherwise. */
    get(name: string): RegisteredPiece {
        const short = String(name ?? '').replace(/^@activepieces\//, '').replace(/^piece-/, '')
        const piece = this.pieces.get(short)
        if (!piece) {
            throw errors.notFound(`Piece "${name}" is not installed in this runner`)
        }
        return piece
    }

    getByPackage(packageName: string): RegisteredPiece | undefined {
        return [...this.pieces.values()].find((p) => p.packageName === packageName)
    }

    action(pieceName: string, actionName: string): { piece: RegisteredPiece, action: PieceMetadata['actions'][string] } {
        const piece = this.get(pieceName)
        const action = piece.metadata?.actions?.[actionName]
        if (!action) {
            throw errors.notFound(`Action "${actionName}" not found in piece "${piece.shortName}"`, actionName)
        }
        return { piece, action }
    }

    authTypes(piece: RegisteredPiece): string[] {
        const auth = piece.metadata?.auth
        if (!auth) {
            return []
        }
        return (Array.isArray(auth) ? auth : [auth]).map((a) => a.type)
    }
}
