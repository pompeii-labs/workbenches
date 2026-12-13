import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from '../../../schemas/eval/v2/result.schema.json' with { type: 'json' };
import { SavedWorkbenchCatalog } from '../../../src/catalog/saved.js';
import { CliFixture } from '../../../src/evals/cli.fixture.js';
import { EvalV2Result } from '../../../src/evals/core/v2/result.js';
import { EvalV2History } from '../../../src/evals/v2/history.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { Workbench } from '../../../src/workbench/workbench.js';

async function fixture() {
    const f = await CliFixture.create();
    await writeFile(
        join(f.packageDirectory, 'evals/eval.yml'),
        'spec: 2\nsetups:\n  next: { workbench: self }\n  other: { workbench: self }\nbaseline: other\ntrials: 1\nparallel: 2\n'
    );
    await mkdir(join(f.packageDirectory, 'evals/cases/task'), { recursive: true });
    await writeFile(
        join(f.packageDirectory, 'evals/cases/task/case.yml'),
        `steps:
  - prompt: Create a greeting.
    checks: [{ id: greeting, run: "test -f greeting.txt" }]
  - prompt: Write summary.txt describing the work.
    checks: [{ id: summary, run: "test -f summary.txt && test -f greeting.txt" }]
`
    );
    // The spec 1 fixture directories are not part of this spec 2 package.
    for (const name of ['train', 'holdout', 'check-files'])
        await rm(join(f.packageDirectory, 'evals', name), {
            recursive: true,
            force: true,
        });
    return f;
}

test('full fake run with two setups and two steps writes a portable schema-valid result and opens it', async () => {
    const f = await fixture();
    const result = await f.run(['eval', 'example', '--yes', '--json']);
    expect(result.stderr).not.toContain('not run them yet');
    expect(result.code).toBe(0);
    const document = EvalV2Result.parse(result.stdout);
    const validate = new Ajv2020({ strict: true }).compile(schema);
    expect(validate(document), JSON.stringify(validate.errors)).toBe(true);
    expect(document.status).toBe('completed');
    expect(document.attempts).toHaveLength(2);
    expect(
        document.attempts.every(
            (row) => row.status === 'graded' && row.steps.length === 2
        )
    ).toBe(true);
    expect(document.summary.setups.every((row) => row.passed === 1)).toBe(true);
    for (const forbidden of [
        f.home,
        f.root,
        'fixture-placeholder-not-a-key',
        '/tmp/workbench',
    ])
        expect(result.stdout).not.toContain(forbidden);
    const history = new EvalV2History(f.home);
    const open = await history.open(document.id, {
        case: 'task',
        setup: 'next',
        to: join(f.root, 'opened'),
    });
    expect(await readFile(join(open.path, 'workspace/summary.txt'), 'utf8')).toContain(
        'Small changes'
    );
    expect(await readFile(join(open.path, 'workspace/greeting.txt'), 'utf8')).toBe(
        'Hello\n'
    );
    expect(
        (await f.run(['eval', 'show', document.id, '--case', 'task'])).stdout
    ).toContain('summary: yes');
    expect((await f.run(['eval', 'show', '--json'])).stdout).toBe(result.stdout);
    const full = await f.run([
        'eval',
        'open',
        document.id,
        '--case',
        'task',
        '--setup',
        'next',
        '--to',
        open.path,
    ]);
    expect(full.code).toBe(1);
    expect(full.stderr).toContain('target');
    const work = document.attempts[0]?.steps.at(-1)?.work;
    if (!work) throw new Error('Missing archive');
    await rm(join(f.home, 'evals', document.id, work.key));
    await expect(
        history.open(document.id, {
            case: 'task',
            setup: 'next',
            to: join(f.root, 'missing'),
        })
    ).rejects.toThrow('archive is missing');
    const removed = await f.run(['eval', 'rm', document.id, '--yes']);
    expect(removed.code).toBe(0);
    expect(await history.list()).toEqual([]);
    expect((await f.run(['eval', 'show', document.id])).code).toBe(1);
});

