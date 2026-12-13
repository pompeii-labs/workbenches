import type { ResolvedWorkbench } from '../types.js';
import { declaredRuntimeNames, withRuntime } from '../workbench/runtimes.js';
import { WorkbenchError } from './core/error.js';

/** Selects an author-machine runtime for CLI evaluations, before preparation. */
export function evalRuntime<T extends ResolvedWorkbench>(
    workbench: T,
    name?: string
): T {
    if (name === 'e2b' || name === 'daytona') throw unsupportedRuntime();
    if (name !== undefined) return withRuntime(workbench, name);
    const supported = declaredRuntimeNames(workbench.manifest).find(
        (runtime) => runtime === 'local' || runtime === 'docker'
    );
    if (!supported) throw unsupportedRuntime();
    return withRuntime(workbench, supported);
}

function unsupportedRuntime(): WorkbenchError {
    return new WorkbenchError(
        'EVAL_RUNTIME_UNSUPPORTED',
        'Evals run locally or in Docker, never in E2B or Daytona. Declare a local or docker runtime, select one with --runtime, or use --cloud to run on workbenches.dev.'
    );
}
