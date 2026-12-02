import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCommand } from 'citty';
import { workbenchCommand } from '../../../src/cli.js';
import { ModelCatalog } from '../../../src/models/catalog.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { workbenchHome } from '../../../src/storage.js';

const runners = RunnerRegistry.standard();
RunnerRegistry.standard = () => runners;
const runner = runners.resolve('pi');
const prepare = runner.prepare.bind(runner);
let attempts = 0;
runner.prepare = async (...args) => {
    const ready = await prepare(...args);
    ready.startSession = async (runtime, options) => {
        if (++attempts === 1) {
            await options.host?.emit({
                type: 'runner.event',
                data: {
                    native_type: 'warning',
                    message: 'Fixture connection interrupted',
                },
            });
            throw new Error('Fixture connection interrupted');
        }
        let turn = 0;
        return {
            id: 'fixture',
            async prompt() {
                if (++turn === 1) {
                    await options.host?.emit({
                        type: 'output.text',
                        data: { id: 'partial', text: 'Starting the greeting.' },
                    });
                    return { reason: 'length' };
                }
                await options.host?.emit({
                    type: 'tool.started',
                    data: { name: 'write', target: 'greeting.txt' },
                });
                await writeFile(
                    join(runtime.workspaceDirectory, 'greeting.txt'),
                    'Hello\n'
                );
                await options.host?.emit({
                    type: 'tool.completed',
                    data: {
                        name: 'write',
                        target: 'greeting.txt',
                        status: 'completed',
                    },
                });
                await options.host?.emit({
                    type: 'file.changed',
                    data: { path: 'greeting.txt', operation: 'created' },
                });
                await options.host?.emit({
                    type: 'output.text',
                    data: {
                        id: 'complete',
                        text: 'Created the greeting after recovery.',
                    },
                });
                return { reason: 'completed' };
            },
            async cancelTurn() {},
            async close() {
                await options.host?.emit({
                    type: 'runner.event',
                    data: { native_type: 'warning', message: 'Fixture session closed' },
                });
            },
        };
    };
    return ready;
};

await new ModelCatalog({ home: workbenchHome() }).loadCached();
await runCommand(workbenchCommand, { rawArgs: process.argv.slice(2) });
