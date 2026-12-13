import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
    activateModelCatalogFixture,
    seedModelCatalogFixture,
} from '../../test/model-catalog-fixture.js';
import { RunnerRegistry } from '../runners/registry.js';
import type {
    PreparedRuntime,
    RuntimePrepareRequest,
    RuntimeProvider,
} from '../runtimes/contracts.js';
import { LocalRuntimeProvider } from '../runtimes/local.js';
import { quote } from '../runtimes/staging/shell.js';
import { NodeHost } from '../workbench/host.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { Workbench } from '../workbench/workbench.js';
import type { EvalCase } from './core/contracts.js';
import type { JudgeInput } from './core/judge.js';
import { EvalReport } from './core/report.js';
import { EvalExecution } from './execution.js';
import { EvalHost } from './host.js';
import { EvalPackage } from './package.js';
import { EvalRender } from './render.js';

activateModelCatalogFixture();

test('an eval execution keeps tool records only beside its portable transcript in memory', async () => {
    const value = await fixture();
    const runners = RunnerRegistry.standard();
    const workbench = value.packages.arm('workbench');
    const runner = runners.resolve(workbench.manifest.runner);
    const prepare = runner.prepare.bind(runner);
    const record = {
        id: 'eval-tool',
        name: 'read',
        input: '{"path":"example.txt"}',
        output: 'diagnostic file contents',
        failed: false,
    };
    runner.prepare = async (...args) => {
        const prepared = await prepare(...args);
        prepared.startSession = async (_runtime, options) => ({
            id: 'eval-native',
            prompt: async () => {
                await options.host.emit({
                    type: 'tool.started',
                    data: { id: record.id, name: record.name },
                });
                await options.host.recordTool?.(record);
                await options.host.emit({
                    type: 'tool.completed',
                    data: { id: record.id, name: record.name, status: 'completed' },
                });
                return { reason: 'completed' };
            },
            cancelTurn: async () => {},
            close: async () => {},
        });
        return prepared;
    };
    const workspace = join(value.root, 'record-workspace');
    const baseline = join(value.root, 'record-baseline');
    await mkdir(join(workspace, '.git'), { recursive: true });
    await mkdir(baseline);
    const execution = new EvalExecution(
        workbench,
        workspace,
        {
            home: value.root,
            environment: {},
            runners,
            runtimes: { resolve: () => value.provider },
        },
        baseline
    );
    try {
        await execution.prepare();
        const result = await execution.run('read example.txt', 1);
        expect(result.complete).toBe(true);
        expect(execution.toolRecords).toEqual([record]);
        expect(
            execution.transcriptEvents.some((event) => event.type === 'tool.completed')
        ).toBe(true);
        expect(JSON.stringify(execution.transcriptEvents)).not.toContain(record.output);
        expect(JSON.stringify(result)).not.toContain(record.output);
    } finally {
        await execution.cleanup();
        await value.cleanup();
    }
});

const digest = `sha256:${'a'.repeat(64)}`;

/** An image runtime double with private tool directories and real workspace file operations. */
class ImageRuntimeFixture implements RuntimeProvider {
    readonly name = 'docker';
    readonly placement = 'container';
    readonly requests: RuntimePrepareRequest[] = [];
    readonly directories: string[] = [];
    changed = false;
    unsafe = false;
    templateIdentity = false;
    failure: string | undefined;
    runnerFailure: string | undefined;

