import { appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runCommand } from 'citty';
import { workbenchCommand } from '../../../src/cli.js';
import { ModelCatalog } from '../../../src/models/catalog.js';
import { LocalRuntimeProvider } from '../../../src/runtimes/local.js';
import { RuntimeRegistry } from '../../../src/runtimes/registry.js';
import { workbenchHome } from '../../../src/storage.js';
import { NodeHost } from '../../../src/workbench/host.js';

const local = new LocalRuntimeProvider({ host: new NodeHost() });
RuntimeRegistry.standard = () =>
    new RuntimeRegistry(
        ['local', 'docker', 'e2b', 'daytona'].map((name) => ({
            name,
            placement: 'host',
            async prepare(request) {
                await appendFile(
                    join(dirname(workbenchHome()), 'runtime-started'),
                    `${name}\n`
                );
                const runtime = await local.prepare({
                    ...request,
                    workbench: {
                        ...request.workbench,
                        selectedRuntime: 'local',
                        manifest: {
                            ...request.workbench.manifest,
                            runtimes: { local: {} },
                        },
                    },
                });
                Object.assign(runtime, { name });
                if (name !== 'local')
                    Object.assign(runtime, {
                        preparation: {
                            kind: 'image',
                            immutableReference: `example.invalid/expert@sha256:${'a'.repeat(64)}`,
                        },
                    });
                return runtime;
            },
        }))
    );

try {
    await new ModelCatalog({ home: workbenchHome() }).loadCached();
    await runCommand(workbenchCommand, { rawArgs: process.argv.slice(2) });
} catch (error) {
    console.error(error instanceof Error ? error.message : 'Command failed');
    process.exitCode = 1;
}
