import { createReadStream, createWriteStream } from 'node:fs';
import {
    chmod,
    link,
    lstat,
    mkdir,
    readdir,
    readlink,
    stat,
    symlink,
    unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { TransferRules } from '../../runtimes/staging/rules.js';
import { EvalV2Links } from '../core/v2/links.js';
import { EvalFolder } from '../folder.js';
import { EvalV2ArchiveInput } from './archiveinput.js';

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
        links: string[] = []
    ): Promise<EvalV2ArchiveRecord> {
        if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error('Invalid archive name');
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700);
        const path = join(this.directory, `${name}.gz`);
        const temporary = `${path}.${crypto.randomUUID()}.tmp`;
        const omitted = links.map((link) => `workspace/${link}`);
        try {
            await pipeline(
                Readable.from(this.entries(workspace, output, omitted)),
                createGzip(),
                createWriteStream(temporary, { mode: 0o600, flags: 'wx' })
            );
            const bytes = (await stat(temporary)).size;
            if (bytes > this.maximumBytes) {
                await unlink(temporary);
                return { kept: false, bytes, omitted };
            }
            await link(temporary, path);
            await unlink(temporary);
            return { kept: true, bytes, path, omitted };
        } catch (error) {
            await unlink(temporary).catch(() => undefined);
            throw error;
        }
    }

    async unpack(path: string, target: string): Promise<void> {
        // Require a new target so preexisting links cannot redirect restoration.
        await mkdir(target, { mode: 0o700 });
        const input = createGunzip();
        const transfer = pipeline(createReadStream(path), input);
        void transfer.catch(() => undefined);
        try {
            const reader = new EvalV2ArchiveInput(input[Symbol.asyncIterator]());
            const rules = new TransferRules('Eval archive');
            const paths = new Set<string>();
            const links: { path: string; link: string }[] = [];
            while (true) {
                const line = await reader.line();
                if (line === undefined) break;
                const header: unknown = JSON.parse(line);
                if (
                    typeof header !== 'object' ||
                    !header ||
                    !('path' in header) ||
                    typeof header.path !== 'string' ||
                    !('size' in header) ||
                    typeof header.size !== 'number' ||
                    !Number.isSafeInteger(header.size) ||
                    header.size < 0 ||
                    !('mode' in header) ||
                    typeof header.mode !== 'number' ||
                    !Number.isInteger(header.mode) ||
                    !('type' in header) ||
                    !['file', 'directory', 'link'].includes(String(header.type))
                )
                    throw new Error('Invalid archive header');
                rules.validateRelativePath(header.path);
                if (
                    header.path.includes('\\') ||
                    header.path.includes('\0') ||
                    !['workspace', 'output'].includes(
                        header.path.split('/')[0] ?? ''
                    ) ||
                    header.path.split('/').includes('.git')
                )
                    throw new Error(`Unsafe archive path: ${header.path}`);
                if (paths.has(header.path))
                    throw new Error(`Duplicate archive path: ${header.path}`);
                for (const part of links)
                    if (header.path.startsWith(`${part.path}/`))
                        throw new Error(`Archive link parent: ${header.path}`);
                paths.add(header.path);
                const destination = join(target, header.path);
                if (header.type === 'link') {
                    if (
                        !('link' in header) ||
                        typeof header.link !== 'string' ||
                        header.size !== 0
                    )
                        throw new Error('Invalid archive link');
                    const root = join(target, header.path.split('/')[0] ?? '');
                    rules.validateSymlink({
                        root,
                        parent: dirname(destination),
                        link: header.link,
                        displayPath: header.path,
                    });
                    links.push({ path: header.path, link: header.link });
                } else if (header.type === 'directory') {
                    if (header.size !== 0) throw new Error('Invalid archive directory');
                    await mkdir(destination, { recursive: true });
                } else {
                    await mkdir(dirname(destination), { recursive: true });
                    await pipeline(
                        Readable.from(reader.body(header.size)),
                        createWriteStream(destination, {
                            mode: header.mode & 0o777,
                            flags: 'wx',
                        })
                    );
                    await chmod(destination, header.mode & 0o777);
                }
            }
            for (const prefix of ['workspace', 'output']) {
                new EvalV2Links().check(
                    new Map(
                        links
                            .filter((link) => link.path.startsWith(`${prefix}/`))
                            .map((link) => [
                                link.path.slice(prefix.length + 1),
                                link.link,
                            ])
                    )
                );
            }
            for (const link of links) {
                await mkdir(dirname(join(target, link.path)), { recursive: true });
                await symlink(link.link, join(target, link.path));
            }
        } catch (error) {
            input.destroy();
            await new EvalFolder(target).remove().catch(() => undefined);
            throw error;
        } finally {
            input.destroy();
            await transfer.catch(() => undefined);
        }
    }

    private async *entries(
        workspace: string,
        output: string,
        omitted: string[]
    ): AsyncGenerator<Uint8Array> {
        const encoder = new TextEncoder();
        for (const [prefix, root] of [
            ['workspace', workspace],
            ['output', output],
        ]) {
            if (!prefix || !root) throw new Error('Missing archive tree');
            const links = new Map<string, string>();
            const walk = async function* (
                directory: string,
                path: string
            ): AsyncGenerator<Uint8Array> {
                const details = await lstat(directory);
                if (!details.isDirectory())
                    throw new Error(`Archive requires a directory: ${path}`);
                yield encoder.encode(
                    `${JSON.stringify({ path, type: 'directory', mode: 0o755, size: 0 })}\n`
                );
                for (const name of await readdir(directory)) {
                    if (name === '.git') continue;
                    const source = join(directory, name);
                    const relative = `${path}/${name}`;
                    new TransferRules('Eval archive').validateRelativePath(relative);
                    if (relative.includes('\\'))
                        throw new Error(`Unsafe archive path: ${relative}`);
                    const entry = await lstat(source);
                    if (entry.isDirectory()) {
                        if (
                            prefix === 'workspace' &&
                            (name === 'node_modules' ||
                                name === '__pycache__' ||
                                (await lstat(join(source, 'pyvenv.cfg')).catch(
                                    (error: NodeJS.ErrnoException) => {
                                        if (error.code !== 'ENOENT') throw error;
                                        return undefined;
                                    }
                                )))
                        ) {
                            omitted.push(relative);
                            continue;
                        }
                        yield* walk(source, relative);
                    } else if (entry.isSymbolicLink()) {
                        const link = await readlink(source);
                        links.set(relative.slice(prefix.length + 1), link);
                        new TransferRules('Eval archive').validateSymlink({
                            root,
                            parent: dirname(source),
                            link,
                            displayPath: relative,
                        });
                        yield encoder.encode(
                            `${JSON.stringify({ path: relative, type: 'link', mode: 0o777, size: 0, link })}\n`
                        );
                    } else if (entry.isFile()) {
                        yield encoder.encode(
                            `${JSON.stringify({ path: relative, type: 'file', mode: entry.mode & 0o777, size: entry.size })}\n`
                        );
                        yield* createReadStream(source);
                    } else throw new Error(`Unsupported archive file: ${relative}`);
                }
            };
            yield* walk(root, prefix);
            new EvalV2Links().check(links);
        }
    }
}
