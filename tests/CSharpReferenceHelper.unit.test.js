/**
 * Offline tests for the C# reference comparison helper.
 *
 * The CP437 rule exists because the reference driver decodes NVARCHAR as CP437
 * on this host. It must accept exactly that transcode and nothing else — a rule
 * that is too broad would hide real decoding regressions in the Node driver.
 */

const { checkCell } = require('./helpers/csharpReference');

describe('C# reference equivalence rules', () => {
    test('accepts the CP437-mangled NVARCHAR value', () => {
        // `Zażółć` decoded as CP437 by the C# reference.
        expect(checkCell('Zażółć', 'Za┼╝├│┼é─ç')).toBe('C# reference decoded UTF-8 as CP437');
    });

    test('does not accept the inverse direction', () => {
        // Only the C# side is allowed to be the mangled one.
        expect(checkCell('Za┼╝├│┼é─ç', 'Zażółć')).toBeUndefined();
    });

    test('still rejects a genuine difference', () => {
        expect(checkCell('Zażółć', 'Zażółc')).toBeUndefined();
        expect(checkCell('Zażółć', 'Zażółć!')).toBeUndefined();
    });

    test('rejects an ASCII-only mismatch', () => {
        expect(checkCell('abc', 'abd')).toBeUndefined();
        expect(checkCell('', 'x')).toBeUndefined();
    });

    test('rejects latin1 mojibake, which is a different bug', () => {
        expect(checkCell('Zażółć', 'ZaÃ¿Ã³Å‚Ä‡')).toBeUndefined();
    });

    test('accepts the established empty-string vs null quirk', () => {
        expect(checkCell(null, '')).toBe('empty-string vs null (C# reference quirk)');
        expect(checkCell('', null)).toBe('empty-string vs null (C# reference quirk)');
    });

    test('treats identical values as equal', () => {
        expect(checkCell('Zażółć', 'Zażółć')).toBeNull();
        expect(checkCell(42, 42)).toBeNull();
    });
});
