import { expect, test } from 'bun:test';
import { RunEvents, type WorkbenchEvent } from '../../src/runs/events.js';

test('selected stored credentials cannot reach normalized events or their returned payload', async () => {
    const received: WorkbenchEvent[] = [];
    const events = new RunEvents({
        runId: 'wb_fixture',
        runner: 'fixture',
        onEvent: (event) => {
            received.push(event);
        },
    });
    events.protect('placeholder-private-key');
    const data = {
        message: 'failure: placeholder-private-key',
        nested: ['placeholder-private-key'],
    };
    const emitted = await events.emit('run.failed', data);
    expect(emitted.data).toEqual({
        message: 'failure: [REDACTED]',
        nested: ['[REDACTED]'],
    });
    expect(received[0]).toEqual(emitted);
    expect(data.message).toBe('failure: placeholder-private-key');
    expect(JSON.stringify(received)).not.toContain('placeholder-private-key');
});