    async prepare(request: RuntimePrepareRequest): Promise<PreparedRuntime> {
        if (this.failure) throw new Error(this.failure);
        this.requests.push(request);
        const root = await mkdtemp(join(tmpdir(), 'workbench-eval-image-fixture-'));
        this.directories.push(root);
        const bin = join(root, 'bin');
        await mkdir(bin);
        await writeFile(
            join(bin, request.workbench.manifest.runner),
            `#!/bin/sh\ncase " $* " in *" rpc "*) cp /usr/bin/true ${quote(join(bin, 'agent-only-tool'))}; mkdir -p node_modules/.bin node_modules/tool; printf 'installed tool' > node_modules/tool/bin.js; ln -s ../tool/bin.js node_modules/.bin/tool ;; esac\nexec ${quote(resolve('test/fixtures/evals/bin/pi'))} "$@"\n`,
            { mode: 0o755 }
        );
        const image = selectedRuntime(request.workbench).image;
        if (typeof image !== 'string') throw new Error('Expected fixture image');
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
        }).prepare({
            ...request,
            workbench: {
                ...request.workbench,
                manifest: { ...request.workbench.manifest, runtimes: { local: {} } },
            },
            environment: {
                HOME: root,
                WORKBENCH_HOME: root,
                PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
                OPENAI_API_KEY: 'fixture-placeholder-not-a-key',
            },
        });
        const cleanup = runtime.cleanup.bind(runtime);
        const launchSession = runtime.launchSession.bind(runtime);
        const capture = runtime.captureWorkspace?.bind(runtime);
        const immutable = this.templateIdentity
            ? image.includes('/base/')
                ? 'template-plain'
                : 'template-expert'
            : image.includes('@')
              ? image
              : `${image.split(':')[0]}@${digest}`;
        return Object.assign(runtime, {
            launchSession: (...args: Parameters<PreparedRuntime['launchSession']>) => {
                if (this.runnerFailure) throw new Error(this.runnerFailure);
                return launchSession(...args);
            },
            preparation: {
                kind: 'image' as const,
                immutableReference: this.changed
                    ? immutable.replace(digest, `sha256:${'b'.repeat(64)}`)
                    : immutable,
            },
            captureWorkspace: async (directory: string) => {
                if (this.unsafe) throw new Error('Nonportable entry');
                expect(await stat(join(bin, 'agent-only-tool'))).toBeDefined();
                await rm(join(request.workspaceDirectory, '.git'), {
                    recursive: true,
                    force: true,
                });
                if (!capture) throw new Error('Missing fixture capture');
                return capture(directory);
            },
            cleanup: async () => {
                try {
                    await cleanup();
                } finally {
                    await rm(root, { recursive: true, force: true });
                }
            },
        });
    }
}

async function fixture(requests?: 'permission' | 'question') {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-host-fixture-'));
    const runners = RunnerRegistry.standard();
    const loaded = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        runners
    );
    if (requests) {
        const runner = runners.resolve(loaded.manifest.runner);
        const prepare = runner.prepare.bind(runner);
        runner.prepare = async (...args) => {
            const ready = await prepare(...args);
            const start = ready.startSession.bind(ready);
            ready.startSession = async (runtime, options) => {
                if (requests === 'permission') {
                    for (const action of ['Write', 'external_directory', 'Write'])
                        expect(
                            await options.host?.requestPermission({
                                id: 'permission',
                                action,
                                resources: ['/private/permission-resource'],
                                message: 'Do not record permission arguments',
                                allowAlways: false,
                            })
                        ).toBe('reject');
                }
                expect(
                    await options.host?.requestQuestion({
                        id: 'question',
                        questions: [],
                    })
                ).toEqual({ outcome: 'rejected' });
                return start(runtime, options);
            };
            return ready;
        };
    }
    const workbench = {
        ...loaded,
        manifest: {
            ...loaded.manifest,
            runtimes: { docker: { image: 'example.invalid/expert:1.0.0' } },
        },
    };
    const packages = new EvalPackage(workbench);
    const provider = new ImageRuntimeFixture();
    const images: string[] = [];
    const judged: JudgeInput[] = [];
    await seedModelCatalogFixture(root);
    await packages.freeze();
    const starting = join(root, 'fixture');
    await mkdir(starting);
    await writeFile(join(starting, 'greeting.txt'), 'Starting greeting\n');
    const host = new EvalHost(
        packages,
        {
            home: root,
            runners,
            runtimes: { resolve: () => provider },
            environment: { INJECTED_SECRET: 'fixture-secret-value' },
            images: {
                async resolve(reference) {
                    images.push(reference);
                    return digest;
                },
            },
        },
        {
            async grade(input) {
                judged.push(input);
                return {
                    verdicts: [{ id: 'clarity', score: 1, weight: 1, required: false }],
                    cost: 0,
                    inputTokens: 1,
                    outputTokens: 1,
                };
            },
        }
    );
    const check = join(root, 'check');
    await writeFile(
        check,
        '#!/bin/sh\ntest "$(cat greeting.txt)" = Hello && ! command -v agent-only-tool && test -L node_modules/.bin/tool && test "$(readlink node_modules/.bin/tool)" = ../tool/bin.js && test "$(cat node_modules/.bin/tool)" = "installed tool"\n',
        { mode: 0o755 }
    );
    const entry: EvalCase = {
        name: 'write-file',
        split: 'train',
        directory: root,
        prompt: 'Write the greeting',
        check,
        timeoutMinutes: 1,
        fixture: starting,
        rubric: {
            criteria: [{ id: 'clarity', weight: 1, description: 'Clear' }],
            body: 'Reward clarity',
        },
    };
    return {
        root,
        packages,
        provider,
        images,
        judged,
        host,
        entry,
        async cleanup() {
            try {
                await packages.cleanup();
            } finally {
                await rm(root, { recursive: true, force: true });
            }
            for (const path of provider.directories)
                expect(await stat(path).catch(() => undefined)).toBeUndefined();
        },
    };
}

