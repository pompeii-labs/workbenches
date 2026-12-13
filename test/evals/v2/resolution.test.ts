import { expect, test } from 'bun:test';
import { EvalV2Resolution } from '../../../src/evals/core/v2/resolution.js';
import {
    definition,
    digest,
    encode,
    FakeRegistry,
    packageSource,
    packages,
} from './fixture.js';

for (const reference of [
    'self',
    'self@1.0.0',
    'example/app',
    'example/app@1.0.0',
    './candidates/other',
]) {
    test(`resolves ${reference} with exact provenance and no eval content`, async () => {
        const registry = new FakeRegistry();
        registry.add();
        const result = await new EvalV2Resolution(
            packages(),
            registry,
            digest,
            'example/app'
        ).workbench('next', { workbench: reference });
        expect(result.name).toBe('next');
        expect(result.source.version).toBe(
            reference.includes('@') || reference === 'example/app' ? '1.0.0' : undefined
        );
        expect(
            [...result.package.files.keys()].some((path) => path.includes('evals/'))
        ).toBe(false);
        const instructions = new TextDecoder().decode(
            result.package.files.get('instructions.md')
        );
        expect(instructions).toBe(
            reference.startsWith('./')
                ? 'Candidate instructions'
                : 'Expert instructions'
        );
        expect(result.package.files.has('evals/variants/instructions.md')).toBe(false);
        expect(registry.requests.length).toBe(
            reference === 'self' || reference.startsWith('./') ? 0 : 1
        );
    });
}

for (const reference of ['self@9.0.0', 'example/app@9.0.0', 'example/private@1.0.0']) {
    test(`refuses missing or inaccessible release ${reference} without disclosing visibility`, async () => {
        const resolution = new EvalV2Resolution(
            packages(),
            new FakeRegistry(),
            digest,
            'example/app'
        );
        const target = reference.replace('self', 'example/app');
        await expect(
            resolution.workbench('last', { workbench: reference })
        ).rejects.toThrow(`Release ${target} does not exist or is not accessible`);
    });
}

test('self version without registry identity suggests an explicit reference', async () => {
    await expect(
        new EvalV2Resolution(packages(), new FakeRegistry(), digest).workbench('last', {
            workbench: 'self@1.0.0',
        })
    ).rejects.toThrow('org/name@<version>');
});

test('released skill names are checked after fetching', async () => {
    const registry = new FakeRegistry();
    registry.add();
    await expect(
        new EvalV2Resolution(packages(), registry, digest).workbench('last', {
            workbench: 'example/app',
            skills: ['missing'],
        })
    ).rejects.toThrow('Skill missing is not declared');
});

test('declared setups have a baseline only when the author names one', async () => {
    const resolution = new EvalV2Resolution(packages(), new FakeRegistry(), digest);
    const setups = { next: { workbench: 'self' }, other: { workbench: 'self' } };
    expect(
        (await resolution.defaults({ ...definition(), setups })).baseline
    ).toBeUndefined();
    expect(
        (await resolution.defaults({ ...definition(), setups, baseline: 'other' }))
            .baseline
    ).toBe('other');
});

test('implicit setups compare an older release, skipping an identical latest release', async () => {
    const registry = new FakeRegistry();
    const older = packageSource();
    older.files = new Map([
        ...older.files,
        ['instructions.md', encode('Older instructions')],
    ]);
    registry.older = registry.add('0.9.0', older);
    registry.add('1.0.0');
    const result = await new EvalV2Resolution(
        packages(),
        registry,
        digest,
        'example/app'
    ).defaults(definition());
    expect(result.baseline).toBe('last');
    expect(result.setups.last).toEqual({ workbench: 'example/app@0.9.0' });
    expect(result.reason).toContain('identical');
});

test('implicit setups use the latest release when its content differs', async () => {
    const registry = new FakeRegistry();
    const older = packageSource();
    older.files = new Map([
        ...older.files,
        ['instructions.md', encode('Older instructions')],
    ]);
    registry.add('0.9.0', older);
    const result = await new EvalV2Resolution(
        packages(),
        registry,
        digest,
        'example/app'
    ).defaults(definition());
    expect(result.baseline).toBe('last');
    expect(result.setups.last).toEqual({ workbench: 'example/app@0.9.0' });
    expect(result.reason).toBe('Using the latest release');
});

for (const scenario of [
    'no release',
    'unknown registry',
    'identical with no previous',
]) {
    test(`implicit setups fall back to plain: ${scenario}`, async () => {
        const registry = new FakeRegistry();
        if (scenario === 'identical with no previous') registry.add();
        const result = await new EvalV2Resolution(
            packages(),
            registry,
            digest,
            scenario === 'unknown registry' ? undefined : 'example/app'
        ).defaults(definition());
        expect(result.baseline).toBe('plain');
        expect(result.setups.plain).toEqual({
            runner: 'pi',
            model: 'openai/gpt-5.6-terra',
        });
        expect(result.reason).toContain('comparing with plain');
    });
}
