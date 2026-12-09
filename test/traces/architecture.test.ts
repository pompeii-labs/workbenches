import { expect, test } from 'bun:test';
import ts from 'typescript';

test('native trace operations belong to the shared base class', async () => {
    const root = `${import.meta.dir}/../../src`;
    const files = [
        ...Array.from(new Bun.Glob('traces/*.ts').scanSync(root)),
        ...Array.from(new Bun.Glob('runners/*/trace.ts').scanSync(root)),
    ];
    const exportedFunctions: string[] = [];
    const protectedMethods: string[] = [];
    for (const file of files) {
        const source = ts.createSourceFile(
            file,
            await Bun.file(`${root}/${file}`).text(),
            ts.ScriptTarget.Latest,
            true
        );
        for (const statement of source.statements) {
            if (
                ts.isFunctionDeclaration(statement) &&
                statement.modifiers?.some(
                    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
                )
            ) {
                exportedFunctions.push(`${file}:${statement.name?.text}`);
            }
            if (
                file !== 'traces/native.ts' ||
                !ts.isClassDeclaration(statement) ||
                statement.name?.text !== 'NativeTrace'
            )
                continue;
            for (const member of statement.members) {
                if (
                    ts.isMethodDeclaration(member) &&
                    ts.isIdentifier(member.name) &&
                    member.modifiers?.some(
                        (modifier) => modifier.kind === ts.SyntaxKind.ProtectedKeyword
                    )
                ) {
                    protectedMethods.push(member.name.text);
                }
            }
        }
    }
    expect(exportedFunctions).toEqual([]);
    expect(files).not.toContain('traces/record.ts');
    expect(protectedMethods).toEqual(
        expect.arrayContaining([
            'record',
            'entries',
            'text',
            'number',
            'duration',
            'usage',
            'jsonLines',
            'missing',
            'sessionFile',
        ])
    );
});
