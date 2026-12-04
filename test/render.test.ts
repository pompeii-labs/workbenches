import { describe, expect, test } from 'bun:test';
import { stripVTControlCharacters } from 'node:util';
import { createEventRenderer } from '../src/rendering/index.js';
import type { WorkbenchEvent, WorkbenchEventType } from '../src/runs/index.js';

describe('Workbench event renderers', () => {
    test.each(['human', 'final', 'json'] as const)(
        'renders runner warnings only in human output and preserves %s mode',
        (mode) => {
            let stdout = '';
            let stderr = '';
            const renderer = createEventRenderer({
                mode,
                color: true,
                stdout: (value) => {
                    stdout += value;
                },
                stderr: (value) => {
                    stderr += value;
                },
            });
            const events = [
                event(1, 'output.text', { text: 'Answer' }),
                event(2, 'runner.event', {
                    native_type: 'warning',
                    message: 'Global config applies.',
                }),
                event(3, 'runner.event', {
                    native_type: 'unknown',
                    message: 'Hidden native event',
                }),
            ];
            for (const next of events) renderer.render(next);
            renderer.finish();
            expect(stderr).toBe('');
            if (mode === 'human') {
                expect(stdout.match(/Global config applies\./g)).toHaveLength(1);
                expect(stdout).toContain('\u001b[33m');
                expect(stripVTControlCharacters(stdout)).toContain(
                    '\n  ! Global config applies.\n'
                );
                expect(stdout).not.toContain('Hidden native event');
            } else if (mode === 'final') expect(stdout).toBe('Answer\n');
            else
                expect(stdout).toBe(
                    events.map((next) => `${JSON.stringify(next)}\n`).join('')
                );
        }
    );

    test('emits one complete normalized JSON event per line', () => {
        let output = '';
        const renderer = createEventRenderer({
            mode: 'json',
            stdout: (value) => {
                output += value;
            },
        });
        renderer.render(event(1, 'run.started', { workbench: 'lux-core' }));
        renderer.render(event(2, 'run.completed', { exit_code: 0 }));
        renderer.finish();

        const lines = output.trim().split('\n');
        expect(lines).toHaveLength(2);
        expect(lines.map((line) => JSON.parse(line))).toMatchObject([
            { protocol: 0, sequence: 1, type: 'run.started' },
            { protocol: 0, sequence: 2, type: 'run.completed' },
        ]);
    });

    test('prints only assistant text in final mode', () => {
        let stdout = '';
        let stderr = '';
        const renderer = createEventRenderer({
            mode: 'final',
            stdout: (value) => {
                stdout += value;
            },
            stderr: (value) => {
                stderr += value;
            },
        });
        renderer.render(event(1, 'tool.started', { name: 'read' }));
        renderer.render(event(2, 'output.text', { text: 'Hello ' }));
        renderer.render(event(3, 'output.text', { text: 'world' }));
        renderer.render(event(4, 'run.completed', {}));
        renderer.finish();

        expect(stdout).toBe('Hello world\n');
        expect(stderr).toBe('');
    });

    test('prints only the last assistant message in final mode', () => {
        let stdout = '';
        const renderer = createEventRenderer({
            mode: 'final',
            stdout: (value) => {
                stdout += value;
            },
        });
        renderer.render(
            event(1, 'output.text', { id: 'progress', text: 'I will inspect it.' })
        );
        renderer.render(event(2, 'tool.started', { id: 'read', name: 'read' }));
        renderer.render(
            event(3, 'output.text', { id: 'final', text: 'The issue is ' })
        );
        renderer.render(event(4, 'output.text', { id: 'final', text: 'resolved.' }));
        renderer.finish();

        expect(stdout).toBe('The issue is resolved.\n');
    });

    test('renders a compact human activity stream and aggregates usage deltas', () => {
        let stdout = '';
        let stderr = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            stdout: (value) => {
                stdout += value;
            },
            stderr: (value) => {
                stderr += value;
            },
        });
        for (const next of [
            event(1, 'run.started', {
                workbench: 'lux-core',
                model: 'openrouter/openai/gpt-5.6-terra',
                runtime: 'local',
                workspace: '/repo',
            }),
            event(2, 'run.ready', { tools: ['cargo', 'lux'], disabled_mcps: [] }),
            event(3, 'tool.started', {
                id: '1',
                name: 'read',
                target: '/repo/Cargo.toml',
            }),
            event(4, 'tool.completed', {
                id: '1',
                name: 'read',
                target: '/repo/Cargo.toml',
                status: 'completed',
                duration_ms: 12,
            }),
            event(5, 'output.text', { text: 'Lux is ready.' }),
            event(6, 'usage.updated', {
                kind: 'delta',
                total_tokens: 10,
                cost_usd: 0.001,
            }),
            event(7, 'usage.updated', {
                kind: 'delta',
                total_tokens: 5,
                cost_usd: 0.0005,
            }),
            event(8, 'run.completed', { duration_ms: 7654 }),
        ]) {
            renderer.render(next);
        }
        renderer.finish();

        expect(stdout).toContain('● lux-core');
        expect(stdout).toContain('OpenCode · openrouter/openai/gpt-5.6-terra · local');
        expect(stdout).toContain('✓ Ready · cargo, lux');
        expect(stdout).toContain('→ Read · Cargo.toml');
        expect(stdout).not.toContain('/repo/Cargo.toml');
        expect(stdout).toContain('Lux is ready.');
        expect(stdout).toContain('✓ Completed · 7.7s · 15 tokens · $0.0015');
        expect(stderr).toBe('');
    });

    test('renders optional integrations, file changes, input, and failures safely', () => {
        let stdout = '';
        let stderr = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            stdout: (value) => {
                stdout += value;
            },
            stderr: (value) => {
                stderr += value;
            },
        });
        for (const next of [
            event(1, 'run.started', {}),
            event(2, 'run.ready', { disabled_mcps: ['lux'] }),
            event(3, 'tool.completed', {
                name: 'shell_command',
                status: 'failed',
                message: 'Permission denied',
            }),
            event(4, 'file.changed', { path: 'schema.sql', operation: 'edit' }),
            event(4, 'plan.updated', {
                items: [
                    { text: 'Write the migration', status: 'completed' },
                    { text: 'Run the schema tests', status: 'in_progress' },
                ],
                completed: 1,
                total: 2,
            }),
            event(5, 'input.requested', { message: 'Approve migration?' }),
            event(6, 'question.requested', {
                id: 'question-1',
                questions: [{ question: 'Which environment?' }],
            }),
            event(7, 'question.answered', {
                id: 'question-1',
                answer_count: 1,
            }),
            event(8, 'question.rejected', { id: 'question-2' }),
            event(9, 'run.failed', { message: 'permission denied' }),
            event(10, 'run.cancelled', {}),
        ]) {
            renderer.render(next);
        }
        renderer.finish();

        expect(stdout).toContain('● Workbench');
        expect(stdout).toContain('○ MCP unavailable · lux (optional)');
        expect(stdout).toContain('✗ Shell command');
        expect(stdout).toContain('Permission denied');
        expect(stdout).toContain('~ edit schema.sql');
        expect(stdout).toContain('# Plan 1/2 · Run the schema tests');
        expect(stdout).toContain('? Input required · Approve migration?');
        expect(stdout).toContain('? Question · Which environment?');
        expect(stdout).toContain('✓ Answer received');
        expect(stdout).toContain('○ Question dismissed');
        expect(stderr).toContain('✗ Failed · permission denied');
        expect(stderr).toContain('■ Cancelled');
    });

    test('prints a live preview line in human mode only', () => {
        const preview = event(1, 'preview.available', {
            name: 'game',
            port: 5173,
            protocol: 'http',
            url: 'http://127.0.0.1:5173/',
        });
        const remote = event(2, 'preview.available', {
            name: 'docs',
            port: 8080,
            protocol: 'http',
        });
        let human = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            stdout: (value) => {
                human += value;
            },
        });
        renderer.render(preview);
        renderer.render(remote);
        renderer.finish();
        expect(human).toContain('◆ Serving game at http://127.0.0.1:5173/\n');
        expect(human).toContain('◆ Serving docs on port 8080\n');

        let final = '';
        const finalOnly = createEventRenderer({
            mode: 'final',
            stdout: (value) => {
                final += value;
            },
            stderr: (value) => {
                final += value;
            },
        });
        finalOnly.render(preview);
        finalOnly.finish();
        expect(final).toBe('');
    });

    test('colorizes only the human renderer when explicitly enabled', () => {
        let human = '';
        const colored = createEventRenderer({
            mode: 'human',
            color: true,
            stdout: (value) => {
                human += value;
            },
        });
        colored.render(
            event(1, 'run.started', {
                workbench: 'lux-core',
                model: 'model',
                runtime: 'local',
            })
        );
        colored.render(event(2, 'run.completed', { duration_ms: 1000 }));
        colored.finish();
        expect(human).toContain('\u001B[');

        let json = '';
        const machine = createEventRenderer({
            mode: 'json',
            color: true,
            stdout: (value) => {
                json += value;
            },
        });
        machine.render(event(1, 'run.completed', {}));
        machine.finish();
        expect(json).not.toContain('\u001B[');
        expect(JSON.parse(json)).toMatchObject({ type: 'run.completed' });
    });

    test('renders streamed Markdown blocks without exposing source markers', () => {
        let output = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            columns: 80,
            stdout: (value) => {
                output += value;
            },
        });

        renderer.render(event(1, 'output.text', { text: '# Release' }));
        expect(output).toBe('\n');
        renderer.render(event(2, 'output.text', { text: ' notes\n\nThis is **bo' }));
        expect(output).toContain('Release notes');
        expect(output).not.toContain('This is');
        renderer.render(
            event(3, 'output.text', {
                text: 'ld**, *focused*, and `safe` with [docs](https://example.com).\n\n- First\n- Second\n\n> Quote\n\n```ts\nconst ok = true\n```\n',
            })
        );
        renderer.render(event(4, 'turn.completed', {}));
        renderer.finish();

        expect(output).toMatchInlineSnapshot(`
          "
          ▌ Release notes

          This is bold, focused, and safe with docs (https://example.com).

          • First
          • Second

          │ Quote

          ┌─ ts
          │ const ok = true
          └─
          "
        `);
        expect(output).not.toContain('**');
        expect(output).not.toContain('```');
    });

    test('waits for a closing fence before streaming code with blank lines', () => {
        let output = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            stdout: (value) => {
                output += value;
            },
        });

        renderer.render(
            event(1, 'output.text', { text: '```ts\nconst first = true\n\n' })
        );
        expect(output).toBe('\n');
        renderer.render(
            event(2, 'output.text', { text: 'const second = true\n```\n' })
        );
        expect(output).toContain('const first = true');
        expect(output).toContain('const second = true');
        renderer.finish();
    });

    test('renders GFM hierarchy, tasks, tables, and code without duplicated syntax', () => {
        let output = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            columns: 52,
            stdout: (value) => {
                output += value;
            },
        });

        renderer.render(
            event(1, 'output.text', {
                text: [
                    '# Primary',
                    '',
                    '## Secondary',
                    '',
                    '### Tertiary',
                    '',
                    '- [x] Complete',
                    '- [ ] Pending',
                    '',
                    '| Feature | State |',
                    '|:--|--:|',
                    '| A deliberately long table value that wraps | ready |',
                    '',
                    '```ts',
                    'const value = true;',
                    '```',
                ].join('\n'),
            })
        );
        renderer.finish();

        expect(output).toContain('▌ Primary');
        expect(output).toContain('◆ Secondary');
        expect(output).toContain('› Tertiary');
        expect(output).toContain('✓ Complete');
        expect(output).toContain('○ Pending');
        expect(output).not.toContain('[x]');
        expect(output).not.toContain('[ ]');
        expect(output).toContain('Feature');
        expect(output).toContain('─┼─');
        expect(output).toContain('┌─ ts');
        expect(output).toContain('│ const value = true;');
        expect(output).not.toContain('```');
        for (const line of output.split('\n')) {
            expect(Bun.stringWidth(line)).toBeLessThanOrEqual(52);
        }
    });

    test('sanitizes terminal controls, unsafe links, images, and malformed input', () => {
        let output = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            stdout: (value) => {
                output += value;
            },
        });

        renderer.render(
            event(1, 'output.text', {
                text: '\u001B[31mRED\u001B[0m\u0007\u202E [unsafe](javascript:alert(1)) ![tracking](https://example.com/pixel) **unfinished',
            })
        );
        renderer.finish();

        expect(output).toContain('RED unsafe [image: tracking] **unfinished');
        expect(output).not.toContain('\u001B');
        expect(output).not.toContain('\u0007');
        expect(output).not.toContain('\u202E');
        expect(output).not.toContain('javascript:');
        expect(output).not.toContain('/pixel');
    });

    test('wraps styled human output to the configured terminal width', () => {
        let output = '';
        const renderer = createEventRenderer({
            mode: 'human',
            color: true,
            columns: 24,
            stdout: (value) => {
                output += value;
            },
        });

        renderer.render(
            event(1, 'output.text', {
                text: '**Workbench output** remains readable across narrow terminal windows and unicode 🙂 text.',
            })
        );
        renderer.finish();

        expect(output).toContain('\u001B[');
        for (const line of stripVTControlCharacters(output).split('\n')) {
            expect(Bun.stringWidth(line)).toBeLessThanOrEqual(24);
        }
    });

    test('does not apply human Markdown formatting to JSON or final modes', () => {
        let json = '';
        const machine = createEventRenderer({
            mode: 'json',
            color: true,
            stdout: (value) => {
                json += value;
            },
        });
        machine.render(event(1, 'output.text', { text: '**bold**' }));
        machine.finish();
        expect(JSON.parse(json).data.text).toBe('**bold**');
        expect(json).not.toContain('\u001B[');

        let final = '';
        const finalOnly = createEventRenderer({
            mode: 'final',
            color: true,
            stdout: (value) => {
                final += value;
            },
        });
        finalOnly.render(event(1, 'output.text', { text: '**bold**' }));
        finalOnly.finish();
        expect(final).toBe('**bold**\n');
        expect(final).not.toContain('\u001B[');
    });

    test('reports a failure in final-only mode without inventing an answer', () => {
        let stdout = '';
        let stderr = '';
        const renderer = createEventRenderer({
            mode: 'final',
            stdout: (value) => {
                stdout += value;
            },
            stderr: (value) => {
                stderr += value;
            },
        });
        renderer.render(event(1, 'run.failed', { message: 'runner unavailable' }));
        renderer.finish();

        expect(stdout).toBe('');
        expect(stderr).toBe('error: runner unavailable\n');
    });

    test('surfaces interactive authentication instructions in final-only mode', () => {
        let stdout = '';
        let stderr = '';
        const renderer = createEventRenderer({
            mode: 'final',
            stdout: (value) => {
                stdout += value;
            },
            stderr: (value) => {
                stderr += value;
            },
        });
        renderer.render(
            event(1, 'authentication.requested', {
                provider: 'openai',
                url: 'https://auth.example/device',
                instructions: 'Enter code: TEST-CODE',
            })
        );
        renderer.finish();

        expect(stdout).toBe('');
        expect(stderr).toBe(
            'Authentication required for openai.\nhttps://auth.example/device\nEnter code: TEST-CODE\n'
        );
    });
});

function event(
    sequence: number,
    type: WorkbenchEventType,
    data: Record<string, unknown>
): WorkbenchEvent {
    return {
        protocol: 0,
        run_id: 'wb_test00000000000000000000',
        sequence,
        timestamp: '2026-08-18T00:00:00.000Z',
        type,
        runner: 'opencode',
        data,
    };
}
