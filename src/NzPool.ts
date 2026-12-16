import { EventEmitter } from 'node:events';
import {
    NzConnection,
    type NzConnectionConfig,
    type ExecuteResult,
    type QueryResult,
    type QueryResultRow,
} from './NzConnection';
import { NzDatabaseError } from './errors/NzDatabaseError';
import { ExternalTableRefusedException } from './errors/ExternalTableRefusedException';

const debug = require('debug')('nz:pool');

/**
 * Configuration for the connection pool
 */
export interface NzPoolConfig extends NzConnectionConfig {
    /** Maximum number of connections in the pool (default: 10) */
    max?: number;
    /**
     * Minimum number of idle connections to maintain (default: 0).
     * When min > 0, connections are pre-created into the idle pool after construction.
     */
    min?: number;
    /** Milliseconds a connection can sit idle before being closed (default: 10000). Set 0 to disable. */
    idleTimeoutMillis?: number;
    /** Milliseconds to wait for a connection before timing out (default: 0 = no timeout) */
    connectionTimeoutMillis?: number;
    /** Maximum number of times a connection can be checked out before being destroyed (default: Infinity) */
    maxUses?: number;
    /** Maximum lifetime of a connection in seconds (default: 0 = no limit) */
    maxLifetimeSeconds?: number;
    /** If true, allow Node.js process to exit even if pool has idle connections (default: false) */
    allowExitOnIdle?: boolean;
    /**
     * Roll back an explicit transaction before a checked-out connection returns
     * to the idle queue (default: true).
     *
     * Without this, a caller that runs `BEGIN` and releases without committing
     * hands the next checkout a session that is still inside an open
     * transaction, including its uncommitted data. Netezza reports a plain
     * notice (not an error) for `ROLLBACK` with no transaction in progress, so
     * the rollback is safe to issue on a connection that only looks dirty.
     */
    rollbackOnRelease?: boolean;
}

interface IdleItem {
    client: NzConnection;
    timeoutId: ReturnType<typeof setTimeout> | undefined;
}

interface PendingItem {
    callback: (err: Error | undefined, client?: NzConnection, release?: (err?: Error) => void) => void;
    timedOut: boolean;
}

/**
 * Result of {@link NzPool.healthCheck}.
 *
 * `ok: false` does not mean the pool is unusable: the probe connection was
 * discarded, and a later checkout may still succeed.
 */
export interface PoolHealthCheckResult {
    /** True when a pooled connection answered `SELECT 1` successfully. */
    ok: boolean;
    /** Wall-clock duration of the probe in milliseconds, including checkout. */
    latencyMs: number;
    /** Why the probe failed; absent when `ok` is true. */
    error?: Error;
}

/**
 * A connection pool for NzConnection instances.
 *
 * Manages a pool of reusable database connections with configurable limits,
 * idle timeouts, lifetime management, and health checking.
 *
 * @example
 * ```typescript
 * const pool = new NzPool({
 *   host: 'netezza-host',
 *   database: 'mydb',
 *   user: 'admin',
 *   password: 'secret',
 *   max: 10,
 *   min: 2, // pre-creates 2 idle connections
 *   idleTimeoutMillis: 30000,
 * });
 *
 * // Simple query — returns rows and auto-releases the connection
 * const { rows } = await pool.query('SELECT * FROM my_table WHERE id = $1', [42]);
 *
 * // Manual checkout
 * const { client, release } = await pool.connect();
 * try {
 *   const cmd = client.createCommand('SELECT 1');
 *   await cmd.execute();
 * } finally {
 *   release();
 * }
 *
 * await pool.end();
 * ```
 */
