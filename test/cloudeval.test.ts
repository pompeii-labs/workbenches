import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EvalV2Archive } from '../src/evals/v2/archive.js';
import { RegistryCredentialFile } from '../src/registry/credentials.js';
import {
    attemptId,
    cloudResult,
    evalId,
    evaluation,
    failedLocalResult,
    failingCloudResult,
    listedAttempt,
    localResult,
    plan,
} from './cloudeval.fixture.js';
import { seedModelCatalogFixture } from './model-catalog-fixture.js';

let home: string;
let server: Bun.Server<undefined>;
let requests: { method: string; path: string; body: unknown }[];
let response: Record<string, unknown>;
let planned: Record<string, unknown>;
let reads: number;
let watching: boolean;
let lost: number;
let failStart: boolean;
let attempts: Record<string, unknown>[];
let download: string;
let brokenDownload: boolean;
let unchangedReads: number;
let readTimes: number[];
let apiError: boolean;
beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'workbench-cloudeval-'));
    await seedModelCatalogFixture(home);
    requests = [];
    response = evaluation();
    planned = plan();
    reads = 0;
    watching = false;
    lost = 0;
    failStart = false;
    brokenDownload = false;
    unchangedReads = 0;
    readTimes = [];
    apiError = false;
    download = '';
    attempts = [listedAttempt()];
    server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request) {
            const path = new URL(request.url).pathname;
            if (path === '/download')
                return brokenDownload
                    ? new Response(
                          new ReadableStream<Uint8Array>({
                              start(controller) {
                                  controller.enqueue(
                                      new TextEncoder().encode('partial archive')
                                  );
                                  setTimeout(
                                      () =>
                                          controller.error(
                                              new Error('Download interrupted')
                                          ),
                                      10
                                  );
                              },
                          })
                      )
                    : new Response(Bun.file(download));
            expect(request.headers.get('authorization')).toBe(
                'Bearer obvious-fake-cloud-key'
            );
            const body: unknown =
                request.method === 'POST' ? await request.json() : undefined;
            requests.push({ method: request.method, path, body });
            if (apiError)
                return Response.json(
                    { error: { code: 'refused', message: 'The eval cannot run.' } },
                    { status: 409 }
                );
            if (typeof body === 'object' && body && 'dry_run' in body && body.dry_run)
                return Response.json({ plan: planned });
            if (path.endsWith('/files/work'))
                return Response.json({
                    url: `${server.url}download?signature=must-not-print`,
                });
            if (path.endsWith('/attempts'))
                return Response.json({ attempts, next: null });
            if (path === '/v1/evals' && failStart) {
                failStart = false;
                return Response.json(
                    {
                        error: {
                            code: 'temporary',
                            message: 'Accepted, response lost.',
                        },
                    },
                    { status: 503 }
                );
            }
            if (path === '/v1/evals' && watching)
                return Response.json(evaluation('running'));
            if (request.method === 'GET') {
                reads++;
                readTimes.push(Date.now());
                if (lost-- > 0)
                    return Response.json(
                        {
                            error: {
                                code: 'temporary',
                                message: 'Connection unavailable.',
                            },
                        },
                        { status: 503 }
                    );
                if (unchangedReads-- > 0) return Response.json(evaluation('running'));
            }
            return Response.json(response);
        },
    });
    await new RegistryCredentialFile(home).write([
        {
            url: server.url.toString().replace(/\/$/, ''),
            defaultSlug: 'example',
            organizations: [
                {
                    organizationId: 'fake-org',
                    slug: 'example',
                    name: 'Example',
                    personal: false,
                    token: 'obvious-fake-cloud-key',
                    keyId: 'fake-key',
                    scopes: ['evals:read', 'evals:write'],
                    expiresAt: '2099-01-01T00:00:00Z',
                },
            ],
        },
    ]);
});
afterEach(async () => {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
});
function spawn(args: string[], preload?: string) {
    return Bun.spawn(
        [
            process.execPath,
            ...(preload ? ['--preload', preload] : []),
            resolve('src/cli.ts'),
            'eval',
            ...args,
            '--api-url',
            server.url.toString(),
        ],
        {
            env: {
                HOME: home,
                WORKBENCH_HOME: home,
                PATH: process.env.PATH ?? '',
                NO_COLOR: '1',
                FORCE_COLOR: '0',
            },
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
        }
    );
}
async function collect(child: ReturnType<typeof spawn>) {
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return { stdout, stderr, code };
}
async function cli(args: string[], preload?: string) {
    return collect(spawn(args, preload));
}
test('cloud plan, confirmation, start and report use the real command', async () => {
    const result = await cli(['example/expert@1.0.0', '--cloud', '--yes']);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Eval plan: 1 case, 1 setup, 1 attempt each');
    expect(result.stdout).toContain('No baseline, so no changed-check lists');
    expect(result.stdout).toContain(evalId);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toMatchObject({
        workbench: 'example/expert',
        version: '1.0.0',
        idempotency_key: expect.any(String),
    });
});
test('cloud and local show print the same report and cloud JSON is unchanged', async () => {
    const local = localResult();
    await mkdir(join(home, 'evals', local.id), { recursive: true });
    await writeFile(
        join(home, 'evals', local.id, 'result.json'),
        JSON.stringify(local)
    );
    const remote = await cli(['show', evalId]);
    expect(remote.code).toBe(0);
    expect(remote.stdout).toBe((await cli(['show', local.id])).stdout);
    expect(JSON.parse((await cli(['show', evalId, '--json'])).stdout)).toEqual(
        evaluation()
    );
    expect(cloudResult().spec).toBe(2);
});
test('noninteractive consent refuses before starting', async () => {
    expect((await cli(['example/expert', '--cloud'])).stderr).toContain(
        'requires --yes'
    );
    expect(
        requests.filter(
            (row) =>
                row.path === '/v1/evals' &&
                !(typeof row.body === 'object' && row.body && 'dry_run' in row.body)
        )
    ).toHaveLength(0);
});
test('declining the terminal plan starts nothing', async () => {
    const preload = join(home, 'decline.ts');
    await writeFile(
        preload,
        `import { mock } from 'bun:test';
import * as prompts from ${JSON.stringify(resolve('node_modules/@clack/prompts/dist/index.mjs'))};
Object.defineProperty(process.stdin, 'isTTY', { value: true });
Object.defineProperty(process.stderr, 'isTTY', { value: true });
mock.module(${JSON.stringify(resolve('node_modules/@clack/prompts/dist/index.mjs'))}, () => ({ ...prompts, confirm: async () => false }));`
    );
    const result = await cli(['example/expert', '--cloud'], preload);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Evaluation cancelled');
    expect(requests).toHaveLength(1);
    const json = await cli(['example/expert', '--cloud', '--json'], preload);
    expect(json.stderr).toContain('requires --yes');
    expect(requests).toHaveLength(2);
});
test('a missing status is a clear malformed response error', async () => {
    delete response.status;
    const result = await cli(['show', evalId]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('status');
});
test('request errors are printed unchanged without retrying a refusal', async () => {
    apiError = true;
    const result = await cli(['example/expert', '--cloud', '--yes']);
    expect(result.stderr).toBe('error: The eval cannot run.\n');
    expect(result.code).toBe(1);
    expect(requests).toHaveLength(1);
});
test('unchanged polls stay quiet and reads are at least three seconds apart', async () => {
    watching = true;
    unchangedReads = 1;
    const result = await cli(['example/expert', '--cloud', '--yes']);
    expect(result.code).toBe(0);
    expect(readTimes).toHaveLength(2);
    expect((readTimes[1] ?? 0) - (readTimes[0] ?? 0)).toBeGreaterThanOrEqual(3_000);
    expect(result.stderr.match(/attempts done/g)).toHaveLength(1);
}, 15_000);
test('an eval without a cap says so in its plan and starts', async () => {
    planned.max_cost_usd = null;
    const result = await cli(['example/expert', '--cloud', '--yes', '--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('no cost cap');
    expect(requests).toHaveLength(2);
});
test('dry run prints a plan, without requiring confirmation or starting', async () => {
    const result = await cli(['example/expert', '--cloud', '--dry-run', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(planned);
    expect(requests).toHaveLength(1);
});
test('all request overrides reach the service and JSON is one unchanged final eval', async () => {
    const result = await cli([
        'example/expert',
        '--cloud',
        '--yes',
        '--json',
        '--case',
        'one',
        '--case=two',
        '--setup',
        'next',
        '--trials',
        '2',
        '--parallel=3',
        '--max-cost',
        '20',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(response);
    expect(result.stderr).toContain('1 of 1 attempts done, $0.1000');
    expect(requests[1]?.body).toMatchObject({
        workbench: 'example/expert',
        cases: ['one', 'two'],
        setups: ['next'],
        trials: 2,
        parallel: 3,
        max_cost_usd: 20,
    });
});
test('a worker plan names the worker, has no sandbox hours and sends the slug', async () => {
    const { sandbox_hours: _, ...free } = plan();
    planned = { ...free, runtime: 'docker', worker: { id: 'w', slug: 'build-box' } };
    const result = await cli([
        'example/expert',
        '--cloud',
        '--yes',
        '--worker',
        'build-box',
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Worker build-box, docker, 1 at a time');
    expect(result.stderr).not.toContain('sandbox hours');
    expect(result.stderr).toContain('your own sign-in on build-box');
    expect(result.stderr.split('Setups')[1]).not.toContain('through');
    expect(requests[1]?.body).toMatchObject({ worker: 'build-box' });
});
test('accepted start retries with the same idempotency key', async () => {
    failStart = true;
    const result = await cli(['example/expert', '--cloud', '--yes']);
    expect(result.code).toBe(0);
    expect(requests[1]?.body).toEqual(requests[2]?.body);
}, 15_000);
test('watching recovers from a lost connection and emits only changed progress', async () => {
    watching = true;
    lost = 1;
    const result = await cli(['example/expert', '--cloud', '--yes']);
    expect(result.code).toBe(0);
    expect(reads).toBe(2);
    expect(result.stderr.match(/attempts done/g)).toHaveLength(1);
    expect(result.stderr).not.toContain('unavailable');
}, 20_000);
test('watching eventually gives up without cancelling, with a return command', async () => {
    watching = true;
    lost = 9;
    const result = await cli(['example/expert', '--cloud', '--yes']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Come back with wb eval show ${evalId}`);
    expect(result.stderr).toContain('Connection unavailable.');
    expect(requests.some((row) => row.path.endsWith('/cancel'))).toBeFalse();
}, 110_000);
test('Ctrl-C stops watching, leaves the eval running and exits 130', async () => {
    watching = true;
    response = evaluation('running');
    const child = spawn(['example/expert', '--cloud', '--yes']);
    const stdout = new Response(child.stdout).text();
    let stderr = '';
    for await (const bytes of child.stderr) {
        stderr += new TextDecoder().decode(bytes);
        if (stderr.includes('attempts done')) child.kill('SIGINT');
    }
    expect(await child.exited).toBe(130);
    expect(await stdout).toBe('');
    expect(stderr).toContain(
        `Stopped watching. Evaluation ${evalId} is still running.\nwb eval show ${evalId}\nwb eval cancel ${evalId}`
    );
    expect(requests.some((row) => row.path.endsWith('/cancel'))).toBeFalse();
});
for (const flags of [
    ['--runtime', 'docker'],
    ['--env', 'EXAMPLE=value'],
    ['--env-file', 'missing'],
    ['--calibrate'],
    ['--no-calibrate'],
    ['--split', 'all'],
    ['--vs', 'example/model'],
    ['--no-compare'],
    ['--compare'],
])
    test(`cloud refuses ${flags[0]} by name before HTTP`, async () => {
        const result = await cli(['example/expert', '--cloud', '--yes', ...flags]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(`${flags[0]} cannot be used with --cloud`);
        expect(requests).toHaveLength(0);
    });
for (const reference of [
    '.',
    './expert',
    'saved-expert',
    'https://github.com/example/expert',
    'example/expert#core',
])
    test(`cloud refuses unpublished ${reference} with the push command`, async () => {
        const result = await cli([reference, '--cloud', '--yes']);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(
            `push this version first: wb push ${JSON.stringify(reference)}`
        );
        expect(requests).toHaveLength(0);
    });
test('show on a running eval does not wait or copy history', async () => {
    response = evaluation('running');
    const result = await cli(['show', evalId]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('attempts done');
    expect(result.stdout).toContain('works: yes');
    expect(requests).toHaveLength(2);
    expect(await readdir(home)).not.toContain('evals');
});
test('cancel is service-only', async () => {
    response = evaluation('cancelled');
    expect((await cli(['cancel', evalId])).stdout).toContain('cancelled');
    expect(requests[0]?.path).toBe(`/v1/evals/${evalId}/cancel`);
    requests.length = 0;
    expect((await cli(['cancel', localResult().id])).stderr).toContain(
        'local evaluations run in the foreground'
    );
    expect(requests).toHaveLength(0);
});
test('rm deletes a cloud eval only once it is confirmed', async () => {
    const refused = await cli(['rm', evalId]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('requires --yes');
    expect(requests.some(({ method }) => method === 'DELETE')).toBeFalse();
    const result = await cli(['rm', evalId, '--yes']);
    expect(result.stdout).toContain(`Removed ${evalId}`);
    expect(requests.at(-1)).toMatchObject({
        method: 'DELETE',
        path: `/v1/evals/${evalId}`,
    });
});
test('show --cloud lists the newest evals with their Workbench', async () => {
    const { plan: _, result: __, ...row } = evaluation();
    response = { evals: [row, { ...row, version: null }], next: null };
    const line = `${evalId}  2026-12-01 00:00 UTC  completed  example/expert`;
    expect((await cli(['show', '--cloud'])).stdout).toBe(`${line}@1.0.0\n${line}\n`);
    expect(JSON.parse((await cli(['show', '--cloud', '--json'])).stdout)).toEqual(
        response.evals
    );
    response = { evals: [], next: null };
    expect((await cli(['show', '--cloud'])).stdout).toContain('No evaluations');
    expect((await cli(['rm', '--cloud', '--older-than', '1d'])).stderr).toContain(
        'takes a cloud eval ID'
    );
});
test('unknown extra fields at every result level work and JSON retains them', async () => {
    const document = cloudResult();
    response = {
        ...evaluation(),
        extra: true,
        result: {
            ...document,
            extra: true,
            summary: { ...document.summary, extra: true },
            attempts: document.attempts.map((row) => ({
                ...row,
                extra: true,
                steps: row.steps.map((step) => ({ ...step, extra: true })),
            })),
        },
    };
    expect((await cli(['show', evalId])).code).toBe(0);
    expect(JSON.parse((await cli(['show', evalId, '--json'])).stdout)).toEqual(
        response
    );
});
test('terminal reasons are stripped and incomplete results never look like a clean win', async () => {
    response = {
        ...evaluation(),
        stop_reason: 'cap_reached',
        error: '\u001b[31mcap\u0007 reached',
    };
    const result = await cli(['show', evalId]);
    expect(result.stdout).toContain(
        'Evaluation completed (incomplete): the cost cap was reached: '
    );
    expect(result.stdout).not.toContain('\u001b');
    expect(result.stdout).not.toContain('\u0007');
});
test('a hostile check reason cannot control terminal output', async () => {
    const document = cloudResult();
    response.result = {
        ...document,
        attempts: document.attempts.map((row) => ({
            ...row,
            steps: row.steps.map((step) => ({
                ...step,
                answers: step.answers.map((answer) => ({
                    ...answer,
                    pass: false,
                    reason: '\u001b[31mNo\u0007. Try again.',
                })),
            })),
        })),
    };
    const result = await cli(['show', evalId, '--failures']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Try again.');
    expect(result.stdout).not.toContain('\u001b');
    expect(result.stdout).not.toContain('\u0007');
});
test('an unsafe server case name cannot choose a restoration path', async () => {
    response.plan = { ...plan(), cases: [{ name: '../../outside' }] };
    const result = await cli(['open', evalId]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('malformed eval plan');
    expect(requests).toHaveLength(1);
});
test('a terminal eval with no result reports its failure', async () => {
    response = {
        ...evaluation('failed'),
        result: null,
        stop_reason: 'failed',
        error: 'Cannot run.',
    };
    const result = await cli(['example/expert', '--cloud', '--yes']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('failed (incomplete): Cannot run.');
});
test('open restores an archive written by the existing writer', async () => {
    const work = join(home, 'source');
    const output = join(home, 'output');
    await mkdir(work);
    await mkdir(output);
    await writeFile(join(work, 'answer.txt'), 'original bytes');
    await writeFile(join(output, 'artifact.txt'), 'artifact');
    download =
        (await new EvalV2Archive(join(home, 'archives')).write('good', work, output))
            .path ?? '';
    const target = join(home, 'restored');
    const result = await cli([
        'open',
        evalId,
        '--case',
        'example',
        '--setup',
        'next',
        '--trial',
        '1',
        '--to',
        target,
    ]);
    expect(result.code).toBe(0);
    const folders = await readdir(target);
    const restoredWork = folders.find((name) => name !== 'output') ?? '';
    expect(await readFile(join(target, restoredWork, 'answer.txt'), 'utf8')).toBe(
        'original bytes'
    );
    expect(await readFile(join(target, 'output', 'artifact.txt'), 'utf8')).toBe(
        'artifact'
    );
    expect(result.stdout).toBe(`${target}\nLeft out: work/outside\n`);
    expect(result.stderr).not.toContain('signature');
    expect(
        (await readdir(home)).some((name) => name.startsWith('.workbench-eval-'))
    ).toBeFalse();
    expect((await cli(['open', evalId, '--to', target])).stderr).toContain(
        'new or empty folder'
    );
});
test('a retry stands in for the attempt it replaces', async () => {
    brokenDownload = true;
    response = evaluation('running');
    const retry = '22222222-2222-4222-8222-222222222222';
    attempts = [
        { ...listedAttempt(), id: retry, retry_of: attemptId },
        {
            ...listedAttempt(),
            status: 'broken',
            reason: 'Could not start.',
            result: null,
            files: [],
        },
    ];
    const shown = await cli(['show', evalId]);
    expect(shown.stdout.match(/example \/ next #1/g)).toHaveLength(1);
    expect(shown.stdout).not.toContain('Could not start.');
    await cli(['open', evalId, '--to', join(home, 'restored')]);
    expect(requests.at(-1)?.path).toBe(
        `/v1/evals/${evalId}/attempts/${retry}/files/work`
    );
});
test('open refuses ambiguous attempts and invalid trials without downloading', async () => {
    attempts.push({ ...attempts[0], id: '22222222-2222-4222-8222-222222222222' });
    expect(
        (await cli(['open', evalId, '--to', join(home, 'restored')])).stderr
    ).toContain('More than one matching attempt');
    expect((await cli(['open', evalId, '--trial', '0'])).stderr).toContain(
        'positive integer'
    );
    expect(requests.some((row) => row.path.endsWith('/files/work'))).toBeFalse();
});
test('open removes every temporary file after a broken download', async () => {
    brokenDownload = true;
    const result = await cli(['open', evalId, '--to', join(home, 'restored')]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Could not download finished eval work');
    expect(result.stderr).not.toContain('signature');
    expect(await readdir(home)).not.toContain('restored');
    expect(
        (await readdir(home)).some((name) => name.startsWith('.workbench-eval-'))
    ).toBeFalse();
});
test('open cleans up when the shared reader refuses an escaping archive path', async () => {
    download = join(home, 'archive');
    await writeFile(download, 'reader test double');
    const preload = join(home, 'refuse.ts');
    await writeFile(
        preload,
        `import { EvalV2Archive } from ${JSON.stringify(resolve('src/evals/v2/archive.ts'))};
EvalV2Archive.prototype.unpack = async () => { throw new Error('Unsafe archive path: ../escaped'); };`
    );
    const target = join(home, 'restored');
    await mkdir(target);
    const result = await cli(['open', evalId, '--to', target], preload);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Unsafe archive path');
    expect(await readdir(target)).toEqual([]);
    expect(await readdir(home)).not.toContain('escaped');
    expect(
        (await readdir(home)).some((name) => name.startsWith('.workbench-eval-'))
    ).toBeFalse();
});
for (const status of ['ungraded', 'broken', 'not_run'] as const)
    test(`failures includes ${status} and its reason, for local and cloud results`, async () => {
        const document = localResult([
            {
                case: 'example',
                setup: 'next',
                number: 1,
                tries: 1,
                status,
                reason: 'Did not finish.',
                steps: [],
            },
        ]);
        await mkdir(join(home, 'evals', document.id), { recursive: true });
        await writeFile(
            join(home, 'evals', document.id, 'result.json'),
            JSON.stringify(document)
        );
        response.result = {
            ...document,
            id: evalId,
            cases: document.cases.map((entry) => ({ ...entry, steps: [{}] })),
        };
        for (const id of [document.id, evalId]) {
            const result = await cli(['show', id, '--failures']);
            expect(result.code).toBe(0);
            expect(result.stdout).toContain(`example / next #1: ${status}`);
            expect(result.stdout).toContain('Did not finish.');
            expect(result.stdout).not.toContain('wb eval open');
        }
    });
test('failures lists required no and unclear answers, never optional no or passed attempts', async () => {
    response.result = failingCloudResult();
    const result = await cli(['show', evalId, '--failures']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('no-check: no: No reason');
    expect(result.stdout).toContain('unclear-check: unclear: Unclear reason');
    expect(result.stdout).toContain(
        `  wb eval open ${evalId} --case example --setup next --trial 1`
    );
    expect(result.stdout).not.toContain('optional-check');
    expect(result.stdout).not.toContain('#2');
});
test('local failures includes required no and unclear answers with their reasons', async () => {
    const document = failedLocalResult();
    await mkdir(join(home, 'evals', document.id), { recursive: true });
    await writeFile(
        join(home, 'evals', document.id, 'result.json'),
        JSON.stringify(document)
    );
    const result = await cli(['show', document.id, '--failures']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('works: no: Required no.');
    expect(result.stdout).toContain('works: unclear: Required unclear.');
});
test('spec 1 failures stay readable without claiming to retain finished files', async () => {
    const id = localResult().id;
    await mkdir(join(home, 'evals', id), { recursive: true });
    await writeFile(
        join(home, 'evals', id, 'result.json'),
        JSON.stringify({
            id,
            pin: { spec: 1 },
            trials: [
                {
                    case: 'example',
                    arm: 'workbench',
                    trial: 1,
                    passed: false,
                    verdicts: [
                        {
                            id: 'works',
                            required: true,
                            score: 0,
                            note: 'Did not build.',
                        },
                    ],
                },
                {
                    case: 'example',
                    arm: 'plain',
                    trial: 2,
                    passed: true,
                    verdicts: [{ id: 'works', required: true, score: 1 }],
                },
            ],
        })
    );
    const result = await cli(['show', id, '--failures']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('works: 0: Did not build.');
    expect(result.stdout).toContain('Spec 1 did not keep finished-work archives.');
    expect(result.stdout).not.toContain('plain');
});
test('unknown spend is labelled in progress and the report keeps server counts', async () => {
    const document = cloudResult();
    response = {
        ...evaluation(),
        cost_unknown: true,
        result: {
            ...document,
            summary: {
                ...document.summary,
                setups: document.summary.setups.map((setup) => ({
                    ...setup,
                    passed: 0,
                    yes: 0,
                })),
            },
        },
    };
    const result = await cli(['example/expert', '--cloud', '--yes']);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('$0.1000 (cost incomplete)');
    expect(result.stdout).toContain('0 of 1');
});
test('a cancelled eval reports what its interrupted sessions spent', async () => {
    const document = cloudResult();
    const known = document.summary.cost.known;
    response = { ...evaluation('cancelled'), result: document, cost_usd: known };
    expect((await cli(['show', evalId])).stdout).not.toContain('Interrupted');
    for (const [cost_usd, cost_unknown, expected] of [
        [known + 0.25, false, 'Interrupted sessions spent $0.25 on top of that.'],
        [known + 0.25, true, '$0.25 or more on top'],
        [known, true, 'an unknown amount on top'],
    ] as const) {
        response = { ...response, cost_usd, cost_unknown };
        expect((await cli(['show', evalId])).stdout).toContain(expected);
    }
});
test('eval help explains the cloud and history interfaces without HTTP', async () => {
    const result = await cli(['--help']);
    expect(result.code).toBe(0);
    for (const text of [
        '--cloud',
        'workbenches.dev',
        '--failures',
        '--trial',
        '--to',
        'cancel',
    ])
        expect(result.stdout).toContain(text);
    expect(requests).toHaveLength(0);
});
