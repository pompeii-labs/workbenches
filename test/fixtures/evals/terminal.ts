import { runCommand } from 'citty';
import { workbenchCommand } from '../../../src/cli.js';
import { ModelCatalog } from '../../../src/models/catalog.js';
import { workbenchHome } from '../../../src/storage.js';

Object.defineProperty(process.stdout, 'isTTY', { value: true });
Object.defineProperty(process.stderr, 'isTTY', { value: true });
delete process.env.NO_COLOR;
await new ModelCatalog({ home: workbenchHome() }).loadCached();
await runCommand(workbenchCommand, { rawArgs: process.argv.slice(2) });