class NzPool extends EventEmitter {
    private _config: NzPoolConfig;
    private _clients: NzConnection[] = [];
    private _idle: IdleItem[] = [];
    private _expired: WeakSet<NzConnection> = new WeakSet();
    private _pendingQueue: PendingItem[] = [];
    private _ending: boolean = false;
    private _ended: boolean = false;
    private _endCallback: (() => void) | undefined;
    private _useCount: WeakMap<NzConnection, number> = new WeakMap();
    private _removing: WeakSet<NzConnection> = new WeakSet();
    private _connecting: WeakSet<NzConnection> = new WeakSet();
    private _connectingRequests: WeakMap<NzConnection, PendingItem> = new WeakMap();
    /** Max-lifetime timers, so `_remove()` can clear them. */
    private _lifetimeTimers: WeakMap<NzConnection, ReturnType<typeof setTimeout>> = new WeakMap();
    /** In-flight `close()` calls, so `end()` resolves only once sockets are gone. */
    private _pendingCloses: Set<Promise<void>> = new Set();
    /** Pending retry for a failed `min` warmup connection, so a down server does not spin. */
    private _minIdleRetryTimer: ReturnType<typeof setTimeout> | undefined;
    private _minIdleRetryDelayMs: number = 1000;
    private static readonly MAX_MIN_IDLE_RETRY_DELAY_MS = 30000;

    private readonly _max: number;
    private readonly _min: number;
    private readonly _idleTimeoutMillis: number;
    private readonly _connectionTimeoutMillis: number;
    private readonly _maxUses: number;
    private readonly _maxLifetimeSeconds: number;
    private readonly _allowExitOnIdle: boolean;
    private readonly _rollbackOnRelease: boolean;

    constructor(config: NzPoolConfig) {
        super();
        this._config = { ...config };
        this._max = config.max ?? 10;
        this._min = config.min ?? 0;
        this._idleTimeoutMillis = config.idleTimeoutMillis ?? 10000;
        this._connectionTimeoutMillis = config.connectionTimeoutMillis ?? 0;
        this._maxUses = config.maxUses ?? Infinity;
        this._maxLifetimeSeconds = config.maxLifetimeSeconds ?? 0;
        this._allowExitOnIdle = config.allowExitOnIdle ?? false;
        this._rollbackOnRelease = config.rollbackOnRelease ?? true;

        if (!Number.isInteger(this._max) || this._max <= 0) {
            throw new RangeError('Pool max must be a positive integer');
        }
        if (!Number.isInteger(this._min) || this._min < 0 || this._min > this._max) {
            throw new RangeError('Pool min must be an integer between 0 and max');
        }
        if (!Number.isFinite(this._idleTimeoutMillis) || this._idleTimeoutMillis < 0) {
            throw new RangeError('Pool idleTimeoutMillis must be a non-negative finite number');
        }
        if (!Number.isFinite(this._connectionTimeoutMillis) || this._connectionTimeoutMillis < 0) {
            throw new RangeError('Pool connectionTimeoutMillis must be a non-negative finite number');
        }
        if (!Number.isFinite(this._maxLifetimeSeconds) || this._maxLifetimeSeconds < 0) {
            throw new RangeError('Pool maxLifetimeSeconds must be a non-negative finite number');
        }
        if (!Number.isFinite(this._maxUses) || this._maxUses <= 0) {
            if (this._maxUses !== Infinity) {
                throw new RangeError('Pool maxUses must be a positive finite number or Infinity');
            }
        }

        if (this._min > 0) {
            process.nextTick(() => this._ensureMinIdle());
        }
    }

    /** Number of clients waiting in the queue for a connection */
    get waitingCount(): number {
        return this._pendingQueue.length;
    }

    /** Number of idle connections currently in the pool */
    get idleCount(): number {
        return this._idle.length;
    }

    /** Total number of connections managed by the pool (idle + in-use) */
    get totalCount(): number {
        return this._clients.length;
    }

    /** Number of connections that have exceeded their max lifetime */
    get expiredCount(): number {
        return this._clients.reduce((acc, c) => acc + (this._expired.has(c) ? 1 : 0), 0);
    }

    /**
     * Emits `error` only when a listener is attached.
     *
     * `EventEmitter` throws for an unhandled `error` event, so a failed warmup
     * connection (`min > 0`) or a background health check used to crash a
     * process that never subscribed. Those failures are not actionable for a
     * caller that already sees the checkout fail, so without a listener they
     * are logged at debug level instead.
     */
    private _emitError(error: Error): void {
        if (this.listenerCount('error') > 0) {
            this.emit('error', error);
            return;
        }
        debug('pool error with no listener attached', error);
    }

