/**
 * Offline unit tests for the connection guard rails added in the quality pass:
 * - `sslmode` mapping is case-insensitive and rejects unknown modes
 * - `securityLevel` is validated eagerly by the constructor
 * - command timeouts are `NzTimeoutError` with a stable code
 * - the caller's config object is never mutated
 */

const { NzConnection, NzTimeoutError, isNzTimeoutError, NzProtocolError } = require('../dist/cjs/index');
const { parseConnectionString, sslModeToSecurityLevel } = require('../dist/cjs/connectionString');

const baseConfig = {
    host: 'localhost',
    port: 5480,
    database: 'DB',
    user: 'USER',
    password: 'PASSWORD',
};

describe('sslmode mapping', () => {
    test.each([
        ['disable', 'OnlyUnsecuredSession'],
        ['allow', 'PreferredUnsecured'],
        ['prefer', 'PreferredUnsecured'],
        ['require', 'OnlySecuredSession'],
        ['verify-ca', 'OnlySecuredSession'],
        ['verify-full', 'OnlySecuredSession'],
    ])('maps %s to %s', (mode, level) => {
        expect(sslModeToSecurityLevel(mode)).toBe(level);
    });

    test('accepts upper case and whitespace', () => {
        expect(sslModeToSecurityLevel('REQUIRE')).toBe('OnlySecuredSession');
        expect(sslModeToSecurityLevel(' Verify-CA ')).toBe('OnlySecuredSession');
    });

    test('rejects an unknown mode instead of ignoring it', () => {
        expect(() => sslModeToSecurityLevel('requier')).toThrow(/Invalid sslmode/);
        expect(() => parseConnectionString('nz://u:p@h/db?sslmode=requier')).toThrow(/Invalid sslmode/);
    });

    test('sslmode=require still disables certificate verification', () => {
        const config = parseConnectionString('nz://u:p@h/db?sslmode=require');
        expect(config.rejectUnauthorized).toBe(false);
        expect(config.securityLevel).toBe('OnlySecuredSession');
    });

    test('an unknown securityLevel query parameter is rejected', () => {
        expect(() => parseConnectionString('nz://u:p@h/db?securityLevel=OnlySecuredSesion')).toThrow(
            /Invalid securityLevel/
        );
    });

    test('a valid securityLevel query parameter is normalised', () => {
        expect(parseConnectionString('nz://u:p@h/db?securityLevel=onlysecuredsession').securityLevel).toBe(
            'OnlySecuredSession'
        );
    });
});

describe('constructor validation', () => {
    test('rejects a misspelled securityLevel before connecting', () => {
        expect(() => new NzConnection({ ...baseConfig, securityLevel: 'OnlySecuredSesion' })).toThrow(
            /Invalid securityLevel/
        );
    });

    test('rejects verify-full combined with rejectUnauthorized=false before connecting', () => {
        expect(() => new NzConnection({ ...baseConfig, sslMode: 'verify-full', rejectUnauthorized: false })).toThrow(
            /requires certificate validation/
        );
    });

    test('fills in the TLS policy from the security level', () => {
        const preferred = new NzConnection({ ...baseConfig, securityLevel: 'PreferredUnsecured' });
        expect(preferred.config.rejectUnauthorized).toBe(true);

        const required = new NzConnection({ ...baseConfig, securityLevel: 'OnlySecuredSession' });
        expect(required.config.rejectUnauthorized).toBe(true);

        const plain = new NzConnection({ ...baseConfig, securityLevel: 'OnlyUnsecuredSession' });
        expect(plain.config.rejectUnauthorized).toBe(false);
    });

    test('normalises a lower-case securityLevel', () => {
        const connection = new NzConnection({ ...baseConfig, securityLevel: 'ONLYSECUREDSESSION' });
        expect(connection.config.securityLevel).toBe('OnlySecuredSession');
    });

    test('does not mutate the caller config object', () => {
        const config = { ...baseConfig, securityLevel: 'onlysecuredsession' };
        const connection = new NzConnection(config);
        expect(config.securityLevel).toBe('onlysecuredsession');
        expect(connection.config.securityLevel).toBe('OnlySecuredSession');
        expect(connection.config).not.toBe(config);
    });
});

