import { ActiveModelCatalog, ModelRouter } from '../models/index.js';
import type { ResolvedWorkbench } from '../types.js';

/** The process basics a runner may inherit independently of a package. */
const basics = new Set([
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'LANG',
    'TERM',
    'COLORTERM',
    'TZ',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'REQUESTS_CA_BUNDLE',
]);

/**
 * The names a Workbench's runner may receive: its declared variables and its
 * model routes' provider keys. Without loaded model metadata, as in an offline
 * eval calibration, no provider key is passed.
 */
export function workbenchVariableNames(workbench: ResolvedWorkbench): string[] {
    const catalog = ActiveModelCatalog.active();
    return [
        ...new Set([
            ...Object.keys(workbench.manifest.env),
            ...(catalog
                ? new ModelRouter(catalog).providerEnvironmentNames(workbench)
                : []),
        ]),
    ];
}

/** A host runner's environment: the process basics plus the allowed names. */
export function runnerEnvironment(
    environment: Record<string, string | undefined>,
    names: Iterable<string> = [],
    credential?: string
): Record<string, string | undefined> {
    const allowed = new Set(names);
    if (credential) allowed.add(credential);
    return Object.fromEntries(
        Object.entries(environment).filter(
            ([name]) => basics.has(name) || name.startsWith('LC_') || allowed.has(name)
        )
    );
}

/**
 * A container or sandbox runner's environment: only the allowed names. The
 * host's process basics describe the host, not the image, so none cross over.
 */
export function sandboxEnvironment(
    environment: Record<string, string | undefined>,
    names: Iterable<string>
): Record<string, string | undefined> {
    const allowed = new Set(names);
    return Object.fromEntries(
        Object.entries(environment).filter(([name]) => allowed.has(name))
    );
}
