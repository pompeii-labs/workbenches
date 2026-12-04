import { expect, test } from 'bun:test';
import { JudgeDiff } from './core/judgediff.js';

test('caps Unicode characters and includes an explicit truncation notice within the limit', () => {
    const exact = new JudgeDiff('x'.repeat(200000));
    expect(exact.truncated).toBe(false);
    expect(exact.text.length).toBe(200000);
    const cut = new JudgeDiff('🙂'.repeat(200001));
    expect(cut.truncated).toBe(true);
    expect(Array.from(cut.text).length).toBe(200000);
    expect(cut.text).toContain('Diff truncated');
});
