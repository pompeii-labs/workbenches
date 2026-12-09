import { expect, test } from 'bun:test';
import { stripVTControlCharacters } from 'node:util';
import { displayText } from '../../src/runners/text.js';

test('storage-free target display keeps the existing terminal control policy', () => {
    const esc = String.fromCharCode(27);
    const bell = String.fromCharCode(7);
    const csi = String.fromCharCode(155);
    const terminator = String.fromCharCode(156);
    const commands = [
        'printf hello',
        `${esc}[31mred${esc}[0m`,
        `${esc}]0;title${bell}hello`,
        `${esc}]0;title${esc}\\hello`,
        `${esc}]0;title${terminator}hello`,
        `${csi}31mred${csi}0m`,
        `hello${esc}[2J${esc}[Hworld`,
        `a${String.fromCharCode(0)}b\nc\td\r`,
        `${esc}]8;;https://example.test${bell}link${esc}]8;;${bell}`,
    ];
    for (const command of commands) {
        const expected = Array.from(stripVTControlCharacters(command))
            .filter((character) => {
                const code = character.charCodeAt(0);
                return (
                    code === 9 ||
                    code === 10 ||
                    code === 13 ||
                    (code >= 32 && !(code >= 127 && code <= 159))
                );
            })
            .join('')
            .replace(/\s+/gu, ' ');
        expect(displayText(command)).toBe(expected);
    }
});