test('both arms hand off finished files to a fresh Workbench image for checking and judge diffs', async () => {
    const value = await fixture();
    try {
        const pin = await value.host.inspect('test');
        expect(pin.package_digest).toBe(value.packages.digest);
        expect(pin.evals_digest).toBe(value.packages.evalsDigest);
        await value.host.inspectPlain([
            value.entry,
            { ...value.entry, name: 'another' },
        ]);
        expect(value.images).toEqual(['images.workbenches.dev/base/pi:1.0.0']);
        expect(pin.plain_images).toEqual([
            {
                reference: 'images.workbenches.dev/base/pi:1.0.0',
                image: `images.workbenches.dev/base/pi@${digest}`,
                runtime_image: `images.workbenches.dev/base/pi@${digest}`,
            },
        ]);
        const trials = [];
        for (const arm of ['workbench', 'plain'] as const) {
            const before = value.provider.requests.length;
            const result = await value.host.trial(value.entry, arm, 1);
            trials.push(result);
            expect(result.infra_failure).toBeUndefined();
            expect(result.passed).toBe(true);
            expect(result).not.toHaveProperty('permission_rejections');
            expect(pin).not.toHaveProperty('plain_permission_rules');
            expect(value.provider.requests.length - before).toBe(2);
            const agent = value.provider.requests[before];
            const grading = value.provider.requests[before + 1];
            if (!agent || !grading) throw new Error('Missing runtime requests');
            expect(selectedRuntime(grading.workbench).image).toBe(pin.image);
            expect(grading.workspaceDirectory).not.toBe(agent.workspaceDirectory);
            expect(
                await stat(grading.workspaceDirectory).catch(() => undefined)
            ).toBeUndefined();
            if (arm === 'plain')
                expect(result.plain_image).toMatchObject({
                    reference: value.images[0],
                    image: `images.workbenches.dev/base/pi@${digest}`,
                });
        }
        expect(value.judged).toHaveLength(2);
        for (const input of value.judged) {
            expect(input.diff).toContain('+Hello');
            expect(input.diff).toContain('-Starting greeting');
            expect(input.diff).not.toContain('agent-only-tool');
            expect(input.finalResponse).toBe('Created the greeting.');
        }
        const report = new EvalRender({
            id: 'eval_fixture',
            pin,
            summary: new EvalReport(trials).summarize(),
        }).text();
        expect(report).not.toContain('Plain image:');
        console.log(
            JSON.stringify(
                {
                    pin: { image: pin.image, plain_images: pin.plain_images },
                    trial: trials.find((entry) => entry.arm === 'plain'),
                },
                null,
                2
            )
        );
    } finally {
        await value.cleanup();
    }
});

test.each(['permission', 'question'] as const)(
    'eval rejects %s requests and counts only permissions on the trial',
    async (requests) => {
        const value = await fixture(requests);
        try {
            const pin = await value.host.inspect('test');
            const result = await value.host.trial(value.entry, 'workbench', 1);
            expect(result.infra_failure).toBeUndefined();
            if (requests === 'permission') {
                expect(result.permission_rejections).toBe(3);
                expect(result).toHaveProperty('rejected_permissions', [
                    'Write',
                    'external_directory',
                ]);
            } else {
                expect(result).not.toHaveProperty('permission_rejections');
                expect(result).not.toHaveProperty('rejected_permissions');
            }
            expect(JSON.stringify(result)).not.toContain(
                '/private/permission-resource'
            );
            expect(JSON.stringify(result)).not.toContain(
                'Do not record permission arguments'
            );
            const text = new EvalRender({
                id: 'eval_fixture',
                pin,
                trials: [result],
                summary: new EvalReport([result]).summarize(),
            }).text();
            if (requests === 'permission')
                expect(text).toContain(
                    'Workbench: 3 permission rejections (Write, external_directory).'
                );
            else expect(text).not.toContain('permission rejections');
        } finally {
            await value.cleanup();
        }
    }
);

test.each(['runtime', 'runner'] as const)(
    'non-WorkbenchError %s causes are bounded, single-line and redact injected secrets',
    async (phase) => {
        const value = await fixture();
        try {
            await value.host.inspect('test');
            const failure = `Connection rejected fixture-secret-value \r\t${'x'.repeat(700)}\nprivate second line`;
            if (phase === 'runtime') value.provider.failure = failure;
            else value.provider.runnerFailure = failure;
            const result = await value.host.trial(value.entry, 'workbench', 1);
            expect(result.infra_failure?.phase).toBe(phase);
            const message = result.infra_failure?.message ?? '';
            expect(message).toStartWith('Connection rejected [REDACTED]');
            expect(message).toHaveLength(500);
            expect(message).not.toContain('fixture-secret-value');
            expect(message).not.toContain('\n');
            expect(message).not.toMatch(/\p{Cc}/u);
            expect(message).not.toContain('private second line');
        } finally {
            await value.cleanup();
        }
    }
);

