import type { ResolvedWorkbench } from '../../types.js';
import { selectedRuntime } from '../../workbench/runtimes.js';
import type { EvalCase, EvalDefinition } from './contracts.js';
import { WorkbenchError } from './error.js';

const baseTag = '1.0.0';

/** Owns the platform-only image policy and per-case selection for the plain arm. */
export class EvalPlainImage {
    constructor(
        private readonly workbench: ResolvedWorkbench,
        private readonly definition?: EvalDefinition
    ) {}

    static validate(value: unknown, runner?: string): string {
        const match =
            typeof value === 'string'
                ? /^images\.workbenches\.dev\/base\/([a-z0-9]+(?:-[a-z0-9]+)*)(?::v?\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?|@sha256:[a-f0-9]{64})$/.exec(
                      value
                  )
                : null;
        if (
            !match ||
            (runner && match[1] !== runner && !match[1]?.startsWith(`${runner}-`))
        )
            throw new WorkbenchError(
                'EVAL_PLAIN_IMAGE_UNSUPPORTED',
                'Custom plain images are not supported yet; use a versioned platform base image matching the Workbench runner.'
            );
        return String(value);
    }

    reference(entry?: EvalCase): string | undefined {
        const image =
            entry?.compare?.image ??
            (this.definition?.compare ? this.definition.compare.image : undefined);
        if (selectedRuntime(this.workbench).name === 'local') {
            if (image !== undefined)
                throw new WorkbenchError(
                    'EVAL_PLAIN_IMAGE_UNSUPPORTED',
                    'compare.image is not supported on the local runtime; the comparison measures expertise only, not the runtime.'
                );
            return undefined;
        }
        return EvalPlainImage.validate(
            image ??
                `images.workbenches.dev/base/${this.workbench.manifest.runner}:${baseTag}`,
            this.workbench.manifest.runner
        );
    }

    apply(
        workbench: ResolvedWorkbench,
        entry?: EvalCase,
        pinned?: string
    ): ResolvedWorkbench {
        const image = pinned ?? this.reference(entry);
        if (!image) return workbench;
        const { name, class: machineClass } = selectedRuntime(this.workbench);
        const { docker: _docker, image: _image, ...manifest } = workbench.manifest;
        return {
            ...workbench,
            manifest: {
                ...manifest,
                runtimes: {
                    [name]: { image, ...(machineClass ? { class: machineClass } : {}) },
                },
                ...(manifest.runtime ? { image } : {}),
            },
        };
    }
}
