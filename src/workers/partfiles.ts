import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { EvalV2Archive } from '../evals/v2/archive.js';
import { EvalV2TreeFiles } from '../evals/v2/treefiles.js';
import { WorkerCheckout } from './checkout.js';
import type { WorkerEval, WorkerEvalStart } from './evalprotocol.js';
import { WorkerPartRedaction } from './redaction.js';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Downloads only server-assigned archives and discards fetch history before execution. */
export class WorkerPartFiles {
    constructor(
        private readonly api: string,
        private readonly root: string,
        private readonly fetcher: Fetch = fetch,
        private readonly maximumBytes = 1024 ** 3,
        private readonly writer: (path: string) => Writable = (path) =>
            createWriteStream(path, { mode: 0o600, flags: 'wx' })
    ) {}

    static check(api: string, part: WorkerEval): void {
        const origin = new URL(api).origin;
        const urls = part.kind === 'agent' ? [] : [part.hidden];
        if ('work' in part) urls.push(part.work);
        if ('patch' in part && part.patch) urls.push(part.patch);
        if ('start' in part && part.start.kind === 'archive') urls.push(part.start.url);
        for (const url of urls) {
            const address = new URL(url);
            if (
                address.username ||
                address.password ||
                address.hash ||
                (address.origin !== origin && address.protocol !== 'https:')
            )
                throw new Error(
                    'Archive URL must be on the API origin or a signed HTTPS URL'
                );
        }
        if ('start' in part && part.start.kind === 'repository') {
            const address = new URL(part.start.url);
            if (
                address.username ||
                address.password ||
                ![origin, 'https://github.com'].includes(address.origin)
            )
                throw new Error(
                    'Repository URL must be on the API origin or https://github.com'
                );
        }
    }

    async archive(url: string, hidden: boolean, signal?: AbortSignal): Promise<string> {
        const transferSignal = AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(15 * 60_000),
        ]);
        const address = new URL(url);
        if (
            address.username ||
            address.password ||
            address.hash ||
            (address.origin !== new URL(this.api).origin &&
                address.protocol !== 'https:')
        )
            throw new Error(
                'Archive URL must be on the API origin or a signed HTTPS URL'
            );
        const path = join(this.root, crypto.randomUUID());
        const target = join(this.root, crypto.randomUUID());
        try {
            const response = await this.fetcher(address, {
                redirect: 'manual',
                signal: transferSignal,
            });
            if (!response.ok || !response.body) {
                await response.body?.cancel();
                throw new Error(`Archive download failed (HTTP ${response.status})`);
            }
            let size = 0;
            const bound = new Transform({
                transform: (chunk: Buffer, _encoding, callback) => {
                    size += chunk.length;
                    callback(
                        size > this.maximumBytes
                            ? new Error('Archive download exceeds its size limit')
                            : null,
                        chunk
                    );
                },
            });
            await pipeline(Readable.fromWeb(response.body), bound, this.writer(path), {
                signal: transferSignal,
            });
            const archive = new EvalV2Archive(this.root, this.maximumBytes);
            if (hidden) await archive.unpackHidden(path, target, transferSignal);
            else await archive.unpack(path, target, transferSignal, true);
            transferSignal.throwIfAborted();
            return target;
        } catch (error) {
            await rm(target, { recursive: true, force: true });
            const redactor = new WorkerPartRedaction([
                url,
                ...address.searchParams.values(),
            ]);
            throw new Error(
                redactor.text(
                    error instanceof Error ? error.message : 'Archive transfer failed'
                )
            );
        } finally {
            await rm(path, { force: true });
        }
    }

    async start(
        source: WorkerEvalStart,
        environment: Record<string, string | undefined>,
        signal?: AbortSignal
    ): Promise<string> {
        if (source.kind === 'archive')
            return join(await this.archive(source.url, false, signal), 'workspace');
        const target = join(this.root, crypto.randomUUID());
        await mkdir(target, { mode: 0o700 });
        if (source.kind === 'repository') {
            const tree = await new WorkerCheckout(this.api).snapshot(
                source,
                target,
                environment,
                signal
            );
            await new EvalV2TreeFiles(target).write(tree);
        }
        return target;
    }
}
