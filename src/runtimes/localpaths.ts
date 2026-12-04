import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type { RuntimePrepareRequest } from './contracts.js';

/** Keeps host workspace identities consistent with the runner process's cwd. */
export class LocalWorkspacePaths {
    private constructor(private readonly roots: Map<string, string>) {}

    static async resolve(request: RuntimePrepareRequest): Promise<LocalWorkspacePaths> {
        const paths = new Set([
            request.workspaceDirectory,
            ...request.assets
                .filter((asset) => asset.workspace)
                .map((asset) => asset.path),
            ...(request.outcome ? [request.outcome.directory] : []),
        ]);
        const roots = new Map<string, string>();
        for (const path of paths) roots.set(path, await realpath(path));
        return new LocalWorkspacePaths(roots);
    }

    pathFor(path: string): string {
        const exact = this.roots.get(path);
        if (exact) return exact;
        // Prefer a nested binding over its primary workspace's mapping.
        for (const [source, target] of [...this.roots].sort(
            (a, b) => b[0].length - a[0].length
        )) {
            const suffix = relative(source, path);
            if (suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix))
                return join(target, suffix);
        }
        return path;
    }
}
