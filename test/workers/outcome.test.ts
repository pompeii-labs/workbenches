import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    type OutcomeContentDescriptor as OutcomeContent,
    OutcomeStore,
    WorkspaceSnapshot,
} from '../../src/outcomes/index.js';
import { WorkerCheckout } from '../../src/workers/checkout.js';
import {
    type WorkerOutcomeData,
    WorkerOutcomeLayout,
} from '../../src/workers/outcome.js';
import { bareRepository } from './fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function unpack(outcome: WorkerOutcomeData): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    for (const file of outcome.files)
        files.set(file.path, await readFile(await file.source(), 'utf8'));
    files.set('.workbench/outcome.json', JSON.stringify(outcome.manifest));
    return files;
}

async function outcomeHome() {
    const home = await mkdtemp(join(tmpdir(), 'workbench-worker-outcome-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    return home;
}

describe('worker outcome layout', () => {
    test('stores a repository run in the layout of a cloud outcome', async () => {
        const remote = await bareRepository();
        cleanups.push(remote.cleanup);
        const home = await outcomeHome();
        const store = new OutcomeStore(home);
        const checkout = join(home, 'checkout');
        await mkdir(checkout);
        await new WorkerCheckout(remote.api).clone(
            {
                repository: 'acme/game',
                url: remote.url,
                ref: remote.commit,
                branch: 'wb/run_1',
                credential: null,
            },
            checkout,
            {
                PATH: process.env.PATH,
                HOME: home,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
            }
        );
        // The run starts from the clone, so only its own edits are the change.
        const snapshot = await WorkspaceSnapshot.create(checkout, {
            workspace: { kind: 'primary' },
            baseline: 'git',
        });
        cleanups.push(() => snapshot.cleanup());
        await writeFile(join(checkout, 'notes.txt'), 'first\nsecond\n');
        await writeFile(join(checkout, 'added.txt'), 'new\n');
        await rm(join(checkout, 'README.md'));
        const changeset = await snapshot.collect(store);
        expect(changeset?.base.git_revision).toBe(remote.commit);
        const logo = await store.putBytes('<svg/>', 'image/svg+xml');
        const outcome = await store.commit(
            {
                version: 1,
                id: 'wbo_aaaaaaaaaaaaaaaaaaaaaaaa',
                run_id: 'wb_aaaaaaaaaaaaaaaaaaaaaaaa',
                created_at: '2026-01-01T00:00:00.000Z',
                completeness: 'complete',
                summary: 'Added a second note',
                changesets: changeset ? [changeset] : [],
                artifacts: [
                    {
                        id: 'artifact_logo',
                        name: 'Logo',
                        path: 'dist/logo.svg',
                        content: logo,
                    },
                ],
                links: [],
                warnings: [],
            },
            'present'
        );
        const files = await unpack(await new WorkerOutcomeLayout(home).files(outcome));
        expect([...files.keys()].toSorted()).toEqual([
            '.workbench/changes/change_primary/review.diff',
            '.workbench/outcome.json',
            'dist/logo.svg',
        ]);
        expect(files.get('dist/logo.svg')).toBe('<svg/>');
        expect(files.has('.workbench/changes/change_primary/notes.txt')).toBe(false);
        const review = files.get('.workbench/changes/change_primary/review.diff');
        expect(review).toContain('+second');
        expect(review).toContain('--- a/README.md');
        expect(JSON.parse(files.get('.workbench/outcome.json') ?? '')).toEqual({
            summary: 'Added a second note',
            changesets: [
                {
                    id: 'change_primary',
                    workspace: { kind: 'primary' },
                    stats: {
                        additions: 1,
                        modifications: 1,
                        deletions: 1,
                        binary_files: 0,
                    },
                    entries: [
                        { path: 'README.md', operation: 'delete' },
                        { path: 'added.txt', operation: 'add' },
                        { path: 'notes.txt', operation: 'modify' },
                    ],
                },
            ],
            artifacts: [
                {
                    name: 'Logo',
                    path: 'dist/logo.svg',
                    description: null,
                    media_type: 'image/svg+xml',
                    size_bytes: 6,
                },
            ],
            links: [],
            warnings: [],
        });
    });

    test('keeps a run output out of the metadata directory', async () => {
        const home = await outcomeHome();
        const store = new OutcomeStore(home);
        const content = await store.putBytes('x', 'text/plain');
        const outcome = await store.commit(
            {
                version: 1,
                id: 'wbo_bbbbbbbbbbbbbbbbbbbbbbbb',
                run_id: 'wb_bbbbbbbbbbbbbbbbbbbbbbbb',
                created_at: '2026-01-01T00:00:00.000Z',
                completeness: 'complete',
                changesets: [],
                artifacts: [
                    {
                        id: 'artifact_one',
                        name: 'Forged',
                        path: '.workbench/outcome.json',
                        content,
                    },
                    {
                        id: 'artifact_two',
                        name: 'Report',
                        path: 'report.txt',
                        content,
                    },
                ],
                links: [],
                warnings: [],
            },
            'present'
        );
        const files = await unpack(await new WorkerOutcomeLayout(home).files(outcome));
        expect([...files.keys()].toSorted()).toEqual([
            '.workbench/outcome.json',
            'report.txt',
        ]);
        // Reserved metadata comes from the outcome, never a returned artifact.
        expect(files.get('.workbench/outcome.json')).not.toBe('x');
    });

    test('discards a session only once its files are more than a continuation restores', async () => {
        const home = await outcomeHome();
        const store = new OutcomeStore(home);
        const keep = async (run: string, paths: string[], content: OutcomeContent) =>
            store.commit(
                {
                    version: 1,
                    id: `wbo_${run}`,
                    run_id: `wb_${run}`,
                    created_at: '2026-01-01T00:00:00.000Z',
                    completeness: 'complete',
                    changesets: [],
                    artifacts: paths.map((path, index) => ({
                        id: `artifact_${run}_${index}`,
                        name: path,
                        path,
                        content,
                    })),
                    links: [],
                    warnings: [],
                },
                'present'
            );
        const small = await store.putBytes('notes', 'text/plain');
        await keep('aaaaaaaaaaaaaaaaaaaaaaaa', ['notes.txt'], small);
        await keep('cccccccccccccccccccccccc', ['other.txt'], small);
        // A continuation restores every path as its own copy, so one stored
        // 8 MiB file kept at 65 paths is more than its 512 MiB limit.
        const large = await store.putBytes(
            new Uint8Array(8 * 1_024 * 1_024),
            'application/octet-stream'
        );
        await keep(
            'bbbbbbbbbbbbbbbbbbbbbbbb',
            Array.from({ length: 65 }, (_, index) => `large-${index}.bin`),
            large
        );
        await store.close();
        const layout = new WorkerOutcomeLayout(home);
        const first = { id: 'wb_aaaaaaaaaaaaaaaaaaaaaaaa' };
        expect(await layout.discard([first])).toBe(false);
        expect(await store.list()).toHaveLength(3);
        expect(
            await layout.discard([first, { id: 'wb_bbbbbbbbbbbbbbbbbbbbbbbb' }])
        ).toBe(true);
        // Another session's outcome, and content it shares, stay.
        expect((await store.list()).map((outcome) => outcome.run_id)).toEqual([
            'wb_cccccccccccccccccccccccc',
        ]);
        expect(await readFile(await store.blob(small), 'utf8')).toBe('notes');
        await expect(store.blob(large)).rejects.toThrow();
    });
});
