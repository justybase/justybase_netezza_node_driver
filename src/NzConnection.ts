import * as net from 'node:net';
import type * as tls from 'node:tls';
import type { WriteStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { Handshake } from './Handshake';
import { PGUtil } from './utils/PGUtil';
import { NzCommand } from './NzCommand';
import { NzDataReader, type GeneratorItem, type ColumnDescription, type ReaderRowSource } from './NzDataReader';
import { BackendMessageCode } from './protocol/constants';
import { buildSimpleQueryPacket } from './protocol/QueryExecutor';
import { RowDecoder } from './protocol/RowDecoder';
import { parseTransactionState, restoreTransactionStateOnError } from './protocol/transactionState';
import type { ColumnInfo, ResponseMessage } from './protocol/messages';
import { createNzDatabaseError } from './errors/NzDatabaseError';
import { substituteParameters } from './protocol/sqlParameters';
import { parseConnectionString } from './connectionString';
import { buildClientInfoStatement, detectOsUser, assertClientOsUserSupported } from './clientInfo';
import { normalizeCharVarcharEncoding, type CharVarcharEncoding } from './utils/textDecode';
import { ExternalTableHandler, type ExternalTableIO } from './external/ExternalTableHandler';
import { ExternalTableContext } from './external/ExternalTableContext';
import { ExternalTableRefusedException } from './errors/ExternalTableRefusedException';
import { NzMetadata } from './metadata/NzMetadata';
import { normalizeClientType } from './clientTypes';
import { normalizeSecurityLevel, type SecurityLevelValue } from './securityLevel';
import { resolveTlsPolicy, normalizeSslMode, sslModeToSecurityLevel, type SslModeValue } from './sslMode';
import { createDiagnostics, type Diagnostics } from './diagnostics';
import { NzTimeoutError, isNzTimeoutError } from './errors/NzTimeoutError';
import { NzProtocolError, validateProtocolLength } from './protocol/ProtocolLength';
import createDebug from 'debug';

const debug = createDebug('nz:connection');

/**
 * Validates a timeout given in seconds.
 *
 * A `NaN` timeout silently disabled the deadline: `setTimeout` fires
 * immediately for `NaN`, but the comparison `timeout > 0` is false, so no timer
 * was ever created. Rejecting the value makes the caller notice instead of
 * getting an unbounded command. `0` deliberately means "no deadline" and is
 * preserved.
 */
function validateTimeoutConfig(value: number, name: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new RangeError(`${name} must be a finite number of seconds; received ${String(value)}`);
    }
    if (value < 0) {
        throw new RangeError(`${name} must be zero (disabled) or a positive number of seconds; received ${value}`);
    }
    return value;
}

/** Accepts only the TCP range Node will actually connect to. */
function validatePort(port: number): void {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new RangeError(`port must be an integer between 1 and 65535; received ${String(port)}`);
    }
}

/**
 * Parse rows affected from Netezza CommandComplete message.
 * Netezza returns patterns like:
 * - "INSERT 0 1" (oid ignored, last number is row count)
 * - "UPDATE 5" (direct row count)
 * - "DELETE 3" (direct row count)
 * - "SELECT 10" (row count for SELECT)
 * - "CREATE TABLE" (no row count, returns -1)
 *
 * Uses same logic as C# driver: split by space and take last value
 */
function parseCommandCompleteRows(commandText: string): number {
    // Remove trailing null byte and trim whitespace
    const cleanText = commandText.split('\0').join('').trim();

    // Split by whitespace
    const values = cleanText.split(/\s+/);
    const command = values[0];

    // Commands that have row counts (same as C# driver, plus SELECT when server reports it)
    const commandsWithCount = ['INSERT', 'UPDATE', 'DELETE', 'SELECT'];

    if (commandsWithCount.includes(command.toUpperCase())) {
        // Take the last value as row count (same as C#: values[^1])
        const lastValue = values[values.length - 1];
        const parsed = parseInt(lastValue, 10);
        if (!Number.isNaN(parsed)) {
            return parsed;
        }
    }

    return -1;
}

export interface NzConnectionConfig {
    host: string;
    port?: number;
    database: string;
    user: string;
    password: string;
    securityLevel?: SecurityLevelValue;
    sslCerFilePath?: string;
    /**
     * Host name presented for TLS SNI and matched against the server
     * certificate (with `sslmode=verify-full`) instead of the dialed
     * `host`. Set it when the connection dials a different address than
     * the certificate names — for example a loopback SSH tunnel
     * (`host: '127.0.0.1'`) to a server whose certificate names its real
     * host. TCP dialing still uses `host`. Defaults to `host`.
     */
    sslTargetHost?: string;
    /**
     * When true (default), the TLS layer verifies the server certificate against
     * the system CA store (or against `sslCerFilePath` if provided).
     *
     * Set to `false` to allow self-signed or otherwise untrusted certificates.
     * Use this option only for testing or when you trust the network and server.
     */
    rejectUnauthorized?: boolean;
    /**
     * Deadline for opening the socket and completing the handshake, in seconds
     * (default: 10). Must be a positive integer; `0` disables the deadline.
     * Also used as the deadline for a cancel request.
     */
    connectionTimeout?: number;
    /**
     * Default deadline for a command, in seconds (default: 30). `0` disables
     * it. An individual `NzCommand.commandTimeout` overrides this value.
     */
    commandTimeout?: number;
    /** Application name reported to Netezza for Guardium audit / system table visibility */
    appName?: string;
    /** OS user name reported to Netezza */
    osUser?: string;
    /** Client hostname reported to Netezza */
    clientHostName?: string;
    /**
     * Set to `false` to send empty strings for `appName`, `osUser` and
     * `clientHostName` instead of the detected OS values (login name, hostname,
     * script name). The handshake fields are still sent, because the server
     * expects a response for each option, but they carry no identifying data.
     * Fields set explicitly in the config still take precedence.
     */
    clientMetadata?: boolean;
    /**
     * Report the local OS account through the startup statement the ODBC and C#
     * drivers send, so `_V_SESSION.CLIENT_OS_USERNAME` names the client login.
     *
     * Netezza has no handshake field for this: the server copies the text after
     * `OS Username: ` out of a statement into the session row. The handshake
     * fields above are a separate, older path that the server ignores for this
     * column.
     *
     * Defaults to `false` - this is a disclosure of the local account name, so
     * opting in is explicit. Independent of `clientMetadata`.
     */
    sendClientOsUser?: boolean;
    /**
     * Charset of DBOS CHAR/VARCHAR bytes. Netezza's non-Unicode database
     * charset is LATIN9; the default stays `latin1` for compatibility.
     * NCHAR/NVARCHAR are always UTF-8. Use `latin9` for a LATIN9 database.
     */
    charVarcharEncoding?: CharVarcharEncoding;
    /** Numeric Netezza client type sent in the handshake (default: Node, 15) */
    clientType?: number;
    /**
     * Deduplicate repeated cell values per column and result set (default: true).
     * Strings, numeric text, DATE, TIME and TIMESTAMP values are immutable, so
     * the same object/primitive can safely be returned for repeated wire bytes.
     */
    valueCache?: boolean;
    /**
     * Directory the driver may read external-table import files from and write
     * export files and diagnostic logs to. Ordinary external-table files are
     * refused without it; a server-named path must resolve inside this
     * directory (symlinks/reparse points below the root are refused). Windows
     * named pipes (`\\\\.\\pipe\\NAME`) are passed through untouched.
     */
    localDataDir?: string;
    /**
     * Deprecated alias for {@link localDataDir}. Retained only so unreleased
     * callers of the old sandbox option keep working; new code should use
     * `localDataDir`.
     */
    externalTableDirectory?: string;
    /**
     * Deprecated and ignored. Log files are always written inside
     * {@link localDataDir}; the server-supplied LOGDIR is only used for an
     * exact-match check when the statement declares one. A log transfer for a
     * statement without a declared LOGDIR is drained and ignored.
     */
    externalTableLogDirectory?: string;
    /**
     * Kill switch for server-requested external-table transfers (`l` load,
     * `u`/`U` unload and `e` diagnostic logs). Defaults to `true`. Setting it
     * to `false` refuses every transfer and faults the connection; there is no
     * bypass.
     */
    externalTableTransfers?: boolean;
    /**
     * Canonical `sslmode` (`disable`, `prefer`, `require`, `verify-ca`,
     * `verify-full`) retained after parsing, because `securityLevel` alone
     * cannot express whether the certificate hostname must be validated.
     *
     * Set by `parseConnectionString`; a caller using the object API can leave it
     * unset and configure `securityLevel` / `rejectUnauthorized` directly.
     */
    sslMode?: SslModeValue;
}

