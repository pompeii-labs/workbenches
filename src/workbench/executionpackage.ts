import { cp, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { ResolvedWorkbench, WorkbenchRuntimeConfig } from '../types.js';
import { PackagePartition } from './packagepartition.js';

/** Owns a run-only package copy without the root eval set. */
export class ExecutionPackage {
    private directory: string | undefined;

    async stage(workbench: ResolvedWorkbench): Promise<ResolvedWorkbench> {
        if (
            !(await lstat(join(workbench.packageDirectory, 'evals')).catch(
                () => undefined
            ))
        )
            return workbench;
        this.directory = await mkdtemp(join(tmpdir(), 'workbench-package-'));
        const destination = join(this.directory, 'package');
        await cp(workbench.packageDirectory, destination, {
            recursive: true,
            filter: (path) =>
                !PackagePartition.isEval(relative(workbench.packageDirectory, path)),
        });
        const remap = (path: string) => {
            const suffix = relative(workbench.packageDirectory, path);
            return suffix === '..' || suffix.startsWith('../') || isAbsolute(suffix)
                ? path
                : join(destination, suffix);
        };
        const image = (
            value: NonNullable<WorkbenchRuntimeConfig['image']>
        ): NonNullable<WorkbenchRuntimeConfig['image']> =>
            typeof value === 'string'
                ? value
                : {
                      ...value,
                      build: relative(
                          destination,
                          remap(resolve(workbench.packageDirectory, value.build))
                      ),
                      context:
                          relative(
                              destination,
                              remap(
                                  resolve(
                                      workbench.packageDirectory,
                                      value.context ?? '.'
                                  )
                              )
                          ) || '.',
                  };
        const runtimes = workbench.manifest.runtimes
            ? Object.fromEntries(
                  Object.entries(workbench.manifest.runtimes).map(([name, runtime]) => [
                      name,
                      runtime.image === undefined
                          ? runtime
                          : { ...runtime, image: image(runtime.image) },
                  ])
              )
            : undefined;
        return {
            ...workbench,
            originalPackageDirectory: workbench.packageDirectory,
            manifest: {
                ...workbench.manifest,
                ...(runtimes ? { runtimes } : {}),
                ...(workbench.manifest.image
                    ? { image: image(workbench.manifest.image) }
                    : {}),
            },
            packageDirectory: destination,
            manifestPath: remap(workbench.manifestPath),
            instructionsPath: remap(workbench.instructionsPath),
            ...(workbench.runnerConfigPath
                ? { runnerConfigPath: remap(workbench.runnerConfigPath) }
                : {}),
            skills: workbench.skills.map((skill) => ({
                ...skill,
                directory: remap(skill.directory),
                manifestPath: remap(skill.manifestPath),
            })),
        };
    }

    async cleanup(): Promise<void> {
        if (this.directory) await rm(this.directory, { recursive: true, force: true });
    }
}