    private _isFull(): boolean {
        return this._clients.length >= this._max;
    }

    private _isAboveMin(): boolean {
        return this._clients.length > this._min;
    }

    /**
     * Checkout a connection from the pool.
     * Returns a promise with the client and a release function.
     */
    async connect(): Promise<{ client: NzConnection; release: (err?: Error) => void }> {
        if (this._ending) {
            throw new Error('Cannot use a pool after calling end on the pool');
        }

        return new Promise<{ client: NzConnection; release: (err?: Error) => void }>((resolve, reject) => {
            const callback = (err: Error | undefined, client?: NzConnection, release?: (err?: Error) => void) => {
                if (err) return reject(err);
                if (!client || !release) {
                    reject(new Error('Pool checkout completed without a client or release function'));
                    return;
                }
                resolve({ client, release });
            };

            // If we have idle clients, use one immediately
            if (this._idle.length) {
                const pendingItem: PendingItem = { callback, timedOut: false };
                this._pendingQueue.push(pendingItem);
                // Schedule pulse on next tick to process queue
                process.nextTick(() => this._pulseQueue());
                return;
            }

            // If pool isn't full, create a new connection
            if (!this._isFull()) {
                const pendingItem: PendingItem = { callback, timedOut: false };
                this._newClient(pendingItem);
                return;
            }

            // Pool is full, queue this request
            if (!this._connectionTimeoutMillis) {
                this._pendingQueue.push({ callback, timedOut: false });
                return;
            }

            // Set up connection timeout
            const pendingItem: PendingItem = { callback: () => {}, timedOut: false };
            const tid = setTimeout(() => {
                this._pendingQueue = this._pendingQueue.filter((i) => i !== pendingItem);
                pendingItem.timedOut = true;
                callback(new Error('Timeout exceeded when trying to connect'));
            }, this._connectionTimeoutMillis);

            if (tid.unref) tid.unref();

            pendingItem.callback = (err, client, release) => {
                clearTimeout(tid);
                callback(err, client, release);
            };

            this._pendingQueue.push(pendingItem);
        });
    }

    /**
     * Execute a query using a connection from the pool and buffer all rows.
     * The connection is automatically released after execution.
     *
     * `T` is the type of each element of `result.rows` and defaults to
     * `QueryResultRow` (`Record<string, unknown>`). Pass an interface or type
     * literal to receive typed rows:
     *
     * ```typescript
     * const { rows } = await pool.query<{ id: number }>('SELECT id FROM t');
     * ```
     */
    async query<T = QueryResultRow>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
        const { client, release } = await this.connect();

