import { cp, lstat, readlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { TransferRules } from './rules.js';

/**
 * Copies finished host workspace files on disk, preserving only contained
 * symlinks and a virtual environment's link to its Python.
 */
export class PortableWorkspace {
    private readonly rules = new TransferRules('Workspace hand-off');

    /** A link that leaves the workspace fails the copy, unless the caller takes its path and goes on without it. */
    async copy(
        source: string,
        destination: string,
        onOmitted?: (path: string) => void
    ): Promise<undefined> {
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
                    const link = {
                        parent: dirname(path),
                        link: await readlink(path),
                        displayPath: name,
                        root: source,
                    };
                    const environment = TransferRules.environmentFile(name, link.link);
                    if (
                        environment &&
                        (
                            await lstat(join(source, environment)).catch(
                                () => undefined
                            )
                        )?.isFile()
                    )
                        return true;
                    if (onOmitted && this.rules.leaves(link)) {
                        onOmitted(name);
                        return false;
                    }
                    this.rules.validateSymlink(link);
                } else if (!details.isDirectory() && !details.isFile()) {
                    throw new Error(`Unsupported workspace hand-off file: ${name}`);
                }
                return true;
            },
        });
    }
}