/** A single row returned by a buffered `query()`. Values are `unknown` until narrowed. */
export type QueryResultRow = Record<string, unknown>;

/**
 * Result of a buffered `query()` call.
 *
 * `rows` is typed as `T[]`. By default `T` is `QueryResultRow`
 * (`Record<string, unknown>`). Supply your row shape as the type argument to
 * receive typed rows, e.g.
 * `connection.query<{ id: number }>('SELECT id FROM t')`. Works the same on
 * `pool.query<T>()`.
 */
export interface QueryResult<T = QueryResultRow> {
    rows: T[];
    rowCount: number;
    fields: { name: string; dataTypeID: number; dataTypeSize: number; dataTypeModifier: number }[];
    notices: string[];
}

export interface ExecuteResult {
    rowCount: number;
    notices: string[];
}

type Stream = net.Socket | tls.TLSSocket;

const READ_BUFFER_INITIAL_SIZE = 65536;
/** A read buffer above this size is released after each response. */
const READ_BUFFER_SHRINK_THRESHOLD = 256 * 1024;
/**
 * Hard cap for the connection's read buffer. A protocol payload is already
 * capped by `MAX_PROTOCOL_PAYLOAD`, so a larger buffer only accumulates bytes
 * that will never be consumed (a desynchronised or flooding peer). Without a
 * cap that growth ends in `ERR_MEMORY_ALLOCATION_FAILED`.
 */
const MAX_READ_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Netezza database connection.
 *
 * Events:
 * - `notice` — server NoticeResponse (`{ message: string }`)
 * - `error` — socket/protocol error after connect
 * - `close` — underlying socket closed
 */
class NzConnection extends EventEmitter {
    config: NzConnectionConfig;
    private _socket: net.Socket | null = null;
    private _stream: Stream | null = null;
    private _backendProcessId: number = 0;
    private _backendSecretKey: number = 0;
    private _commandNumber: number = 0;
    /** Incremented on every command execution. Used to detect stale timeout-cancel calls. */
    private _commandGeneration: number = 0;
    private _connected: boolean = false;
    private _protocolFaulted: boolean = false;
    private _closing: boolean = false;
    /** True while an explicit transaction opened with BEGIN is still open. */
    private _inTransaction: boolean = false;
    private _batchRowCache: unknown[][] | null = null;
    private _batchRowCacheIndex: number = 0;
    /** Set by `NzDataReader.close()`: skip the remaining rows of the response by length, without decoding. */
    private _discardRows: boolean = false;
    /** True when TLS must also match the certificate to the configured host. */
    private _verifyHostname: boolean = false;

    // Diagnostics counters
    private _diag: Diagnostics = createDiagnostics();
    /** Read-only view of internal protocol/performance counters */
    get diagnostics(): Readonly<Record<string, number>> {
        return this._diag;
    }
    private _resetDiag(): void {
        // Mutate in place: the row decoder holds this object to update hot-path
        // counters, so replacing it would silently detach every later increment.
        Object.assign(this._diag, createDiagnostics());
        this._decoder.resetValueCaches();
    }

    // Single dynamic internal buffer for reading from the stream.
    // Grows as needed by reallocation instead of using a fixed-size circular pool,
    // which avoids data corruption when consumption lags behind arrival.
    private _intBuf!: Buffer;
    private _intBufStart: number = 0;
    private _intBufEnd: number = 0;

    private _initBuffer(): void {
        this._intBuf = Buffer.allocUnsafe(READ_BUFFER_INITIAL_SIZE);
    }

    /**
     * Ensures the internal buffer has at least `needed` bytes of writable space.
     * Compacts remaining unconsumed data to the front, or grows the buffer if necessary.
     */
    private _ensureBufferCapacity(needed: number): void {
        const remaining = this._intBufEnd - this._intBufStart;

        // Already enough space from current write position
        if (this._intBuf.length - this._intBufEnd >= needed) return;

        // Enough total capacity if we compact to front
        if (this._intBuf.length - remaining >= needed) {
            if (remaining > 0) {
                this._intBuf.copy(this._intBuf, 0, this._intBufStart, this._intBufEnd);
            }
            this._diag.ensureBufferCompactions++;
            this._intBufStart = 0;
            this._intBufEnd = remaining;
            return;
        }

        // Need to grow: allocate new buffer, preserving remaining data
        const newSize = Math.max(this._intBuf.length * 2, remaining + needed, 65536);
        if (newSize > MAX_READ_BUFFER_BYTES) {
            // Payloads are already capped by validateProtocolLength, so reaching
            // this means the buffer accumulated data that will never be
            // consumed. Failing with a protocol error beats allocating until
            // the process dies.
            throw new NzProtocolError(
                `Read buffer would exceed the ${MAX_READ_BUFFER_BYTES}-byte limit ` +
                    `(${remaining + needed} bytes needed); reconnect is required.`
            );
        }
        const newBuf = Buffer.allocUnsafe(newSize);
        if (remaining > 0) {
            this._intBuf.copy(newBuf, 0, this._intBufStart, this._intBufEnd);
        }
        this._diag.ensureBufferRegrows++;
        this._intBuf = newBuf;
        this._intBufStart = 0;
        this._intBufEnd = remaining;
    }

    commandTimeout: number = 30;
    connectionTimeout: number = 10; // Default 10 seconds for connection timeout
    private _executing: boolean = false;
    /**
     * The promise for an in-flight execute operation whose protocol response
     * is still being consumed (the whole execution for execute(); only the
     * startup phase for executeReader()). A timeout deliberately rejects the
     * public promise before this operation has finished, so close() must keep
     * the stream alive until it settles.
     *
     * Note: once a reader has been handed to the caller, this is cleared while
     * rows are still being streamed — close() does not wait for an active
     * reader, it just closes the socket so the pending read rejects.
     */
    private _activeExecution: Promise<unknown> | null = null;
    private _exportStream: WriteStream | null = null;
    private _activeExternalHandler: ExternalTableHandler | null = null;
    private _currentExternal: ExternalTableContext = ExternalTableContext.denyAll();
    private readonly _decoder: RowDecoder;
    private _metadata: NzMetadata | null = null;

    /** Catalog and DDL helpers bound to this connection. */
    get meta(): NzMetadata {
        if (!this._metadata) this._metadata = new NzMetadata(this);
        return this._metadata;
    }

    // Static registry for virtual import streams
    private static _streamRegistry: Map<string, Readable> = new Map();

    static registerImportStream(id: string, stream: Readable) {
        NzConnection._streamRegistry.set(id, stream);
    }

    static unregisterImportStream(id: string) {
        NzConnection._streamRegistry.delete(id);
    }

    constructor(config: NzConnectionConfig | string) {
        super();
        // Copy the caller's object: the constructor normalises fields in place,
        // and mutating an object the caller still owns is surprising.
        this.config = typeof config === 'string' ? parseConnectionString(config) : { ...config };
        const clientType = normalizeClientType(this.config.clientType);
        // Fail before any socket is opened: the appliance ignores the marker for
        // client types it maps to "unknown", which is this driver's default.
        assertClientOsUserSupported(this.config.sendClientOsUser, clientType);
        if (
            this.config.externalTableTransfers !== undefined &&
            typeof this.config.externalTableTransfers !== 'boolean'
        ) {
            throw new RangeError('externalTableTransfers must be a boolean');
        }
        for (const optionName of ['localDataDir', 'externalTableDirectory', 'externalTableLogDirectory'] as const) {
            const value = this.config[optionName];
            if (value !== undefined && typeof value !== 'string') {
                throw new RangeError(`${optionName} must be a string`);
            }
        }
        // `sslmode` is the higher-level spelling: when the caller used it, derive
        // the handshake level from it unless they also gave an explicit level.
        if (this.config.sslMode !== undefined) {
            this.config.sslMode = normalizeSslMode(this.config.sslMode);
            if (this.config.securityLevel === undefined) {
                this.config.securityLevel = sslModeToSecurityLevel(this.config.sslMode);
            }
        }
        // Validate eagerly: a typo must not degrade a secured session to plaintext.
        this.config.securityLevel = normalizeSecurityLevel(this.config.securityLevel);
        // Resolve the certificate policy once, here, so every connect() uses the
        // same answer and a contradictory combination fails before any socket is
        // opened. The resolver throws for `verify-*` + rejectUnauthorized=false.
        const tlsPolicy = resolveTlsPolicy({
            sslMode: this.config.sslMode,
            securityLevel: this.config.securityLevel,
            rejectUnauthorized: this.config.rejectUnauthorized,
        });
        this.config.rejectUnauthorized = tlsPolicy.rejectUnauthorized;
        this._verifyHostname = tlsPolicy.verifyHostname;
        this._initBuffer();
        if (this.config.charVarcharEncoding !== undefined) {
            this.config.charVarcharEncoding = normalizeCharVarcharEncoding(this.config.charVarcharEncoding);
        }
        this._decoder = new RowDecoder({
            diagnostics: this._diag,
            valueCacheEnabled: this.config.valueCache !== false,
            charVarcharEncoding: this.config.charVarcharEncoding,
        });
        if (this.config.connectionTimeout !== undefined) {
            this.connectionTimeout = validateTimeoutConfig(this.config.connectionTimeout, 'connectionTimeout');
        }
        if (this.config.commandTimeout !== undefined) {
            this.commandTimeout = validateTimeoutConfig(this.config.commandTimeout, 'commandTimeout');
        }
        if (this.config.port !== undefined) {
            validatePort(this.config.port);
        }
    }

