import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkbenchPackage } from '../../../src/catalog/package.js';
import { EvalV2RegistryClient } from '../../../src/evals/v2/registry.js';
import {
    RegistryClient,
    type RegistryPackage,
    type RegistryReference,
} from '../../../src/registry/client.js';
import { RegistryRequestError } from '../../../src/registry/error.js';
import { RegistryStoredVersions } from '../../../src/registry/versions.js';
import { PackagePartition } from '../../../src/workbench/packagepartition.js';
import { packageSource } from './fixture.js';

const homes: string[] = [];
afterEach(async () => {
    await Promise.all(
        homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))
    );
});

async function home(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-eval-v2-registry-'));
    homes.push(directory);
    return directory;
}

class FakeRegistryClient extends RegistryClient {
    readonly requested: RegistryReference[] = [];
    readonly source = packageSource();
    corrupt = false;
    refused: number | undefined;

    constructor(home: string) {
        super({ home });
    }

    override async resolve(
        reference: RegistryReference
    ): Promise<RegistryPackage | undefined> {
        this.requested.push(reference);
        if (reference.workbench === 'private' || reference.version === '9.0.0')
            return undefined;
        return {
            reference,
            registryUrl: this.apiUrl,
            workbenchId: 'example-app',
            visibility: 'public',
            versionId: 'release',
            version: reference.version ?? '1.0.0',
            digest: this.corrupt
                ? `sha256:${'0'.repeat(64)}`
                : WorkbenchPackage.digest(
                      new PackagePartition(this.snapshot()).content
                  ),
            source: 'example/app',
            selector: 'example',
            revision: 'a'.repeat(40),
            artifactUrl: 'https://example.invalid/artifact',
        };
    }

    override async fetchWorkbench() {
        return {
            manifest: this.source.manifest,
            files: this.snapshot(),
            source: 'example/app',
            selector: 'example',
            revision: 'a'.repeat(40),
        };
    }

    override async versions(): Promise<RegistryStoredVersions> {
        if (this.refused)
            throw new RegistryRequestError('refused', 'Refused', this.refused);
        return RegistryStoredVersions.parse({
            versions: [
                { id: 'one', version: '1.0.0', prerelease: false, withdrawn: false },
                { id: 'older', version: '0.9.0', prerelease: false, withdrawn: false },
                {
                    id: 'preview',
                    version: '0.9.1-beta.1',
                    prerelease: true,
                    withdrawn: false,
                },
                {
                    id: 'withdrawn',
                    version: '0.9.2',
                    prerelease: false,
                    withdrawn: true,
                },
            ],
        });
    }

    private snapshot() {
        return [...this.source.files].map(([path, bytes]) => ({
            path,
            bytes,
            executable: this.source.executable.has(path),
        }));
    }
}

test('local registry host records exact versions, caches downloads and verifies content without eval files', async () => {
    const directory = await home();
    const client = new FakeRegistryClient(directory);
    const registry = new EvalV2RegistryClient(directory, client);
    const release = await registry.release('example/app');
    expect(release?.version).toBe('1.0.0');
    expect(release?.reference).toBe('example/app');
    expect(release?.package.executable.has('asset.txt')).toBe(true);
    expect(await registry.release('example/app')).toBe(release);
    expect(client.requested).toHaveLength(1);
    const previous = await registry.previous('example/app', '1.0.0');
    expect(previous?.version).toBe('0.9.0');
    expect(client.requested.at(-1)).toEqual({
        publisher: 'example',
        workbench: 'app',
        version: '0.9.0',
    });
});

test('a release whose versions only its members can list has no known predecessor', async () => {
    const directory = await home();
    const client = new FakeRegistryClient(directory);
    const registry = new EvalV2RegistryClient(directory, client);
    for (const status of [401, 403, 404]) {
        client.refused = status;
        expect(await registry.previous('example/app', '1.0.0')).toBeUndefined();
    }
    client.refused = 500;
    await expect(registry.previous('example/app', '1.0.0')).rejects.toThrow('Refused');
});

test('local registry host treats inaccessible and missing versions alike and refuses corrupt bytes', async () => {
    const directory = await home();
    const client = new FakeRegistryClient(directory);
    const registry = new EvalV2RegistryClient(directory, client);
    expect(await registry.release('example/app@9.0.0')).toBeUndefined();
    expect(await registry.release('example/private@1.0.0')).toBeUndefined();
    client.corrupt = true;
    await expect(registry.release('example/app@1.0.0')).rejects.toThrow(
        'Released package digest does not match: example/app@1.0.0'
    );
});
