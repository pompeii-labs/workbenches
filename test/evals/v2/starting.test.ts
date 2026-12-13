import { expect, test } from 'bun:test';
import { EvalV2Files } from '../../../src/evals/core/v2/files.js';
import { EvalV2Planner } from '../../../src/evals/core/v2/planner.js';
import { EvalV2Resolution } from '../../../src/evals/core/v2/resolution.js';
import { EvalV2Starting } from '../../../src/evals/core/v2/starting.js';
import {
    definition,
    digest,
    encode,
    FakePlanningHost,
    FakeRegistry,
    packageSource,
    packages,
} from './fixture.js';

const startingFiles = () =>
    new EvalV2Starting(new EvalV2Files(packageSource()), 'evals', {
        async resolve(repository, commit) {
            return {
                repository,
                commit: commit.padEnd(40, '0'),
                files: new Map(),
                directories: new Map(),
            };
        },
    });

test('resolves empty, fixture, repository and both answer commits once across selected cases', async () => {
    const original = packageSource();
    const source = {
        ...original,
        files: new Map(original.files),
        executable: new Set(original.executable),
    };
    source.files.set('evals/fixtures/example/run', encode('fixture'));
    source.executable.add('evals/fixtures/example/run');
    const config = definition();
    const first = config.cases[0];
    if (!first) throw new Error('Missing case');
    config.cases.push(
        { ...first, name: 'fixture', workspace: { fixture: 'example' } },
        {
            ...first,
            name: 'repository',
            workspace: { repository: 'example/app', commit: 'abcdef0' },
            solution: { commit: 'abcdef1' },
            mistake: { commit: 'abcdef2' },
        },
        {
            ...first,
            name: 'same',
            workspace: { repository: 'example/app', commit: 'abcdef0' },
        }
    );
    const requests: string[] = [];
    const starting = new EvalV2Starting(new EvalV2Files(source), 'evals', {
        async resolve(repository, commit) {
            requests.push(`${repository}@${commit}`);
            return {
                repository,
                commit: commit.padEnd(40, '0'),
                files: new Map(),
                directories: new Map(),
            };
        },
    });
    const resolved = await starting.resolve(config.cases);
    expect(resolved.get('example')?.tree.files.size).toBe(0);
    expect(resolved.get('fixture')?.tree.files.get('run')).toMatchObject({
        bytes: encode('fixture'),
        mode: 0o755,
    });
    expect(resolved.get('repository')?.tree).toBe(resolved.get('same')?.tree);
    expect(resolved.get('repository')?.solution?.commit).toHaveLength(40);
    expect(resolved.get('repository')?.mistake?.commit).toHaveLength(40);
    await starting.resolve(config.cases);
    expect(requests).toEqual([
        'example/app@abcdef0',
        'example/app@abcdef1',
        'example/app@abcdef2',
    ]);
});

test('a missing answer commit refuses before setup inspection or a plan', async () => {
    const config = definition();
    const first = config.cases[0];
    if (!first) throw new Error('Missing case');
    config.cases = [
        {
            ...first,
            workspace: { repository: 'example/app', commit: 'abcdef0' },
            solution: { commit: 'abcdef1' },
        },
    ];
    const host = new FakePlanningHost();
    const starting = new EvalV2Starting(new EvalV2Files(packageSource()), 'evals', {
        async resolve(repository, commit) {
            if (commit === 'abcdef1')
                throw new Error(`Missing ${repository}@${commit}`);
            return {
                repository,
                commit: commit.padEnd(40, '0'),
                files: new Map(),
                directories: new Map(),
            };
        },
    });
    await expect(
        new EvalV2Planner(
            config,
            new EvalV2Resolution(packages(), new FakeRegistry(), digest),
            host,
            starting
        ).build('local')
    ).rejects.toThrow('example/app@abcdef1');
    expect(host.inspected).toEqual([]);
});

for (const variable of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    test(`repository cases refuse a setup requiring ${variable}`, async () => {
        const config = definition();
        config.setups = { next: { workbench: 'self' } };
        const first = config.cases[0];
        if (!first) throw new Error('Missing case');
        config.cases = [
            { ...first, workspace: { repository: 'example/app', commit: 'abcdef0' } },
        ];
        const source = packageSource();
        source.manifest.env[variable] = { required: true };
        const planner = new EvalV2Planner(
            config,
            new EvalV2Resolution(packages(source), new FakeRegistry(), digest),
            new FakePlanningHost(),
            startingFiles()
        );
        await expect(planner.build('local')).rejects.toThrow(
            `Setup next requires ${variable}`
        );
    });
}

test('the plan counts every step session and warns only for local repository cases', async () => {
    const config = definition();
    config.setups = { next: { workbench: 'self' }, last: { workbench: 'self' } };
    config.cases.push({
        name: 'steps',
        directory: 'evals/cases/steps',
        timeoutMinutes: 30,
        workspace: { repository: 'example/app', commit: 'abcdef0' },
        steps: [1, 2, 3].map(() => ({
            prompt: 'Task',
            checks: [],
            timeoutMinutes: 30,
        })),
    });
    const planner = new EvalV2Planner(
        config,
        new EvalV2Resolution(packages(), new FakeRegistry(), digest),
        new FakePlanningHost(),
        startingFiles()
    );
    const plan = await planner.build('local', { trials: 2 });
    expect(plan.attemptsPerSetup).toBe(4);
    expect(plan.totalAgentRuns).toBe(16);
    expect(plan.localRepositoryAccess).toBe(true);
    expect((await planner.build('docker')).localRepositoryAccess).toBe(false);
    expect(
        (await planner.build('local', { cases: ['example'] })).localRepositoryAccess
    ).toBe(false);
    await expect(
        planner.build('local', { trials: Number.MAX_SAFE_INTEGER })
    ).rejects.toThrow('too large');
});
