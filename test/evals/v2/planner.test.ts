import { expect, test } from 'bun:test';
import { EvalLeakLint } from '../../../src/evals/core/leaks.js';
import { EvalV2Planner } from '../../../src/evals/core/v2/planner.js';
import { EvalV2Resolution } from '../../../src/evals/core/v2/resolution.js';
import {
    definition,
    digest,
    encode,
    FakePlanningHost,
    FakeRegistry,
    packages,
} from './fixture.js';

test('plans four setups, records identities, and keeps the baseline in selections', async () => {
    const registry = new FakeRegistry();
    registry.add();
    const host = new FakePlanningHost();
    const config = {
        ...definition(),
        setups: {
            next: { workbench: 'self' },
            last: { workbench: 'example/app' },
            candidate: { workbench: './candidates/other' },
            plain: { runner: 'pi', model: 'openai/gpt-5.6-terra' },
        },
        baseline: 'last',
    };
    const planner = new EvalV2Planner(
        config,
        new EvalV2Resolution(packages(), registry, digest),
        host
    );
    const plan = await planner.build('local', { trials: 2, parallel: 4, maxCost: 5 });
    expect(plan.setups).toHaveLength(4);
    expect(plan.totalAgentRuns).toBe(8);
    expect(plan.judgeSessions).toBe(0);
    expect(plan.setups[1]?.record.version).toBe('1.0.0');
    expect(
        plan.setups.every((setup) => setup.record.digest.startsWith('sha256:'))
    ).toBe(true);
    const selected = await planner.build('local', { setups: ['next'] });
    expect(selected.setups.map((setup) => setup.name)).toEqual(['next', 'last']);
    await expect(planner.build('local', { setups: ['missing'] })).rejects.toThrow(
        'Unknown setup'
    );
    await expect(planner.build('local', { cases: ['missing'] })).rejects.toThrow(
        'Unknown case'
    );
    for (const trials of [0, NaN, 1.5])
        await expect(planner.build('local', { trials })).rejects.toThrow(
            'positive integer'
        );
});

test('reports every broken setup including teams and undeclared runtimes', async () => {
    const config = {
        ...definition(),
        setups: {
            first: { workbench: 'example/app@9.0.0' },
            second: {
                workbench: 'self',
                team: [{ name: 'member', workbench: 'self' }],
            },
            third: { workbench: 'self' },
        },
    };
    const host = new FakePlanningHost();
    host.broken.add('example');
    const planner = new EvalV2Planner(
        config,
        new EvalV2Resolution(packages(), new FakeRegistry(), digest),
        host
    );
    await expect(planner.build('local')).rejects.toThrow(
        /first:.*\n.*second:.*teams aren't supported yet.*\n.*third:.*Install the required runner/
    );
    await expect(planner.build('unsupported')).rejects.toThrow(
        'Runtime unsupported is not declared'
    );
});

test('checks the judge only for selected judge cases and counts sessions per step', async () => {
    const config = {
        ...definition(),
        setups: { next: { workbench: 'self' } },
        judge: { model: 'openai/gpt-5.6-terra' },
    };
    config.cases.push({
        name: 'judged',
        directory: 'evals/cases/judged',
        timeoutMinutes: 30,
        steps: [1, 2].map(() => ({
            prompt: 'Task',
            checks: [{ judge: 'Correct', id: 'correct', optional: false }],
            timeoutMinutes: 30,
        })),
    });
    const host = new FakePlanningHost();
    const planner = new EvalV2Planner(
        config,
        new EvalV2Resolution(packages(), new FakeRegistry(), digest),
        host
    );
    const plan = await planner.build('local');
    expect(plan.judgeSessions).toBe(6);
    expect(host.judges).toEqual(['openai/gpt-5.6-terra']);
    await planner.build('local', { cases: ['example'] });
    expect(host.judges).toHaveLength(1);
});

test('leak lint checks swapped instructions and every case prompt, but not case names', async () => {
    const source = packages();
    const prompt =
        'Please change the application to display the selected speaker clearly.';
    const config = { ...definition(), setups: { next: { workbench: 'self' } } };
    config.cases[0] = {
        name: 'example',
        directory: 'evals/cases/example',
        prompt,
        checks: [{ run: 'bun test', optional: false }],
        timeoutMinutes: 30,
    };
    const content = {
        ...source.self,
        files: new Map([
            ...source.self.files,
            ['instructions.md', encode(`example\n${prompt}`)],
        ]),
    };
    const { EvalV2Packages } = await import('../../../src/evals/core/v2/packages.js');
    const contaminated = new EvalV2Packages(content, JSON.stringify, JSON.parse);
    await expect(
        new EvalV2Planner(
            config,
            new EvalV2Resolution(contaminated, new FakeRegistry(), digest),
            new FakePlanningHost()
        ).build('local')
    ).rejects.toThrow('Case material appears');
    await expect(
        new EvalV2Planner(
            config,
            new EvalV2Resolution(source, new FakeRegistry(), digest),
            new FakePlanningHost()
        ).build('local')
    ).resolves.toBeDefined();
});

for (const path of ['instructions.md', 'skills/review/SKILL.md', 'native.json']) {
    test(`leak lint covers relative manifest paths in ${path}`, () => {
        const source = packages().self;
        const prompt =
            'Please change the application to display the selected speaker clearly.';
        const content = {
            ...source,
            manifest: {
                ...source.manifest,
                instructions: './instructions.md',
                skills: ['./skills/review/'],
                runner_config: './native.json',
            },
            files: new Map([...source.files, [path, encode(prompt)]]),
        };
        expect(() => EvalLeakLint.checkPackage(content, [prompt])).toThrow(
            'Case material appears'
        );
        content.files.set(path, encode('example'));
        expect(() => EvalLeakLint.checkPackage(content, [prompt])).not.toThrow();
    });
}

test('leak lint checks promoted instruction variants after swaps', async () => {
    const source = packages();
    const prompt =
        'Please change the application to display the selected speaker clearly.';
    const { EvalV2Packages } = await import('../../../src/evals/core/v2/packages.js');
    const builder = new EvalV2Packages(
        {
            ...source.self,
            files: new Map([
                ...source.self.files,
                ['evals/variants/instructions.md', encode(prompt)],
            ]),
        },
        JSON.stringify,
        JSON.parse
    );
    const built = builder.swap(builder.self, {
        instructions: 'variants/instructions.md',
    });
    expect(() => EvalLeakLint.checkPackage(built, [prompt])).toThrow(
        'setup/variants/instructions.md'
    );
});
