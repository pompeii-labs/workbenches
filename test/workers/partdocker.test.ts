import { expect, test } from 'bun:test';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { PartFixture } from './partfixture.js';

test('judge preparation combines its own deadline with the assignment cancellation signal', async () => {
    const f = await PartFixture.create();
    const dependencies = f.dependencies.bind(f);
    let observed: AbortSignal | undefined;
    f.dependencies = () => ({
        ...dependencies(),
        runtimes: {
            resolve: () => ({
                name: 'docker',
                placement: 'container',
                async prepare(request) {
                    observed = request.signal;
                    if (!request.signal) throw new Error('Missing preparation signal');
                    return new Promise((_resolve, reject) => {
                        const stop = () => reject(new Error('Preparation cancelled'));
                        request.signal?.addEventListener('abort', stop, { once: true });
                        if (request.signal?.aborted) stop();
                    });
                },
            }),
        },
    });
    const host = await f.executor();
    try {
        const work = await f.archive({});
        const hidden = await f.hidden();
        const result = await host.execution.run(
            { kind: 'judge', start: { kind: 'empty' }, work, hidden },
            'Judge',
            0.002,
            new AbortController().signal
        );
        expect(result.broken).toContain('timed out');
        expect(observed?.aborted).toBe(true);
        expect(f.sessions).toBe(0);
        expect(result).toMatchObject({ ended: null });
    } finally {
        await host.cleanup();
        await f.clean();
    }
});

test('judge grants container permissions once and includes the Git index and isolated hidden assets', async () => {
    const f = await PartFixture.create();
    const dependencies = f.dependencies.bind(f);
    f.dependencies = () => {
        const original = dependencies();
        const provider = original.runtimes.resolve('local');
        return {
            ...original,
            runtimes: {
                resolve: () => ({
                    name: 'docker',
                    placement: 'container',
                    async prepare(request) {
                        const runtime = await provider.prepare(request);
                        Object.defineProperty(runtime, 'name', { value: 'docker' });
                        return runtime;
                    },
                }),
            },
        };
    };
    const host = await f.executor();
    try {
        const work = await f.archive({ 'new.txt': 'new' });
        const hidden = await f.hidden();
        f.action = async (runtime, runner) => {
            expect(
                await runner.requestPermission({
                    id: 'write',
                    action: 'write',
                    resources: [],
                    message: 'Write',
                    allowAlways: true,
                })
            ).toBe('allow_once');
            expect(
                await runner.requestQuestion({ id: 'question', questions: [] })
            ).toEqual({ outcome: 'rejected' });
            const request = f.requests.at(-1);
            const repository = request?.assets.find((asset) => asset.git);
            expect(await realpath(repository?.path ?? '')).toBe(
                await realpath(join(runtime.workspaceDirectory, '.git'))
            );
            const diff = await runtime.execute({
                command: ['git', 'diff'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(diff.stdout).toContain('new.txt');
            await runner.emit({ type: 'output.text', data: { text: 'Judged' } });
        };
        const result = await host.execution.run(
            { kind: 'judge', start: { kind: 'empty' }, work, hidden },
            'Judge',
            1
        );
        expect(result).toMatchObject({ broken: null, refused_permissions: [] });
    } finally {
        await host.cleanup();
        await f.clean();
    }
});