    private _createExternalTableIO(): ExternalTableIO {
        return {
            readBytes: (n) => this._readBytes(n),
            readInt32: () => this._readInt32(),
            write: (data) => {
                return new Promise<void>((resolve, reject) => {
                    if (!this._stream) {
                        reject(new Error('Not connected'));
                        return;
                    }
                    // Resolve/reject only from the write callback (or drain) so a late
                    // socket error cannot reject after the promise already settled.
                    let settled = false;
                    const fail = (err: Error) => {
                        if (settled) return;
                        settled = true;
                        reject(err);
                    };
                    const succeed = () => {
                        if (settled) return;
                        settled = true;
                        resolve();
                    };
                    const ok = this._stream.write(data, (err) => {
                        if (err) {
                            fail(err);
                            return;
                        }
                        if (ok) succeed();
                    });
                    if (!ok) {
                        this._stream.once('drain', succeed);
                    }
                });
            },
            emit: (event, ...args) => this.emit(event, ...args),
            getExportStream: () => this._exportStream,
            setExportStream: (s) => {
                this._exportStream = s;
            },
            hasImportStream: (id) => NzConnection._streamRegistry.has(id),
            getImportStream: (id) => NzConnection._streamRegistry.get(id) as Readable,
        };
    }

    /**
     * Clears every piece of per-session protocol state.
     *
     * Called from `connect()` before a socket is opened, so an instance that
     * faulted, timed out or was closed can be reused for a fresh session. The
     * value caches are dropped too: they hold decoded values, which are
     * independent of the session but would otherwise keep memory alive.
     */
    private _resetSessionState(): void {
        this._protocolFaulted = false;
        this._connected = false;
        this._closing = false;
        this._executing = false;
        this._inTransaction = false;
        this._discardRows = false;
        this._batchRowCache = null;
        this._batchRowCacheIndex = 0;
        this._activeExecution = null;
        this._currentExternal = ExternalTableContext.denyAll();
        this._activeExternalHandler = null;
        this._exportStream = null;
        this._intBufStart = 0;
        this._intBufEnd = 0;
        this._decoder.reset();
    }

    private async _cleanupActiveExternal(): Promise<void> {
        const handler = this._activeExternalHandler;
        if (!handler) return;
        try {
            await handler.cleanupPendingExport();
        } catch (err) {
            debug('Error cleaning up external-table export:', err);
        } finally {
            if (this._activeExternalHandler === handler) this._activeExternalHandler = null;
        }
    }

    async connect(): Promise<void> {
        if (!this.config.host) throw new Error('Host is required');
        if (this._connected) throw new Error('Connection is already open');
        // A new socket means a new protocol stream: none of the previous
        // session's state survives. Without this reset a protocol fault, an
        // abandoned execution or half-read frame left the instance
        // permanently unusable ("Connection protocol is invalid; reconnect
        // is required" on every later command), because `_protocolFaulted`
        // and the buffer cursors were only ever cleared by the constructor.
        await this._cleanupActiveExternal();
        this._resetSessionState();
        return new Promise((resolve, reject) => {
            let connectionTimedOut = false;
            let connectionTimer: NodeJS.Timeout | undefined;

            // Set up connection timeout
            if (this.connectionTimeout > 0) {
                connectionTimer = setTimeout(() => {
                    connectionTimedOut = true;
                    debug('Connection timeout triggered after', this.connectionTimeout, 'seconds');
                    if (this._socket) {
                        this._socket.destroy();
                    }
                    reject(new NzTimeoutError(`Connection timeout after ${this.connectionTimeout} seconds`));
                }, this.connectionTimeout * 1000);
            }

            const clearConnectionTimeout = () => {
                if (connectionTimer) {
                    clearTimeout(connectionTimer);
                    connectionTimer = undefined;
                }
            };

            const socket = new net.Socket();
            this._socket = socket;
            socket.connect(this.config.port || 5480, this.config.host, async () => {
                if (connectionTimedOut) return; // Already timed out
                debug('Socket connected');
                socket.setNoDelay(true);
                this._stream = socket;
                const handshake = new Handshake(socket, this._stream, this.config.host, {
                    ...this.config,
                    verifyHostname: this._verifyHostname,
                });
                try {
                    this._stream = await handshake.startup(
                        this.config.database,
                        this.config.user,
                        this.config.password
                    );
                    if (connectionTimedOut) return; // Check again after async handshake
                    clearConnectionTimeout();
                    this._connected = true;
                    // A new backend session never inherits the previous transaction.
                    // `close()` already clears this, but a dead socket can be
                    // reconnected with `connect()` directly, so reset here too.
                    this._inTransaction = false;
                    this._backendProcessId = handshake.backendProcessId;
                    this._backendSecretKey = handshake.backendSecretKey;
                    // Match the other drivers: text results are UTF-8 and
                    // text DATE/TIMESTAMP values use ISO regardless of the
                    // database or user default.
                    await this._bootstrapSession();
                    if (connectionTimedOut) return;
                    // Opt-in: the same startup statement the ODBC and C# drivers
                    // send, which is the only thing that fills
                    // _V_SESSION.CLIENT_OS_USERNAME. A failure here fails the
                    // connection, matching those drivers.
                    await this._reportClientOsUser();
                    if (connectionTimedOut) return;
                    resolve();
                } catch (err) {
                    clearConnectionTimeout();
                    socket.destroy();
                    reject(err);
                }
            });
            socket.on('error', (err) => {
                debug('Socket error', err);
                clearConnectionTimeout();
                if (!this._connected) reject(err);
                else this.emit('error', err);
            });
            this._socket.on('close', () => {
                debug('Socket closed');
                clearConnectionTimeout();
                this._connected = false;
                this.emit('close');
            });
        });
    }

    /**
     * Put the session in the state every other driver establishes on connect:
     * UTF-8 text results and ISO date rendering. Without these the same query
     * can decode differently depending on the database or user defaults.
     */
    private async _bootstrapSession(): Promise<void> {
        await this.createCommand("set nz_encoding to 'utf8'").execute();
        await this.createCommand("set DateStyle to 'ISO'").execute();
    }

    /**
     * Report the local OS account through the startup statement the ODBC and C#
     * drivers send.
     *
     * Netezza has no handshake field for this: the server copies the text after
     * `OS Username: ` out of a statement into `_V_SESSION.CLIENT_OS_USERNAME`.
     * An explicit `osUser` wins over the detected login, and `clientMetadata`
     * is independent - it only empties the handshake fields.
     */
    private async _reportClientOsUser(): Promise<void> {
        if (this.config.sendClientOsUser !== true) return;
        const osUser = this.config.osUser !== undefined ? this.config.osUser : detectOsUser();
        // A blank value fills nothing, so skip the round trip entirely.
        if (!osUser) return;
        const reader = await this.createCommand(buildClientInfoStatement(osUser)).executeReader();
        try {
            if (await reader.read()) {
                debug('Server version', reader.getValue(0));
            }
        } finally {
            await reader.close();
        }
    }

