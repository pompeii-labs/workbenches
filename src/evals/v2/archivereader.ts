import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import tar from 'tar-stream';
import { TransferRules } from '../../runtimes/staging/rules.js';
import { EvalV2Links } from '../core/v2/links.js';
import { EvalFolder } from '../folder.js';

/** Restores checked trees without writing through an archive's links. */
export class EvalV2ArchiveReader {
    constructor(private readonly maximumBytes: number) {}

    async unpack(
        path: string,
        target: string,
        roots: Record<string, string>,
        signal?: AbortSignal,
        /** Restores each virtual environment's link to the Python of this machine. */
        installed = false
    ): Promise<string[]> {
        signal?.throwIfAborted();
        await mkdir(target, { mode: 0o700 });
        const extract = tar.extract();
        const paths = new Map<string, string>();
        const parents = new Set<string>();
        const links = new Map<string, string>();
        const environments = new Map<string, string>();
        const directories = new Map<string, number>();
        const created = new Set<string>([target]);
        const ensure = async (directory: string) => {
            if (created.has(directory)) return;
            await mkdir(directory, { recursive: true });
            created.add(directory);
        };
        const rules = new TransferRules('Eval archive');
        let bytes = 0;
        let compressed = 0;
        let rootSeen = false;
        const bound = new Transform({
            transform: (chunk: Buffer, _encoding, callback) => {
                bytes += chunk.length;
                callback(
                    bytes > this.maximumBytes * 10
                        ? new Error('Expanded archive exceeds its size limit')
                        : null,
                    chunk
                );
            },
        });
        const inputBound = new Transform({
            transform: (chunk: Buffer, _encoding, callback) => {
                compressed += chunk.length;
                callback(
                    compressed > this.maximumBytes
                        ? new Error('Compressed archive exceeds its size limit')
                        : null,
                    chunk
                );
            },
        });
        extract.on('entry', (header, body, next) => {
            const entry = async () => {
                const name = this.name(header.name);
                if (
                    !Number.isSafeInteger(header.size) ||
                    (header.size ?? -1) < 0 ||
                    !Number.isInteger(header.mode)
                )
                    throw new Error('Invalid archive header');
                // GNU tar may emit an explicit ./ directory before the trees.
                if (!name && header.type === 'directory') {
                    if (rootSeen) throw new Error('Duplicate archive root');
                    rootSeen = true;
                    body.resume();
                    return;
                }
                rules.validateRelativePath(name);
                const prefix = name.split('/')[0] ?? '';
                const root = roots[prefix];
                if (!root || name.split('/').includes('.git'))
                    throw new Error(`Unsafe archive path: ${name}`);
                if (paths.has(name)) throw new Error(`Duplicate archive path: ${name}`);
                if (!['file', 'directory', 'symlink'].includes(header.type ?? ''))
                    throw new Error(`Unsupported archive entry: ${name}`);
                const segments = name.split('/');
                for (let length = 1; length < segments.length; length++) {
                    const parent = segments.slice(0, length).join('/');
                    const type = paths.get(parent);
                    if (type && type !== 'directory')
                        throw new Error(`Archive link or file parent: ${name}`);
                    parents.add(parent);
                }
                if (header.type !== 'directory' && parents.has(name))
                    throw new Error(`Archive link or file parent: ${name}`);
                paths.set(name, header.type ?? '');
                const destination = join(target, root, ...name.split('/').slice(1));
                const mode = (header.mode ?? 0o755) & 0o777;
                if (header.type !== 'file' && header.size !== 0)
                    throw new Error(`Invalid archive entry size: ${name}`);
                if (header.type === 'symlink') {
                    const link = header.linkname;
                    if (
                        typeof link !== 'string' ||
                        link.includes('\\') ||
                        link.includes('\0')
                    )
                        throw new Error(`Invalid archive link: ${name}`);
                    const python =
                        prefix === 'work' && TransferRules.environmentFile(name, link);
                    if (!python)
                        rules.validateSymlink({
                            root: join(target, root),
                            parent: dirname(destination),
                            link,
                            displayPath: name,
                        });
                    (python ? environments : links).set(name, link);
                    body.resume();
                } else if (header.type === 'directory') {
                    await ensure(destination);
                    directories.set(destination, mode);
                    body.resume();
                } else {
                    await ensure(dirname(destination));
                    await pipeline(
                        body,
                        createWriteStream(destination, { flags: 'wx', mode })
                    );
                    await chmod(destination, mode);
                }
            };
            void entry().then(
                () => next(),
                (error: unknown) => {
                    body.destroy();
                    extract.destroy(
                        error instanceof Error ? error : new Error(String(error))
                    );
                }
            );
        });
        try {
            for (const [name, directory] of Object.entries(roots))
                if (name !== 'reply') await ensure(join(target, directory));
            await pipeline(
                createReadStream(path),
                inputBound,
                createGunzip(),
                bound,
                extract,
                ...(signal ? [{ signal }] : [])
            );
            for (const prefix of Object.keys(roots))
                new EvalV2Links().check(
                    new Map(
                        [...links]
                            .filter(([name]) => name.startsWith(`${prefix}/`))
                            .map(([name, link]) => [
                                name.slice(prefix.length + 1),
                                link,
                            ])
                    )
                );
            // A path can precede its environment, so this waits for every entry.
            for (const [name, link] of environments)
                if (
                    paths.get(TransferRules.environmentFile(name, link) ?? '') !==
                    'file'
                )
                    throw new Error(`Unsafe link: ${name}`);
            for (const [name, link] of [...links, ...(installed ? environments : [])]) {
                const root = roots[name.split('/')[0] ?? ''];
                if (!root) throw new Error('Missing archive tree');
                const destination = join(target, root, ...name.split('/').slice(1));
                await ensure(dirname(destination));
                await symlink(link, destination);
            }
            for (const [directory, mode] of [...directories].sort(
                ([a], [b]) => b.length - a.length
            ))
                await chmod(directory, mode);
            return installed ? [] : [...environments.keys()];
        } catch (error) {
            extract.destroy();
            await new EvalFolder(target).remove().catch(() => undefined);
            throw error;
        }
    }

    private name(value: string): string {
        if (value.includes('\\') || value.includes('\0') || value.startsWith('/'))
            throw new Error(`Unsafe archive path: ${value}`);
        let name = value;
        while (name.startsWith('./')) name = name.slice(2);
        return name.replace(/\/$/, '');
    }
}
