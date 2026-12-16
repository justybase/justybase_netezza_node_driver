/**
 * End-to-end checks against a minimal loopback server using the captured
 * handshake fixture: a server-requested external-table transfer is only obeyed
 * for an authorized statement/path, and any refusal faults/closes the
 * connection so it cannot be reused.
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { NzConnection } = require('../dist/cjs/NzConnection');
const { ExternalTableRefusedException } = require('../dist/cjs/errors/ExternalTableRefusedException');
const { loadFixture } = require('./helpers/replay/NzReplayFixture');

const HANDSHAKE = loadFixture('dimdate').handshake;

function int32(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value, 0);
    return buffer;
}

const SET_RESPONSE = Buffer.from([
    0x43, 0, 0, 0, 1, 0, 0, 0, 4, 0x53, 0x45, 0x54, 0, // CommandComplete "SET"
    0x5a, 0, 0, 0, 1, // ReadyForQuery
]);

function commandCompleteAndReady(text = 'SELECT 1') {
    const payload = Buffer.from(`${text}\0`, 'utf8');
    return Buffer.concat([
        Buffer.from('C'),
        int32(1),
        int32(payload.length),
        payload,
        Buffer.from('Z'),
        int32(1),
    ]);
}

function loadRequest(filename, blockSize = 4096) {
    return Buffer.concat([
        Buffer.from('l'),
        Buffer.alloc(8),
        Buffer.from(`${filename}\0`, 'utf8'),
        int32(99), // host version
        int32(0), // format
        int32(blockSize),
    ]);
}

function exportStartRequest(filename) {
    const name = Buffer.from(filename, 'utf8');
    return Buffer.concat([
        Buffer.from('u'),
        Buffer.alloc(4 + 10 + 16),
        int32(name.length),
        name,
    ]);
}

function exportErrorResponse(message, object) {
    const msg = Buffer.from(message, 'utf8');
    const obj = Buffer.from(object, 'utf8');
    const msgLen = Buffer.alloc(2);
    msgLen.writeInt16BE(msg.length, 0);
    const objLen = Buffer.alloc(2);
    objLen.writeInt16BE(obj.length, 0);
    return Buffer.concat([
        Buffer.from('U'),
        Buffer.alloc(8),
        int32(2), // ExtabSock.ERROR
        msgLen,
        msg,
        objLen,
        obj,
    ]);
}

function logTransfer(logDirectory, filename, logType, chunks = [Buffer.from('log data\n')]) {
    const dir = Buffer.from(logDirectory, 'utf8');
    const parts = [
        Buffer.from('e'),
        Buffer.alloc(4),
        int32(dir.length + 1),
        dir,
        Buffer.from([0]),
        Buffer.from(`${filename}\0`, 'utf8'),
        int32(logType),
    ];
    for (const chunk of chunks) parts.push(int32(chunk.length), chunk);
    parts.push(int32(0));
    return Buffer.concat(parts);
}

class ExternalFakeServer {
    constructor(onQuery, options = {}) {
        this.onQuery = onQuery;
        this.respondToBootstrap = options.respondToBootstrap !== false;
        this.queries = [];
        this.connections = [];
        this._sockets = new Set();
        this._server = net.createServer((socket) => this._onConnection(socket));
    }

    async start() {
        await new Promise((resolve, reject) => {
            this._server.once('error', reject);
            this._server.listen(0, '127.0.0.1', () => {
                this._server.off('error', reject);
                resolve();
            });
        });
        this.port = this._server.address().port;
        return this;
    }

    async stop() {
        for (const socket of this._sockets) socket.destroy();
        await new Promise((resolve) => this._server.close(() => resolve()));
    }

    config(overrides = {}) {
        return {
            host: '127.0.0.1',
            port: this.port,
            database: 'JUST_DATA',
            user: 'replay',
            password: 'replay',
            securityLevel: 'OnlyUnsecuredSession',
            connectionTimeout: 5,
            commandTimeout: 5,
            ...overrides,
        };
    }

    _onConnection(socket) {
        const state = {
            socket,
            buffer: Buffer.alloc(0),
            mode: 'packets',
            closed: false,
            bytesAfterLoadRequest: 0,
            load: null,
            ignoreClientAck: 0,
        };
        this.connections.push(state);
        this._sockets.add(socket);
        socket.on('close', () => {
            state.closed = true;
            this._sockets.delete(socket);
        });
        socket.on('error', () => {});
        socket.setNoDelay(true);
        socket.write(HANDSHAKE);
        socket.on('data', (chunk) => {
            state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);
            this._process(state);
        });
    }

    _process(state) {
        for (;;) {
            if (state.mode === 'load') {
                this._processLoad(state);
                return;
            }
            if (state.ignoreClientAck > 0) {
                const take = Math.min(state.ignoreClientAck, state.buffer.length);
                state.buffer = state.buffer.subarray(take);
                state.ignoreClientAck -= take;
                if (state.ignoreClientAck > 0) return;
            }
            if (state.buffer.length < 4) return;
            if (state.buffer[0] === 0x50) {
                const end = state.buffer.indexOf(0, 5);
                if (end < 0) return;
                const sql = state.buffer.toString('utf8', 5, end);
                state.buffer = state.buffer.subarray(end + 1);
                this.queries.push(sql);
                if (this.respondToBootstrap && (sql === "set nz_encoding to 'utf8'" || sql === "set DateStyle to 'ISO'")) {
                    state.socket.write(SET_RESPONSE);
                    continue;
                }
                this.onQuery(sql, state, this);
                continue;
            }
            const len = state.buffer.readInt32BE(0);
            if (len < 4) {
                state.socket.destroy(new Error(`invalid client packet length ${len}`));
                return;
            }
            if (state.buffer.length < len) return;
            state.buffer = state.buffer.subarray(len);
        }
    }

    _processLoad(state) {
        const load = state.load;
        if (!load) return;
        state.bytesAfterLoadRequest += state.buffer.length;

        if (load.phase === 'version') {
            if (state.buffer.length < 4) return;
            load.clientVersion = state.buffer.readInt32BE(0);
            state.buffer = state.buffer.subarray(4);
            load.phase = 'chunks';
        }
        for (;;) {
            if (state.buffer.length < 4) return;
            const status = state.buffer.readInt32BE(0);
            if (status === 3) {
                state.buffer = state.buffer.subarray(4);
                const loaded = Buffer.concat(load.chunks);
                state.loaded = loaded;
                state.load = null;
                state.mode = 'packets';
                state.socket.write(commandCompleteAndReady('INSERT 0 1'));
                this._process(state);
                return;
            }
            if (status !== 1) {
                state.socket.destroy(new Error(`unexpected transfer status ${status}`));
                return;
            }
            if (state.buffer.length < 8) return;
            const length = state.buffer.readInt32BE(4);
            if (state.buffer.length < 8 + length) return;
            load.chunks.push(Buffer.from(state.buffer.subarray(8, 8 + length)));
            state.buffer = state.buffer.subarray(8 + length);
        }
    }

    reply(state, bytes) {
        state.socket.write(bytes);
    }

    beginLoad(state, filename, blockSize = 4096) {
        state.mode = 'load';
        state.load = { phase: 'version', chunks: [], clientVersion: null };
        state.socket.write(loadRequest(filename, blockSize));
    }
}

function newTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'nz-extab-fake-'));
}

function removeTree(dir) {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // best effort
    }
}

function expectRefusal(error) {
    expect(error).toBeInstanceOf(ExternalTableRefusedException);
    expect(error.code).toBe('08006');
    expect(error.message).toContain('Refusing a server-requested external-table file transfer');
    expect(error.message).toContain('reconnect is required');
}

describe('external-table transfers over the wire', () => {
    test('a transfer requested during connection bootstrap is refused and faults the connection', async () => {
        const server = await new ExternalFakeServer(
            (sql, state, srv) => {
                if (sql.startsWith('set')) {
                    srv.beginLoad(state, path.join(os.tmpdir(), 'bootstrap-secret.dat'));
                } else {
                    srv.reply(state, commandCompleteAndReady());
                }
            },
            { respondToBootstrap: false }
        ).start();
        const connection = new NzConnection(server.config());
        connection.on('error', () => {});
        try {
            let error;
            try {
                await connection.connect();
            } catch (err) {
                error = err;
            }
            expectRefusal(error);
            expect(connection.protocolFaulted).toBe(true);
            expect(server.queries.some((sql) => sql.startsWith('set'))).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(server.connections[0].bytesAfterLoadRequest).toBe(0);
            expect(server.connections[0].closed).toBe(true);
            await expect(connection.query('SELECT 1')).rejects.toThrow(/protocol is invalid|closed/i);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
        }
    });

    test('a transfer in the answer to an ordinary query is refused and cannot be reused', async () => {
        const server = await new ExternalFakeServer((sql, state, srv) => {
            if (sql === 'SELECT 1') {
                srv.beginLoad(state, path.join(os.tmpdir(), 'secret.dat'));
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(server.config());
        connection.on('error', () => {});
        try {
            await connection.connect();
            let error;
            try {
                await connection.query('SELECT 1');
            } catch (err) {
                error = err;
            }
            expectRefusal(error);
            expect(error.message).toContain('did not name an EXTERNAL table with REMOTESOURCE');
            expect(connection.protocolFaulted).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(server.connections[0].closed).toBe(true);
            expect(server.connections[0].bytesAfterLoadRequest).toBe(0);
            await expect(connection.query('SELECT 1')).rejects.toThrow(/protocol is invalid|reconnect/i);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
        }
    });

    test('a mismatched load path is refused before the client version or file bytes leave the process', async () => {
        const root = newTempDir();
        const declared = path.join(root, 'declared.dat');
        const other = path.join(root, 'other.dat');
        fs.writeFileSync(declared, 'DECLARED');
        fs.writeFileSync(other, 'OTHER-SECRET');
        const sql =
            `INSERT INTO TARGET SELECT * FROM EXTERNAL '${declared.replace(/'/g, "''")}' ` +
            "USING (REMOTESOURCE 'jdbc' DELIMITER '|')";
        const server = await new ExternalFakeServer((query, state, srv) => {
            if (query === sql) {
                srv.beginLoad(state, other);
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(server.config({ localDataDir: root }));
        connection.on('error', () => {});
        try {
            await connection.connect();
            let error;
            try {
                await connection.query(sql);
            } catch (err) {
                error = err;
            }
            expectRefusal(error);
            expect(error.message).toContain('did not name as a load source');
            expect(connection.protocolFaulted).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(fs.readFileSync(other, 'utf8')).toBe('OTHER-SECRET');
            expect(server.connections[0].bytesAfterLoadRequest).toBe(0);
            expect(server.connections[0].closed).toBe(true);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
            removeTree(root);
        }
    });

    test('kill switch externalTableTransfers=false refuses the transfer and faults the connection', async () => {
        const root = newTempDir();
        const file = path.join(root, 'input.dat');
        fs.writeFileSync(file, 'data');
        const sql =
            `INSERT INTO TARGET SELECT * FROM EXTERNAL '${file.replace(/'/g, "''")}' ` +
            "USING (REMOTESOURCE 'jdbc')";
        const server = await new ExternalFakeServer((query, state, srv) => {
            if (query === sql) {
                srv.beginLoad(state, file);
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(
            server.config({ localDataDir: root, externalTableTransfers: false })
        );
        connection.on('error', () => {});
        try {
            await connection.connect();
            let error;
            try {
                await connection.query(sql);
            } catch (err) {
                error = err;
            }
            expectRefusal(error);
            expect(error.message).toContain('externalTableTransfers=false');
            expect(connection.protocolFaulted).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(server.connections[0].bytesAfterLoadRequest).toBe(0);
            expect(server.connections[0].closed).toBe(true);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
            removeTree(root);
        }
    });

    test('an unload request that never receives data leaves no file and releases its handle', async () => {
        const root = newTempDir();
        const file = path.join(root, 'never-filled.dat');
        const sql =
            `CREATE EXTERNAL TABLE '${file.replace(/'/g, "''")}' ` +
            "USING (REMOTESOURCE 'jdbc') AS SELECT 1";
        const exportStart = Buffer.concat([
            Buffer.from('u'),
            Buffer.alloc(4 + 10 + 16),
            int32(Buffer.byteLength(file, 'utf8')),
            Buffer.from(file, 'utf8'),
        ]);
        const server = await new ExternalFakeServer((query, state, srv) => {
            if (query === sql) {
                state.ignoreClientAck = 4;
                srv.reply(state, Buffer.concat([exportStart, commandCompleteAndReady('CREATE EXTERNAL TABLE')]));
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(server.config({ localDataDir: root }));
        connection.on('error', () => {});
        try {
            await connection.connect();
            await connection.query(sql);
            expect(fs.existsSync(file)).toBe(false);
            // The file descriptor was closed: the path can be recreated and removed
            // immediately after the statement (on Windows an open handle would block both).
            fs.writeFileSync(file, 'closed');
            fs.unlinkSync(file);
            await connection.query('SELECT 1');
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
            removeTree(root);
        }
    });

    test('an unload error from the server removes the created file and faults the connection', async () => {
        const root = newTempDir();
        const file = path.join(root, 'failed-unload.dat');
        const sql =
            `CREATE EXTERNAL TABLE '${file.replace(/'/g, "''")}' ` +
            "USING (REMOTESOURCE 'jdbc') AS SELECT 1";
        const server = await new ExternalFakeServer((query, state, srv) => {
            if (query === sql) {
                state.ignoreClientAck = 4;
                srv.reply(
                    state,
                    Buffer.concat([
                        exportStartRequest(file),
                        exportErrorResponse('synthetic unload failure', 'TARGET'),
                    ])
                );
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(server.config({ localDataDir: root }));
        connection.on('error', () => {});
        try {
            await connection.connect();
            await expect(connection.query(sql)).rejects.toThrow(
                /Unload error: synthetic unload failure\. Object: TARGET/
            );
            expect(connection.protocolFaulted).toBe(true);
            expect(fs.existsSync(file)).toBe(false);
            expect(fs.readdirSync(root)).toEqual([]);
            await expect(connection.query('SELECT 1')).rejects.toThrow(/protocol is invalid|reconnect/i);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
            removeTree(root);
        }
    });

    test('a log transfer without declared LOGDIR is drained, ignored and keeps the connection usable', async () => {
        const root = newTempDir();
        const file = path.join(root, 'source.dat');
        fs.writeFileSync(file, 'data');
        const sql =
            `INSERT INTO TARGET SELECT * FROM EXTERNAL '${file.replace(/'/g, "''")}' ` +
            "USING (REMOTESOURCE 'jdbc')";
        const server = await new ExternalFakeServer((query, state, srv) => {
            if (query === sql) {
                srv.reply(
                    state,
                    Buffer.concat([
                        logTransfer('C:\\server\\opposite\\dir', 'job', 1, [Buffer.from('ignored')]),
                        commandCompleteAndReady('INSERT 0 1'),
                    ])
                );
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(server.config({ localDataDir: root }));
        connection.on('error', () => {});
        try {
            await connection.connect();
            await connection.query(sql);
            expect(connection.protocolFaulted).toBe(false);
            expect(fs.readdirSync(root)).toEqual(['source.dat']);
            await expect(connection.query('SELECT 1')).resolves.toBeDefined();
            expect(connection.protocolFaulted).toBe(false);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
            removeTree(root);
        }
    });

    test('a reader failure after an unload request removes the created file and closes the handle', async () => {
        const root = newTempDir();
        const file = path.join(root, 'reader-failed.dat');
        const sql =
            `CREATE EXTERNAL TABLE '${file.replace(/'/g, "''")}' ` +
            "USING (REMOTESOURCE 'jdbc') AS SELECT 1";
        const request = exportStartRequest(file);
        const server = await new ExternalFakeServer((query, state, srv) => {
            if (query === sql) {
                state.ignoreClientAck = 4;
                srv.reply(state, Buffer.concat([request, request]));
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(server.config({ localDataDir: root }));
        connection.on('error', () => {});
        try {
            await connection.connect();
            await expect(
                connection.executeReader(connection.createCommand(sql))
            ).rejects.toThrow(/already open for this statement/);
            expect(fs.existsSync(file)).toBe(false);
            fs.writeFileSync(file, 'closed');
            fs.unlinkSync(file);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
            removeTree(root);
        }
    });

    test('a matching load streams the declared file and keeps the connection usable', async () => {
        const root = newTempDir();
        const file = path.join(root, 'input.dat');
        const content = Buffer.from('1|one\n2|two\n', 'utf8');
        fs.writeFileSync(file, content);
        const sql =
            `INSERT INTO TARGET SELECT * FROM EXTERNAL '${file.replace(/'/g, "''")}' ` +
            "USING (REMOTESOURCE 'jdbc' DELIMITER '|')";
        const server = await new ExternalFakeServer((query, state, srv) => {
            if (query === sql) {
                srv.beginLoad(state, file, 4096);
            } else {
                srv.reply(state, commandCompleteAndReady());
            }
        }).start();
        const connection = new NzConnection(
            server.config({ localDataDir: root, externalTableTransfers: true })
        );
        connection.on('error', () => {});
        try {
            await connection.connect();
            await connection.query(sql);
            expect(connection.protocolFaulted).toBe(false);
            expect(server.connections[0].loaded).toEqual(content);
            await expect(connection.query('SELECT 1')).resolves.toBeDefined();
            expect(connection.protocolFaulted).toBe(false);
        } finally {
            await connection.close().catch(() => {});
            await server.stop();
            removeTree(root);
        }
    });
});
