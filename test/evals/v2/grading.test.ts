import { expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { YAML } from 'bun';
import { CliFixture } from '../../../src/evals/cli.fixture.js';
import type { EvalV2Case, EvalV2Check } from '../../../src/evals/core/v2/contracts.js';
import { EvalV2Files } from '../../../src/evals/core/v2/files.js';
import { EvalV2Packages } from '../../../src/evals/core/v2/packages.js';
import { EvalV2Proof } from '../../../src/evals/core/v2/proof.js';
import type { EvalV2Tree } from '../../../src/evals/core/v2/starting.js';
import { EvalV2Grading } from '../../../src/evals/v2/grading.js';
import { EvalV2ProofFiles } from '../../../src/evals/v2/proof.js';
import { EvalV2Staging } from '../../../src/evals/v2/staging.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { DockerRuntimeProvider } from '../../../src/runtimes/docker/index.js';
import { LocalRuntimeProvider } from '../../../src/runtimes/local.js';
import { NodeHost } from '../../../src/workbench/host.js';
import { Workbench } from '../../../src/workbench/workbench.js';

async function fixture(checks: EvalV2Check[], docker = false, transport = false) {
    const cli = await CliFixture.create();
    if (docker)
        await cli.runtimes(
            '  docker:\n    image: images.workbenches.dev/base/pi:1.0.0'
        );
    const staging = new EvalV2Staging();
    const runners = RunnerRegistry.standard();
    const frozen = await staging.freeze(
        await Workbench.load(cli.packageDirectory, runners)
    );
    const files = new Map(frozen.files);
    const encode = (text: string) => new TextEncoder().encode(text);
    for (const [path, content] of [
        ['evals/cases/example/case.yml', 'hidden configuration'],
        ['evals/cases/example/solution.patch', 'hidden solution'],
        ['evals/cases/example/mistake.patch', 'hidden mistake'],
        ['evals/cases/example/check.txt', 'case support'],
        ['evals/cases/other/secret.txt', 'other case'],
        ['evals/shared/shared.txt', 'shared support'],
        ['evals/variants/secret.txt', 'variant'],
        ['evals/candidates/secret.txt', 'candidate'],
    ])
        if (path && content) files.set(path, encode(content));
    const source = { ...frozen, files };
    const self = await staging.materialize(
        new EvalV2Packages(source, YAML.stringify, YAML.parse).self
    );
    const work = await staging.directory();
    const output = await staging.directory();
    await writeFile(join(output, 'returned.txt'), 'returned');
    const provider = docker
        ? new DockerRuntimeProvider({ host: new NodeHost() })
        : new LocalRuntimeProvider({ host: new NodeHost() });
    const requests: string[] = [];
    const grading = new EvalV2Grading(self, new EvalV2Files(source), 'evals/shared', {
        home: cli.home,
        runners,
        environment: {},
        gradingEnvironment: {
            HOME: cli.root,
            PATH: `${resolve('test/fixtures/evals/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
        },
        runtimes: {
            resolve: () => ({
                name: provider.name,
                placement: transport ? 'container' : provider.placement,
                async prepare(request) {
                    requests.push(request.workspaceDirectory);
                    return provider.prepare(request);
                },
            }),
        },
    });
    const entry: EvalV2Case = {
        name: 'example',
        directory: 'evals/cases/example',
        timeoutMinutes: 1,
        prompt: 'Task',
        checks,
        solution: { patch: 'solution.patch' },
        mistake: { patch: 'mistake.patch' },
    };
    return {
        cli,
        staging,
        grading,
        entry,
        work,
        output,
        files,
        source,
        requests,
        async checkCleanup() {
            for (const path of requests)
                expect(await stat(path).catch(() => undefined)).toBeUndefined();
            await staging.cleanup();
        },
    };
}

test('checks see only their own hidden assets outside the workspace, and writes never reach finished files', async () => {
    const command = `
test "$(cat "$CASE/check.txt")" = "case support" &&
test "$(cat "$SHARED/shared.txt")" = "shared support" &&
test "$(cat "$REPLY")" = "final reply" &&
test "$(cat "$OUTPUT/returned.txt")" = returned &&
test -d "$HOME" && touch "$HOME/writable" &&
test -d "$TMPDIR" && touch "$TMPDIR/writable" &&
test ! -e "$CASE/case.yml" &&
test ! -e "$CASE/solution.patch" &&
test ! -e "$CASE/mistake.patch" &&
test -z "\${RESULT+x}" &&
test "$(ls -A | sort | tr '\\n' ' ')" = "CASE OUTPUT REPLY SHARED source.txt " &&
test "$(find "$CASE/.." -name secret.txt | wc -l | tr -d ' ')" = 0 &&
printf changed > source.txt`;
    const f = await fixture([{ id: 'isolated', run: command, optional: false }]);
    try {
        for (const name of ['CASE', 'SHARED', 'REPLY', 'OUTPUT'])
            await writeFile(join(f.work, name), 'planted');
        await writeFile(join(f.work, 'source.txt'), 'original');
        const grade = await f.grading.grade(
            f.entry,
            f.entry,
            f.work,
            'final reply',
            f.output
        );
        expect(grade).toMatchObject({ passed: true, problems: [] });
        expect(await readFile(join(f.work, 'source.txt'), 'utf8')).toBe('original');
    } finally {
        await f.checkCleanup();
    }
});

test('each command stops its background server before the next can bind the same port', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('test') });
    const port = server.port;
    server.stop(true);
    const start = `bun -e 'Bun.serve({port:${port}, fetch:()=>new Response("ok")}); console.log("ready")'`;
    const f = await fixture([
        {
            id: 'starts',
            run: `${start} > server.log 2>&1 &\nwhile ! grep -q ready server.log; do sleep 0.01; done`,
            optional: false,
        },
        {
            id: 'rebinds',
            run: `bun -e 'const s=Bun.serve({port:${port},fetch:()=>new Response("ok")}); s.stop(true)'`,
            optional: false,
        },
    ]);
    try {
        const grade = await f.grading.grade(f.entry, f.entry, f.work);
        expect(grade.problems).toEqual([]);
        expect(grade.answers.map((answer) => answer.pass)).toEqual([true, true]);
    } finally {
        await f.checkCleanup();
    }
});

for (const id of [undefined, 'correct']) {
    for (const command of ['exit 126', 'exit 127', 'kill -TERM $$', 'sleep 20']) {
        test(`actual ${id ?? 'reported'} command ${command} is a grading problem and continues`, async () => {
            const checks: EvalV2Check[] = [
                { run: command, optional: false, ...(id ? { id } : {}) },
                { run: 'echo next', id: 'next', optional: false },
            ];
            const f = await fixture(checks);
            try {
                const grade = await f.grading.grade(
                    f.entry,
                    { ...f.entry, timeoutMinutes: 0.002 },
                    f.work
                );
                expect(grade.passed).toBeNull();
                expect(grade.problems).toHaveLength(1);
                expect(grade.answers.at(-1)?.id).toBe('next');
            } finally {
                await f.checkCleanup();
            }
        });
    }
}

test('reporting scripts see RESULT and all paths even with an empty reply and output', async () => {
    const f = await fixture([
        {
            run: `test -d "$CASE" && test -d "$SHARED" && test -f "$REPLY" && test -d "$OUTPUT" && test ! -s "$REPLY" && printf '%s' '{"checks":[{"id":"correct","pass":false,"note":"wrong"}]}' > "$RESULT"`,
            optional: false,
        },
    ]);
    try {
        const grade = await f.grading.grade(f.entry, f.entry, f.work);
        expect(grade).toMatchObject({
            passed: false,
            problems: [],
            answers: [{ id: 'correct', pass: false, note: 'wrong' }],
        });
    } finally {
        await f.checkCleanup();
    }
});

for (const patch of [
    'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-wrong\n+correct\n',
    'diff --git a/../outside b/../outside\nnew file mode 100644\n--- /dev/null\n+++ b/../outside\n@@ -0,0 +1 @@\n+escape\n',
]) {
    test('invalid or escaping answer patch reports the file and Git cause', async () => {
        const f = await fixture([
            {
                run: 'test "$(cat source.txt)" = correct',
                id: 'correct',
                optional: false,
            },
        ]);
        try {
            f.files.set(
                'evals/cases/example/solution.patch',
                new TextEncoder().encode(patch)
            );
            const tree: EvalV2Tree = {
                directories: new Map(),
                files: new Map([
                    [
                        'source.txt',
                        { bytes: new TextEncoder().encode('starting\n'), mode: 0o644 },
                    ],
                ]),
            };
            const host = new EvalV2ProofFiles(
                new EvalV2Files(f.source),
                new Map([['example', { tree }]]),
                f.grading
            );
            await expect(host.grade(f.entry, 'solution')).rejects.toThrow(
                'evals/cases/example/solution.patch: error:'
            );
        } finally {
            await f.checkCleanup();
        }
    });
}

test('a patch solution is proven end to end, including empty reply and output', async () => {
    const f = await fixture([
        { run: 'test "$(cat source.txt)" = correct', id: 'correct', optional: false },
    ]);
    try {
        f.files.set(
            'evals/cases/example/solution.patch',
            new TextEncoder().encode(
                'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-starting\n+correct\n'
            )
        );
        const tree: EvalV2Tree = {
            directories: new Map(),
            files: new Map([
                [
                    'source.txt',
                    { bytes: new TextEncoder().encode('starting\n'), mode: 0o644 },
                ],
            ]),
        };
        const { mistake: _mistake, ...entry } = f.entry;
        const result = await new EvalV2Proof(
            new EvalV2ProofFiles(
                new EvalV2Files(f.source),
                new Map([['example', { tree }]]),
                f.grading
            )
        ).run([entry], 1);
        expect(result.passed).toBe(true);
        expect(result.calibration.map((row) => row.status)).toEqual([
            'proven',
            'proven',
        ]);
    } finally {
        await f.checkCleanup();
    }
});

const dockerTest = process.env.WORKBENCH_DOCKER_E2E === '1' ? test : test.skip;
dockerTest(
    'proves a patch solution from starting files in the real self Docker runtime',
    async () => {
        const f = await fixture(
            [
                {
                    id: 'correct',
                    run: 'test "$(cat source.txt)" = correct && test -f "$REPLY" && test -d "$OUTPUT" && touch "$HOME/writable" && touch "$TMPDIR/writable"',
                    optional: false,
                },
            ],
            true
        );
        try {
            f.files.set(
                'evals/cases/example/solution.patch',
                new TextEncoder().encode(
                    'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-starting\n+correct\n'
                )
            );
            const tree: EvalV2Tree = {
                directories: new Map(),
                files: new Map([
                    [
                        'source.txt',
                        { bytes: new TextEncoder().encode('starting\n'), mode: 0o644 },
                    ],
                ]),
            };
            const { mistake: _mistake, ...entry } = f.entry;
            const result = await new EvalV2Proof(
                new EvalV2ProofFiles(
                    new EvalV2Files(f.source),
                    new Map([['example', { tree }]]),
                    f.grading
                )
            ).run([entry], 1);
            expect(result.passed).toBe(true);
            expect(result.calibration.map((row) => row.status)).toEqual([
                'proven',
                'proven',
            ]);
        } finally {
            await f.checkCleanup();
        }
    },
    120000
);

test('grading cancellation releases its copy and cannot replace the cancellation cause', async () => {
    const f = await fixture([{ run: 'sleep 20', id: 'correct', optional: false }]);
    const controller = new AbortController();
    controller.abort(new Error('cancelled by caller'));
    try {
        const grade = await f.grading.grade(
            f.entry,
            f.entry,
            f.work,
            '',
            undefined,
            controller.signal
        );
        expect(grade.problems[0]?.message).toContain('cancelled by caller');
    } finally {
        await f.checkCleanup();
    }
});

test('command output is bounded valid text, including timeout problems and stderr', async () => {
    const f = await fixture([
        {
            id: 'bounded',
            run: `bun -e 'process.stdout.write("a".repeat(30000)); process.stderr.write("\\nlast line\\n")'; exit 1`,
            optional: false,
        },
        { id: 'timeout', run: 'echo before-timeout; sleep 20', optional: false },
    ]);
    try {
        const grade = await f.grading.grade(
            f.entry,
            { ...f.entry, timeoutMinutes: 0.003 },
            f.work
        );
        expect(grade.answers[0]?.output.length).toBe(16384);
        expect(grade.answers[0]?.note).toBe('last line');
        expect(grade.problems[0]?.output).toContain('before-timeout');
        expect(grade.problems[0]?.message).toContain('timed out after 180 ms');
    } finally {
        await f.checkCleanup();
    }
});

for (const transport of [false, true]) {
    test(`${transport ? 'runtime transport' : 'host'} distinguishes explicit signal-shaped exits from actual signals`, async () => {
        const f = await fixture(
            [
                { id: 'ordinary', run: 'exit 143', optional: false },
                { id: 'executes', run: 'exec sh -c "exit 143"', optional: false },
                { id: 'signal', run: 'kill -TERM $$', optional: false },
            ],
            false,
            transport
        );
        try {
            const grade = await f.grading.grade(f.entry, f.entry, f.work);
            expect(grade.answers.map((answer) => [answer.id, answer.pass])).toEqual([
                ['ordinary', false],
                ['executes', false],
            ]);
            expect(grade.problems).toHaveLength(1);
            expect(grade.problems[0]?.message).toContain('signal');
        } finally {
            await f.checkCleanup();
        }
    });
}

for (const kind of ['commit', 'patch'] as const) {
    test(`complete ${kind} solution and mistake trees are proven with the starting files`, async () => {
        const f = await fixture([
            {
                id: 'correct',
                run: 'test "$(cat source.txt)" = correct',
                optional: false,
            },
        ]);
        const tree = (text: string): EvalV2Tree => ({
            directories: new Map(),
            files: new Map([
                [
                    'source.txt',
                    { bytes: new TextEncoder().encode(`${text}\n`), mode: 0o644 },
                ],
            ]),
        });
        try {
            const entry: EvalV2Case = {
                ...f.entry,
                solution:
                    kind === 'commit'
                        ? { commit: 'abcdef0' }
                        : { patch: 'solution.patch' },
                mistake:
                    kind === 'commit'
                        ? { commit: 'abcdef1' }
                        : { patch: 'mistake.patch' },
            };
            for (const [name, text] of [
                ['solution', 'correct'],
                ['mistake', 'incorrect'],
            ])
                f.files.set(
                    `evals/cases/example/${name}.patch`,
                    new TextEncoder().encode(
                        `diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-starting\n+${text}\n`
                    )
                );
            const start = {
                tree: tree('starting'),
                solution: {
                    ...tree('correct'),
                    repository: 'example/app',
                    commit: 'a'.repeat(40),
                },
                mistake: {
                    ...tree('incorrect'),
                    repository: 'example/app',
                    commit: 'b'.repeat(40),
                },
            };
            const result = await new EvalV2Proof(
                new EvalV2ProofFiles(
                    new EvalV2Files(f.source),
                    new Map([['example', start]]),
                    f.grading
                )
            ).run([entry], 1);
            expect(result.passed).toBe(true);
            expect(result.calibration.map((row) => row.status)).toEqual([
                'proven',
                'proven',
                'proven',
            ]);
        } finally {
            await f.checkCleanup();
        }
    });
}