describe('NzTimeoutError', () => {
    test('keeps the historical message and adds a stable code', () => {
        const error = new NzTimeoutError();
        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe('NzTimeoutError');
        expect(error.code).toBe('NZ_TIMEOUT');
        expect(error.message).toBe('Command execution timeout');
    });

    test('can be narrowed with the exported helper', () => {
        expect(isNzTimeoutError(new NzTimeoutError())).toBe(true);
        expect(isNzTimeoutError(new Error('Command execution timeout'))).toBe(false);
        expect(isNzTimeoutError({ name: 'NzTimeoutError', code: 'NZ_TIMEOUT' })).toBe(true);
        expect(isNzTimeoutError(null)).toBe(false);
    });

    test('carries a message for connect and cancel deadlines too', () => {
        const connect = new NzTimeoutError('Connection timeout after 10 seconds');
        expect(connect.code).toBe('NZ_TIMEOUT');
        expect(connect.message).toBe('Connection timeout after 10 seconds');
        expect(isNzTimeoutError(connect)).toBe(true);
    });

    test('is exported from the package root', () => {
        expect(typeof NzTimeoutError).toBe('function');
        expect(typeof NzProtocolError).toBe('function');
    });
});

describe('object config validation', () => {
    test.each([
        ['connectionTimeout: NaN', { connectionTimeout: NaN }],
        ['connectionTimeout: Infinity', { connectionTimeout: Infinity }],
        ['connectionTimeout: -1', { connectionTimeout: -1 }],
        ['commandTimeout: NaN', { commandTimeout: NaN }],
        ['commandTimeout: -5', { commandTimeout: -5 }],
        ['port: 0', { port: 0 }],
        ['port: 70000', { port: 70000 }],
        ['port: 5480.5', { port: 5480.5 }],
    ])('rejects %s in the constructor', (_label, overrides) => {
        expect(() => new NzConnection({ ...baseConfig, ...overrides })).toThrow(RangeError);
    });

    test('accepts 0 as "no deadline" for both timeouts', () => {
        const connection = new NzConnection({ ...baseConfig, connectionTimeout: 0, commandTimeout: 0 });
        expect(connection.connectionTimeout).toBe(0);
        expect(connection.commandTimeout).toBe(0);
    });

    test('propagates commandTimeout from the config to commands', () => {
        const connection = new NzConnection({ ...baseConfig, commandTimeout: 7 });
        expect(connection.commandTimeout).toBe(7);
        expect(connection.createCommand('SELECT 1').commandTimeout).toBe(7);
    });

    test('parses commandTimeout from a connection string', () => {
        const config = parseConnectionString('nz://user:pw@host/db?commandTimeout=12');
        expect(config.commandTimeout).toBe(12);
        expect(new NzConnection(config).commandTimeout).toBe(12);
    });

    test('rejects a non-integer commandTimeout in a connection string', () => {
        expect(() => parseConnectionString('nz://user:pw@host/db?commandTimeout=1.5')).toThrow(/commandTimeout/);
    });
});

describe('NzConnection reconnect state', () => {    test('connect() clears a previous protocol fault so the instance can be reused', async () => {
        const connection = new NzConnection({ ...baseConfig, port: 1, connectionTimeout: 1 });
        connection.on('error', () => {});

        // Simulate the state left behind by a protocol fault: the old code kept
        // `_protocolFaulted` and the buffer cursors, so every later command
        // failed with "Connection protocol is invalid" even on a new session.
        connection._protocolFaulted = true;
        connection._intBufStart = 5;
        connection._intBufEnd = 9;

        // Port 1 refuses the connection; the state must be clean regardless.
        await expect(connection.connect()).rejects.toThrow();

        expect(connection._protocolFaulted).toBe(false);
        expect(connection._intBufStart).toBe(0);
        expect(connection._intBufEnd).toBe(0);
    });

    test('connect() rejects a second call on an already open connection', async () => {
        const connection = new NzConnection(baseConfig);
        connection._connected = true;

        await expect(connection.connect()).rejects.toThrow(/already open/i);
    });
});
