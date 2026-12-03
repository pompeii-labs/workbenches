import { defineCommand } from 'citty';
import { authKeyCommand } from './authkey.js';
import { authSignInCommand } from './authsignin.js';
import { authStatusCommand } from './authstatus.js';

export const authCommand = defineCommand({
    meta: {
        name: 'auth',
        description: 'Save provider keys and inspect run authentication.',
    },
    subCommands: {
        key: authKeyCommand,
        status: authStatusCommand,
        signin: authSignInCommand,
    },
});
