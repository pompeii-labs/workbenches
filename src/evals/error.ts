export class WorkbenchError extends Error {
    constructor(
        readonly code: string,
        message: string
    ) {
        super(`${code}: ${message}`);
        this.name = 'WorkbenchError';
    }
}
