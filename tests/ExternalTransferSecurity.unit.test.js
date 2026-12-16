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

function exportErrorInput(message, object) {
    const messageBytes = Buffer.from(message, 'utf8');
    const objectBytes = Buffer.from(object, 'utf8');
    const msgLen = Buffer.alloc(2);
    msgLen.writeInt16BE(messageBytes.length, 0);
    const objLen = Buffer.alloc(2);
    objLen.writeInt16BE(objectBytes.length, 0);
    return Buffer.concat([Buffer.alloc(8), int32(ExtabSock.ERROR), msgLen, messageBytes, objLen, objectBytes]);
}

function createIo(input, options = {}) {
    let offset = 0;
    let readBytesCalls = 0;
    const writes = [];
    let exportStream = options.exportStream || null;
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
        getExportStream: () => exportStream,
        setExportStream: (s) => {
            exportStream = s;
        },
        hasImportStream: (id) => Boolean(options.importStreams && options.importStreams[id]),
        getImportStream: (id) => options.importStreams[id],
    };
}

function contextFor(sql, options = {}) {
    return ExternalTableContext.forStatement(options, sql);
}

const loadSql = (file, logDir) =>
    `INSERT INTO TARGET SELECT * FROM EXTERNAL '${file.replace(/'/g, "''")}' ` +
    `USING (REMOTESOURCE 'jdbc' DELIMITER '|'${logDir ? ` LOGDIR '${logDir.replace(/'/g, "''")}'` : ''})`;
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

    test('a load statement cannot authorize an unload target', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'same.dat');
            const context = contextFor(loadSql(file), { localDataDir: root });
            const io = createIo(exportStartInput(file));
            let error;
            try {
                await new ExternalTableHandler(io, context).handleExportStart();
            } catch (err) {
                error = err;
            }
            expectRefused(error, /did not name as an unload target/);
            expect(fs.existsSync(file)).toBe(false);
            expect(io.writes).toEqual([]);
        } finally {
            removeTree(root);
        }
    });

    test('an unload statement cannot authorize a load source', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'same.dat');
            fs.writeFileSync(file, 'SECRET');
            const context = contextFor(unloadSql(file), { localDataDir: root });
            const io = createIo(importInput(file));
            let error;
            try {
                await new ExternalTableHandler(io, context).handleImport();
            } catch (err) {
                error = err;
            }
            expectRefused(error, /did not name as a load source/);
            expect(io.writes).toEqual([]);
        } finally {
            removeTree(root);
        }
    });

    test('the same load source requested twice in one statement is refused', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'source.dat');
            fs.writeFileSync(file, 'data');
            const context = contextFor(loadSql(file), { localDataDir: root });
            const firstIo = createIo(importInput(file));
            await new ExternalTableHandler(firstIo, context).handleImport();
            const secondIo = createIo(importInput(file));
            let error;
            try {
                await new ExternalTableHandler(secondIo, context).handleImport();
            } catch (err) {
                error = err;
            }
            expectRefused(error, /already transferred the load source/);
            expect(secondIo.writes).toEqual([]);
        } finally {
            removeTree(root);
        }
    });

    test('the same unload target cannot be opened twice or repeated in one statement', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'out.dat');
            const context = contextFor(unloadSql(file), { localDataDir: root });
            const input = Buffer.concat([
                exportStartInput(file),
                exportStartInput(file),
                exportDataInput([Buffer.from('payload')]),
                exportStartInput(file),
            ]);
            const io = createIo(input);
            const handler = new ExternalTableHandler(io, context);
            await handler.handleExportStart();
            let openError;
            try {
                await handler.handleExportStart();
            } catch (err) {
                openError = err;
            }
            expectRefused(openError, /already open for this statement/);
            await handler.handleExportData();
            expect(fs.readFileSync(file, 'utf8')).toBe('payload');
            let repeatError;
            try {
                await handler.handleExportStart();
            } catch (err) {
                repeatError = err;
            }
            expectRefused(repeatError, /already unloaded to/);
        } finally {
            removeTree(root);
        }
    });

    test('an unload opened but never filled releases its handle and leaves no file', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'never-filled.dat');
            const context = contextFor(unloadSql(file), { localDataDir: root });
            const io = createIo(exportStartInput(file));
            const handler = new ExternalTableHandler(io, context);
            await handler.handleExportStart();
            expect(io.writes).toEqual([int32(0)]);
            expect(fs.existsSync(file)).toBe(true);
            await handler.cleanupPendingExport();
            expect(fs.existsSync(file)).toBe(false);
            fs.writeFileSync(file, 'reused');
            fs.unlinkSync(file);
        } finally {
            removeTree(root);
        }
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

    test('export error status cleans up the created file and reports the server error', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'failed.dat');
            const context = contextFor(unloadSql(file), { localDataDir: root });
            const input = Buffer.concat([
                exportStartInput(file),
                exportErrorInput('synthetic unload failure', 'TARGET'),
            ]);
            const io = createIo(input);
            const handler = new ExternalTableHandler(io, context);
            await handler.handleExportStart();
            expect(fs.existsSync(file)).toBe(true);
            await expect(handler.handleExportData()).rejects.toThrow(
                'Unload error: synthetic unload failure. Object: TARGET'
            );
            expect(fs.existsSync(file)).toBe(false);
            expect(fs.readdirSync(root)).toEqual([]);
        } finally {
            removeTree(root);
        }
    });

    test('oversized server file names are refused', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'out.dat');
            const context = contextFor(unloadSql(file), { localDataDir: root });
            const overlong = 'a'.repeat(32 * 1024 + 1);
            const unloadInput = Buffer.concat([
                Buffer.alloc(4),
                Buffer.alloc(10),
                Buffer.alloc(16),
                int32(Buffer.byteLength(overlong, 'utf8')),
            ]);
            const unloadIo = createIo(unloadInput);
            let unloadError;
            try {
                await new ExternalTableHandler(unloadIo, context).handleExportStart();
            } catch (err) {
                unloadError = err;
            }
            expectRefused(unloadError, /overlong unload target/);

            const loadContext = contextFor(loadSql(file), { localDataDir: root });
            const loadIo = createIo(Buffer.concat([Buffer.alloc(8), Buffer.from(`${overlong}\0`, 'utf8')]));
            let loadError;
            try {
                await new ExternalTableHandler(loadIo, loadContext).handleImport();
            } catch (err) {
                loadError = err;
            }
            expectRefused(loadError, /longer than 32768 bytes/);
            expect(fs.readdirSync(root)).toEqual([]);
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
            const serverDir = '/server/only/logs';
            const context = contextFor(loadSql(path.join(root, 'a.csv'), serverDir), { localDataDir: root });
            const io = createIo(logInput(serverDir, 'nz_et', 1, [Buffer.from('line1\n'), Buffer.from('line2\n')]));
            await new ExternalTableHandler(io, context).handleLogMessage();

            const expected = path.join(root, 'nz_et.nzlog');
            expect(fs.readFileSync(expected, 'utf8')).toBe('line1\nline2\n');
            expect(fs.existsSync('/server/only/logs/nz_et.nzlog')).toBe(false);
        } finally {
            removeTree(root);
        }
    });

    test('log transfer without a declared LOGDIR is drained and ignored', async () => {
        const root = newTempDir();
        try {
            const context = contextFor(loadSql(path.join(root, 'a.csv')), { localDataDir: root });
            const io = createIo(logInput('C:\\server\\opposite\\dir', 'nz_et', 1, [Buffer.from('ignored')]));
            await expect(new ExternalTableHandler(io, context).handleLogMessage()).resolves.toBeUndefined();
            expect(io.writes).toEqual([]);
            expect(fs.readdirSync(root)).toEqual([]);
        } finally {
            removeTree(root);
        }
    });

    test('an export statement with declared LOGDIR authorizes a log transfer', async () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'out.dat');
            const sql =
                `CREATE EXTERNAL TABLE '${file.replace(/'/g, "''")}' ` +
                `USING (REMOTESOURCE 'jdbc' LOGDIR '${root.replace(/'/g, "''")}') AS SELECT 1`;
            const context = contextFor(sql, { localDataDir: root });
            const io = createIo(logInput(root, 'nz_et', 1));
            await new ExternalTableHandler(io, context).handleLogMessage();
            expect(fs.readFileSync(path.join(root, 'nz_et.nzlog'), 'utf8')).toBe('log data\n');
        } finally {
            removeTree(root);
        }
    });

    test('a repeated log file request and more than three logs in one statement are refused', async () => {
        const root = newTempDir();
        try {
            const context = contextFor(loadSql(path.join(root, 'a.csv'), root), { localDataDir: root });
            await new ExternalTableHandler(createIo(logInput(root, 'job', 1)), context).handleLogMessage();

            const repeatedIo = createIo(logInput(root, 'job', 1));
            let repeatedError;
            try {
                await new ExternalTableHandler(repeatedIo, context).handleLogMessage();
            } catch (err) {
                repeatedError = err;
            }
            expectRefused(repeatedError, /repeated the log file transfer/);

            await new ExternalTableHandler(createIo(logInput(root, 'bad', 2)), context).handleLogMessage();
            await new ExternalTableHandler(createIo(logInput(root, 'stats', 3)), context).handleLogMessage();
            const fourthIo = createIo(logInput(root, 'four', 1));
            let fourthError;
            try {
                await new ExternalTableHandler(fourthIo, context).handleLogMessage();
            } catch (err) {
                fourthError = err;
            }
            expectRefused(fourthError, /maximum of 3 log file transfers/);
            expect(fs.readdirSync(root).sort()).toEqual(
                ['job.nzlog', 'bad.nzbad', 'stats.nzstats'].sort()
            );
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
            const context = contextFor(loadSql(path.join(root, 'a.csv'), root), { localDataDir: root });
            for (const logType of [0, 4, -1]) {
                // Fresh context per attempt: the refused log must not consume the
                // statement's three-log quota before the next check.
                const attemptContext = contextFor(loadSql(path.join(root, 'a.csv'), root), {
                    localDataDir: root,
                });
                const io = createIo(logInput(root, 'file', logType));
                let error;
                try {
                    await new ExternalTableHandler(io, attemptContext).handleLogMessage();
                } catch (err) {
                    error = err;
                }
                expectRefused(error, /unknown external-table log type/);
            }
            for (const name of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'a:b', 'ok..bad']) {
                const attemptContext = contextFor(loadSql(path.join(root, 'a.csv'), root), {
                    localDataDir: root,
                });
                const io = createIo(logInput(root, name, 1));
                let error;
                try {
                    await new ExternalTableHandler(io, attemptContext).handleLogMessage();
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
            const background = contextFor(loadSql(path.join(root, 'a.csv'), root), {});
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
            const writeLog = async (name, logType, payload) => {
                const context = contextFor(loadSql(path.join(root, 'a.csv'), root), {
                    localDataDir: root,
                });
                const io = createIo(logInput(root, name, logType, [Buffer.from(payload)]));
                await new ExternalTableHandler(io, context).handleLogMessage();
            };
            await writeLog('nz_et', 1, 'one');
            await writeLog('nz_et', 1, 'two');
            await writeLog('nz_et', 1, 'three');

            expect(fs.readFileSync(path.join(root, 'nz_et.nzlog'), 'utf8')).toBe('one');
            expect(fs.readFileSync(path.join(root, 'nz_et.nzlog.2'), 'utf8')).toBe('two');
            expect(fs.readFileSync(path.join(root, 'nz_et.nzlog.3'), 'utf8')).toBe('three');

            await writeLog('nz_et', 2, 'bad');
            expect(fs.readFileSync(path.join(root, 'nz_et.nzbad'), 'utf8')).toBe('bad');

            await writeLog('nz_et', 3, 'stats');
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
