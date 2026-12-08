/**
 * Offline unit tests for the opt-in `sendClientOsUser` disclosure.
 *
 * Netezza has no handshake field for the client OS account: the server copies
 * the text after `OS Username: ` out of a statement into
 * `_V_SESSION.CLIENT_OS_USERNAME`. The ODBC driver and the C# driver both send
 * that statement on connect; this driver only does so when asked, because it
 * discloses the local account name.
 */

const { parseConnectionString } = require('../dist/cjs/connectionString');
const { NzConnection } = require('../dist/cjs/NzConnection');
const {
    buildClientInfoStatement,
    detectOsUser,
    MARKER_CLIENT_TYPES,
    assertClientOsUserSupported,
} = require('../dist/cjs/clientInfo');

describe('buildClientInfoStatement', () => {
    test('matches the statement shape the ODBC and C# drivers send', () => {
        const sql = buildClientInfoStatement('test-user');
        expect(sql.startsWith('select version(), ')).toBe(true);
        expect(sql).toContain("'ODBC Client Version: nz-node'");
        expect(sql).toContain("'64-bit'");
        expect(sql).toContain(`'OS Platform: ${process.platform}'`);
        expect(sql.endsWith("'OS Username: test-user'")).toBe(true);
    });

    test('is a single statement with no comment syntax', () => {
        // The server reads the value up to the closing quote, so a newline or
        // comment terminator would end up in the column.
        const sql = buildClientInfoStatement('test-user');
        expect(sql).not.toContain('\n');
        expect(sql).not.toContain('--');
        expect(sql).not.toContain('/*');
    });

    test('carries the supplied account verbatim', () => {
        expect(buildClientInfoStatement('DOMAIN\\user')).toContain(
            "'OS Username: DOMAIN\\user'"
        );
    });
});

describe('detectOsUser', () => {
    test('returns a non-empty account in a normal environment', () => {
        expect(typeof detectOsUser()).toBe('string');
        expect(detectOsUser().length).toBeGreaterThan(0);
    });

    test('prefers USERNAME over USER on Windows-style environments', () => {
        const original = { USERNAME: process.env.USERNAME, USER: process.env.USER };
        try {
            process.env.USERNAME = 'win-user';
            process.env.USER = 'posix-user';
            expect(detectOsUser()).toBe('win-user');
        } finally {
            for (const [key, value] of Object.entries(original)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });
});

describe('sendClientOsUser option', () => {
    test('is off when not configured', () => {
        const cfg = parseConnectionString('netezza://u:p@h/db');
        expect(cfg.sendClientOsUser).toBeUndefined();
    });

    test('parses the camelCase and snake_case spellings', () => {
        expect(
            parseConnectionString('netezza://u:p@h/db?sendClientOsUser=true').sendClientOsUser
        ).toBe(true);
        expect(
            parseConnectionString('netezza://u:p@h/db?send_client_os_user=false')
                .sendClientOsUser
        ).toBe(false);
    });

    test('refuses an unparsable value instead of guessing', () => {
        expect(() =>
            parseConnectionString('netezza://u:p@h/db?sendClientOsUser=maybe')
        ).toThrow(/sendClientOsUser/);
    });

    test('is independent of clientMetadata', () => {
        const cfg = parseConnectionString(
            'netezza://u:p@h/db?clientMetadata=false&sendClientOsUser=true'
        );
        expect(cfg.clientMetadata).toBe(false);
        expect(cfg.sendClientOsUser).toBe(true);
    });
});

describe('assertClientOsUserSupported', () => {
    test('accepts every type the appliance parses', () => {
        for (const clientType of MARKER_CLIENT_TYPES) {
            expect(() => assertClientOsUserSupported(true, clientType)).not.toThrow();
        }
    });

    test("rejects this driver's default type 15", () => {
        // The server maps 15 to "unknown" and never scrapes the marker, so
        // opting in would silently leave the column empty.
        expect(() => assertClientOsUserSupported(true, 15)).toThrow(RangeError);
        expect(() => assertClientOsUserSupported(true, 15)).toThrow(/15/);
    });

    test('rejects other non-SQL types', () => {
        for (const clientType of [0, 1, 4, 5, 6, 7, 8, 10, 14, 16]) {
            expect(() => assertClientOsUserSupported(true, clientType)).toThrow(RangeError);
        }
    });

    test('is a no-op when the option is off or absent', () => {
        expect(() => assertClientOsUserSupported(false, 15)).not.toThrow();
        expect(() => assertClientOsUserSupported(undefined, 15)).not.toThrow();
    });

    test('NzConnection refuses to construct, before opening a socket', () => {
        expect(() => new NzConnection({
            host: 'h', database: 'd', user: 'u', password: 'p',
            sendClientOsUser: true,
        })).toThrow(RangeError);

        expect(() => new NzConnection({
            host: 'h', database: 'd', user: 'u', password: 'p',
            clientType: 13, sendClientOsUser: true,
        })).not.toThrow();
    });
});
