import { expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { YAML } from 'bun';
import { EvalPackages } from '../../src/evals/core/packages.js';
import { EvalHost } from '../../src/evals/host.js';
import { EvalStaging } from '../../src/evals/staging.js';
import { ActiveModelCatalog, ModelRouter } from '../../src/models/index.js';
import type {
    RuntimeSmokeOptions,
    WorkbenchSmokeResult,
} from '../../src/runtimes/smoke.js';
import { WorkbenchPreflight } from '../../src/workbench/preflight.js';
import { selectedRuntime } from '../../src/workbench/runtimes.js';
import { encode, packageSource, packages } from './fixture.js';

class PlanningSmoke {
    readonly directories: string[] = [];
    readonly models: string[] = [];
    readonly images: unknown[] = [];
    image = true;
    ready = true;
    changeRoute = false;

    async check(options: RuntimeSmokeOptions): Promise<WorkbenchSmokeResult> {
        const workbench = options.workbench;
        this.directories.push(workbench.packageDirectory);
        this.models.push(workbench.manifest.model.id);
        this.images.push(selectedRuntime(workbench).image);
        const preflight = new WorkbenchPreflight({
            environment: options.environment ?? {},
        }).checkConfiguration(workbench);
        const configuration = new ModelRouter(ActiveModelCatalog.current()).resolve({
            workbench,
            authenticatedProviders: [
                this.changeRoute && this.models.length > 1
                    ? 'github-copilot'
                    : 'openai',
            ],
            requireAuthentication: true,
        });
        if (this.image)
            options.onPrepared?.({
                kind: 'image',
                immutableReference: `example/app@sha256:${'a'.repeat(64)}`,
            });
        return {
            ...preflight,
            runner: { name: workbench.manifest.runner, path: 'fixture' },
            tools: [],
            workspaces: [],
            authentication: {
                model: workbench.manifest.model.id,
                ready: this.ready,
                authenticatedProviders: this.ready ? ['openai'] : [],
                connections: [],
                routes: [],
                advice: 'Run wb auth key openai',
                reason: this.ready ? 'ready' : 'missing',
                ...(this.ready ? { configuration } : {}),
            },
        };
    }
}

async function fixture(source = packages()) {
    const staging = new EvalStaging();
    const smoke = new PlanningSmoke();
    const host = new EvalHost(
        source,
        staging,
        '/unused-fixture-home',
        {
            file: { EXAMPLE_SETTING: 'placeholder' },
            explicit: new Map(),
        },
        smoke.check.bind(smoke)
    );
    return { staging, smoke, host };
}

test('the host records the checked immutable image and removes every materialized package', async () => {
    const { staging, smoke, host } = await fixture();
    try {
        const inspection = await host.inspect(packages().self, 'docker');
        expect(inspection.image).toBe(`example/app@sha256:${'a'.repeat(64)}`);
        smoke.image = false;
        await expect(host.inspect(packages().self, 'docker')).rejects.toThrow(
            'Runtime did not pin the setup image'
        );
    } finally {
        await staging.cleanup();
    }
    for (const directory of smoke.directories)
        expect(await stat(directory).catch(() => undefined)).toBeUndefined();
});

test('the host refuses unauthenticated routes and required bindings before the plan', async () => {
    const { staging, smoke, host } = await fixture();
    try {
        smoke.ready = false;
        await expect(host.inspect(packages().self, 'local')).rejects.toThrow(
            'No authenticated route'
        );
        const unbound = new EvalHost(
            packages(),
            staging,
            '/unused-fixture-home',
            { file: {}, explicit: new Map() },
            smoke.check.bind(smoke)
        );
        await expect(unbound.inspect(packages().self, 'local')).rejects.toThrow(
            'Missing required environment variable: EXAMPLE_SETTING'
        );
    } finally {
        await staging.cleanup();
    }
});

test('plain isolation cannot silently change the route that was checked', async () => {
    const { staging, smoke, host } = await fixture();
    try {
        smoke.changeRoute = true;
        const plain = await host.plain(
            { runner: 'pi', model: 'openai/gpt-5.6-terra' },
            'local'
        );
        await expect(host.inspect(plain, 'local')).rejects.toThrow(
            'cannot preserve its authenticated route'
        );
    } finally {
        await staging.cleanup();
    }
});

test('the judge runs in the image its check pinned, without the files that built it', async () => {
    const source = packageSource();
    const built = new EvalPackages(
        {
            ...source,
            manifest: {
                ...source.manifest,
                runtimes: { docker: { image: { build: 'image/Dockerfile' } } },
            },
            files: new Map([
                ...source.files,
                ['image/Dockerfile', encode('FROM example/app:1.0.0')],
            ]),
        },
        YAML.stringify,
        YAML.parse
    );
    const { staging, smoke, host } = await fixture(built);
    try {
        await host.judge('openai/gpt-5.4-mini', 'docker');
        expect(smoke.images).toEqual([
            { build: 'image/Dockerfile' },
            `example/app@sha256:${'a'.repeat(64)}`,
        ]);
        expect(host.judgePackage.files.has('image/Dockerfile')).toBe(false);
        expect(host.judgePackage.manifest.skills).toEqual([]);
        expect(host.judgePackage.manifest.tools).toEqual([]);
        expect(host.judgePackage.manifest.mcps).toEqual([]);
        expect(host.judgePackage.manifest.env).toEqual({});
        expect(
            new TextDecoder().decode(host.judgePackage.files.get('instructions.md'))
        ).toBe('');
    } finally {
        await staging.cleanup();
    }
});

test('judge image overrides accept non-platform references and never use a setup environment', async () => {
    const { staging, smoke, host } = await fixture();
    try {
        await host.judge('openai/gpt-5.4-mini', 'docker', {
            model: 'openai/gpt-5.4-mini',
            image: 'registry.example.org/browser:2.0.0',
        });
        expect(smoke.images).toEqual([
            'registry.example.org/browser:2.0.0',
            `example/app@sha256:${'a'.repeat(64)}`,
        ]);
        expect(host.judgePackage.files.size).toBeLessThan(4);
    } finally {
        await staging.cleanup();
    }
});

test('judge preflight uses the judge model before and after isolation', async () => {
    const { staging, smoke, host } = await fixture();
    try {
        await host.judge('openai/gpt-5.4-mini', 'local');
        expect(smoke.models).toEqual(['openai/gpt-5.4-mini', 'openai/gpt-5.4-mini']);
    } finally {
        await staging.cleanup();
    }
});
