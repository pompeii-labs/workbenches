import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { RunnerRegistry } from '../runners/registry.js';
import { Workbench } from '../workbench/workbench.js';
import { EvalPlainImage } from './core/plainimage.js';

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
