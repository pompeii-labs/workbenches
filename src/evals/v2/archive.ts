import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, link, lstat, mkdir, readdir, readlink, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import tar from 'tar-stream';
import { TransferRules } from '../../runtimes/staging/rules.js';
import { EvalV2Links } from '../core/v2/links.js';
import { EvalV2ArchiveReader } from './archivereader.js';

export interface EvalV2ArchiveRecord {
    kept: boolean;
    bytes: number;
    path?: string;
    omitted: string[];
}

/** Owns the streaming finished-work format, retention policy and safe restoration. */
export class EvalV2Archive {
    constructor(
        private readonly directory: string,
        private readonly maximumBytes = 1024 ** 3
    ) {}

    async write(
        name: string,
        workspace: string,
        output: string,
        links: string[] = [],
        /** Keeps installed packages too, for a copy that checks will run in. */
        installed = false
    ): Promise<EvalV2ArchiveRecord> {
        if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error('Invalid archive name');
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700);
        const path = join(this.directory, `${name}.tar.gz`);
        const temporary = `${path}.${crypto.randomUUID()}.tmp`;
        const omitted = links.map((link) => `work/${link}`);
        const pack = tar.pack();
        let bytes = 0;
        const bound = new Transform({
            transform: (chunk: Buffer, _encoding, callback) => {
                bytes += chunk.length;
                callback(null, bytes > this.maximumBytes ? undefined : chunk);
            },
        });
        const transfer = pipeline(
            pack,
            createGzip(),
            bound,
            createWriteStream(temporary, { mode: 0o600, flags: 'wx' })
        );
        void transfer.catch(() => undefined);
        try {
            await this.entries(pack, workspace, output, omitted, installed);
            pack.finalize();
            await transfer;
            if (bytes > this.maximumBytes) {
                await unlink(temporary);
                return { kept: false, bytes, omitted };
            }
            await link(temporary, path);
            await unlink(temporary);
            return { kept: true, bytes, path, omitted };
        } catch (error) {
            pack.destroy(error instanceof Error ? error : new Error(String(error)));
            await transfer.catch(() => undefined);
            await unlink(temporary).catch(() => undefined);
            throw error;
        }
    }

    /** Returns the virtual environment links it left out, unless checks need them. */
    unpack(
        path: string,
        target: string,
        signal?: AbortSignal,
        installed = false
    ): Promise<string[]> {
        return new EvalV2ArchiveReader(this.maximumBytes).unpack(
            path,
            target,
            {
                work: 'workspace',
                output: 'output',
            },
            signal,
            installed
        );
    }

    unpackHidden(
        path: string,
        target: string,
        signal?: AbortSignal
    ): Promise<string[]> {
        return new EvalV2ArchiveReader(this.maximumBytes).unpack(
            path,
            target,
            {
                case: 'case',
                shared: 'shared',
                reply: 'reply',
                output: 'output',
            },
            signal
        );
    }

    private async entries(
        pack: tar.Pack,
        workspace: string,
        output: string,
        omitted: string[],
        installed: boolean
    ): Promise<void> {
        for (const [prefix, root] of [
            ['work', workspace],
            ['output', output],
        ]) {
            if (!prefix || !root) throw new Error('Missing archive tree');
            const links = new Map<string, string>();
            if (!(await lstat(root)).isDirectory())
                throw new Error(`Archive requires a directory: ${prefix}`);
            const walk = async (source: string, path: string): Promise<void> => {
                const details = await lstat(source);
                new TransferRules('Eval archive').validateRelativePath(path);
                if (path.includes('\\') || path.includes('\0'))
                    throw new Error(`Unsafe archive path: ${path}`);
                if (details.isDirectory()) {
                    await this.entry(pack, {
                        name: path,
                        type: 'directory',
                        mode: details.mode & 0o777,
                        size: 0,
                    });
                    for (const name of await readdir(source)) {
                        if (name === '.git') continue;
                        const child = join(source, name);
                        const entry = await lstat(child);
                        if (
                            prefix === 'work' &&
                            !installed &&
                            entry.isDirectory() &&
                            (name === 'node_modules' ||
                                name === '__pycache__' ||
                                (await this.isFile(join(child, 'pyvenv.cfg'))))
                        ) {
                            omitted.push(`${path}/${name}`);
                            continue;
                        }
                        await walk(child, `${path}/${name}`);
                    }
                } else if (details.isSymbolicLink()) {
                    const link = await readlink(source);
                    const name = path.slice(prefix.length + 1);
                    const environment =
                        prefix === 'work' && TransferRules.environmentFile(name, link);
                    if (!environment || !(await this.isFile(join(root, environment)))) {
                        links.set(name, link);
                        new TransferRules('Eval archive').validateSymlink({
                            root,
                            parent: dirname(source),
                            link,
                            displayPath: path,
                        });
                    }
                    await this.entry(pack, {
                        name: path,
                        type: 'symlink',
                        linkname: link,
                        mode: 0o777,
                        size: 0,
                    });
                } else if (details.isFile()) {
                    await pipeline(
                        createReadStream(source),
                        pack.entry({
                            name: path,
                            type: 'file',
                            mode: details.mode & 0o777,
                            size: details.size,
                        })
                    );
                } else throw new Error(`Unsupported archive file: ${path}`);
            };
            await walk(root, prefix);
            new EvalV2Links().check(links);
        }
    }

    private async isFile(path: string): Promise<boolean> {
        const found = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
        });
        return found?.isFile() ?? false;
    }

    private entry(pack: tar.Pack, header: tar.Headers): Promise<void> {
        return new Promise((resolve, reject) => {
            pack.entry(header, (error) => (error ? reject(error) : resolve()));
        });
    }
}
