import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliFixture } from '../../../src/evals/cli.fixture.js';

test('validate accepts spec 2, refuses its invalid keys and leaves spec 1 unchanged', async () => {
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

test('eval dry-run plans spec 2 without starting model work or recording results', async () => {
    const fixture = await CliFixture.create();
    const marker = await fixture.watchTrials();
    const directory = join(fixture.packageDirectory, 'evals');
    await rm(directory, { recursive: true });
    await mkdir(join(directory, 'cases/example'), { recursive: true });
    await writeFile(join(directory, 'eval.yml'), 'spec: 2');
    await writeFile(
        join(directory, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{id: correct, run: "exit 1"}]'
    );
    const result = await fixture.run(['eval', 'example', '--dry-run']);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Eval plan:');
    expect(await readFile(marker, 'utf8').catch(() => '')).toBe('');
    expect(
        await stat(join(fixture.home, 'evals')).catch(() => undefined)
    ).toBeUndefined();
});
