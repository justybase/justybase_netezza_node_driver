/**
 * Offline unit tests for client-side SQL parameter escaping / substitution.
 */

const {
    escapeLiteral,
    substituteParameters,
} = require('../dist/cjs/protocol/sqlParameters');

describe('escapeLiteral', () => {
    test('null and undefined become NULL', () => {
        expect(escapeLiteral(null)).toBe('NULL');
        expect(escapeLiteral(undefined)).toBe('NULL');
    });

    test('booleans use t/f literals', () => {
        expect(escapeLiteral(true)).toBe("'t'");
        expect(escapeLiteral(false)).toBe("'f'");
    });

    test('numbers and bigints are unquoted', () => {
        expect(escapeLiteral(42)).toBe('42');
        expect(escapeLiteral(3.14)).toBe('3.14');
        expect(escapeLiteral(10n)).toBe('10');
    });

    test('rejects non-finite numbers', () => {
        expect(() => escapeLiteral(NaN)).toThrow(TypeError);
        expect(() => escapeLiteral(Infinity)).toThrow(TypeError);
    });

    test('strings escape single quotes', () => {
        expect(escapeLiteral("O'Reilly")).toBe("'O''Reilly'");
        expect(escapeLiteral('plain')).toBe("'plain'");
    });

    test('dates use historical UTC formatting', () => {
        const d = new Date('2024-06-15T12:30:45.123Z');
        expect(escapeLiteral(d)).toBe("'2024-06-15 12:30:45'");
    });

    test('rejects invalid dates', () => {
        expect(() => escapeLiteral(new Date('invalid'))).toThrow(TypeError);
    });

    test('buffers use the Netezza binary literal', () => {
        // Netezza accepts x'..' and rejects PostgreSQL's E'\\x..' escape.
        expect(escapeLiteral(Buffer.from([0xab, 0xcd]))).toBe("x'abcd'");
        expect(escapeLiteral(Buffer.alloc(0))).toBe("x''");
    });

    test('rejects strings containing NUL', () => {
        // The query packet is NUL-terminated, so an embedded NUL would
        // truncate the statement on the wire.
        expect(() => escapeLiteral('ab\u0000cd')).toThrow(TypeError);
        expect(() => escapeLiteral('\u0000')).toThrow(TypeError);
    });

    test('rejects unsupported object types', () => {
        expect(() => escapeLiteral({ a: 1 })).toThrow(TypeError);
        expect(() => escapeLiteral([1, 2])).toThrow(TypeError);
    });
});

describe('substituteParameters', () => {
    test('returns sql unchanged when params empty', () => {
        expect(substituteParameters('SELECT $1', [])).toBe('SELECT $1');
        expect(substituteParameters('SELECT 1', null)).toBe('SELECT 1');
    });

    test('replaces $1, $2 placeholders', () => {
        expect(substituteParameters('SELECT $1, $2', ['a', 2])).toBe("SELECT 'a', 2");
    });

    test('leaves unmatched placeholders unchanged', () => {
        expect(substituteParameters('SELECT $1, $3', ['x'])).toBe("SELECT 'x', $3");
    });

    test('supports repeated placeholder references', () => {
        expect(substituteParameters('SELECT $1 || $1', ['ab'])).toBe("SELECT 'ab' || 'ab'");
    });

    test('does not replace placeholders inside a complete string literal', () => {
        // A backslash does not escape the closing quote, so this is one
        // complete literal followed by a real `$1`.
        const sql = "SELECT 'a\\b', $1";
        expect(substituteParameters(sql, ['value'])).toBe("SELECT 'a\\b', 'value'");
    });

    test('a backslash before a quote still closes the literal', () => {
        // The old lexer skipped `\'` as an escape and swallowed the `$2` that
        // Netezza sees outside the literal. The server treats `'escaped \'` as
        // a closed string, so `$2` must be substituted.
        const sql = "SELECT 'escaped \\', $2";
        expect(substituteParameters(sql, ['value', 'other'])).toBe("SELECT 'escaped \\', 'other'");
    });

    test('treats a backslash as an ordinary character in a string', () => {
        // 'C:\' is a valid literal for Netezza; the quote closes it. A `$1`
        // after it is a real placeholder, not part of the string.
        expect(substituteParameters("SELECT 'C:\\', $1", ['x'])).toBe("SELECT 'C:\\', 'x'");
        expect(substituteParameters("SELECT 'a\\b', $1", ['x'])).toBe("SELECT 'a\\b', 'x'");
    });

    test('nests block comments like the server', () => {
        // Netezza nests block comments, so the first `*/` does not end the
        // outer comment. A placeholder after the inner close is still inside.
        const sql = 'SELECT 1 /* outer /* inner */ $1 */ , $1';
        expect(substituteParameters(sql, ['value'])).toBe("SELECT 1 /* outer /* inner */ $1 */ , 'value'");
    });

    test('handles unterminated block comments', () => {
        expect(substituteParameters('SELECT 1 /* $1', ['x'])).toBe('SELECT 1 /* $1');
    });

    test('does not replace placeholders inside quoted identifiers or comments', () => {
        const sql = 'SELECT "$1", $1 /* $2 */ -- $2\n, $2';
        expect(substituteParameters(sql, ['first', 'second'])).toBe(
            'SELECT "$1", \'first\' /* $2 */ -- $2\n, \'second\''
        );
    });

    test('preserves dollar-quoted procedural bodies', () => {
        const sql = 'SELECT $$BEGIN RETURN $1; END$$, $1';
        expect(substituteParameters(sql, ['value'])).toBe("SELECT $$BEGIN RETURN $1; END$$, 'value'");
    });
});
