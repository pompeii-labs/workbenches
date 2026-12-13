import type { EvalFiles } from '../files.js';
import type { EvalV2Package } from './packages.js';

/** Reads a frozen package map without consulting its original host. */
export class EvalV2Files implements EvalFiles {
    constructor(private readonly source: EvalV2Package) {}

    async stat(path: string) {
        const key = path.replace(/^\.\//, '').replace(/\/$/, '');
        if (this.source.files.has(key))
            return {
                kind: 'file' as const,
                mode: this.source.executable.has(key) ? 0o755 : 0o644,
            };
        if (
            !key ||
            key === '.' ||
            this.source.directories?.has(key) ||
            [...this.source.files.keys(), ...(this.source.directories ?? [])].some(
                (name) => name.startsWith(`${key}/`)
            )
        )
            return { kind: 'directory' as const, mode: 0o755 };
        return undefined;
    }

    async list(directory: string): Promise<string[]> {
        const prefix =
            directory && directory !== '.' ? `${directory.replace(/\/$/, '')}/` : '';
        return [
            ...new Set(
                [...this.source.files.keys(), ...(this.source.directories ?? [])]
                    .filter((name) => name.startsWith(prefix))
                    .map((name) => name.slice(prefix.length).split('/')[0] ?? '')
                    .filter(Boolean)
            ),
        ].sort();
    }

    async read(path: string): Promise<Uint8Array> {
        const bytes = this.source.files.get(path);
        if (!bytes) throw new Error(`Frozen package file does not exist: ${path}`);
        return bytes.slice();
    }
}