    async cancel(internalGen?: number): Promise<void> {
        if (!this._backendProcessId || !this._backendSecretKey) return;
        // If a newer command already started, this cancel is stale — abort.
        if (internalGen !== undefined && internalGen !== this._commandGeneration) {
            debug('Stale cancel detected — generation mismatch, skipping');
            return;
        }

        const timeoutSeconds = this.connectionTimeout || 10;
        return new Promise((resolve, reject) => {
            const socket = new net.Socket();
            let settled = false;
            let timer: NodeJS.Timeout | undefined;

            // One deadline covers the whole cancel request: connecting, writing
            // and waiting for the server to close. The previous code cleared
            // the timer once the socket connected, so a server that accepted
            // the cancel connection but never closed it left the promise (and
            // the socket) pending forever.
            const settle = (err?: Error) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                socket.removeAllListeners();
                socket.destroy();
                if (err) reject(err);
                else resolve();
            };

            timer = setTimeout(() => {
                debug('Cancel request timeout after', timeoutSeconds, 'seconds');
                settle(new NzTimeoutError(`Cancel connection timeout after ${timeoutSeconds} seconds`));
            }, timeoutSeconds * 1000);

            socket.on('error', (err) => {
                debug('Cancel socket error', err);
                settle(err);
            });

            socket.connect(this.config.port || 5480, this.config.host, () => {
                // Check right before sending — the command may have finished since connect started.
                if (internalGen !== undefined && internalGen !== this._commandGeneration) {
                    debug('Stale cancel after connect — generation mismatch, discarding socket');
                    settle();
                    return;
                }

                const buf = Buffer.alloc(16);
                PGUtil.writeInt32(buf, 16, 0);
                PGUtil.writeInt32(buf, 80877102, 4);
                PGUtil.writeInt32(buf, this._backendProcessId, 8);
                PGUtil.writeInt32(buf, this._backendSecretKey, 12);

                socket.write(buf, () => {});
                socket.on('close', () => settle());
                socket.on('end', () => settle());
            });
        });
    }

    /**
     * Close the connection. Idempotent — safe to call multiple times.
     * Emits `close` when the underlying socket closes.
     */
    async close(): Promise<void> {
        if (this._closing) {
            return;
        }
        // The backend session ends with this socket, so its transaction state
        // must not survive into a later reconnect on the same instance.
        this._inTransaction = false;
        await this._cleanupActiveExternal();
        this._currentExternal = ExternalTableContext.denyAll();
        if (!this._socket || this._socket.destroyed) {
            await this._waitForActiveExecution();
            this._connected = false;
            this._socket = null;
            this._stream = null;
            return;
        }

        this._closing = true;
        this._connected = false;
        const sock = this._socket;

        await new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                resolve();
            };
            sock.once('close', done);
            try {
                sock.end();
            } catch {
                /* ignore */
            }
            try {
                sock.destroy();
            } catch {
                /* ignore */
            }
            if (sock.destroyed) {
                done();
            }
        });

        // A timed-out executeReader() may still be unwinding its async
        // generator after the socket close event. Do not clear _stream until
        // that cleanup has completed.
        await this._waitForActiveExecution();
        this._socket = null;
        this._stream = null;
        this._closing = false;
    }

    /** True when a protocol frame boundary was lost and a reconnect is required. */
    get protocolFaulted(): boolean {
        return this._protocolFaulted;
    }

    /** True while a command or reader still owns the protocol stream. */
    get isBusy(): boolean {
        return this._executing;
    }

    private async _waitForActiveExecution(): Promise<void> {
        const activeExecution = this._activeExecution;
        if (activeExecution) {
            await activeExecution.catch(() => undefined);
        }
    }

    private _trackExecution<T>(execution: Promise<T>): Promise<T> {
        this._activeExecution = execution;
        execution.then(
            () => {
                if (this._activeExecution === execution) this._activeExecution = null;
            },
            () => {
                if (this._activeExecution === execution) this._activeExecution = null;
            }
        );
        return execution;
    }

    async [Symbol.asyncDispose](): Promise<void> {
        return this.close();
    }

    private _assertCanExecute(): void {
        if (this._protocolFaulted) {
            throw new Error('Connection protocol is invalid; reconnect is required');
        }
        if (this._closing || !this._connected || !this._stream) {
            throw new Error('Connection is closed');
        }
    }

    private _markProtocolFault(): void {
        this._protocolFaulted = true;
        this._connected = false;
        if (this._socket && !this._socket.destroyed) {
            this._socket.destroy();
        }
    }

    createCommand(sql?: string, params?: unknown[]): NzCommand {
        const cmd = new NzCommand(this);
        if (sql) cmd.commandText = sql;
        if (params) cmd.parameters = params;
        return cmd;
    }

    async beginTransaction(): Promise<void> {
        const cmd = this.createCommand('BEGIN');
        await this.execute(cmd);
    }

    async commit(): Promise<void> {
        const cmd = this.createCommand('COMMIT');
        await this.execute(cmd);
    }

    async rollback(): Promise<void> {
        const cmd = this.createCommand('ROLLBACK');
        await this.execute(cmd);
    }

    /**
     * Run `fn` inside a BEGIN/COMMIT transaction. Rolls back on throw.
     */
    async transaction<T>(fn: (conn: this) => Promise<T>): Promise<T> {
        await this.beginTransaction();
        try {
            const result = await fn(this);
            await this.commit();
            return result;
        } catch (err) {
            try {
                await this.rollback();
            } catch {
                /* ignore rollback failure */
            }
            throw err;
        }
    }

    /**
     * Execute SQL and buffer all rows. Parameters use client-side escaped interpolation ($1, $2, ...).
     */
    /**
     * Execute a query and buffer all returned rows.
     *
     * `T` is the type of each element of `result.rows` and defaults to
     * `QueryResultRow` (`Record<string, unknown>`). Pass an interface or type
     * literal to receive typed rows:
     *
     * ```typescript
     * const { rows } = await connection.query<{ id: number; name: string }>(
     *     'SELECT id, name FROM t WHERE id = $1',
     *     [42]
     * );
     * ```
     */
    async query<T = QueryResultRow>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
        const cmd = this.createCommand(sql, params);
        const reader = await this.executeReader(cmd);
        const rows: T[] = [];
        try {
            while (await reader.read()) {
                rows.push(reader.getRowObject() as unknown as T);
            }
        } finally {
            // Drains up to ReadyForQuery, which is where a late NoticeResponse
            // can still arrive. Notices are collected below, after the drain,
            // so they are not silently dropped.
            await reader.close();
        }

        const fields = (reader.columnDescriptions || []).map((c) => ({
            name: c.name,
            dataTypeID: c.typeOid,
            dataTypeSize: c.typeLen,
            dataTypeModifier: c.typeMod,
        }));

        return {
            rows,
            rowCount: cmd._recordsAffected >= 0 ? cmd._recordsAffected : rows.length,
            fields,
            notices: [...cmd.notices],
        } satisfies QueryResult<T>;
    }

    private async _skipBytes(n: number): Promise<void> {
        validateProtocolLength(n, 'buffer skip');
        await this._ensureBufferData(n);
        this._intBufStart += n;
    }

    /** Skips `n` bytes without growing the internal buffer (draining unread rows). */
    private async _discardBytes(n: number): Promise<void> {
        validateProtocolLength(n, 'buffer discard');
        const buffered = this._intBufEnd - this._intBufStart;
        if (buffered >= n) {
            this._intBufStart += n;
            return;
        }
        this._intBufStart = 0;
        this._intBufEnd = 0;
        let remaining = n - buffered;
        const stream = this._assertReadableStream();
        while (remaining > 0) {
            const chunk = stream.read() as Buffer | null;
            if (chunk === null) {
                await this._waitForReadable();
            } else if (chunk.length <= remaining) {
                remaining -= chunk.length;
            } else {
                this._feedBuffer(chunk.subarray(remaining));
                remaining = 0;
            }
        }
    }

    private readonly _readerRowSource: ReaderRowSource = {
        takeBufferedRow: () => this._takeBufferedRow(),
        discardRows: () => {
            this._discardRows = true;
            this._batchRowCache = null;
            this._batchRowCacheIndex = 0;
        },
    };

    /**
     * Pops the next row of the current batch. The generator checks the same
     * batch first when resumed, so rows taken here are never yielded again.
     */
    private _takeBufferedRow(): unknown[] | undefined {
        const cache = this._batchRowCache;
        if (cache === null) return undefined;
        const row = cache[this._batchRowCacheIndex++];
        if (this._batchRowCacheIndex >= cache.length) {
            this._batchRowCache = null;
            this._batchRowCacheIndex = 0;
        }
        this._diag.batchCacheHits++;
        return row;
    }

    /** Text-protocol counterpart of `_discardBufferedDbosRows` (`'D'` + shared header + length + payload). */
    private _discardBufferedDataRows(): number {
        let rows = 0;
        while (
            this._intBufEnd - this._intBufStart >= 9 &&
            this._intBuf[this._intBufStart] === BackendMessageCode.DataRow
        ) {
            const len = validateProtocolLength(this._intBuf.readInt32BE(this._intBufStart + 5), 'dataRowPayload');
            const frameEnd = this._intBufStart + 9 + len;
            if (frameEnd > this._intBufEnd) break;
            this._intBufStart = frameEnd;
            rows++;
        }
        return rows;
    }

    /**
     * Skips every complete RowStandard frame already buffered, so a drain does
     * not go back through the generator for each row. Returns the row count.
     */
    private _discardBufferedDbosRows(): number {
        let rows = 0;
        while (
            this._intBufEnd - this._intBufStart >= 13 &&
            this._intBuf[this._intBufStart] === BackendMessageCode.RowStandard
        ) {
            const rowLen = this._intBuf.readInt32BE(this._intBufStart + 9);
            validateProtocolLength(rowLen, 'rowStandardPayload', { allowZero: false });
            const frameEnd = this._intBufStart + 13 + rowLen;
            if (frameEnd > this._intBufEnd) break;
            this._intBufStart = frameEnd;
            rows++;
        }
        return rows;
    }

    private async _readBytes(n: number): Promise<Buffer> {
        validateProtocolLength(n, 'buffer read');
        this._diag.readBytesCalls++;
        this._diag.readBytesBytes += n;
        if (this._intBufEnd - this._intBufStart >= n) {
            const result = Buffer.from(this._intBuf.subarray(this._intBufStart, this._intBufStart + n));
            this._intBufStart += n;
            return result;
        }
        return this._readBytesSlow(n);
    }

    /** Reads a complete in-buffer payload without copying; parsing must finish before the next read. */
    private async _readBytesView(n: number): Promise<Buffer> {
        validateProtocolLength(n, 'buffer read');
        this._diag.readBytesCalls++;
        this._diag.readBytesBytes += n;
        if (this._intBufEnd - this._intBufStart >= n) {
            const result = this._intBuf.subarray(this._intBufStart, this._intBufStart + n);
            this._intBufStart += n;
            this._diag.textDataRowViewHits++;
            return result;
        }
        this._diag.textDataRowViewFallbacks++;
        return this._readBytesSlow(n);
    }

    private async _readBytesSlow(n: number): Promise<Buffer> {
        this._diag.readBytesSlowCalls++;
        this._diag.readBytesSlowBytes += n;
        const stream = this._assertReadableStream();
        if (n > this._intBuf.length) {
            const chunks: Buffer[] = [];
            const available = this._intBufEnd - this._intBufStart;
            if (available > 0) {
                chunks.push(Buffer.from(this._intBuf.subarray(this._intBufStart, this._intBufEnd)));
                this._intBufStart = 0;
                this._intBufEnd = 0;
            }

            let remaining = n - available;
            while (remaining > 0) {
                const chunk = stream.read() as Buffer | null;
                if (chunk !== null) {
                    if (chunk.length <= remaining) {
                        chunks.push(chunk);
                        remaining -= chunk.length;
                    } else {
                        chunks.push(chunk.slice(0, remaining));
                        this._feedBuffer(chunk.slice(remaining));
                        remaining = 0;
                    }
                } else {
                    await this._waitForReadable();
                }
            }
            return Buffer.concat(chunks, n);
        }

        if (this._intBuf.length - this._intBufStart < n) {
            this._ensureBufferCapacity(n - (this._intBufEnd - this._intBufStart));
        }

        while (this._intBufEnd - this._intBufStart < n) {
            const chunk = stream.read() as Buffer | null;
            if (chunk !== null) {
                this._appendChunk(chunk);
            } else {
                await this._waitForReadable();
            }
        }

        const result = Buffer.from(this._intBuf.subarray(this._intBufStart, this._intBufStart + n));
        this._intBufStart += n;
        return result;
    }

    private async _waitForReadable(): Promise<void> {
        const stream = this._stream;
        if (!stream || !this._socket || this._socket.destroyed) {
            throw new Error('Socket closed or destroyed during read');
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                if (settled) return;
                settled = true;
                stream.removeListener('readable', onReadable);
                stream.removeListener('close', onClose);
                stream.removeListener('error', onError);
                stream.removeListener('end', onClose);
            };
            const onReadable = () => {
                cleanup();
                resolve();
            };
            const onClose = () => {
                cleanup();
                reject(new Error('Socket closed/ended during read'));
            };
            const onError = (err: Error) => {
                cleanup();
                reject(err);
            };

            stream.once('readable', onReadable);
            stream.once('close', onClose);
            stream.once('end', onClose);
            stream.once('error', onError);
        });
    }

    private async _waitForReadableTimeout(timeoutMs: number): Promise<boolean> {
        const stream = this._stream;
        if (!stream || !this._socket || this._socket.destroyed) return false;
        return new Promise((resolve) => {
            let settled = false;
            const cleanup = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                stream.removeListener('readable', onReadable);
                stream.removeListener('close', onDone);
                stream.removeListener('error', onDone);
                stream.removeListener('end', onDone);
            };
            const onReadable = () => {
                cleanup();
                resolve(true);
            };
            const onDone = () => {
                cleanup();
                resolve(false);
            };
            const timer = setTimeout(
                () => {
                    cleanup();
                    resolve(false);
                },
                Math.max(1, timeoutMs)
            );

            stream.once('readable', onReadable);
            stream.once('close', onDone);
            stream.once('end', onDone);
            stream.once('error', onDone);
        });
    }

    private _feedBuffer(buf: Buffer): void {
        const stream = this._assertReadableStream();
        stream.unshift(buf);
    }

    /**
     * Returns the current stream, or throws a clean error when the connection
     * has been closed while a reader is still being consumed.
     */
    private _assertReadableStream(): Stream {
        const stream = this._stream;
        if (!stream || !this._socket || this._socket.destroyed) {
            throw new Error('Connection is closed');
        }
        return stream;
    }

    /**
     * Appends a whole socket chunk, compacting or growing the buffer when it
     * does not fit. Splitting it and `unshift`ing the rest back into the
     * stream made the stream copy those bytes again on the next read. A
     * chunk is bounded by the socket's buffered data (about its high-water
     * mark), and the buffer shrinks back after each response.
     */
    private _appendChunk(chunk: Buffer): void {
        if (this._intBuf.length - this._intBufEnd < chunk.length) {
            this._ensureBufferCapacity(chunk.length);
        }
        chunk.copy(this._intBuf, this._intBufEnd);
        this._intBufEnd += chunk.length;
    }

    /** Releases a read buffer that grew for a large response once it is nearly empty again. */
    private _shrinkReadBuffer(): void {
        const buffered = this._intBufEnd - this._intBufStart;
        if (this._intBuf.length <= READ_BUFFER_SHRINK_THRESHOLD || buffered > READ_BUFFER_INITIAL_SIZE) return;
        const newBuf = Buffer.allocUnsafe(READ_BUFFER_INITIAL_SIZE);
        if (buffered > 0) this._intBuf.copy(newBuf, 0, this._intBufStart, this._intBufEnd);
        this._intBuf = newBuf;
        this._intBufStart = 0;
        this._intBufEnd = buffered;
    }

    /** Copy any already-buffered socket bytes into the internal parse buffer. */
    private _pullAvailableFromStream(): number {
        if (!this._stream) return 0;
        let pulled = 0;
        while (true) {
            const chunk = this._stream.read() as Buffer | null;
            if (chunk === null) break;
            this._ensureBufferCapacity(chunk.length);
            chunk.copy(this._intBuf, this._intBufEnd);
            this._intBufEnd += chunk.length;
            pulled += chunk.length;
        }
        return pulled;
    }

    private _discardLeadingNulls(): number {
        let n = 0;
        while (this._intBufStart < this._intBufEnd && this._intBuf[this._intBufStart] === 0) {
            this._intBufStart++;
            n++;
        }
        return n;
    }

    private _bufferedAvailable(): number {
        return this._intBufEnd - this._intBufStart;
    }

    private async _waitForOrphanedBytes(needed: number, deadlineMs: number): Promise<boolean> {
        while (this._bufferedAvailable() < needed) {
            this._pullAvailableFromStream();
            if (this._bufferedAvailable() >= needed) return true;
            const remaining = deadlineMs - Date.now();
            if (remaining <= 0) return false;
            const got = await this._waitForReadableTimeout(Math.min(remaining, 250));
            if (!got && this._bufferedAvailable() < needed) {
                this._pullAvailableFromStream();
                if (this._bufferedAvailable() >= needed) return true;
                if (Date.now() >= deadlineMs) return false;
            }
        }
        return true;
    }

    private _protocolSyncError(context: string, detail: string): NzProtocolError {
        const preview = String(context || '')
            .replace(/\s+/g, ' ')
            .slice(0, 80);
        return new NzProtocolError(
            `Connection protocol out of sync before executing "${preview}": ${detail}. Reconnect required.`
        );
    }

    /**
     * If a previous command left an unread backend response on the wire/buffer
     * (e.g. abandoned SELECT CURRENT_SID after cancel/timeout), consume it up to
     * ReadyForQuery before sending the next query. Otherwise that leftover
     * RowDescription/DataRow is incorrectly attributed to the new command.
     */
    private async _ensureProtocolSynced(context: string): Promise<void> {
        const ORPHAN_DRAIN_MS = 2000;
        this._pullAvailableFromStream();
        this._discardLeadingNulls();
        if (this._bufferedAvailable() <= 0) return;

        debug('Orphaned backend data before command, draining:', this._bufferedAvailable(), context);
        const deadline = Date.now() + ORPHAN_DRAIN_MS;

        while (true) {
            this._pullAvailableFromStream();
            this._discardLeadingNulls();

            if (this._bufferedAvailable() <= 0) {
                // Do not treat empty buffer as synced — wait for ReadyForQuery / more data.
                if (!(await this._waitForOrphanedBytes(1, deadline))) {
                    throw this._protocolSyncError(context, 'orphaned response incomplete (no ReadyForQuery)');
                }
                continue;
            }

            if (!(await this._waitForOrphanedBytes(1, deadline))) {
                throw this._protocolSyncError(context, 'truncated orphaned message type byte');
            }

            let type = await this._readByte();
            while (type === 0) {
                if (!(await this._waitForOrphanedBytes(1, deadline))) {
                    throw this._protocolSyncError(context, 'truncated orphaned null padding');
                }
                type = await this._readByte();
            }

            // A transfer request can never be authorized while draining an
            // internal or previous response: there is no statement context to
            // match it against. The payload cannot be trusted either, so the
            // connection is faulted instead of reused.
            if (
                type === 'u'.charCodeAt(0) ||
                type === 'U'.charCodeAt(0) ||
                type === 'l'.charCodeAt(0) ||
                type === 'e'.charCodeAt(0)
            ) {
                this._markProtocolFault();
                throw new ExternalTableRefusedException(
                    'a server-requested external-table file transfer arrived while draining an internal or previous response'
                );
            }

            if (!(await this._waitForOrphanedBytes(4, deadline))) {
                throw this._protocolSyncError(context, `truncated orphaned header for type 0x${type.toString(16)}`);
            }

            // RowStandard has the shared four-byte response header followed by
            // an eight-byte DBOS header. The shared header is not a total frame
            // length (the appliance commonly sends 1 there), so only the DBOS
            // row length can be used to determine how many bytes to drain.
            if (type === BackendMessageCode.RowStandard) {
                await this._skipBytes(4);
                if (!(await this._waitForOrphanedBytes(8, deadline))) {
                    throw this._protocolSyncError(context, 'truncated orphaned RowStandard header');
                }
                const rowLength = this._intBuf.readInt32BE(this._intBufStart + 4);
                try {
                    validateProtocolLength(rowLength, 'orphanedRowStandardPayload', { allowZero: false });
                } catch {
                    throw this._protocolSyncError(context, `invalid orphaned RowStandard rowLength=${rowLength}`);
                }
                if (!(await this._waitForOrphanedBytes(rowLength, deadline))) {
                    throw this._protocolSyncError(context, 'truncated orphaned RowStandard payload');
                }
                await this._skipBytes(8 + rowLength);
                continue;
            }

            await this._skipBytes(4);

            if (type === BackendMessageCode.ReadyForQuery || type === BackendMessageCode.ReadyForQueryAlt) {
                this._discardLeadingNulls();
                return;
            }

            if (
                type === BackendMessageCode.EmptyQueryResponse ||
                type === BackendMessageCode.ControlZero ||
                type === BackendMessageCode.ControlA
            ) {
                continue;
            }

            if (
                type === BackendMessageCode.CommandComplete ||
                type === BackendMessageCode.ErrorResponse ||
                type === BackendMessageCode.NoticeResponse ||
                type === BackendMessageCode.RowDescription ||
                type === BackendMessageCode.DataRow ||
                type === BackendMessageCode.RowDescriptionStandard ||
                type === BackendMessageCode.BackendPayloadP
            ) {
                if (!(await this._waitForOrphanedBytes(4, deadline))) {
                    throw this._protocolSyncError(context, `truncated orphaned length for type 0x${type.toString(16)}`);
                }
                const len = await this._readInt32();
                try {
                    validateProtocolLength(len, 'orphanedPayload');
                } catch {
                    throw this._protocolSyncError(
                        context,
                        `invalid orphaned length=${len} for type 0x${type.toString(16)}`
                    );
                }
                if (len > 0) {
                    if (!(await this._waitForOrphanedBytes(len, deadline))) {
                        throw this._protocolSyncError(
                            context,
                            `truncated orphaned payload for type 0x${type.toString(16)}`
                        );
                    }
                    await this._skipBytes(len);
                }
                continue;
            }

            // Unknown length-prefixed backend message
            if (!(await this._waitForOrphanedBytes(4, deadline))) {
                throw this._protocolSyncError(
                    context,
                    `truncated orphaned length for unknown type 0x${type.toString(16)}`
                );
            }
            const len = await this._readInt32();
            try {
                validateProtocolLength(len, 'orphanedUnknownPayload');
            } catch {
                throw this._protocolSyncError(
                    context,
                    `invalid orphaned length=${len} for unknown type 0x${type.toString(16)}`
                );
            }
            if (len > 0) {
                if (!(await this._waitForOrphanedBytes(len, deadline))) {
                    throw this._protocolSyncError(
                        context,
                        `truncated orphaned payload for unknown type 0x${type.toString(16)}`
                    );
                }
                await this._skipBytes(len);
            }
        }
    }

    private async _readInt32(): Promise<number> {
        await this._ensureBufferData(4);
        const val = this._intBuf.readInt32BE(this._intBufStart);
        this._intBufStart += 4;
        return val;
    }

    private async _readByte(): Promise<number> {
        await this._ensureBufferData(1);
        const val = this._intBuf[this._intBufStart];
        this._intBufStart += 1;
        return val;
    }

    private async _ensureBufferData(n: number): Promise<void> {
        validateProtocolLength(n, 'buffer read');
        if (this._intBufEnd - this._intBufStart >= n) return;

        if (this._intBuf.length - this._intBufStart < n) {
            this._ensureBufferCapacity(n - (this._intBufEnd - this._intBufStart));
        }

        const stream = this._assertReadableStream();
        while (this._intBufEnd - this._intBufStart < n) {
            const chunk = stream.read() as Buffer | null;
            if (chunk !== null) {
                this._appendChunk(chunk);
            } else {
                await this._waitForReadable();
            }
        }
    }

    async execute(command: NzCommand, bufferOnly?: boolean): Promise<boolean>;
    async execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;
    async execute(
        commandOrSql: NzCommand | string,
        bufferOnlyOrParams: boolean | unknown[] = false
    ): Promise<boolean | ExecuteResult> {
        if (typeof commandOrSql === 'string') {
            const cmd = this.createCommand(
                commandOrSql,
                Array.isArray(bufferOnlyOrParams) ? bufferOnlyOrParams : undefined
            );
            const rowCount = await cmd.executeNonQuery();
            return { rowCount, notices: [...cmd.notices] };
        }

        const timeoutSeconds = commandOrSql.commandTimeout;
        await this._waitForActiveExecution();
        if (!timeoutSeconds || timeoutSeconds <= 0) {
            return this._doExecute(commandOrSql);
        }

        const execGen = this._commandGeneration + 1;
        let timer: NodeJS.Timeout | undefined;
        const execPromise = this._trackExecution(this._doExecute(commandOrSql));

        const timeoutPromise = new Promise<boolean>((_resolve, reject) => {
            timer = setTimeout(() => {
                debug('Command timeout triggered');
                // Reject immediately so the caller always sees the timeout,
                // regardless of how cancel() or the socket close race settles.
                reject(new NzTimeoutError());
                this.cancel(execGen).catch((e: unknown) => {
                    debug('Cancel failed during timeout:', (e as Error).message);
                });
            }, timeoutSeconds * 1000);
        });

        try {
            return await Promise.race([execPromise, timeoutPromise]);
        } catch (err: unknown) {
            if (isNzTimeoutError(err)) {
                execPromise.catch(() => {});
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    private async _doExecute(command: NzCommand): Promise<boolean> {
        this._assertCanExecute();
        if (this._executing) {
            throw new Error('Connection is already executing a command');
        }
        this._executing = true;
        this._commandGeneration++;
        const prevInTransaction = this._inTransaction;
        let sentQuery: string | null = null;
        try {
            debug('Executing:', command.commandText);
            await this._ensureProtocolSynced(command.commandText);
            this._assertCanExecute();
            await this._cleanupActiveExternal();
            sentQuery = this._preExecution(command);

            let error: Error | null = null;
            const notices: string[] = [];
            let rowsSeen = 0;
            let sawResultSet = false;
            for await (const msg of this._responseGenerator(command)) {
                if (msg.type === 'ErrorResponse') {
                    error = msg.error || createNzDatabaseError(msg.message);
                } else if (msg.type === 'NoticeResponse') {
                    notices.push(msg.message);
                } else if (msg.type === 'RowDescription' || msg.type === 'RowDescriptionStandard') {
                    sawResultSet = true;
                } else if (msg.type === 'DataRow') {
                    sawResultSet = true;
                    rowsSeen += 1;
                }
            }
            command._notices = notices;
            // SELECT (and similar) CommandComplete often has no row count; use drained rows.
            if (command._recordsAffected < 0 && sawResultSet) {
                command._recordsAffected = rowsSeen;
            }
            if (error) throw error;
            return true;
        } catch (err) {
            if (sentQuery === null) {
                // The packet never left: the server state is unchanged.
                this._inTransaction = prevInTransaction;
            } else {
                this._restoreTransactionStateOnError(sentQuery, prevInTransaction);
            }
            if (err instanceof NzProtocolError || err instanceof ExternalTableRefusedException) {
                this._markProtocolFault();
            }
            throw err;
        } finally {
            this._executing = false;
        }
    }

    /**
     * Execute a command and return a streaming reader.
     *
     * `T` is the row shape returned by `reader.getRowObject()` and by async
     * iteration. It defaults to `QueryResultRow`
     * (`Record<string, unknown>`); pass an interface or type literal for typed
     * rows:
     *
     * ```typescript
     * const reader = await connection.executeReader<{ TABLENAME: string }>(
     *     connection.createCommand('SELECT TABLENAME FROM _V_TABLE')
     * );
     * for await (const row of reader) console.log(row.TABLENAME);
     * ```
     */
    async executeReader<T = QueryResultRow>(command: NzCommand): Promise<NzDataReader<T>> {
        const timeoutSeconds = command.commandTimeout || this.commandTimeout;
        await this._waitForActiveExecution();
        if (!timeoutSeconds || timeoutSeconds <= 0) {
            return this._doExecuteReader<T>(command);
        }

        const execGen = this._commandGeneration + 1;
        let timer: NodeJS.Timeout | undefined;
        const execPromise = this._trackExecution(this._doExecuteReader<T>(command));

        const timeoutPromise = new Promise<NzDataReader<T>>((_resolve, reject) => {
            timer = setTimeout(() => {
                debug('Command timeout triggered');
                // Reject immediately so the caller always sees the timeout,
                // regardless of how cancel() or the socket close race settles.
                reject(new NzTimeoutError());
                this.cancel(execGen).catch((e: unknown) => {
                    debug('Cancel failed during timeout:', (e as Error).message);
                });
            }, timeoutSeconds * 1000);
        });

        try {
            return await Promise.race([execPromise, timeoutPromise]);
        } catch (err: unknown) {
            if (isNzTimeoutError(err)) {
                // If the execution actually completed before the cancel landed,
                // it resolved with a reader that nobody received. Close it so
                // releaseCallback fires and _executing is not stuck as true,
                // which would permanently block the connection.
                execPromise
                    .then((reader) => {
                        if (reader) {
                            reader.close().catch(() => undefined);
                        }
                    })
                    .catch(() => undefined);
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    private async _doExecuteReader<T = QueryResultRow>(command: NzCommand): Promise<NzDataReader<T>> {
        this._assertCanExecute();
        if (this._executing) {
            throw new Error('Connection is already executing a command');
        }
        this._executing = true;
        this._commandGeneration++;
        this._resetDiag();
        const prevInTransaction = this._inTransaction;
        let sentQuery: string | null = null;

        try {
            debug('Executing Reader:', command.commandText);
            await this._ensureProtocolSynced(command.commandText);
            this._assertCanExecute();
            await this._cleanupActiveExternal();
            sentQuery = this._preExecution(command);

            const generator = this._responseGenerator(command);
            let columns: ColumnInfo[] = [];
            let columnNullability: boolean[] | null = null;

            let item = await generator.next();
            let error: Error | null = null;
            let initialNextItem: ResponseMessage | null = null;
            const notices: string[] = [];

            while (!item.done) {
                const val = item.value;
                if (val.type === 'RowDescription') {
                    columns = val.columns as ColumnInfo[];
                    columnNullability = null;
                } else if (val.type === 'RowDescriptionStandard') {
                    const desc = val.desc;
                    if (desc && desc.numFields > 0) {
                        columnNullability = [...desc.fieldNullAllowed];
                        if (columns.length === 0) {
                            const ps = command._cachedRowDescription;
                            if (ps?.description) {
                                columns = ps.description;
                            }
                        }
                    }
                } else if (val.type === 'DataRow' || val.type === 'CommandComplete' || val.type === 'ReadyForQuery') {
                    if (!error && columns.length > 0) {
                        initialNextItem = val;
                        break;
                    }
                } else if (val.type === 'ErrorResponse') {
                    error = val.error || createNzDatabaseError(val.message);
                } else if (val.type === 'NoticeResponse') {
                    notices.push(val.message);
                }

                item = await generator.next();
            }

            command._notices = notices;

            if (error) {
                this._executing = false;
                throw error;
            }

            return new NzDataReader(
                command,
                generator as AsyncGenerator<GeneratorItem>,
                columns as ColumnDescription[] | null,
                columnNullability,
                () => {
                    this._executing = false;
                },
                initialNextItem as GeneratorItem | null,
                this._readerRowSource
            ) as unknown as NzDataReader<T>;
        } catch (e) {
            if (sentQuery === null) {
                this._inTransaction = prevInTransaction;
            } else {
                this._restoreTransactionStateOnError(sentQuery, prevInTransaction);
            }
            if (e instanceof NzProtocolError || e instanceof ExternalTableRefusedException) {
                this._markProtocolFault();
            }
            this._executing = false;
            throw e;
        }
    }

    /**
     * True while the session is inside an explicit transaction opened with
     * `BEGIN` / `START TRANSACTION` and not yet ended by `COMMIT` / `ROLLBACK` /
     * `END` / `ABORT`.
     *
     * Netezza does not report the transaction status: `ReadyForQuery` is framed
     * as `Z` + code + a zero-length payload, with no PostgreSQL-style status
     * byte. The state is therefore tracked from the statements this driver
     * sends. Set it defensively: an unnecessary `ROLLBACK` is only a notice on
     * Netezza, while an unnoticed open transaction would leak to the next
     * pool checkout.
     */
    get inTransaction(): boolean {
        return this._inTransaction;
    }

    /**
     * Updates {@link inTransaction} from the statement text about to be sent.
     * Returns the pending end-state (`true`/`false`) or `null` when the text
     * holds no transaction boundary.
     */
    private _trackTransactionState(sql: string): boolean | null {
        const { state } = parseTransactionState(sql);
        if (state !== null) this._inTransaction = state;
        return state;
    }

    /**
     * Repairs {@link inTransaction} after a failed execution whose packet was
     * already sent. See {@link restoreTransactionStateOnError} for the rationale.
     */
    private _restoreTransactionStateOnError(query: string, prev: boolean): void {
        this._inTransaction = restoreTransactionStateOnError(query, prev);
    }
    private _preExecution(command: NzCommand): string {
        const query =
            command.parameters && command.parameters.length > 0
                ? substituteParameters(command.commandText, command.parameters)
                : command.commandText;
        this._trackTransactionState(query);
        this._commandNumber++;
        if (this._commandNumber > 100000) this._commandNumber = 1;
        this._assertReadableStream().write(buildSimpleQueryPacket(query, this._commandNumber));
        this._currentExternal = ExternalTableContext.forStatement(this.config, query);
        return query;
    }

    private async *_responseGenerator(command: NzCommand): AsyncGenerator<ResponseMessage> {
        // Every response gets its own handler bound to the statement that was
        // actually sent; per-command state such as an unload request cannot
        // leak into another answer.
        const external = new ExternalTableHandler(this._createExternalTableIO(), this._currentExternal);
        this._activeExternalHandler = external;
        // Protocol faults are recorded here rather than in a `yield*` wrapper:
        // delegation adds a promise hop to every yielded row.
        try {
            this._decoder.reset();
            this._batchRowCache = null;
            this._batchRowCacheIndex = 0;
            this._discardRows = false;

            let completed = false;

            while (!completed) {
                // Drain batch cache first
                if (this._batchRowCache && this._batchRowCacheIndex < this._batchRowCache.length) {
                    const cached = this._batchRowCache[this._batchRowCacheIndex++];
                    if (this._batchRowCacheIndex === this._batchRowCache.length) {
                        this._batchRowCache = null;
                        this._batchRowCacheIndex = 0;
                    }
                    this._diag.batchCacheHits++;
                    this._diag.generatorYields++;
                    this._diag.generatorYieldsDataRow++;
                    yield { type: 'DataRow', row: cached };
                    continue;
                }

                let type = await this._readByte();

                while (type === 0) {
                    type = await this._readByte();
                }

                if (type === 'x'.charCodeAt(0)) {
                    await this._skipBytes(4);
                    await external.cleanupPendingExport();
                    debug('Error operation cancel (Ext Tbl)');
                    continue;
                }

                if (
                    type === 'u'.charCodeAt(0) ||
                    type === 'U'.charCodeAt(0) ||
                    type === 'l'.charCodeAt(0) ||
                    type === 'e'.charCodeAt(0)
                ) {
                    try {
                        if (type === 'u'.charCodeAt(0)) {
                            await external.handleExportStart();
                        } else if (type === 'U'.charCodeAt(0)) {
                            await external.handleExportData();
                        } else if (type === 'l'.charCodeAt(0)) {
                            await external.handleImport();
                        } else {
                            await external.handleLogMessage();
                        }
                    } catch (err) {
                        // A transfer message is only half-consumed when its
                        // handler throws (refusal, local file error, bad frame):
                        // the rest of the server payload cannot be skipped, so
                        // the connection is faulted and must be reconnected.
                        this._markProtocolFault();
                        throw err;
                    }
                    continue;
                }

                if (type === BackendMessageCode.RowStandard) {
                    await this._skipBytes(4);
                    if (this._discardRows) {
                        await this._ensureBufferData(8);
                        const rowLength = this._intBuf.readInt32BE(this._intBufStart + 4);
                        validateProtocolLength(rowLength, 'rowStandardPayload', { allowZero: false });
                        await this._discardBytes(8 + rowLength);
                        this._diag.discardedRows += 1 + this._discardBufferedDbosRows();
                        continue;
                    }
                    // In-place decode: read the DBOS row straight from the internal
                    // buffer without copying it into a temporary frame.
                    this._diag.resReadDbosTupleCalls++;
                    await this._ensureBufferData(8);
                    const dbosRowLength = this._intBuf.readInt32BE(this._intBufStart + 4);
                    validateProtocolLength(dbosRowLength, 'rowStandardPayload', { allowZero: false });
                    const dbosTotal = 8 + dbosRowLength;
                    await this._ensureBufferData(dbosTotal);
                    const row = this._decoder.decodeDbosRow(
                        this._intBuf,
                        this._intBufStart + 8,
                        this._intBufStart + dbosTotal
                    );
                    this._intBufStart += dbosTotal;
                    // Try batch-read more rows from internal buffer while data is hot
                    if (!this._batchRowCache) {
                        const batch = this._decoder.readDbosBatch(this._intBuf, this._intBufStart, this._intBufEnd);
                        this._intBufStart = batch.next;
                        if (batch.rows.length > 0) {
                            this._batchRowCache = batch.rows;
                            this._batchRowCacheIndex = 0;
                        }
                    }
                    this._diag.generatorYields++;
                    this._diag.generatorYieldsDataRow++;
                    yield { type: 'DataRow', row };
                    continue;
                }

                await this._skipBytes(4);

                if (type === BackendMessageCode.CommandComplete) {
                    const len = validateProtocolLength(await this._readInt32(), 'commandCompletePayload');
                    const data = await this._readBytes(len);
                    const commandText = data.toString('utf8');
                    debug('CommandComplete:', commandText);
                    const rowsAffected = parseCommandCompleteRows(commandText);
                    command._recordsAffected = rowsAffected;
                    this._diag.generatorYields++;
                    this._diag.generatorYieldsCmdComplete++;
                    yield { type: 'CommandComplete', text: commandText, rowsAffected };
                    continue;
                }

                if (type === BackendMessageCode.ReadyForQuery) {
                    completed = true;
                    await external.cleanupPendingExport();
                    this._currentExternal = ExternalTableContext.denyAll();
                    this._shrinkReadBuffer();
                    this._diag.generatorYields++;
                    yield { type: 'ReadyForQuery' };
                    continue;
                }

                if (type === BackendMessageCode.ReadyForQueryAlt) {
                    completed = true;
                    await external.cleanupPendingExport();
                    this._currentExternal = ExternalTableContext.denyAll();
                    this._shrinkReadBuffer();
                    continue;
                }
                if (type === BackendMessageCode.ControlZero || type === BackendMessageCode.ControlA) {
                    continue;
                }

                if (type === BackendMessageCode.BackendPayloadP) {
                    const len = validateProtocolLength(await this._readInt32(), 'backendPayloadP');
                    await this._readBytes(len);
                    continue;
                }

                if (type === BackendMessageCode.ErrorResponse) {
                    const len = validateProtocolLength(await this._readInt32(), 'errorResponsePayload');
                    const data = await this._readBytes(len);
                    const err = createNzDatabaseError(data);
                    yield { type: 'ErrorResponse', message: err.message, error: err };
                    continue;
                }

                if (type === BackendMessageCode.RowDescription) {
                    const len = validateProtocolLength(await this._readInt32(), 'rowDescriptionPayload');
                    const data = await this._readBytes(len);
                    const columns = this._decoder.parseRowDescription(data);
                    if (command) command._cachedRowDescription = { description: columns };
                    this._diag.generatorYields++;
                    this._diag.generatorYieldsRowDesc++;
                    yield { type: 'RowDescription', columns };
                    continue;
                }

                if (type === BackendMessageCode.DataRow) {
                    const len = validateProtocolLength(await this._readInt32(), 'dataRowPayload');
                    if (this._discardRows) {
                        await this._discardBytes(len);
                        this._diag.discardedRows += 1 + this._discardBufferedDataRows();
                        continue;
                    }
                    this._diag.textParseDataRowCalls++;
                    const data = await this._readBytesView(len);
                    const row = this._decoder.decodeTextRow(data);
                    if (!this._batchRowCache) {
                        const batch = this._decoder.readTextBatch(
                            this._intBuf,
                            this._intBufStart,
                            this._intBufEnd,
                            BackendMessageCode.DataRow
                        );
                        this._intBufStart = batch.next;
                        if (batch.rows.length > 0) {
                            this._batchRowCache = batch.rows;
                            this._batchRowCacheIndex = 0;
                        }
                    }
                    this._diag.generatorYields++;
                    this._diag.generatorYieldsDataRow++;
                    yield { type: 'DataRow', row };
                    continue;
                }

                if (type === BackendMessageCode.RowDescriptionStandard) {
                    const len = validateProtocolLength(await this._readInt32(), 'rowDescriptionStandardPayload');
                    const data = await this._readBytes(len);
                    this._decoder.parseTupleDescriptor(data, command?._cachedRowDescription);
                    yield { type: 'RowDescriptionStandard', desc: this._decoder.tupleDescription };
                    continue;
                }

                if (type === BackendMessageCode.NoticeResponse) {
                    const len = validateProtocolLength(await this._readInt32(), 'noticeResponsePayload');
                    const data = await this._readBytes(len);
                    const message = data.toString('utf8').replace(/\0/g, '').trim();
                    debug(`Notice: ${message}`);
                    this.emit('notice', { message });
                    yield { type: 'NoticeResponse', message };
                    continue;
                }

                debug('Unknown message:', `0x${type.toString(16)}`);
                const len = validateProtocolLength(await this._readInt32(), 'unknownMessagePayload');
                if (len > 0) await this._readBytes(len);
            }
        } catch (err) {
            if (err instanceof NzProtocolError || err instanceof ExternalTableRefusedException) {
                this._markProtocolFault();
            }
            throw err;
        } finally {
            try {
                await external.cleanupPendingExport();
            } catch (err) {
                debug('Error cleaning up external-table export:', err);
            }
            if (this._activeExternalHandler === external) this._activeExternalHandler = null;
        }
    }
}

export { NzConnection };
