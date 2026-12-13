import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalFolder } from '../../../src/evals/folder.js';
import { EvalV2Blobs } from '../../../src/evals/v2/blobs.js';

for (const wrong of [false, true]) {
    test(`one Git batch reads all blobs and ${wrong ? 'refuses' : 'checks'} every size`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'workbench-eval-blobs-'));
        try {
            const bin = join(root, 'bin');
            await mkdir(bin);
            const calls = join(root, 'calls');
            await writeFile(
                join(bin, 'git'),
                `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
while IFS= read -r object; do
  printf '%s blob ${wrong ? 4 : 3}\\nabc\\n' "$object"
done
`,
                { mode: 0o755 }
            );
            const reader = new EvalV2Blobs({ PATH: bin, HOME: root });
            const read = async () => {
                const result: string[] = [];
                for await (const bytes of reader.read(root, [
                    { object: 'a'.repeat(40), size: 3 },
                    { object: 'b'.repeat(40), size: 3 },
                ]))
                    result.push(new TextDecoder().decode(bytes));
                return result;
            };
            if (wrong) await expect(read()).rejects.toThrow('size or identity changed');
            else expect(await read()).toEqual(['abc', 'abc']);
            expect(await readFile(calls, 'utf8')).toBe('cat-file --batch\n');
        } finally {
            await new EvalFolder(root).remove();
        }
    });
}
