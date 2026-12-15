import { cp, lstat, readlink, symlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { WorkspaceLinks } from './links.js';
import { TransferRules } from './rules.js';

/**
 * Copies finished host workspace files on disk, preserving only contained
 * symlinks and a virtual environment's link to its Python.
 */
export class PortableWorkspace {
    private readonly rules = new TransferRules('Workspace hand-off');

    /**
     * A link that leaves the workspace fails the copy, unless the caller takes its path and goes on without it.
     * An absolute link into `workspace`, the path the agent saw, is kept relative.
     */
    async copy(
        source: string,
        destination: string,
        onOmitted?: (path: string) => void,
        workspace = source
    ): Promise<undefined> {
        if (!(await lstat(source)).isDirectory())
            throw new Error(
                `Workspace hand-off requires a regular directory: ${source}`
            );
        const relinked: { name: string; link: string }[] = [];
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
                    const inside = WorkspaceLinks.relink(
                        name.split(sep).join('/'),
                        link.link,
                        workspace
                    );
                    if (inside !== undefined) {
                        this.rules.validateSymlink({ ...link, link: inside });
                        relinked.push({ name, link: inside });
                        return false;
                    }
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
        // Links are written after every file, inside directories the copy made.
        for (const { name, link } of relinked)
            await symlink(link, join(destination, name));
    }
}
