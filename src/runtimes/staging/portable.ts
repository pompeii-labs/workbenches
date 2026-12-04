import { cp, lstat, readlink } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import { TransferRules } from './rules.js';

/** Copies finished host workspace files on disk, preserving only contained symlinks. */
export class PortableWorkspace {
    private readonly rules = new TransferRules('Workspace hand-off');

    async copy(source: string, destination: string): Promise<undefined> {
        if (!(await lstat(source)).isDirectory())
            throw new Error(
                `Workspace hand-off requires a regular directory: ${source}`
            );
        await cp(source, destination, {
            recursive: true,
            dereference: false,
            verbatimSymlinks: true,
            filter: async (path) => {
                const name = relative(source, path);
                if (name.split(/[\\/]/).includes('.git')) return false;
                const details = await lstat(path);
                if (details.isSymbolicLink()) {
                    this.rules.validateSymlink({
                        parent: dirname(path),
                        link: await readlink(path),
                        displayPath: name,
                        root: source,
                    });
                } else if (!details.isDirectory() && !details.isFile()) {
                    throw new Error(`Unsupported workspace hand-off file: ${name}`);
                }
                return true;
            },
        });
    }
}
