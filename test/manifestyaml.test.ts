import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkbenchManifestParser } from '../src/workbench/manifest.js';

test('skill frontmatter uses the supplied YAML parser and preserves validation', () => {
    const seen: string[] = [];
    const parser = new WorkbenchManifestParser((text) => {
        seen.push(text);
        return { name: 'review', description: 'Custom description' };
    });
    expect(
        parser.parseSkill(
            '---\nname: review\ndescription: Original\n---\nBody',
            'review'
        )
    ).toEqual({
        name: 'review',
        description: 'Custom description',
    });
    expect(seen).toEqual(['name: review\ndescription: Original']);
    expect(() => parser.parseSkill('Body', 'review', 'selected')).toThrow(
        'frontmatter: selected'
    );
    expect(() => parser.parseSkill('---\nname: review\n---\n', 'different')).toThrow(
        'must match its directory'
    );
    expect(
        new WorkbenchManifestParser().parseSkill(
            '---\nname: review\ndescription: Original\n---\nBody',
            'review'
        )
    ).toEqual({ name: 'review', description: 'Original' });
});

test('eval package skill selection runs with caller YAML and no Bun global', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-manifest-yaml-'));
    try {
        const entry = join(directory, 'entry.ts');
        await writeFile(
            entry,
            `
import { WorkbenchManifestParser } from ${JSON.stringify(resolve('src/workbench/manifest.ts'))};
import { EvalV2Packages } from ${JSON.stringify(resolve('src/evals/core/v2/packages.ts'))};
const manifest = new WorkbenchManifestParser().parse({
    spec: 1, name: 'example', version: '1.0.0', runner: 'pi',
    model: {id: 'openai/gpt-5.6-terra'}, instructions: 'instructions.md',
    skills: ['skills/review'], runtimes: {local: {}},
});
const encode = (text: string) => new TextEncoder().encode(text);
const packages = new EvalV2Packages({
    manifest, files: new Map([
        ['instructions.md', encode('Instructions')],
        ['skills/review/SKILL.md', encode('---\\nname: review\\ndescription: Review\\n---\\nBody')],
    ]),
}, JSON.stringify, () => ({name: 'review', description: 'Caller YAML'}));
export const result = packages.swap(packages.self, {skills: ['review']}).manifest.skills;
`
        );
        const bundle = await Bun.build({
            entrypoints: [entry],
            target: 'browser',
            format: 'cjs',
        });
        expect(bundle.success, bundle.logs.map(String).join('\n')).toBe(true);
        const code = await bundle.outputs[0]?.text();
        if (!code) throw new Error('Missing host-neutral bundle');
        const result: unknown = new Function(
            'module',
            'exports',
            'Bun',
            `${code}\nreturn module.exports.result;`
        )({ exports: {} }, {}, undefined);
        expect(result).toEqual(['skills/review']);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
