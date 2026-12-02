/**
 * Offline tests for the external-table path sandbox.
 *
 * The server names the import/export file in the protocol message, so these
 * checks are what keeps a misconfigured or hostile appliance from reading or
 * overwriting arbitrary files on the client.
 */

const path = require('node:path');
const { ExternalTableHandler } = require('../dist/cjs/external/ExternalTableHandler');

const SANDBOX = path.resolve('/srv/nz');

function handlerWith(sandbox) {
    const io = {
        readBytes: async () => Buffer.alloc(0),
        readInt32: async () => 0,
        write: async () => {},
        emit: () => true,
        getExportStream: () => null,
        setExportStream: () => {},
        hasImportStream: () => false,
        getImportStream: () => {
            throw new Error('not used');
        },
    };
    return new ExternalTableHandler(io, sandbox);
}

describe('ExternalTableHandler path sandbox', () => {
    test('accepts a file directly inside the sandbox', () => {
        const handler = handlerWith({ exportDirectory: SANDBOX, logDirectory: SANDBOX });
        expect(() => handler._assertWithinSandbox(path.join(SANDBOX, 'data.csv'), 'dir', SANDBOX)).not.toThrow();
    });

    test('accepts a file in a nested directory', () => {
        const handler = handlerWith({});
        expect(() =>
            handler._assertWithinSandbox(path.join(SANDBOX, 'sub', 'data.csv'), 'dir', SANDBOX)
        ).not.toThrow();
    });

    test('rejects a parent-directory escape', () => {
        const handler = handlerWith({});
        expect(() => handler._assertWithinSandbox(path.join(SANDBOX, '..', 'etc', 'passwd'), 'dir', SANDBOX)).toThrow(
            /escapes the configured sandbox/
        );
    });

    test('rejects a sibling directory sharing the sandbox prefix', () => {
        // /srv/nz-evil must not pass just because it starts with the same text.
        const handler = handlerWith({});
        expect(() => handler._assertWithinSandbox(path.resolve('/srv/nz-evil/data.csv'), 'dir', SANDBOX)).toThrow(
            /escapes the configured sandbox/
        );
    });

    test('rejects an absolute path outside the sandbox', () => {
        const handler = handlerWith({});
        expect(() => handler._assertWithinSandbox(path.resolve('/tmp/data.csv'), 'dir', SANDBOX)).toThrow(
            /escapes the configured sandbox/
        );
    });

    test('rejects a relative path that resolves outside the sandbox', () => {
        const handler = handlerWith({});
        expect(() => handler._assertWithinSandbox('data.csv', 'dir', SANDBOX)).toThrow(/escapes the configured sandbox/);
    });

    test('keeps the historical behaviour when no sandbox is configured', () => {
        const handler = handlerWith({});
        expect(() => handler._assertWithinSandbox(path.resolve('/etc/passwd'), 'dir', undefined)).not.toThrow();
        expect(() => handler._assertWithinSandbox(path.resolve('/etc/passwd'), 'dir', '')).not.toThrow();
    });

    test('names the option to change in the error', () => {
        const handler = handlerWith({});
        expect(() =>
            handler._assertWithinSandbox(path.resolve('/tmp/x'), 'externalTableImportDirectory', SANDBOX)
        ).toThrow(/externalTableImportDirectory/);
        expect(() =>
            handler._assertWithinSandbox(path.resolve('/tmp/x'), 'externalTableLogDirectory', SANDBOX)
        ).toThrow(/externalTableLogDirectory/);
    });

    test('resolves Windows drive-relative paths safely', () => {
        if (process.platform !== 'win32') return;
        const winSandbox = path.resolve('C:\\sandbox');
        const handler = handlerWith({});
        expect(() => handler._assertWithinSandbox('C:\\sandbox\\data.csv', 'dir', winSandbox)).not.toThrow();
        expect(() => handler._assertWithinSandbox('C:\\Windows\\System32\\drivers\\etc\\hosts', 'dir', winSandbox)).toThrow(
            /escapes the configured sandbox/
        );
    });
});
