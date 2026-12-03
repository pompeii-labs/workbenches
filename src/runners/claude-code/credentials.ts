/** The legacy worker credential layout, separate from native subscription sign-ins. */
export const claudeCodeCredentials = {
    file: 'claude-code/settings.json',
    apiKeyEntryType: 'api_key',
    storeFirst: false,
    providerVariables: {
        anthropic: 'ANTHROPIC_API_KEY',
        openrouter: 'OPENROUTER_API_KEY',
        vercel: 'AI_GATEWAY_API_KEY',
    },
    environment: (root: string) => ({
        WORKBENCH_CREDENTIALS_DIR: root,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: `${root.replace(/\/+$/, '')}/claude`,
    }),
    /** On a Mac the login lives in the keychain, which no container can read. */
    sharedWithContainers: (platform: NodeJS.Platform) => platform !== 'darwin',
};
