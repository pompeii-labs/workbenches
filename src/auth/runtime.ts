/** Native CLI sign-in is deliberately limited to persistent local runtimes. */
export function assertNativeRuntime(runtime: string): void {
    if (runtime === 'e2b' || runtime === 'daytona')
        throw new Error(
            'Native sign-in in a sandbox is a workbenches.dev feature. Use a key: wb auth key <provider>.'
        );
}

export function nativeRuntime(runtime: string): boolean {
    return runtime === 'local' || runtime === 'docker';
}
