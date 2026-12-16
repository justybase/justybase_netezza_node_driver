/**
 * Offline security tests for the external-table transfer gate: kill switch,
 * SQL/path matching, direction checks, log confinement and refusal semantics.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { ExternalTableHandler } = require('../dist/cjs/external/ExternalTableHandler');
const { ExternalTableContext } = require('../dist/cjs/external/ExternalTableContext');
const { ExternalTableRefusedException } = require('../dist/cjs/errors/ExternalTableRefusedException');
const { NzConnection } = require('../dist/cjs/NzConnection');
const { parseConnectionString } = require('../dist/cjs/connectionString');
const { ExtabSock } = require('../dist/cjs/protocol/constants');

function int32(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value, 0);
    return buffer;
}

function importInput(filename, bufSize = 64) {
    return Buffer.concat([
        Buffer.alloc(8),
        Buffer.from(`${filename}\0`, 'utf8'),
        int32(1),
        int32(1),
        int32(bufSize),
    ]);
}

function exportStartInput(filename) {
    const name = Buffer.from(filename, 'utf8');
    return Buffer.concat([Buffer.alloc(4), Buffer.alloc(10), Buffer.alloc(16), int32(name.length), name]);
}

function logInput(logDirectory, filename, logType, chunks = [Buffer.from('log data\n')]) {
    const dirBytes = Buffer.from(logDirectory, 'utf8');
    const parts = [
        Buffer.alloc(4), // shared backend header
        int32(dirBytes.length + 1),
        dirBytes,
        Buffer.from([0]),
        Buffer.from(`${filename}\0`, 'utf8'),
        int32(logType),
    ];
    for (const chunk of chunks) {
        parts.push(int32(chunk.length), chunk);
    }
    parts.push(int32(0));
    return Buffer.concat(parts);
}

function exportDataInput(chunks = [Buffer.from('payload')]) {
    const parts = [Buffer.alloc(8)];
    for (const chunk of chunks) {
        parts.push(int32(ExtabSock.DATA), int32(chunk.length), chunk);
    }
    parts.push(int32(ExtabSock.DONE));
    return Buffer.concat(parts);
}

function createIo(input, options = {}) {
    let offset = 0;
    let readBytesCalls = 0;
    const writes = [];
    return {
        writes,
        get readBytesCalls() {
            return readBytesCalls;
        },
        readBytes: async (length) => {
            readBytesCalls++;
            if (options.trackReads) options.trackReads(length);
            const value = input.subarray(offset, offset + length);
            offset += length;
            return value;
        },
        readInt32: async () => {
            const value = input.readInt32BE(offset);
            offset += 4;
            return value;
        },
        write: async (data) => {
            writes.push(Buffer.from(data));
        },
        emit: () => true,
        getExportStream: () => options.exportStream || null,
        setExportStream: () => {},
        hasImportStream: (id) => Boolean(options.importStreams && options.importStreams[id]),
        getImportStream: (id) => options.importStreams[id],
    };
}

function contextFor(sql, options = {}) {
    return ExternalTableContext.forStatement(options, sql);
}

const loadSql = (file) =>
    `INSERT INTO TARGET SELECT * FROM EXTERNAL '${file.replace(/'/g, "''")}' ` +
    "USING (REMOTESOURCE 'jdbc' DELIMITER '|')";
const unloadSql = (file) =>
    `CREATE EXTERNAL TABLE '${file.replace(/'/g, "''")}' USING (REMOTESOURCE 'jdbc') AS SELECT 1`;

function newTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'nz-extab-security-'));
}

function removeTree(dir) {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // best effort
    }
}

function expectRefused(error, pattern) {
    expect(error).toBeInstanceOf(ExternalTableRefusedException);
    expect(error.code).toBe('08006');
    expect(error.message).toContain('Refusing a server-requested external-table file transfer');
    expect(error.message).toContain('reconnect is required');
    if (pattern) expect(error.message).toMatch(pattern);
}

describe('external-table transfer authorization', () => {
    test('kill switch refuses every transfer before reading its payload', async () => {
        const sql = loadSql('C:\\data\\a.csv');
        const disabled = contextFor(sql, { externalTableTransfers: false, localDataDir: 'C:\\data' });
        expect(disabled.permitsTransfers()).toBe(false);

        const importIo = createIo(importInput('C:\\data\\a.csv'));
        await expect(new ExternalTableHandler(importIo, disabled).handleImport()).rejects.toThrow(
            /externalTableTransfers=false/
        );
        expect(importIo.readBytesCalls).toBe(0);

        const exportIo = createIo(exportStartInput('C:\\data\\out.dat'));
        await expect(new ExternalTableHandler(exportIo, disabled).handleExportStart()).rejects.toThrow(
            /externalTableTransfers=false/
        );
        expect(exportIo.readBytesCalls).toBe(0);

        const logIo = createIo(logInput('C:\\data', 'nz', 1));
        await expect(new ExternalTableHandler(logIo, disabled).handleLogMessage()).rejects.toThrow(
            /externalTableTransfers=false/
        );
        expect(logIo.readBytesCalls).toBe(0);
    });

    test('a statement without EXTERNAL + REMOTESOURCE permits no transfer', async () => {
        const context = contextFor('SELECT 1', { localDataDir: 'C:\\data' });
        const io = createIo(importInput('C:\\data\\a.csv'));
        let error;
        try {
            await new ExternalTableHandler(io, context).handleImport();
        } catch (err) {
            error = err;
        }
        expectRefused(error, /did not name an EXTERNAL table with REMOTESOURCE/);
        expect(io.readBytesCalls).toBe(0);
    });

    test('load request for a path the statement did not name is refused before sending client version', async () => {
        const context = contextFor(loadSql('C:\\data\\declared.csv'), {
            localDataDir: 'C:\\data',
        });
        const io = createIo(importInput('C:\\data\\other.csv'));
        let error;
        try {
            await new ExternalTableHandler(io, context).handleImport();
        } catch (err) {
            error = err;
        }
        expectRefused(error, /did not name as a load source/);
        expect(io.writes).toEqual([]);
    });

    test('direction is enforced: a load statement cannot authorize an unload target', async () => {
        const context = contextFor(loadSql('C:\\data\\a.csv'), { localDataDir: 'C:\\data' });
        const io = createIo(exportStartInput('C:\\data\\a.csv'));
        let error;
        try {
            await new ExternalTableHandler(io, context).handleExportStart();
        } catch (err) {
            error = err;
        }
        expectRefused(error, /did not name as an unload target/);
        expect(io.writes).toEqual([]);
    });

    test('U without a preceding u is refused', async () => {
        const context = contextFor(unloadSql('C:\\data\\out.dat'), { localDataDir: 'C:\\data' });
        const io = createIo(exportDataInput());
        let error;
        try {
            await new ExternalTableHandler(io, context).handleExportData();
        } catch (err) {
            error = err;
        }
        expectRefused(error, /without a matching unload request/);
    });

    test('ordinary load file requires localDataDir before client version is sent', async () => {
        const file = path.join(os.tmpdir(), 'nz-no-root.dat');
        const context = contextFor(loadSql(file), {});
        const io = createIo(importInput(file));
        let error;
        try {
            await new ExternalTableHandler(io, context).handleImport();
        } catch (err) {
            error = err;
        }
        expectRefused(error, /localDataDir is not configured/);
        expect(io.writes).toEqual([]);
    });

    test('ordinary export target outside localDataDir is refused before opening', async () => {
        const root = newTempDir();
        try {
            const outside = path.join(os.tmpdir(), 'nz-outside-export.dat');
            const context = contextFor(unloadSql(outside), { localDataDir: root });
            const io = createIo(exportStartInput(outside));
            let error;
            try {
                await new ExternalTableHandler(io, context).handleExportStart();
            } catch (err) {
                error = err;
            }
            expectRefused(error, /outside the configured localDataDir/);
            expect(fs.existsSync(outside)).toBe(false);
            expect(io.writes).toEqual([]);
        } finally {
            removeTree(root);
        }
    });

    test('virtual import stream works without localDataDir when the statement names it', async () => {
        const id = 'virtual://security-test';
        const stream = Readable.from([Buffer.from('1|row\n')]);
        stream.byteLength = 6;
        const context = contextFor(loadSql(id), {});
        const io = createIo(importInput(id), { importStreams: { [id]: stream } });
        await new ExternalTableHandler(io, context).handleImport();
        expect(io.writes[0]).toEqual(int32(1));
        expect(io.writes.at(-1)).toEqual(int32(ExtabSock.DONE));
    });
});

describe('external-table export request handling', () => {
    test('valid unload writes only the matched file and replies status 0', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'out.dat');
            const context = contextFor(unloadSql(file), { localDataDir: root });
            const startIo = createIo(exportStartInput(file));
            await new ExternalTableHandler(startIo, context).handleExportStart();
            expect(startIo.writes).toEqual([int32(0)]);
            expect(fs.existsSync(file)).toBe(true);
        } finally {
            removeTree(root);
        }
    });

    test('export data without a preceding u is refused without reading data', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'out.dat');
            const context = contextFor(unloadSql(file), { localDataDir: root });
            const io = createIo(exportDataInput());
            let error;
            try {
                await new ExternalTableHandler(io, context).handleExportData();
            } catch (err) {
                error = err;
            }
            expectRefused(error, /without a matching unload request/);
            expect(io.readBytesCalls).toBe(0);
        } finally {
            removeTree(root);
        }
    });
});

describe('external-table log confinement', () => {
    test('logs always land inside localDataDir, not at the server-supplied directory', async () => {
        const root = newTempDir();
        try {
            const context = contextFor(loadSql(path.join(root, 'a.csv')), { localDataDir: root });
            const io = createIo(logInput('/server/only/logs', 'nz_et', 1, [Buffer.from('line1\n'), Buffer.from('line2\n')]));
            await new ExternalTableHandler(io, context).handleLogMessage();

            const expected = path.join(root, 'nz_et.nzlog');
            expect(fs.readFileSync(expected, 'utf8')).toBe('line1\nline2\n');
            expect(fs.existsSync('/server/only/logs/nz_et.nzlog')).toBe(false);
        } finally {
            removeTree(root);
        }
    });

    test('declared LOGDIR must match the server log directory', async () => {
        const root = newTempDir();
        try {
            const declared = path.join(root, 'logs');
            const sql = `SELECT * FROM EXTERNAL '${path.join(root, 'a.csv').replace(/'/g, "''")}' ` +
                `USING (REMOTESOURCE 'jdbc' LOGDIR '${declared.replace(/'/g, "''")}')`;
            const context = contextFor(sql, { localDataDir: root });
            const io = createIo(logInput(path.join(root, 'other-logs'), 'nz_et', 1));
            let error;
            try {
                await new ExternalTableHandler(io, context).handleLogMessage();
            } catch (err) {
                error = err;
            }
            expectRefused(error, /did not declare in LOGDIR/);
            expect(fs.existsSync(path.join(root, 'nz_et.nzlog'))).toBe(false);
        } finally {
            removeTree(root);
        }
    });

    test('only log types 1/2/3 with simple names are accepted', async () => {
        const root = newTempDir();
        try {
            const context = contextFor(loadSql(path.join(root, 'a.csv')), { localDataDir: root });
            for (const logType of [0, 4, -1]) {
                const io = createIo(logInput(root, 'file', logType));
                let error;
                try {
                    await new ExternalTableHandler(io, context).handleLogMessage();
                } catch (err) {
                    error = err;
                }
                expectRefused(error, /unknown external-table log type/);
            }
            for (const name of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'a:b', 'ok..bad']) {
                const io = createIo(logInput(root, name, 1));
                let error;
                try {
                    await new ExternalTableHandler(io, context).handleLogMessage();
                } catch (err) {
                    error = err;
                }
                expectRefused(error, /invalid external-table log file name/);
            }
            const nulHandler = new ExternalTableHandler(createIo(Buffer.alloc(0)), context);
            let nulError;
            try {
                await nulHandler.saveLog('x\0y', 1);
            } catch (err) {
                nulError = err;
            }
            expectRefused(nulError, /invalid external-table log file name/);
            expect(fs.readdirSync(root)).toEqual([]);
        } finally {
            removeTree(root);
        }
    });

    test('log files are confined to localDataDir, which is required', async () => {
        const root = newTempDir();
        try {
            const background = contextFor(loadSql(path.join(root, 'a.csv')), {});
            const io = createIo(logInput(root, 'nz_et', 1));
            let error;
            try {
                await new ExternalTableHandler(io, background).handleLogMessage();
            } catch (err) {
                error = err;
            }
            expectRefused(error, /localDataDir is not configured/);
        } finally {
            removeTree(root);
        }
    });

    test('existing logs are preserved with .2 and .3 suffixes and each type extension', async () => {
        const root = newTempDir();
        try {
            const context = contextFor(loadSql(path.join(root, 'a.csv')), { localDataDir: root });

            const first = createIo(logInput(root, 'nz_et', 1, [Buffer.from('one')]));
            await new ExternalTableHandler(first, context).handleLogMessage();
            const second = createIo(logInput(root, 'nz_et', 1, [Buffer.from('two')]));
            await new ExternalTableHandler(second, context).handleLogMessage();
            const third = createIo(logInput(root, 'nz_et', 1, [Buffer.from('three')]));
            await new ExternalTableHandler(third, context).handleLogMessage();

            expect(fs.readFileSync(path.join(root, 'nz_et.nzlog'), 'utf8')).toBe('one');
            expect(fs.readFileSync(path.join(root, 'nz_et.nzlog.2'), 'utf8')).toBe('two');
            expect(fs.readFileSync(path.join(root, 'nz_et.nzlog.3'), 'utf8')).toBe('three');

            const bad = createIo(logInput(root, 'nz_et', 2, [Buffer.from('bad')]));
            await new ExternalTableHandler(bad, context).handleLogMessage();
            expect(fs.readFileSync(path.join(root, 'nz_et.nzbad'), 'utf8')).toBe('bad');

            const stats = createIo(logInput(root, 'nz_et', 3, [Buffer.from('stats')]));
            await new ExternalTableHandler(stats, context).handleLogMessage();
            expect(fs.readFileSync(path.join(root, 'nz_et.nzstats'), 'utf8')).toBe('stats');
        } finally {
            removeTree(root);
        }
    });
});

describe('external-table options and drain', () => {
    const baseConfig = {
        host: '127.0.0.1',
        database: 'JUST_DATA',
        user: 'u',
        password: 'p',
        securityLevel: 'OnlyUnsecuredSession',
    };

    test('connection options validate types and expose the kill switch', () => {
        expect(
            () => new NzConnection({ ...baseConfig, externalTableTransfers: 'false' })
        ).toThrow(RangeError);
        expect(() => new NzConnection({ ...baseConfig, localDataDir: 123 })).toThrow(RangeError);
        expect(() => new NzConnection({ ...baseConfig, externalTableDirectory: {} })).toThrow(
            RangeError
        );
        const connection = new NzConnection({
            ...baseConfig,
            localDataDir: '/tmp/ext',
            externalTableTransfers: false,
        });
        expect(connection.config.localDataDir).toBe('/tmp/ext');
        expect(connection.config.externalTableTransfers).toBe(false);
    });

    test('connection string parses localDataDir and externalTableTransfers', () => {
        const config = parseConnectionString(
            'nz://u:p@host/db?localDataDir=%2Ftmp%2Fext&externalTableTransfers=false'
        );
        expect(config.localDataDir).toBe('/tmp/ext');
        expect(config.externalTableTransfers).toBe(false);
        const alias = parseConnectionString(
            'nz://u:p@host/db?externalTableDirectory=%2Ftmp%2Falias&external_table_transfers=TRUE'
        );
        expect(alias.externalTableDirectory).toBe('/tmp/alias');
        expect(alias.externalTableTransfers).toBe(true);
        expect(() =>
            parseConnectionString('nz://u:p@host/db?externalTableTransfers=maybe')
        ).toThrow(/externalTableTransfers/);
    });

    test('draining an internal/previous response refuses a transfer message and faults the connection', async () => {
        class DrainSocket extends EventEmitter {
            constructor(bytes) {
                super();
                this._chunks = [bytes];
                this.destroyed = false;
            }
            read() {
                return this._chunks.shift() || null;
            }
            destroy() {
                this.destroyed = true;
                this.emit('close');
            }
        }

        const connection = new NzConnection(baseConfig);
        const socket = new DrainSocket(Buffer.concat([Buffer.from('l'), Buffer.alloc(8)]));
        connection._stream = socket;
        connection._socket = socket;
        connection._connected = true;
        connection._protocolFaulted = false;

        let error;
        try {
            await connection._ensureProtocolSynced('SELECT 1');
        } catch (err) {
            error = err;
        }
        expectRefused(error, /while draining an internal or previous response/);
        expect(connection.protocolFaulted).toBe(true);
        expect(socket.destroyed).toBe(true);
    });
});
