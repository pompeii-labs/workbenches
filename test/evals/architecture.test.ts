import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

test('eval core has no Node or Bun imports and bundles for a non-Node host', async () => {
    const directory = join(import.meta.dir, '../../src/evals/core');
    for (const name of await readdir(directory)) {
        if (!name.endsWith('.ts')) continue;
        const source = await readFile(join(directory, name), 'utf8');
        expect(source, name).not.toMatch(/['"]node:[^'"]+['"]/);
        expect(source, name).not.toMatch(/(?:from\s*|import\s*\()['"]bun['"]/);
    }
    const result = await Bun.build({
        entrypoints: [join(directory, 'index.ts')],
        target: 'browser',
    });
    expect(result.success, result.logs.map(String).join('\n')).toBe(true);
    expect(await result.outputs[0]?.text()).not.toMatch(
        /(?:node:|require\(["'](?:fs|child_process)["']\))/
    );
});
