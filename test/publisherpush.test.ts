import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkbenchPackage } from '../src/catalog/package.js';
import type { SnapshotFile } from '../src/catalog/types.js';
import {
    RegistryAccountStore,
    RegistryClient,
    RegistryPublisher,
} from '../src/registry/index.js';
import { RunnerRegistry } from '../src/runners/registry.js';
import { Workbench } from '../src/workbench/workbench.js';

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(
        roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
    );
});

const content: SnapshotFile = {
    path: 'instructions.md',
    bytes: Buffer.from('hello'),
    executable: false,
};
const baseline =
    'sha256:535893fe108c1a9682dc6dccfdbc127285a62cad5284696c575172077a22055b';
const evalFile: SnapshotFile = {
    path: 'evals/check',
    bytes: Buffer.from('check'),
    executable: true,
};

async function fixture(
    files: SnapshotFile[],
    response: { digest?: string; evals_digest?: string | null | undefined } = {}
) {
    const root = await mkdtemp(join(tmpdir(), 'wb-publisher-push-'));
    roots.push(root);
    const bodies: unknown[] = [];
    const client = new RegistryClient({
        home: root,
        apiUrl: 'https://registry.example',
        fetch: async (_input, init) => {
            bodies.push(typeof init?.body === 'string' ? JSON.parse(init.body) : null);
            return Response.json({
                workbench: {
                    id: 'wb-id',
                    slug: 'example',
                    organization_slug: 'example',
                    visibility: 'private',
                },
                version: {
                    id: 'version-id',
                    version: '1.0.0',
                    digest: baseline,
                    evals_digest: files.some((file) => file.path.startsWith('evals/'))
                        ? WorkbenchPackage.digest(
                              files.filter((file) => file.path.startsWith('evals/'))
                          ).replace(/^sha256:/, '')
                        : null,
                    ...response,
                },
            });
        },
    });
    const publisher = new RegistryPublisher(
        new RegistryAccountStore({ home: root, client })
    );
    const workbench = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        RunnerRegistry.standard()
    );
    const push = async () => {
        const mock = spyOn(WorkbenchPackage.prototype, 'files').mockResolvedValue(
            files
        );
        try {
            return await publisher.push(
                {
                    url: 'https://registry.example',
                    organizationId: 'org-id',
                    slug: 'example',
                    name: 'Example',
                    token: 'wb_test_placeholder',
                    keyId: 'key-id',
                    expiresAt: '2099-01-01T00:00:00Z',
                    personal: false,
                    scopes: ['packages:write'],
                },
                workbench
            );
        } finally {
            mock.mockRestore();
        }
    };
    return { push, bodies };
}

test('push without evals preserves a fixed digest and sends no evals_digest', async () => {
    const value = await fixture([content]);
    expect((await value.push()).digest).toBe(baseline);
    expect(value.bodies).toEqual([
        {
            organization_id: 'org-id',
            slug: 'eval-example',
            package: {
                format: 1,
                files: [{ path: content.path, content: 'aGVsbG8=', executable: false }],
            },
        },
    ]);
});

test('push without evals accepts a registry that omits evals_digest', async () => {
    const value = await fixture([content], { evals_digest: undefined });
    expect((await value.push()).digest).toBe(baseline);
});

test('push with evals refuses a registry that omits evals_digest', async () => {
    const value = await fixture([content, evalFile], { evals_digest: undefined });
    await expect(value.push()).rejects.toThrow('different package digest');
});

test('push sends every file with split digests and keeps nested evals ordinary', async () => {
    const nested = { ...content, path: 'skills/x/evals/a.md' };
    const digest = WorkbenchPackage.digest([content, nested]);
    const value = await fixture([content, nested, evalFile], { digest });
    expect((await value.push()).digest).toBe(digest);
    expect(value.bodies[0]).toMatchObject({
        evals_digest: WorkbenchPackage.digest([evalFile]).replace(/^sha256:/, ''),
        package: {
            files: [
                { path: content.path, executable: false },
                { path: nested.path, executable: false },
                { path: evalFile.path, executable: true },
            ],
        },
    });
});

for (const [name, files, response] of [
    ['package digest', [content], { digest: 'b'.repeat(64) }],
    ['eval digest', [content, evalFile], { evals_digest: 'b'.repeat(64) }],
    ['missing eval digest', [content, evalFile], { evals_digest: null }],
    ['unexpected eval digest', [content], { evals_digest: 'b'.repeat(64) }],
] as const) {
    test(`push refuses a mismatched ${name}`, async () => {
        const value = await fixture([...files], response);
        await expect(value.push()).rejects.toThrow('different package digest');
    });
}

for (const [prefix, count, total] of [
    ['', 256, 10_485_760],
    ['evals/', 2_000, 10_485_760],
] as const) {
    const label = prefix ? 'Workbench eval set' : 'Workbench package';
    test(`${label} file count has its own limit`, async () => {
        const files = Array.from({ length: count + 1 }, (_, index) => ({
            ...content,
            path: `${prefix}${index}`,
        }));
        const value = await fixture(files);
        await expect(value.push()).rejects.toThrow(`${label} exceeds ${count} files`);
        expect(value.bodies).toHaveLength(0);
    });
    test(`${label} byte total has its own limit`, async () => {
        const files = Array.from({ length: total / 1_048_576 + 1 }, (_, index) => ({
            ...content,
            path: `${prefix}${index}`,
            bytes: new Uint8Array(1_048_576),
        }));
        const value = await fixture(files);
        await expect(value.push()).rejects.toThrow(`${label} exceeds ${total} bytes`);
        expect(value.bodies).toHaveLength(0);
    });
    test(`${label} per-file bytes have their own limit`, async () => {
        const value = await fixture([
            { ...content, path: `${prefix}large`, bytes: new Uint8Array(2_097_153) },
        ]);
        await expect(value.push()).rejects.toThrow(
            `${label} file is too large: ${prefix}large`
        );
        expect(value.bodies).toHaveLength(0);
    });
}

test('evals have capacity independent of package limits', async () => {
    // Each side is within its own limits; together they exceed either one.
    const files = [
        content,
        ...Array.from({ length: 5 }, (_, index) => ({
            ...content,
            path: `large/${index}`,
            bytes: new Uint8Array(2_000_000),
        })),
        ...Array.from({ length: 300 }, (_, index) => ({
            ...evalFile,
            path: `evals/${index}`,
            bytes: new Uint8Array(30_000),
        })),
    ];
    const value = await fixture(files, {
        digest: WorkbenchPackage.digest(
            files.filter((file) => !file.path.startsWith('evals/'))
        ),
    });
    await value.push();
    expect(value.bodies).toHaveLength(1);
});
