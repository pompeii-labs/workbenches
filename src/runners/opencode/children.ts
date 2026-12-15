import type { WorkbenchEventDraft } from '../../runs/events.js';
import type { ToolRecords } from '../records.js';
import { OpenCodeEventAdapter } from './events.js';
import { record, string } from './json.js';
import type { OpenCodeServer } from './server.js';

export class OpenCodeChildren {
    private readonly descendants = new Set<string>();
    private readonly adapters = new Map<string, OpenCodeEventAdapter>();

    constructor(
        private readonly server: OpenCodeServer,
        private readonly root: () => string | undefined,
        private readonly records?: ToolRecords
    ) {}

    async observe(info: Record<string, unknown> | undefined): Promise<void> {
        const id = string(info?.id);
        const parent = string(info?.parentID);
        if (id && parent && (await this.owns(parent))) this.descendants.add(id);
    }

    async owns(id: string, visited = new Set<string>()): Promise<boolean> {
        if (id === this.root() || this.descendants.has(id)) return true;
        if (visited.has(id)) return false;
        visited.add(id);
        let info: Record<string, unknown> | undefined;
        try {
            info = record(
                await this.server.requestJson(`/session/${encodeURIComponent(id)}`, {
                    method: 'GET',
                })
            );
        } catch (error) {
            if (
                error instanceof Error &&
                error.message === 'OpenCode request failed with HTTP 404'
            )
                return false;
            throw error;
        }
        const parent = string(info?.parentID);
        if (info?.id !== id || !parent || !(await this.owns(parent, visited)))
            return false;
        this.descendants.add(id);
        return true;
    }

    consume(
        type: string,
        properties: Record<string, unknown>,
        sessionId: string,
        recordTools = true
    ): WorkbenchEventDraft[] {
        if (type !== 'message.part.updated') return [];
        const part = record(properties.part);
        const partType = string(part?.type);
        if (!part || !partType || !['step-finish', 'tool'].includes(partType))
            return [];
        let adapter = this.adapters.get(sessionId);
        if (!adapter) {
            adapter = new OpenCodeEventAdapter(this.records, sessionId);
            this.adapters.set(sessionId, adapter);
        }
        return adapter
            .consume(
                {
                    type: partType === 'tool' ? 'tool_use' : 'step_finish',
                    sessionID: sessionId,
                    part,
                },
                recordTools
            )
            .events.filter((draft) => draft.type !== 'turn.completed')
            .map((draft) => {
                const id = string(draft.data.id);
                return {
                    ...draft,
                    data: {
                        ...draft.data,
                        ...(id ? { id: `${sessionId}:${id}` } : {}),
                        native_session_id: sessionId,
                    },
                };
            });
    }
}