test('judge sees cumulative starting diff, prior prompts, author reply and output, and finishes past the cap', async () => {
    const f = await fixture();
    const config = join(f.packageDirectory, 'evals/eval.yml');
    await writeFile(
        config,
        `${await readFile(config, 'utf8')}\njudge: {model: openai/gpt-5.6-terra}\n`
    );
    await writeFile(
        join(f.packageDirectory, 'evals/cases/task/case.yml'),
        `steps:
  - prompt: Create a greeting.
    checks:
      - { id: greeting, run: "test -f greeting.txt" }
      - { id: observed, judge: The greeting works. }
  - prompt: Write summary.txt describing the work.
    checks:
      - { id: summary, run: "test -f summary.txt" }
      - { id: observed, judge: The summary works. }
`
    );
    const bin = join(f.root, 'bin');
    await mkdir(bin);
    const counter = join(f.root, 'judges');
    let native = await readFile(resolve('test/fixtures/evals/bin/pi'), 'utf8');
    native = native.replace(
        "const judging = typeof command.message === 'string' && command.message.startsWith('Grade the supplied material');",
        "const judging = command.message.includes('Job material follows.');"
    );
    native = native.replace(
        "writeFileSync('greeting.txt', 'Hello\\n');",
        "writeFileSync('greeting.txt', 'Hello\\n'); writeFileSync(require('node:path').join(process.env.WORKBENCH_OUTPUT_DIR, 'author.txt'), 'handed over');"
    );
    native = native.replace(
        'const text = judging ?',
        `let judgeText = '';
    if (judging) {
        const fs = require('node:fs');
        const diff = require('node:child_process').execFileSync('git', ['diff', '--name-only'], {encoding:'utf8'});
        const summary = fs.existsSync('summary.txt');
        if (!diff.includes('greeting.txt') || (summary && !diff.includes('summary.txt'))) throw new Error('Wrong judge baseline');
        if (summary && !command.message.includes('Create a greeting.')) throw new Error('Missing earlier prompt');
        if (!fs.readFileSync(process.env.REPLY, 'utf8').includes('Created the greeting.')) throw new Error('Missing author reply');
        if (fs.readFileSync(require('node:path').join(process.env.OUTPUT, 'author.txt'), 'utf8') !== 'handed over') throw new Error('Missing author output');
        const n = Number(fs.existsSync(${JSON.stringify(counter)}) ? fs.readFileSync(${JSON.stringify(counter)}, 'utf8') : 0) + 1;
        fs.writeFileSync(${JSON.stringify(counter)}, String(n));
        judgeText = n === 1 ? '{}' : JSON.stringify({ answers: [{id:'observed', answer:'yes', reason:'Observed it.', evidence:['Used the finished work.']}] });
    }
    const text = judging ?`
    );
    native = native.replace(
        "JSON.stringify({ verdicts: [{ id: 'clarity', score: 0.9, reason: 'Clear explanation' }] })",
        'judgeText'
    );
    await writeFile(join(bin, f.runner), native, { mode: 0o700 });
    const result = await f.run([
        'eval',
        'example',
        '--yes',
        '--json',
        '--parallel',
        '1',
        '--max-cost',
        '0.03',
    ]);
    expect(result.code).toBe(0);
    const document = EvalV2Result.parse(result.stdout);
    expect(document.attempts.map((row) => row.status)).toEqual(['graded', 'not_run']);
    expect(document.attempts[0]?.steps[0]?.judge_records).toHaveLength(2);
    expect(document.attempts[0]?.steps[1]?.judge_records).toHaveLength(1);
    expect(document.summary.cost.total).toBeCloseTo(0.05);
    expect(document.setups[0]?.runner_version).toBe('0.84.3');
    expect(await readFile(counter, 'utf8')).toBe('3');
});

test('unresolved judge checks remain ungraded after two fresh sessions, never failed', async () => {
    const f = await fixture();
    const config = join(f.packageDirectory, 'evals/eval.yml');
    await writeFile(
        config,
        `${await readFile(config, 'utf8')}\njudge: {model: openai/gpt-5.6-terra}\n`
    );
    await writeFile(
        join(f.packageDirectory, 'evals/cases/task/case.yml'),
        'prompt: Work\nchecks: [{id: works, judge: Works}]\n'
    );
    const result = await f.run(['eval', 'example', '--yes', '--json']);
    expect(result.code).toBe(0);
    const document = EvalV2Result.parse(result.stdout);
    expect(
        document.attempts.every(
            (row) =>
                row.status === 'ungraded' && row.reason?.includes('No valid answer')
        )
    ).toBe(true);
    expect(
        document.summary.setups.every((row) => row.graded === 0 && row.passed === 0)
    ).toBe(true);
    expect(document.attempts[0]?.steps[0]?.answers[0]?.pass).toBeNull();
    expect(document.attempts[0]?.steps[0]?.judge_records).toHaveLength(2);
});

