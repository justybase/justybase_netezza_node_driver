const { NzPool } = require('../dist/cjs/NzPool');
const { NzConnection } = require('../dist/cjs/NzConnection');

const baseConfig = {
    host: 'localhost',
    database: 'db',
    user: 'user',
    password: 'password',
};

describe('NzPool lifecycle', () => {
    let connectSpy;
    let closeSpy;

    beforeEach(() => {
        connectSpy = jest.spyOn(NzConnection.prototype, 'connect').mockResolvedValue(undefined);
        closeSpy = jest.spyOn(NzConnection.prototype, 'close').mockResolvedValue(undefined);
    });

    afterEach(() => {
        connectSpy.mockRestore();
        closeSpy.mockRestore();
    });

    test('rejects invalid pool limits before creating clients', () => {
        expect(() => new NzPool({ ...baseConfig, max: 0 })).toThrow(RangeError);
        expect(() => new NzPool({ ...baseConfig, min: 2, max: 1 })).toThrow(RangeError);
        expect(() => new NzPool({ ...baseConfig, connectionTimeoutMillis: -1 })).toThrow(RangeError);
    });

    test('rejects queued connect requests when the pool ends', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const first = await pool.connect();
        const queued = pool.connect();

        const ending = pool.end();
        await expect(queued).rejects.toThrow('Cannot use a pool after calling end on the pool');

        first.release();
        await ending;
        expect(pool.totalCount).toBe(0);
        expect(pool.waitingCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    test('removes a client released with an error and ignores a second release', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const { release } = await pool.connect();
        const error = new Error('command failed');

        release(error);
        expect(pool.totalCount).toBe(0);
        expect(pool.idleCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        // A second release is a no-op, not a throw: release() is normally called
        // from `finally`, where throwing would mask the original error.
        expect(() => release()).not.toThrow();
        expect(pool.totalCount).toBe(0);

        await pool.end();
    });

    test('removes a client released while a reader still owns the protocol stream', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const { client, release } = await pool.connect();

        // `_executing` stays true until the reader is closed, so the session is
        // not safe to hand to the next caller.
        client._executing = true;
        release();

        expect(pool.totalCount).toBe(0);
        expect(pool.idleCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        await pool.end();
    });

    test('removes a protocol-faulted client on release instead of idling it', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const { client, release } = await pool.connect();

        client._protocolFaulted = true;
        release();

        expect(pool.totalCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        await pool.end();
    });

    test('does not reinsert a client removed by a socket error when it is released later', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const { client, release } = await pool.connect();

        client.emit('error', new Error('socket failed'));
        expect(pool.totalCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        release();
        expect(pool.totalCount).toBe(0);
        expect(pool.idleCount).toBe(0);

        await pool.end();
    });

    test('times out a queued request without leaving it in the queue', async () => {
        const pool = new NzPool({
            ...baseConfig,
            max: 1,
            idleTimeoutMillis: 0,
            connectionTimeoutMillis: 20,
        });
        const first = await pool.connect();
        const queued = pool.connect();

        await expect(queued).rejects.toThrow('Timeout exceeded when trying to connect');
        expect(pool.waitingCount).toBe(0);

        first.release();
        await pool.end();
    });

    test('ends a connection that is still establishing and rejects its checkout', async () => {
        let resolveConnect;
        connectSpy.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveConnect = resolve;
                })
        );

        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const pending = pool.connect();
        const ending = pool.end();

        await expect(pending).rejects.toThrow('Cannot use a pool after calling end on the pool');
        await ending;
        expect(pool.totalCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        // A late successful handshake must not resurrect the removed client.
        resolveConnect();
        await new Promise((resolve) => setImmediate(resolve));
        expect(pool.totalCount).toBe(0);
    });

    test('removes a connection whose handshake exceeds connectionTimeoutMillis', async () => {
        let resolveConnect;
        connectSpy.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveConnect = resolve;
                })
        );

        const pool = new NzPool({
            ...baseConfig,
            max: 1,
            idleTimeoutMillis: 0,
            connectionTimeoutMillis: 20,
        });
        const pending = pool.connect();

        await expect(pending).rejects.toThrow('Connection terminated due to connection timeout');
        expect(pool.totalCount).toBe(0);
        expect(pool.waitingCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        resolveConnect();
        await pool.end();
    });

    test('wakes queued requests after a warmup connection fails', async () => {
        const warmupError = new Error('warmup failed');
        connectSpy.mockRejectedValueOnce(warmupError);
        const pool = new NzPool({ ...baseConfig, min: 1, max: 1, idleTimeoutMillis: 0 });
        pool.on('error', () => {});

        await new Promise((resolve) => setImmediate(resolve));
        const checkout = await pool.connect();

        expect(checkout.client).toBeInstanceOf(NzConnection);
        expect(pool.totalCount).toBe(1);
        checkout.release();
        await pool.end();
    });

    test('a failed warmup does not crash a process without an error listener', async () => {
        // `EventEmitter` throws for an unhandled 'error' event, so a pool crash
        // here would escape the test as an uncaught exception and fail the run.
        connectSpy.mockRejectedValueOnce(new Error('server down'));
        const pool = new NzPool({ ...baseConfig, min: 1, max: 1, idleTimeoutMillis: 0 });

        await new Promise((resolve) => setImmediate(resolve));
        expect(pool.listenerCount('error')).toBe(0);
        expect(pool.totalCount).toBe(0);

        await pool.end();
    });

    test('still emits error to an attached listener on a warmup failure', async () => {
        const warmupError = new Error('warmup failed with listener');
        connectSpy.mockRejectedValueOnce(warmupError);
        const pool = new NzPool({ ...baseConfig, min: 1, max: 1, idleTimeoutMillis: 0 });
        const seen = [];
        pool.on('error', (err) => seen.push(err));

        await new Promise((resolve) => setImmediate(resolve));
        expect(seen).toEqual([warmupError]);

        await pool.end();
    });

    test('retries a failed min warmup instead of staying below min forever', async () => {
        jest.useFakeTimers();
        try {
            connectSpy.mockRejectedValueOnce(new Error('first attempt fails'));
            const pool = new NzPool({ ...baseConfig, min: 1, max: 1, idleTimeoutMillis: 0 });

            await jest.advanceTimersByTimeAsync(0);
            expect(pool.totalCount).toBe(0);

            // Backoff timer fires, the retry connects and the pool reaches min.
            await jest.advanceTimersByTimeAsync(2000);
            expect(pool.totalCount).toBe(1);
            expect(pool.idleCount).toBe(1);

            await pool.end();
        } finally {
            jest.useRealTimers();
        }
    });

    test('end() cancels a pending min warmup retry', async () => {
        jest.useFakeTimers();
        try {
            connectSpy.mockRejectedValueOnce(new Error('warmup fails before end'));
            const pool = new NzPool({ ...baseConfig, min: 1, max: 1, idleTimeoutMillis: 0 });

            await jest.advanceTimersByTimeAsync(0);
            const ending = pool.end();
            await jest.advanceTimersByTimeAsync(5000);
            await ending;

            expect(connectSpy).toHaveBeenCalledTimes(1);
            expect(pool.totalCount).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    test('arms maxLifetimeSeconds for min warmup connections too', async () => {
        jest.useFakeTimers();
        try {
            const pool = new NzPool({
                ...baseConfig,
                min: 1,
                max: 1,
                idleTimeoutMillis: 0,
                maxLifetimeSeconds: 60,
            });

            await jest.advanceTimersByTimeAsync(0);
            expect(pool.idleCount).toBe(1);
            expect(pool.totalCount).toBe(1);

            // The warmup connection must expire like a checked-out one.
            await jest.advanceTimersByTimeAsync(61_000);
            expect(pool.totalCount).toBe(0);

            await pool.end();
        } finally {
            jest.useRealTimers();
        }
    });

    test('end() resolves only after the client sockets have closed', async () => {
        let resolveClose;
        closeSpy.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveClose = resolve;
                })
        );

        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const { release } = await pool.connect();
        release();

        let ended = false;
        const ending = pool.end().then(() => {
            ended = true;
        });

        await new Promise((resolve) => setImmediate(resolve));
        expect(ended).toBe(false);
        expect(pool.totalCount).toBe(0);

        resolveClose();
        await ending;
        expect(ended).toBe(true);
    });

    test('frees the slot when a queued checkout times out during a slow connect', async () => {        const pool = new NzPool({
            ...baseConfig,
            max: 1,
            idleTimeoutMillis: 0,
            connectionTimeoutMillis: 30,
        });

        const first = await pool.connect();
        const queued = pool.connect();

        // The only client dies while a request waits, so the queue pulse starts
        // a replacement connection for that request. Make that connect slower
        // than the queued deadline: the caller times out first.
        let resolveSlowConnect;
        connectSpy.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveSlowConnect = resolve;
                })
        );
        first.client.emit('error', new Error('socket died while queued'));

        await expect(queued).rejects.toThrow('Timeout exceeded when trying to connect');

        // The late handshake must not leave an ownerless client in `_clients`:
        // that slot would make the pool permanently full and hang every later
        // checkout. A healthy connection with no owner belongs back in idle.
        resolveSlowConnect();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);
        expect(pool.waitingCount).toBe(0);

        // The slot is actually usable again, which is what the bug prevented.
        const next = await pool.connect();
        next.release();
        expect(pool.totalCount).toBe(1);

        await pool.end();
    });
});
