import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRun } from '../src/cloud/contracts.js';
import { CloudObservation } from '../src/cloud/observation.js';
import { CloudStatusReader } from '../src/cloud/status.js';
import { Connection } from '../src/database/connection.js';
import { createEventRenderer } from '../src/rendering/events.js';
import { renderStatusLine } from '../src/rendering/status-line.js';
import { RunEvents } from '../src/runs/events.js';
import { RunStatusReader } from '../src/runs/status.js';
import { Services } from '../src/workbench/services.js';

test('known and unread costs survive status caches, wait cursors, cloud folds, footers, and JSON', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-run-cost-'));
    const connection = Connection.open(home);
    try {
        const services = new Services(home, connection);
        for (const [cost, unknown, label] of [
            [undefined, true, 'cost unknown'],
            [0.12, true, 'at least $0.12'],
            [0.12, false, '$0.12'],
        ] as const) {
            const run = await services.runs.create({
                metadata: {
                    workbench: 'example',
                    workbench_version: '0.1.0',
                    runner: 'opencode',
                    model: 'example/model',
                    workspace: home,
                    mode: 'detached',
                },
                request: { workbench_path: home, workspace: home, task: '' },
            });
            const output: string[] = [];
            const json: string[] = [];
            const human = createEventRenderer({
                mode: 'human',
                color: false,
                stdout: (text) => void output.push(text),
            });
            const machine = createEventRenderer({
                mode: 'json',
                stdout: (text) => void json.push(text),
            });
            const events = new RunEvents({
                runId: run.id,
                runner: run.runner,
                onEvent: async (event) => {
                    await services.runs.appendEvent(run.id, event);
                    human.render(event);
                    machine.render(event);
                },
            });
            const data = {
                kind: 'delta',
                ...(cost === undefined ? {} : { cost_usd: cost }),
                ...(unknown ? { cost_unknown: true } : {}),
            };
            await events.emit('turn.started', {});
            await events.emit('usage.updated', data);
            await events.emit('turn.completed', { reason: 'end_turn' });
            await events.emit('run.completed', {});
            const ended = await services.runs.update(run.id, { status: 'completed' });
            const reader = new RunStatusReader(services.runs, connection, {
                alive: () => true,
            });
            const status = await reader.read(ended);
            expect(status.cost_usd).toBe(cost ?? 0);
            expect(status.cost_unknown).toBe(unknown ? true : undefined);
            expect(await reader.read(ended)).toEqual(status);
            expect(
                renderStatusLine(status, {
                    now: Date.now(),
                    typicalStep: 1,
                    color: false,
                })
            ).toContain(label);
            expect(output.join('')).toContain(label);
            const stored = await services.runs.readEvents(run.id);
            expect(json.map((line) => JSON.parse(line))).toEqual(stored);
            expect(JSON.parse(JSON.stringify(status)).cost_unknown).toBe(
                unknown ? true : undefined
            );
            const snapshot = await services.supervision.snapshot(ended);
            expect(snapshot.usage_total).toEqual({ ...data, kind: 'total' });
            const delta = await services.supervision.wait(ended, { afterSequence: 1 });
            expect(delta.usage).toEqual(data);
            const after = await services.supervision.wait(ended, { afterSequence: 4 });
            expect(after.usage).not.toHaveProperty('cost_unknown');
            expect(after.usage_total).toEqual(snapshot.usage_total);

            const cloud = parseRun({
                id: run.id,
                session_id: run.id,
                status: 'completed',
                workbench: { slug: 'example', organization_slug: 'example' },
                version: { version: '0.1.0' },
                final_response: null,
                terminal_reason: null,
                created_at: run.dispatched_at,
                completed_at: new Date().toISOString(),
                usage: {
                    cost_usd: cost ?? null,
                    ...(unknown ? { cost_unknown: true } : {}),
                },
            });
            expect(cloud.usage?.cost_unknown).toBe(unknown ? true : undefined);
            const observed = new CloudObservation(cloud, 1);
            const past = new CloudObservation(cloud, 4);
            for (const event of stored) {
                observed.apply(event);
                past.apply(event);
            }
            expect(observed.snapshot().usage).toEqual(data);
            expect(observed.snapshot().usage_total).toEqual(snapshot.usage_total);
            expect(past.snapshot().usage).not.toHaveProperty('cost_unknown');
            const cloudStatuses = await new CloudStatusReader({
                list: async function* (states) {
                    if (states.includes('finished')) yield cloud;
                },
                events: async () => stored,
            }).list({ recentMs: 60_000 });
            expect(cloudStatuses[0]).toMatchObject({
                cost_usd: cost ?? 0,
                ...(unknown ? { cost_unknown: true } : {}),
            });
        }
        const ps = Bun.spawn(
            [process.execPath, 'src/cli.ts', 'ps', '--all', '--json'],
            {
                env: { HOME: home, WORKBENCH_HOME: home, NO_COLOR: '1' },
                stdout: 'pipe',
                stderr: 'pipe',
            }
        );
        const output = await new Response(ps.stdout).text();
        const errors = await new Response(ps.stderr).text();
        expect(await ps.exited, errors).toBe(0);
        expect(output.match(/"usage_total":/gu)).toHaveLength(3);
        expect(output.match(/"cost_unknown":true/gu)).toHaveLength(2);
    } finally {
        connection.close();
        await rm(home, { recursive: true, force: true });
    }
});
