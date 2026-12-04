import { join } from '../../runners/files/paths.js';
import { WorkbenchError } from './error.js';
import type { EvalFile, EvalFiles } from './files.js';

/** Describes the immutable starting tree; the host owns git and materialization. */
export class EvalWorkspace {
    static readonly identity = Object.freeze({
        name: 'Workbench',
        email: 'eval@workbench.invalid',
    });
    constructor(private readonly source: EvalFiles) {}

    async describe(fixture?: string) {
        const files = new Map<string, EvalFile>();
        const directories = new Map<string, number>();
        let mode: number | undefined;
        if (fixture) {
            const root = await this.source.stat(fixture);
            if (root?.kind !== 'directory')
                throw new WorkbenchError(
                    'EVAL_FIXTURE_UNSAFE',
                    'Eval workspaces must contain only portable regular files and directories'
                );
            mode = root.mode;
            await this.walk(fixture, '', files, directories);
        }
        return {
            files,
            directories,
            ...(mode === undefined ? {} : { mode }),
            identity: { ...EvalWorkspace.identity },
            message: 'Eval starting workspace',
        };
    }

    private async walk(
        root: string,
        prefix: string,
        files: Map<string, EvalFile>,
        directories: Map<string, number>
    ): Promise<void> {
        for (const name of await this.source.list(join(root, prefix))) {
            if (name === '.git') continue;
            const path = join(root, prefix, name);
            const relative = join(prefix, name);
            const details = await this.source.stat(path);
            if (details?.kind === 'directory') {
                directories.set(relative, details.mode);
                await this.walk(root, relative, files, directories);
            } else if (details?.kind === 'file')
                files.set(relative, {
                    bytes: await this.source.read(path),
                    mode: details.mode,
                });
            else
                throw new WorkbenchError(
                    'EVAL_FIXTURE_UNSAFE',
                    'Eval workspaces must contain only portable regular files and directories'
                );
        }
    }
}
