import { expect, test } from 'bun:test';
import { type EvalFiles, EvalWorkspace } from '@pompeii-labs/workbench/evals';

test('describes fixture permissions and empty directories without retaining Git metadata', async () => {
    const source: EvalFiles = {
        stat: async (path) => ({
            kind: path.endsWith('run') ? 'file' : 'directory',
            mode: path.endsWith('run') ? 0o751 : 0o750,
        }),
        list: async (path) => (path === 'fixture' ? ['.git', 'empty', 'run'] : []),
        read: async () => new TextEncoder().encode('task'),
    };
    const value = await new EvalWorkspace(source).describe('fixture');
    expect(value.mode).toBe(0o750);
    expect([...value.directories]).toEqual([['empty', 0o750]]);
    expect([...value.files.keys()]).toEqual(['run']);
    expect(value.files.get('run')?.mode).toBe(0o751);
    await expect(
        new EvalWorkspace({
            ...source,
            stat: async () => ({ kind: 'symlink', mode: 0o777 }),
        }).describe('fixture')
    ).rejects.toMatchObject({ code: 'EVAL_FIXTURE_UNSAFE' });
});
