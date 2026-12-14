import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliFixture } from '../../../src/evals/cli.fixture.js';

/** A Workbench with one judged case, and the file its fake runner notes each session in. */
async function judged() {
    const cli = await CliFixture.create();
    const evals = join(cli.packageDirectory, 'evals');
    await rm(evals, { recursive: true, force: true });
    const entry = join(evals, 'cases', 'example');
    await mkdir(entry, { recursive: true });
    await mkdir(join(evals, 'fixtures', 'seed'), { recursive: true });
    await writeFile(join(evals, 'fixtures', 'seed', 'greeting.txt'), 'starting\n');
    await writeFile(
        join(evals, 'eval.yml'),
        'spec: 2\nsetups:\n  next: { workbench: self }\njudge: { model: openai/gpt-5.6-terra }\n'
    );
    await writeFile(
        join(entry, 'case.yml'),
        'prompt: Make the greeting work.\nworkspace: { fixture: seed }\nsolution: { patch: solution.patch }\nmistake: { patch: mistake.patch }\nchecks:\n  - id: greeting\n    judge: The greeting works.\n'
    );
    for (const [name, content] of [
        ['solution', 'working'],
        ['mistake', 'broken'],
    ]) {
        await writeFile(
            join(entry, `${name}.patch`),
            `--- a/greeting.txt\n+++ b/greeting.txt\n@@ -1 +1 @@\n-starting\n+${content}\n`
        );
    }
    const bin = join(cli.root, 'bin');
    await mkdir(bin);
    const marker = join(cli.root, 'sessions.txt');
    await writeFile(
        join(bin, cli.runner),
        `#!/usr/bin/env bun
import { readFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('0.84.3'); process.exit(0); }
if (process.argv.includes('--list-models')) { console.log('provider model\\nopenai gpt-5.6-terra'); process.exit(0); }
if (!process.argv.includes('rpc')) process.exit(1);
const emit = value => console.log(JSON.stringify(value));
const input = createInterface({ input: process.stdin });
input.on('line', line => {
    const command = JSON.parse(line);
    emit({ id: command.id, type: 'response', command: command.type, success: true, ...(command.type === 'get_state' ? { data: { sessionId: 'fixture' } } : {}) });
    if (command.type !== 'prompt') return;
    appendFileSync(${JSON.stringify(marker)}, 'session\\n');
    const pass = readFileSync('greeting.txt', 'utf8').trim() === 'working';
    const text = JSON.stringify({ answers: [{ id: 'greeting', answer: pass ? 'yes' : 'no', reason: 'Opened the greeting.', evidence: ['Observed the greeting.'] }] });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 100, output: 20, totalTokens: 120, cost: { total: 0.01 } } } });
    emit({ type: 'turn_end', message: { stopReason: 'completed' } });
    emit({ type: 'agent_end', messages: [] });
    emit({ type: 'agent_settled', aborted: false });
});
input.on('close', () => process.exit(0));
`,
        { mode: 0o700 }
    );
    const sessions = async () =>
        (await readFile(marker, 'utf8')).trim().split('\n').length;
    return { cli, sessions };
}

test('the CLI calibrates finished examples', async () => {
    const { cli, sessions } = await judged();
    const result = await cli.run(['eval', 'example', '--calibrate', '--yes', '--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Calibration: 3 judge sessions');
    expect(result.stdout).not.toContain('needs the judge');
    expect(result.stdout).toContain('"passed":true');
    expect(result.stdout).toContain('"instructionsVersion":"1"');
    expect(await sessions()).toBe(3);
});

test('the CLI calibrates before it runs measurements', async () => {
    const { cli, sessions } = await judged();
    const normal = await cli.run(['eval', 'example', '--yes']);
    expect(normal.code).toBe(0);
    expect(normal.stdout).toContain('Score');
    expect(await sessions()).toBe(6);
});

test('the CLI honors the calibration cap', async () => {
    const { cli, sessions } = await judged();
    const capped = await cli.run([
        'eval',
        'example',
        '--calibrate',
        '--yes',
        '--json',
        '--max-cost',
        '0.01',
    ]);
    expect(capped.code).toBe(1);
    expect(capped.stdout).toContain('cost cap or unknown cost');
    expect(capped.stdout).toContain('"passed":false');
    expect(await sessions()).toBe(1);
});
