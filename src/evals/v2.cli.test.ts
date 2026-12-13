import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { quote } from '../runtimes/staging/shell.js';
import { CliFixture } from './cli.fixture.js';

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

test('eval refuses spec 2 before starting any runner or recording results', async () => {
    const fixture = await CliFixture.create();
    const marker = await fixture.watchTrials();
    await writeFile(
        join(fixture.root, 'bin', fixture.runner),
        `#!/bin/sh\nprintf 'started\\n' >> ${quote(marker)}\nexit 1\n`,
        { mode: 0o700 }
    );
    const directory = join(fixture.packageDirectory, 'evals');
    await rm(directory, { recursive: true });
    await mkdir(join(directory, 'cases/example'), { recursive: true });
    await writeFile(join(directory, 'eval.yml'), 'spec: 2');
    await writeFile(
        join(directory, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{run: bun test}]'
    );
    const result = await fixture.run(['eval', 'example', '--yes']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('EVAL_VERSION_UNSUPPORTED');
    expect(result.stderr).toContain(
        'this engine can validate spec 2 evals but not run them yet'
    );
    const withoutConsent = await fixture.run(['eval', 'example']);
    expect(withoutConsent.stderr).toContain('EVAL_VERSION_UNSUPPORTED');
    expect(await readFile(marker, 'utf8').catch(() => '')).toBe('');
    expect(
        await stat(join(fixture.home, 'evals')).catch(() => undefined)
    ).toBeUndefined();
});

test('spec 1 keeps its non-interactive consent diagnostic even for invalid or absent evals', async () => {
    const fixture = await CliFixture.create();
    const path = join(fixture.packageDirectory, 'evals/eval.yml');
    await writeFile(path, 'spec: 1\nextra: true');
    expect((await fixture.run(['eval', 'example'])).stderr).toContain(
        'EVAL_CONFIRMATION_REQUIRED'
    );
    await rm(join(fixture.packageDirectory, 'evals'), { recursive: true });
    expect((await fixture.run(['eval', 'example'])).stderr).toContain(
        'EVAL_CONFIRMATION_REQUIRED'
    );
});
