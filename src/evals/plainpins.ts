import { ImageDigests, pinnedImage } from '../runtimes/daytona/digests.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import type { EvalCase } from './core/contracts.js';
import { WorkbenchError } from './core/error.js';
import type { EvalPin } from './core/result.js';
import type { EvalExecutionDependencies } from './execution.js';
import { EvalGradingRuntime } from './grading.js';
import type { EvalPackage } from './package.js';
import { EvalWorkspace } from './workspace.js';

/** Resolves each selected plain image once before any trial starts. */
export class EvalPlainPins {
    constructor(
        private readonly packages: Pick<
            EvalPackage,
            'arm' | 'plainReference' | 'pinPlainImage'
        >,
        private readonly dependencies: EvalExecutionDependencies
    ) {}

    async resolve(cases: EvalCase[]): Promise<NonNullable<EvalPin['plain_images']>> {
        const pins: NonNullable<EvalPin['plain_images']> = [];
        for (const entry of cases) {
            const reference = this.packages.plainReference(entry);
            if (!reference || pins.some((pin) => pin.reference === reference)) continue;
            const digest = await (
                this.dependencies.images ?? new ImageDigests(fetch, 30000)
            ).resolve(reference);
            if (!/^sha256:[a-f0-9]{64}$/.test(digest))
                throw new WorkbenchError(
                    'EVAL_PIN_MISSING',
                    'Could not resolve an immutable plain image digest'
                );
            const image = pinnedImage(reference, digest);
            this.packages.pinPlainImage(reference, image);
            const workbench = this.packages.arm('plain', entry);
            const workspace = new EvalWorkspace();
            const grading = new EvalGradingRuntime(
                this.dependencies.runtimes.resolve(selectedRuntime(workbench).name)
            );
            try {
                await grading.prepare(
                    workbench,
                    await workspace.create(),
                    this.dependencies.environment,
                    this.dependencies.runners
                        .resolve(workbench.manifest.runner)
                        .runtimeContract(),
                    workspace.baselineDirectory
                );
                const runtimeImage = grading.runtime.preparation?.immutableReference;
                if (!runtimeImage)
                    throw new WorkbenchError(
                        'EVAL_PIN_MISSING',
                        'Runtime did not pin the plain image'
                    );
                pins.push({ reference, image, runtime_image: runtimeImage });
            } finally {
                try {
                    await grading.cleanup();
                } finally {
                    await workspace.cleanup();
                }
            }
        }
        return pins;
    }
}
