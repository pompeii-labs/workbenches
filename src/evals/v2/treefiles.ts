import {
    chmod,
    lstat,
    mkdir,
    readdir,
    readFile,
    readlink,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { TransferRules } from '../../runtimes/staging/rules.js';
import type { EvalV2Tree } from '../core/v2/starting.js';

/** Materializes and captures portable tree bytes without Git metadata. */
export class EvalV2TreeFiles {
    private readonly rules = new TransferRules('Eval starting files');

    constructor(private readonly directory: string) {}

    async write(tree: EvalV2Tree): Promise<void> {
        const links: [string, string][] = [];
        for (const path of tree.directories.keys()) {
            this.rules.validateRelativePath(path);
            await mkdir(join(this.directory, path), { recursive: true });
        }
        for (const [path, file] of tree.files) {
            this.rules.validateRelativePath(path);
            if (path.split('/').includes('.git'))
                throw new Error(`Unsafe tree path: ${path}`);
            const target = join(this.directory, path);
            await mkdir(dirname(target), { recursive: true });
            if (file.link !== undefined) {
                this.rules.validateSymlink({
                    parent: dirname(target),
                    root: this.directory,
                    link: file.link,
                    displayPath: path,
                });
                links.push([path, file.link]);
            } else {
                await writeFile(target, file.bytes, { flag: 'wx', mode: file.mode });
                await chmod(target, file.mode);
            }
        }
        for (const [path, link] of links) {
            let parent = this.directory;
            for (const part of path.split('/').slice(0, -1)) {
                parent = join(parent, part);
                if ((await lstat(parent)).isSymbolicLink())
                    throw new Error(`Unsafe link parent: ${path}`);
            }
            await symlink(link, join(this.directory, path));
        }
        for (const [path, mode] of [...tree.directories].reverse())
            await chmod(join(this.directory, path), mode);
    }

    async read(): Promise<EvalV2Tree> {
        const files = new Map<
            string,
            { bytes: Uint8Array; mode: number; link?: string }
        >();
        const directories = new Map<string, number>();
        const walk = async (prefix: string) => {
            for (const name of await readdir(join(this.directory, prefix))) {
                if (name === '.git') continue;
                const path = prefix ? `${prefix}/${name}` : name;
                const target = join(this.directory, path);
                const details = await lstat(target);
                if (details.isDirectory()) {
                    directories.set(path, details.mode & 0o777);
                    await walk(path);
                } else if (details.isSymbolicLink()) {
                    const link = await readlink(target);
                    this.rules.validateSymlink({
                        parent: dirname(target),
                        root: this.directory,
                        link,
                        displayPath: path,
                    });
                    files.set(path, {
                        bytes: new TextEncoder().encode(link),
                        mode: 0o777,
                        link,
                    });
                } else if (details.isFile())
                    files.set(path, {
                        bytes: await readFile(target),
                        mode: details.mode & 0o777,
                    });
                else throw new Error(`Unsupported workspace file: ${path}`);
            }
        };
        await walk('');
        return { files, directories };
    }
}