test('spec 1 history preserves reports and explains work it did not retain', async () => {
    const f = await CliFixture.create();
    const result = await f.run([
        'eval',
        'example',
        '--yes',
        '--json',
        '--no-compare',
        '--trials',
        '1',
    ]);
    expect(result.code).toBe(0);
    const document = JSON.parse(result.stdout);
    const shown = await f.run(['eval', 'show', document.id]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain('Spec 1 did not keep finished-work archives');
    expect((await f.run(['eval', 'open', document.id])).stderr).toContain(
        'EVAL_WORK_UNAVAILABLE'
    );
    expect((await f.run(['eval', 'rm', document.id])).stderr).toContain(
        'requires --yes'
    );
    expect((await f.run(['eval', 'rm', document.id, '--yes'])).code).toBe(0);
});

test('empty restore targets are accepted, unknown ids fail, and age removal lists bytes before consent', async () => {
    const f = await fixture();
    const result = await f.run(['eval', 'example', '--yes', '--json']);
    const document = EvalV2Result.parse(result.stdout);
    const target = join(f.root, 'empty');
    await mkdir(target);
    const opened = await f.run([
        'eval',
        'open',
        document.id,
        '--case',
        'task',
        '--setup',
        'next',
        '--to',
        target,
    ]);
    expect(opened.code).toBe(0);
    expect(opened.stdout).toContain(target);
    const missing = await f.run(['eval', 'show', `eval_${crypto.randomUUID()}`]);
    expect(missing.stderr).toContain('EVAL_NOT_FOUND');
    const calibration = `eval_${crypto.randomUUID()}`;
    await mkdir(join(f.home, 'evals', calibration, 'archives'), { recursive: true });
    expect((await f.run(['eval', 'show'])).stdout).toContain('Score');
    expect((await f.run(['eval', 'show', calibration])).stderr).toContain(
        'no saved result'
    );
    expect((await f.run(['eval', 'rm', calibration, '--yes'])).code).toBe(0);
    expect((await f.run(['eval', 'rm', calibration, '--yes'])).stderr).toContain(
        'EVAL_NOT_FOUND'
    );
    const old = new Date(Date.now() - 40 * 86400000);
    await utimes(join(f.home, 'evals', document.id, 'result.json'), old, old);
    const refused = await f.run(['eval', 'rm', '--older-than', '30d']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('bytes');
    expect(refused.stderr).toContain('requires --yes');
    const removed = await f.run(['eval', 'rm', '--older-than', '30d', '--yes']);
    expect(removed.code).toBe(0);
    expect(await new EvalV2History(f.home).list()).toEqual([]);
});

test('public answers redact host paths and declared environment values without changing verdicts', async () => {
    const f = await fixture();
    const manifest = join(f.packageDirectory, 'workbench.yml');
    await writeFile(
        manifest,
        `${await readFile(manifest, 'utf8')}\nenv:\n  EXAMPLE_SETTING: {required: true}\n`
    );
    await writeFile(
        join(f.packageDirectory, 'evals/cases/task/case.yml'),
        `prompt: Work\nchecks: [{id: diagnostic, run: ${JSON.stringify(`echo '${f.root} opaque-fixture-binding'; exit 1`)}}]\n`
    );
    const result = await f.run([
        'eval',
        'example',
        '--yes',
        '--json',
        '--env',
        'EXAMPLE_SETTING=opaque-fixture-binding',
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(f.root);
    expect(result.stdout).not.toContain('opaque-fixture-binding');
    const document = EvalV2Result.parse(result.stdout);
    expect(document.attempts[0]?.steps[0]?.answers[0]?.pass).toBe(false);
    expect(document.attempts[0]?.steps[0]?.answers[0]?.evidence[0]).toContain(
        '[redacted]'
    );
});

test('dry-run needs no consent, proves nothing and saves no sessions or results', async () => {
    const f = await fixture();
    await writeFile(
        join(f.packageDirectory, 'evals/cases/task/case.yml'),
        'prompt: Work\nchecks: [{ id: refuses, run: "exit 0" }]\n'
    );
    const marker = await f.watchTrials();
    const result = await f.run(['eval', 'example', '--dry-run', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).spec).toBe(2);
    expect(await readFile(marker).catch(() => undefined)).toBeUndefined();
    expect(await readdir(join(f.home, 'evals')).catch(() => [])).toEqual([]);
});

test('saved aliases named show, open and rm remain runnable', async () => {
    const f = await fixture();
    const workbench = await Workbench.load(
        f.packageDirectory,
        RunnerRegistry.standard()
    );
    for (const alias of ['show', 'open', 'rm']) {
        await new SavedWorkbenchCatalog(f.home).addLocal({ alias, workbench });
        const result = await f.run(['eval', alias, '--dry-run', '--json']);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout).spec).toBe(2);
    }
});

test('Ctrl+C during an agent keeps a readable cancelled result and removes all runtime folders', async () => {
    const f = await fixture();
    const temporary = join(f.root, 'temporary');
    const bin = join(f.root, 'bin');
    await mkdir(temporary);
    await mkdir(bin);
    const marker = join(f.root, 'started');
    const native = await readFile(resolve('test/fixtures/evals/bin/pi'), 'utf8');
    await writeFile(
        join(bin, f.runner),
        native.replace(
            "if (command.type !== 'prompt') return;",
            `if (command.type !== 'prompt') return;
    const count = Number(require('node:fs').existsSync(${JSON.stringify(marker)}) ? require('node:fs').readFileSync(${JSON.stringify(marker)}, 'utf8') : '0') + 1;
    writeFileSync(${JSON.stringify(marker)}, String(count));
    if (count === 3) { process.kill(process.ppid, 'SIGINT'); return; }`
        ),
        { mode: 0o700 }
    );
    const result = await f.run(
        ['eval', 'example', '--yes', '--json', '--parallel', '1', '--trials', '2'],
        'src/cli.ts',
        true,
        resolve('.'),
        { TMPDIR: temporary }
    );
    expect(result.code).toBe(130);
    const document = EvalV2Result.parse(result.stdout);
    expect(document.status).toBe('cancelled');
    expect(document.attempts.filter((row) => row.status === 'graded')).toHaveLength(1);
    expect(result.stderr).toContain(document.id);
    expect(await readdir(temporary)).toEqual([]);
    const history = new EvalV2History(f.home);
    expect(await history.read(document.id)).toEqual(document);
});

test('a process crash after two of four attempts leaves two complete attempts on disk', async () => {
    const f = await fixture();
    const id = `eval_${crypto.randomUUID()}`;
    const script = `
        import { EvalV2Suite } from ${JSON.stringify(resolve('src/evals/core/v2/suite.ts'))};
        import { EvalV2Order } from ${JSON.stringify(resolve('src/evals/core/v2/order.ts'))};
        import { EvalV2Result } from ${JSON.stringify(resolve('src/evals/core/v2/result.ts'))};
        import { EvalStore } from ${JSON.stringify(resolve('src/evals/store.ts'))};
        import { data, attempt } from ${JSON.stringify(resolve('test/evals/v2/resultfixture.ts'))};
        const source = { ...data(1), id: ${JSON.stringify(id)} };
        let count = 0;
        await new EvalV2Suite(new EvalV2Order([{ name: 'case0', directory: '', prompt: 'Build', checks: [], timeoutMinutes: 1 }], ['next'], 4), 1, {
            async run(slot) { if (++count === 3) process.exit(89); return { beforeWork: false, attempt: attempt('case0', 'next', true, slot.trial) }; }
        }, { async save(attempts, status, ended_at) { await new EvalStore(${JSON.stringify(f.home)}).write(source.id, EvalV2Result.build({ ...source, attempts, status, ended_at })); } }, () => '2026-01-01T00:00:00Z').run();
    `;
    const child = Bun.spawn([process.execPath, '-e', script], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: f.root },
    });
    expect(await child.exited).toBe(89);
    const document = await new EvalV2History(f.home).read(id);
    expect(
        'attempts' in document &&
            document.attempts.filter((row) => row.status === 'graded')
    ).toHaveLength(2);
});
