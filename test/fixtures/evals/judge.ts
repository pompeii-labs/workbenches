import { EvalJudgeConnection } from '../../../src/evals/connection.js';
import { EvalJudge } from '../../../src/evals/core/judge.js';
import { EvalJudgeFailure } from '../../../src/evals/core/judgefailure.js';
import { EvalPackage } from '../../../src/evals/package.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { RunEvents } from '../../../src/runs/events.js';
import type {
    InteractiveRunOptions,
    InteractiveRunSession,
} from '../../../src/runs/interactive-run.js';
import { Workbench } from '../../../src/workbench/workbench.js';

class FixtureJudgeSession implements InteractiveRunSession {
    readonly runId = `fixture_${crypto.randomUUID()}`;
    readonly runnerSessionId = 'fixture';
    readonly busy = false;
    private closed = false;
    private readonly events: RunEvents;

    constructor(
        private readonly options: InteractiveRunOptions,
        readonly outputTruncated: boolean
    ) {
        this.events = new RunEvents({
            runId: this.runId,
            runner: options.resolved.workbench.manifest.runner,
            onEvent: options.onEvent,
        });
    }

    async start(): Promise<void> {
        await this.events.emit('run.started', {
            model_route: {
                canonical: this.options.resolved.workbench.manifest.model.id,
                provider: 'fixture',
                method: process.argv[4] === 'subscription' ? 'oauth' : 'api',
            },
        });
    }

    async send(prompt: unknown): Promise<void> {
        if (typeof prompt !== 'string' || !prompt.includes('"score"'))
            throw new Error('Judge did not supply its schema');
        await this.events.emit('turn.started', { index: 1 });
        await this.events.emit('output.text', { id: 'partial', text: '{"verdicts":[' });
        await this.events.emit('usage.updated', {
            kind: 'delta',
            input_tokens: 100,
            output_tokens: 5,
            cost_usd: 0.01,
        });
        await this.events.emit('turn.completed', { reason: 'length' });
        await this.events.emit('turn.started', { index: 2, recovery: 'length' });
        await this.events.emit('output.text', {
            id: 'complete',
            text: JSON.stringify({
                verdicts: [{ id: 'clarity', score: 0.9, reason: 'Clear explanation' }],
            }),
        });
        await this.events.emit('usage.updated', {
            kind: 'delta',
            input_tokens: 50,
            output_tokens: 15,
            cost_usd: 0.02,
        });
        await this.events.emit('turn.completed', {
            reason: this.outputTruncated ? 'length' : 'stop',
        });
    }

    async steer(): Promise<never> {
        throw new Error('Unexpected steering');
    }
    async cancelTurn(): Promise<void> {
        await this.close();
    }
    async recordInput(): Promise<void> {}
    async cancel(): Promise<void> {
        await this.close();
    }
    async close(): Promise<void> {
        if (this.closed) {
            if (process.argv[4] === 'cleanup-failure')
                throw new Error('Fixture cleanup failure');
            return;
        }
        this.closed = true;
        await this.events.emit('usage.updated', { kind: 'delta', cost_usd: 0.003 });
        await this.events.emit(
            this.outputTruncated ? 'run.failed' : 'run.completed',
            {}
        );
        if (process.argv[4] === 'cleanup-failure')
            throw new Error('Fixture cleanup failure');
    }
}

const path = process.argv[2];
const home = process.argv[3];
if (!path || !home) throw new Error('Fixture requires a package and test home');
const runners = RunnerRegistry.standard();
const packages = new EvalPackage(await Workbench.load(path, runners));
let calls = 0;
try {
    await packages.freeze();
    const connection = new EvalJudgeConnection(
        packages,
        { home, environment: {} },
        {
            async start(options) {
                calls++;
                if (
                    options.interactive !== false ||
                    options.dependencies?.captureOutcomes !== false
                )
                    throw new Error(
                        'Judge must use unattended native recovery without outcome capture'
                    );
                const session = new FixtureJudgeSession(
                    options,
                    process.argv[4] === 'truncated'
                );
                await session.start();
                return session;
            },
        }
    );
    const result = await new EvalJudge(connection, 'fixture/model').grade({
        prompt: 'Explain the change',
        rubric: {
            criteria: [{ id: 'clarity', weight: 1, description: 'Clear explanation' }],
            body: 'Reward clarity',
        },
        diff: '+An explanation',
        finalResponse: 'Done',
    });
    console.log(JSON.stringify({ result, calls }));
} catch (error) {
    if (!(error instanceof EvalJudgeFailure)) throw error;
    console.log(
        JSON.stringify({
            code: error.code,
            cost: error.cost,
            inputTokens: error.inputTokens,
            outputTokens: error.outputTokens,
            calls,
        })
    );
    process.exitCode = 1;
} finally {
    await packages.cleanup();
}
