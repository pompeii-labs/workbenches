import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { RunnerRegistry } from '../runners/registry.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { Workbench } from '../workbench/workbench.js';
import { EvalPlainImage } from './core/plainimage.js';

test('plain defaults match each runner and strip runtime settings except requirements', async () => {
    const loaded = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        RunnerRegistry.standard()
    );
    for (const { name: runner } of RunnerRegistry.standard().list()) {
        const source = {
            ...loaded,
            manifest: {
                ...loaded.manifest,
                runner,
                requirements: { gpu: true, cpu: 8, memory_gb: 16, disk_gb: 32 },
                runtimes: {
                    docker: {
                        image: 'example.invalid/expert:1',
                        docker: { engine: { mode: 'host' as const } },
                    },
                },
            },
        };
        const images = new EvalPlainImage(source);
        expect(images.reference()).toBe(`images.workbenches.dev/base/${runner}:1.0.0`);
        const plain = images.apply(source);
        expect(selectedRuntime(plain)).toEqual({
            name: 'docker',
            image: `images.workbenches.dev/base/${runner}:1.0.0`,
        });
        expect(plain.manifest.requirements).toEqual(source.manifest.requirements);
        expect(plain.manifest.docker).toBeUndefined();
        const classified = {
            ...source,
            manifest: {
                ...source.manifest,
                runtimes: {
                    daytona: {
                        image: 'example.invalid/expert:1',
                        class: 'linux' as const,
                    },
                },
            },
        };
        expect(
            selectedRuntime(new EvalPlainImage(classified).apply(classified))
        ).toEqual({
            name: 'daytona',
            class: 'linux',
            image: `images.workbenches.dev/base/${runner}:1.0.0`,
        });
    }
});

test('only matching platform base image tags and digests are accepted', async () => {
    const {
        manifest: { runner },
    } = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        RunnerRegistry.standard()
    );
    for (const reference of [
        'other.invalid/pi:1.0.0',
        'images.workbenches.dev/base/opencode:1.0.0',
        'images.workbenches.dev/base/piano:1.0.0',
        'images.workbenches.dev/base/pi:latest',
        `images.workbenches.dev/base/${runner}`,
    ]) {
        expect(() => EvalPlainImage.validate(reference, runner)).toThrow(
            'EVAL_PLAIN_IMAGE_UNSUPPORTED'
        );
    }
    expect(
        EvalPlainImage.validate('images.workbenches.dev/base/pi-bun:1.2.3', runner)
    ).toBe('images.workbenches.dev/base/pi-bun:1.2.3');
    expect(
        EvalPlainImage.validate(
            `images.workbenches.dev/base/pi@sha256:${'a'.repeat(64)}`,
            runner
        )
    ).toContain('@sha256:');
});