test('a changed plain digest fails its pin and nonportable hand-offs fail checking', async () => {
    const value = await fixture();
    try {
        await value.host.inspect('test');
        await value.host.inspectPlain([value.entry]);
        value.provider.changed = true;
        const changed = await value.host.trial(value.entry, 'plain', 1);
        expect(changed.infra_failure?.message).toContain('EVAL_PIN_CHANGED');
        expect(changed.infra_failure?.phase).toBe('runtime');
        value.provider.changed = false;
        value.provider.unsafe = true;
        const unsafe = await value.host.trial(value.entry, 'workbench', 1);
        expect(unsafe.infra_failure?.phase).toBe('check');
        expect(unsafe.infra_failure?.message).toContain('EVAL_CHECK_INFRA');
        expect(unsafe.passed).toBeNull();
        expect(value.judged).toHaveLength(0);
    } finally {
        await value.cleanup();
    }
});

test('the judge sees the finished files before the check writes to the grading workspace', async () => {
    const value = await fixture();
    try {
        await writeFile(
            value.entry.check,
            '#!/bin/sh\nprintf generated > check-output.txt\nprintf rewritten > greeting.txt\n'
        );
        await value.host.inspect('test');
        const result = await value.host.trial(value.entry, 'workbench', 1);
        expect(result.infra_failure).toBeUndefined();
        expect(result.passed).toBe(true);
        expect(value.judged).toHaveLength(1);
        expect(value.judged[0]?.diff).toContain('+Hello');
        expect(value.judged[0]?.diff).not.toContain('check-output.txt');
        expect(value.judged[0]?.diff).not.toContain('rewritten');
    } finally {
        await value.cleanup();
    }
});

test('calibration judges the reference before check writes with the same in-place check path', async () => {
    const value = await fixture();
    try {
        const reference = join(value.root, 'reference');
        await mkdir(reference);
        await writeFile(join(reference, 'greeting.txt'), 'Hello\n');
        await writeFile(
            value.entry.check,
            '#!/bin/sh\ntest "$(cat greeting.txt)" = Hello || exit 1\nprintf generated > check-output.txt\nprintf rewritten > greeting.txt\n'
        );
        const pin = await value.host.inspect('test', true);
        expect(pin.package_digest).toBe(value.packages.digest);
        expect(pin.evals_digest).toBe(value.packages.evalsDigest);
        const result = await value.host.calibrate({ ...value.entry, reference });
        expect(result.referencePassed).toBe(true);
        expect(result.fixturePassed).toBe(false);
        expect(value.judged).toHaveLength(1);
        expect(value.judged[0]?.finalResponse).toBe('');
        expect(value.judged[0]?.diff).toContain('+Hello');
        expect(value.judged[0]?.diff).not.toContain('check-output.txt');
        expect(value.judged[0]?.diff).not.toContain('rewritten');
    } finally {
        await value.cleanup();
    }
});

test('pins distinct case images once and keeps provider template identities separate from OCI digests', async () => {
    const value = await fixture();
    value.provider.templateIdentity = true;
    const override = {
        ...value.entry,
        name: 'stack-case',
        compare: { image: 'images.workbenches.dev/base/pi-bun:2.0.0' },
    };
    try {
        const pin = await value.host.inspect('test');
        await value.host.inspectPlain([value.entry, override, override]);
        expect(value.images).toEqual([
            'images.workbenches.dev/base/pi:1.0.0',
            'images.workbenches.dev/base/pi-bun:2.0.0',
        ]);
        expect(pin.plain_images?.map((image) => image.runtime_image)).toEqual([
            'template-plain',
            'template-plain',
        ]);
        const result = await value.host.trial(override, 'plain', 1);
        expect(result.infra_failure).toBeUndefined();
        expect(result.passed).toBe(true);
        expect(result.plain_image).toMatchObject({
            reference: override.compare.image,
            image: `images.workbenches.dev/base/pi-bun@${digest}`,
            runtime_image: 'template-plain',
        });
        expect(
            selectedRuntime(
                value.provider.requests.at(-1)?.workbench ??
                    value.packages.arm('workbench')
            ).image
        ).toBe('example.invalid/expert:1.0.0');
        expect(() =>
            value.packages.pinPlainImage(
                override.compare.image,
                `images.workbenches.dev/base/pi-bun@sha256:${'c'.repeat(64)}`
            )
        ).toThrow('EVAL_PIN_CHANGED');
    } finally {
        await value.cleanup();
    }
});