        try {
            const result = await client.query<T>(sql, params);
            release();
            return result;
        } catch (err) {
            release(this._releaseErrorFor(err));
            throw err;
        }
    }

    /**
     * Decides what `release(err)` receives after a failed checkout use.
     *
     * A `NzDatabaseError` is a SQL-level failure: the reader has already
     * consumed the response up to `ReadyForQuery`, so the session stays usable
     * and the connection is returned to the idle queue instead of being
     * destroyed. Everything else removes the client: protocol faults and socket
     * failures leave the session untrustworthy, and a command timeout
     * (`Command execution timeout`) still has an abandoned execution draining on
     * the connection, which would collide with the next checkout. (`NzConnection`
     * also emits `error`/`close` on a dead socket, which removes it through the
     * lifecycle listener regardless.)
     */
    private _releaseErrorFor(error: unknown): Error | undefined {
        if (error instanceof ExternalTableRefusedException) {
            return error;
        }
        if (error instanceof NzDatabaseError) return undefined;
        return error instanceof Error ? error : new Error(String(error));
    }

    /**
     * Run `fn` inside a transaction on a checked-out connection.
     *
     * The connection is taken from the pool, `BEGIN` is issued, and the result
     * of `fn` is committed. If `fn` throws (or the commit fails), the
     * transaction is rolled back and the original error is rethrown. The
     * connection is released back to the pool in every outcome, and a failure
     * that leaves the session untrustworthy removes it instead of idling it
     * (see {@link _releaseErrorFor}).
     *
     * Do not call `conn.beginTransaction()`/`commit()` inside `fn`: the helper
     * owns the transaction boundaries.
     *
     * @example
     * ```typescript
     * const orderId = await pool.transaction(async (conn) => {
     *   await conn.execute('INSERT INTO orders (id) VALUES ($1)', [1]);
     *   await conn.execute('INSERT INTO lines (order_id) VALUES ($1)', [1]);
     *   return 1;
     * });
     * ```
     */
    async transaction<T>(fn: (conn: NzConnection) => Promise<T>): Promise<T> {
        if (typeof fn !== 'function') {
            throw new TypeError('pool.transaction() requires a callback');
        }

        const { client, release } = await this.connect();

        let started = false;
        try {
            await client.beginTransaction();
            started = true;

            const result = await fn(client);
            await client.commit();
            release();
            return result;
        } catch (err) {
            let failure = err;
            // Only a failed rollback leaves the session in an unknown state.
            // Once the rollback succeeds the transaction is gone, so a
            // business-level error from the callback must not destroy a healthy
            // connection. `release()` still removes a busy or protocol-faulted
            // client on its own.
            let sessionTrusted = false;

            if (started) {
                try {
                    await client.rollback();
                    sessionTrusted = true;
                } catch (rollbackError) {
                    // The rollback failed, so the session state is unknown. The
                    // rollback error is the more actionable one: the caller's
                    // error is preserved as `cause`. (`Error` options bags and
                    // the `cause` property need ES2022 lib types; this project
                    // targets ES2020.)
                    const wrapped = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
                    const withCause = wrapped as Error & { cause?: unknown };
                    if (withCause.cause === undefined) {
                        Object.defineProperty(withCause, 'cause', {
                            value: err,
                            enumerable: false,
                            writable: true,
                            configurable: true,
                        });
                    }
                    failure = withCause;
                }
            } else {
                // BEGIN itself failed. A SQL-level failure leaves the session
                // usable; anything else is not worth reusing.
                sessionTrusted = this._releaseErrorFor(err) === undefined;
            }

            release(sessionTrusted ? undefined : this._releaseErrorFor(failure));
            throw failure;
        }
    }

    /**
     * Checks that a connection can be taken from the pool and still answers a
     * query, which is what a liveness probe needs after a network change, a
     * server restart or a long idle period.
     *
     * The probe runs `SELECT 1` on a checked-out connection. A failure removes
     * that connection (it is not returned to the idle queue) and is reported in
     * the result instead of being thrown, so a caller can log it and keep the
     * pool. `ok: false` means the probe could not complete; `latencyMs` is
     * measured around the round-trip.
     *
     * @example
     * ```typescript
     * const { ok, latencyMs, error } = await pool.healthCheck();
     * if (!ok) logger.warn('pool unhealthy', latencyMs, error);
     * ```
     */
    async healthCheck(): Promise<PoolHealthCheckResult> {
        const startedAt = process.hrtime.bigint();
        try {
            const { client, release } = await this.connect();
            try {
                await client.query('SELECT 1');
                release();
                return { ok: true, latencyMs: this._elapsedMs(startedAt) };
            } catch (err) {
                // A failed probe means this session cannot be trusted, so it is
                // destroyed rather than handed to the next checkout.
                const releaseError =
                    this._releaseErrorFor(err) ?? (err instanceof Error ? err : new Error(String(err)));
                release(releaseError);
                return {
                    ok: false,
                    latencyMs: this._elapsedMs(startedAt),
                    error: err instanceof Error ? err : new Error(String(err)),
                };
            }
        } catch (err) {
            // Checkout itself failed (timeout, pool ended, server unreachable).
            return {
                ok: false,
                latencyMs: this._elapsedMs(startedAt),
                error: err instanceof Error ? err : new Error(String(err)),
            };
        }
    }

    private _elapsedMs(startedAt: bigint): number {
        const elapsed = process.hrtime.bigint() - startedAt;
        return Number(elapsed) / 1e6;
    }

    /**
     * Execute a non-query SQL statement (INSERT, UPDATE, DELETE, DDL).
     * The connection is automatically released after execution.
     * @returns Number of rows affected (-1 for DDL) and notices
     */
    async executeNonQuery(
        sql: string,
        params?: unknown[]
    ): Promise<{ rowsAffected: number; notices: readonly string[] }> {
        const { client, release } = await this.connect();

        try {
            const result: ExecuteResult = await client.execute(sql, params);
            release();
            return { rowsAffected: result.rowCount, notices: result.notices };
        } catch (err) {
            release(this._releaseErrorFor(err));
            throw err;
        }
    }

    /**
     * Drain the pool and close all connections. Idempotent.
     */
    async end(): Promise<void> {
        if (this._ended) {
            return;
        }
        if (this._ending) {
            return new Promise<void>((resolve) => {
                const prev = this._endCallback;
                this._endCallback = () => {
                    if (prev) prev();
                    resolve();
                };
            });
        }
        this._ending = true;
        this._clearMinIdleRetry();
        this._rejectPending(new Error('Cannot use a pool after calling end on the pool'));

        return new Promise<void>((resolve) => {
            this._endCallback = resolve;
            this._pulseQueue();
        });
    }

    async [Symbol.asyncDispose](): Promise<void> {
        return this.end();
    }

    private _ensureMinIdle(): void {
        if (this._ending || this._ended) {
            this._clearMinIdleRetry();
            return;
        }
        while (this._clients.length < this._min && !this._isFull()) {
            this._createIdleClient();
        }
    }

    private _createIdleClient(): void {
        const client = new NzConnection(this._config);
        this._clients.push(client);
        this._useCount.set(client, 0);
        this._connecting.add(client);

        debug('pre-creating idle client for min pool size');

        client
            .connect()
            .then(() => {
                this._connecting.delete(client);
                this._minIdleRetryDelayMs = 1000;
                this._clearMinIdleRetry();
                if (this._ending || this._ended) {
                    this._remove(client);
                    return;
                }
                this._attachClientLifecycle(client);
                this._armLifetimeTimer(client);
                this.emit('connect', client);
                this._pushIdle(client);
                this._pulseQueue();
            })
            .catch((err: Error) => {
                this._connecting.delete(client);
                debug('idle warmup client failed to connect', err);
                this._clients = this._clients.filter((c) => c !== client);
                this._useCount.delete(client);
                this._emitError(err);
                // A failed warmup client no longer occupies a pool slot. Wake
                // queued callers so they can create a replacement connection.
                this._pulseQueue();
                this._scheduleMinIdleRetry();
            });
    }

    /**
     * Retries a failed `min` warmup with exponential backoff.
     *
     * Without a retry, one failed warmup left the pool permanently below
     * `min` while `_ensureMinIdle()` was only called from lifecycle paths.
     * The timer is unref'd so it never keeps the process alive, and it stops
     * once the pool ends or reaches `min`.
     */
    private _scheduleMinIdleRetry(): void {
        if (this._ending || this._ended || this._min === 0) return;
        if (this._minIdleRetryTimer !== undefined) return;
        if (this._clients.length >= this._min) return;

        const delay = this._minIdleRetryDelayMs;
        this._minIdleRetryDelayMs = Math.min(delay * 2, NzPool.MAX_MIN_IDLE_RETRY_DELAY_MS);
        const timer = setTimeout(() => {
            this._minIdleRetryTimer = undefined;
            if (this._ending || this._ended) return;
            if (this._clients.length < this._min) this._ensureMinIdle();
        }, delay);
        if (timer.unref) timer.unref();
        this._minIdleRetryTimer = timer;
    }

    private _clearMinIdleRetry(): void {
        if (this._minIdleRetryTimer !== undefined) {
            clearTimeout(this._minIdleRetryTimer);
            this._minIdleRetryTimer = undefined;
        }
    }

    /**
     * Arms the max-lifetime timer for a client.
     *
     * Shared by the checked-out and warmup creation paths: a `min`-warmup
     * connection never armed one, so it lived forever. The timer is tracked so
     * `_remove()` can clear it instead of retaining the client.
     */
    private _armLifetimeTimer(client: NzConnection): void {
        if (this._maxLifetimeSeconds <= 0) return;

        const lifetimeTimer = setTimeout(() => {
            debug('marking client as expired due to max lifetime');
            this._lifetimeTimers.delete(client);
            this._expired.add(client);
            // If idle, force acquire and release to trigger removal
            const idleIdx = this._idle.findIndex((item) => item.client === client);
            if (idleIdx !== -1) {
                const removed = this._idle.splice(idleIdx, 1)[0];
                if (removed.timeoutId) clearTimeout(removed.timeoutId);
                this._remove(client, () => this._pulseQueue());
            }
        }, this._maxLifetimeSeconds * 1000);
        if (lifetimeTimer.unref) lifetimeTimer.unref();
        this._lifetimeTimers.set(client, lifetimeTimer);
    }

    private _attachClientLifecycle(client: NzConnection): void {
        const onDead = () => {
            if (this._removing.has(client)) return;
            if (!this._clients.includes(client)) return;
            this._remove(client, () => {
                this._ensureMinIdle();
                this._pulseQueue();
            });
        };
        client.on('error', onDead);
        client.on('close', onDead);
    }

    private _pulseQueue(): void {
        debug('pulse queue');

        if (this._ended) {
            debug('pulse queue ended');
            return;
        }

        if (this._ending) {
            debug('pulse queue on ending');
            // A client which is still connecting has not been handed to a
            // caller, so it can be closed immediately. Checked-out clients
            // remain alive until their release callback returns them here.
            const connectingCopy = this._clients.filter((client) => this._connecting.has(client));
            for (const client of connectingCopy) {
                this._remove(client);
            }
            // Close all idle connections
            if (this._idle.length) {
                const idleCopy = this._idle.slice();
                for (const item of idleCopy) {
                    this._remove(item.client);
                }
            }
            // If no more clients, we're done
            if (!this._clients.length) {
                if (this._pendingCloses.size > 0) {
                    // The clients are removed from the pool, but their sockets
                    // may still be closing. `end()` must not resolve before
                    // that: a caller that awaits `end()` expects a closed pool.
                    void Promise.allSettled([...this._pendingCloses]).then(() => {
                        if (this._ending && !this._ended && this._clients.length === 0) {
                            this._ended = true;
                            if (this._endCallback) this._endCallback();
                        }
                    });
                    return;
                }
                this._ended = true;
                if (this._endCallback) this._endCallback();
            }
            return;
        }

        // Nothing waiting? Nothing to do.
        if (!this._pendingQueue.length) {
            debug('no queued requests');
            return;
        }

        // No idle clients and pool is full? Can't help.
        if (!this._idle.length && this._isFull()) {
            return;
        }

        const pendingItem = this._pendingQueue.shift() as PendingItem;

        if (this._idle.length) {
            const idleItem = this._idle.pop() as IdleItem;
            if (idleItem.timeoutId) clearTimeout(idleItem.timeoutId);
            this._acquireClient(idleItem.client, pendingItem, false);
            return;
        }

        if (!this._isFull()) {
            this._newClient(pendingItem);
            return;
        }
    }

    private _newClient(pendingItem: PendingItem): void {
        const client = new NzConnection(this._config);
        this._clients.push(client);
        this._useCount.set(client, 0);
        this._connecting.add(client);
        this._connectingRequests.set(client, pendingItem);

        debug('connecting new client');

        // Connection timeout for new connections
        let tid: ReturnType<typeof setTimeout> | undefined;
        let timeoutHit = false;

        if (this._connectionTimeoutMillis) {
            tid = setTimeout(() => {
                debug('ending client due to connection timeout');
                timeoutHit = true;
                this._remove(
                    client,
                    () => this._pulseQueue(),
                    new Error('Connection terminated due to connection timeout')
                );
            }, this._connectionTimeoutMillis);
            if (tid.unref) tid.unref();
        }

        client
            .connect()
            .then(() => {
                this._connecting.delete(client);
                this._connectingRequests.delete(client);
                if (tid) clearTimeout(tid);

                if (!this._clients.includes(client)) {
                    // A timeout, pool shutdown, or another lifecycle event may
                    // have removed the client while connect() was still pending.
                    // Never hand that connection to a caller after removal.
                    if (!pendingItem.timedOut) {
                        pendingItem.timedOut = true;
                        pendingItem.callback(new Error('Connection was removed before it became ready'));
                    }
                    return;
                }

                if (this._ending || this._ended) {
                    if (!pendingItem.timedOut) {
                        pendingItem.timedOut = true;
                        pendingItem.callback(new Error('Cannot use a pool after calling end on the pool'));
                    }
                    this._remove(client, () => this._pulseQueue());
                    return;
                }

                if (pendingItem.timedOut) {
                    // The caller that requested this connection gave up while it
                    // was still establishing. The connection itself is healthy
                    // but has no owner; returning it to the idle queue lets the
                    // next checkout use it. Leaving it checked out would keep
                    // the slot occupied forever, so a pool with `max: 1` would
                    // never hand out another connection and `end()` would hang.
                    this._attachClientLifecycle(client);
                    this._pushIdle(client);
                    return;
                }

                this._attachClientLifecycle(client);

                this._armLifetimeTimer(client);

                this._acquireClient(client, pendingItem, true);
            })
            .catch((err: Error) => {
                this._connecting.delete(client);
                this._connectingRequests.delete(client);
                if (tid) clearTimeout(tid);
                debug('client failed to connect', err);
                this._clients = this._clients.filter((c) => c !== client);
                this._useCount.delete(client);

                if (timeoutHit) {
                    err = new Error('Connection terminated due to connection timeout');
                }

                this._pulseQueue();

                if (!pendingItem.timedOut) {
                    pendingItem.callback(err);
                }
            });
    }

    private _acquireClient(client: NzConnection, pendingItem: PendingItem, isNew: boolean): void {
        if (isNew) {
            this.emit('connect', client);
        }
        this.emit('acquire', client);

        let released = false;
        const release = (err?: Error) => {
            if (released) {
                // Releasing twice must never throw: the callback usually runs in
                // a `finally`, where a throw would mask the real error.
                debug('release called twice on the same client; ignoring');
                return;
            }
            released = true;
            this._release(client, err);
        };

        if (!pendingItem.timedOut) {
            pendingItem.callback(undefined, client, release);
        } else {
            // Already timed out, just release
            release();
        }
    }

    private _release(client: NzConnection, err?: Error): void {
        if (!this._clients.includes(client)) {
            // A socket error/close can remove a checked-out client before the
            // caller's finally block invokes release(). Never reinsert that
            // dead client into the idle queue.
            this.emit('release', err, client);
            return;
        }

        const useCount = (this._useCount.get(client) || 0) + 1;
        this._useCount.set(client, useCount);

        this.emit('release', err, client);

        // Remove client on error, pool ending, or use limit exceeded
        if (err || this._ending || useCount >= this._maxUses) {
            if (useCount >= this._maxUses) {
                debug('remove expended client');
            }
            this._remove(client, () => {
                this._ensureMinIdle();
                this._pulseQueue();
            });
            return;
        }

        // A connection returned while a reader still owns the protocol stream
        // or after a frame boundary was lost must not go back to the idle
        // queue: the next checkout would either collide with the in-flight
        // command ("Connection is already executing a command") or read a
        // desynchronised stream.
        if (client.isBusy || client.protocolFaulted) {
            debug('removing busy or protocol-faulted client on release', {
                busy: client.isBusy,
                faulted: client.protocolFaulted,
            });
            this._remove(client, () => {
                this._ensureMinIdle();
                this._pulseQueue();
            });
            return;
        }

        // Remove expired clients
        if (this._expired.has(client)) {
            debug('remove expired client');
            this._expired.delete(client);
            this._remove(client, () => {
                this._ensureMinIdle();
                this._pulseQueue();
            });
            return;
        }

        // A connection returned while an explicit transaction is still open
        // must not leak that transaction (nor its uncommitted data) into the
        // next checkout, so it goes back to the idle queue only after a
        // rollback.
        if (this._rollbackOnRelease && client.inTransaction) {
            this._rollbackThenIdle(client);
            return;
        }

        this._pushIdle(client);
    }

    /**
     * Rolls back an open transaction and only then returns the client to the
     * idle queue. A failed rollback means the session can no longer be
     * trusted, so the client is removed rather than reused.
     */
    private _rollbackThenIdle(client: NzConnection): void {
        debug('rolling back open transaction before returning client to the pool');
        void client
            .rollback()
            .then(() => {
                // The pool may have been ended (or the client removed) while
                // the rollback was in flight; never resurrect it.
                if (this._removing.has(client) || !this._clients.includes(client)) return;
                this._pushIdle(client);
            })
            .catch((rollbackError: unknown) => {
                debug('rollback on release failed; removing client', rollbackError);
                this._remove(client, () => {
                    this._ensureMinIdle();
                    this._pulseQueue();
                });
            });
    }

    private _pushIdle(client: NzConnection): void {
        // Set up idle timeout
        let tid: ReturnType<typeof setTimeout> | undefined;
        if (this._idleTimeoutMillis && this._isAboveMin()) {
            tid = setTimeout(() => {
                if (this._isAboveMin()) {
                    debug('remove idle client');
                    this._remove(client, () => {
                        this._ensureMinIdle();
                        this._pulseQueue();
                    });
                }
            }, this._idleTimeoutMillis);

            if (this._allowExitOnIdle && tid.unref) {
                tid.unref();
            }
        }

        this._idle.push({ client, timeoutId: tid });
        this._pulseQueue();
    }

    private _remove(
        client: NzConnection,
        callback?: () => void,
        pendingError: Error = new Error('Cannot use a pool after calling end on the pool')
    ): void {
        if (this._removing.has(client) || !this._clients.includes(client)) {
            if (callback) callback();
            return;
        }
        this._removing.add(client);
        this._connecting.delete(client);
        const connectingRequest = this._connectingRequests.get(client);
        this._connectingRequests.delete(client);
        if (connectingRequest && !connectingRequest.timedOut) {
            connectingRequest.timedOut = true;
            connectingRequest.callback(pendingError);
        }

        // Remove from idle list
        const idleIdx = this._idle.findIndex((item) => item.client === client);
        if (idleIdx !== -1) {
            const removed = this._idle.splice(idleIdx, 1)[0];
            if (removed.timeoutId) clearTimeout(removed.timeoutId);
        }

        // Remove from clients list
        this._clients = this._clients.filter((c) => c !== client);
        this._useCount.delete(client);

        // A lifetime timer that outlives its client would retain the connection
        // (and its decoder) until the full maxLifetimeSeconds elapses.
        const lifetimeTimer = this._lifetimeTimers.get(client);
        if (lifetimeTimer !== undefined) {
            clearTimeout(lifetimeTimer);
            this._lifetimeTimers.delete(client);
        }

        // Close the connection
        const closePromise = client.close().catch(() => {
            // Ignore close errors
        });
        this._pendingCloses.add(closePromise);
        void closePromise.finally(() => {
            this._pendingCloses.delete(closePromise);
            if (this._ending) this._pulseQueue();
        });

        this.emit('remove', client);
        if (callback) callback();
    }

    private _rejectPending(error: Error): void {
        const pending = this._pendingQueue.splice(0);
        for (const item of pending) {
            if (item.timedOut) continue;
            item.timedOut = true;
            item.callback(error);
        }
    }
}

export { NzPool };
