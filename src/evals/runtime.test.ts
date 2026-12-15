import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { RunnerRegistry } from '../runners/registry.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { Workbench } from '../workbench/workbench.js';
import { evalRuntime } from './runtime.js';

async function declaring(runtimes: Record<string, unknown>) {
    const loaded = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        RunnerRegistry.standard()
    );
    const {
        image: _image,
        docker: _docker,
        runtime: _runtime,
        ...manifest
    } = loaded.manifest;
    return { ...loaded, manifest: { ...manifest, runtimes } } as typeof loaded;
}

const image = { image: 'example.invalid/expert:1' };

test('evals refuse E2B and Daytona, chosen or the only ones declared', async () => {
    const both = await declaring({ e2b: image, docker: image });
    expect(() => evalRuntime(both, 'e2b')).toThrow('EVAL_RUNTIME_UNSUPPORTED');
    expect(() => evalRuntime(both, 'daytona')).toThrow(
        'Evals run locally or in Docker'
    );
    const remote = await declaring({ daytona: { ...image, class: 'linux' } });
    expect(() => evalRuntime(remote)).toThrow('--runtime');
});

test('evals take the first local or Docker runtime, or the one chosen', async () => {
    const mixed = await declaring({
        daytona: { ...image, class: 'linux' },
        docker: image,
    });
    expect(selectedRuntime(evalRuntime(mixed)).name).toBe('docker');
    const local = await declaring({ docker: image, local: {} });
    expect(selectedRuntime(evalRuntime(local, 'local')).name).toBe('local');
    const undeclared = await declaring({ local: {} });
    expect(() => evalRuntime(undeclared, 'docker')).toThrow(
        'does not declare runtime: docker'
    );
});
