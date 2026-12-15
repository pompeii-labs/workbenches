import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliFixture } from '../../../src/evals/cli.fixture.js';

test('validate accepts spec 2 and refuses its invalid keys', async () => {
    const fixture = await CliFixture.create();
    const before = await fixture.run(['validate', fixture.packageDirectory]);
    expect(before.code).toBe(0);
    const directory = join(fixture.packageDirectory, 'evals');
    await rm(directory, { recursive: true });
    await mkdir(join(directory, 'cases/example'), { recursive: true });
    await writeFile(
        join(directory, 'eval.yml'),
        'spec: 2\nsetups:\n  next: {workbench: self}\n'
    );
    await writeFile(
        join(directory, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{run: bun test}]'
    );
    const valid = await fixture.run(['validate', fixture.packageDirectory]);
    expect(valid.code).toBe(0);
    expect(valid.stdout).toBe(before.stdout);
    await writeFile(join(directory, 'eval.yml'), 'spec: 2\nbasline: last');
    const invalid = await fixture.run(['validate', fixture.packageDirectory]);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain('EVAL_CONFIG_INVALID');
    expect(invalid.stderr).toContain(
        'evals/eval.yml: basline: unknown key; use baseline'
    );
});
