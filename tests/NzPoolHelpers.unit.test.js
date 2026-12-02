/**
 * Offline tests for the NzPool helpers added in Sprint 2:
 * `transaction()` and `healthCheck()`. The connection is stubbed at the
 * prototype level, so every assertion is about pool bookkeeping — which
 * connection was used, whether it was released or destroyed, and what error
 * reaches the caller.
 */

const { NzPool } = require('../dist/cjs/NzPool');
const { NzConnection } = require('../dist/cjs/NzConnection');

const baseConfig = {
    host: 'localhost',
    database: 'db',
    user: 'user',
    password: 'password',
};

describe('NzPool.transaction', () => {
    let connectSpy;
    let closeSpy;
    let beginSpy;
    let commitSpy;
    let rollbackSpy;
    let querySpy;
    let executeSpy;

    beforeEach(() => {
        connectSpy = jest.spyOn(NzConnection.prototype, 'connect').mockResolvedValue(undefined);
        closeSpy = jest.spyOn(NzConnection.prototype, 'close').mockResolvedValue(undefined);
        beginSpy = jest.spyOn(NzConnection.prototype, 'beginTransaction').mockResolvedValue(undefined);
        commitSpy = jest.spyOn(NzConnection.prototype, 'commit').mockResolvedValue(undefined);
        rollbackSpy = jest.spyOn(NzConnection.prototype, 'rollback').mockResolvedValue(undefined);
        querySpy = jest.spyOn(NzConnection.prototype, 'query').mockResolvedValue({ rows: [], fields: [] });
        executeSpy = jest.spyOn(NzConnection.prototype, 'execute').mockResolvedValue({ rowCount: 1, notices: [] });
    });

    afterEach(() => {
        for (const spy of [connectSpy, closeSpy, beginSpy, commitSpy, rollbackSpy, querySpy, executeSpy]) {
            spy.mockRestore();
        }
    });

    test('commits and releases on success', async () => {
        const pool = new NzPool({ ...baseConfig, max: 2, idleTimeoutMillis: 0 });
        const seen = [];

        const result = await pool.transaction(async (conn) => {
            seen.push(conn);
            await conn.execute('INSERT INTO t VALUES (1)');
            return 'done';
        });

        expect(result).toBe('done');
        expect(beginSpy).toHaveBeenCalledTimes(1);
        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(rollbackSpy).not.toHaveBeenCalled();
        expect(seen).toHaveLength(1);
        expect(seen[0]).toBeInstanceOf(NzConnection);

        // The connection is returned to the idle queue, not destroyed.
        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);
        expect(closeSpy).not.toHaveBeenCalled();

        await pool.end();
    });

    test('rolls back, rethrows and returns the connection on callback failure', async () => {
        const pool = new NzPool({ ...baseConfig, max: 2, idleTimeoutMillis: 0 });
        const boom = new Error('callback failed');

        await expect(
            pool.transaction(async () => {
                throw boom;
            })
        ).rejects.toBe(boom);

        expect(beginSpy).toHaveBeenCalledTimes(1);
        expect(commitSpy).not.toHaveBeenCalled();
        expect(rollbackSpy).toHaveBeenCalledTimes(1);

        // A SQL error is a usable session: the pool keeps the connection.
        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);

        await pool.end();
    });

    test('rolls back when the commit itself fails and keeps the recovered session', async () => {
        const pool = new NzPool({ ...baseConfig, max: 2, idleTimeoutMillis: 0 });
        const commitError = new Error('commit failed');
        commitSpy.mockRejectedValueOnce(commitError);

        await expect(pool.transaction(async () => 'value')).rejects.toBe(commitError);

        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(rollbackSpy).toHaveBeenCalledTimes(1);
        // The rollback completed, so there is no open transaction and the
        // protocol is in sync: the session is reusable.
        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);

        await pool.end();
    });

    test('removes the connection when the rollback after a failed commit also fails', async () => {
        const pool = new NzPool({ ...baseConfig, max: 2, idleTimeoutMillis: 0 });
        commitSpy.mockRejectedValueOnce(new Error('commit failed'));
        rollbackSpy.mockRejectedValueOnce(new Error('rollback failed'));

        await expect(pool.transaction(async () => 'value')).rejects.toThrow('rollback failed');

        expect(pool.totalCount).toBe(0);
        expect(closeSpy).toHaveBeenCalledTimes(1);

        await pool.end();
    });

    test('does not attempt a rollback when BEGIN never succeeded', async () => {
        const pool = new NzPool({ ...baseConfig, max: 2, idleTimeoutMillis: 0 });
        const beginError = new Error('begin failed');
        beginSpy.mockRejectedValueOnce(beginError);

        await expect(pool.transaction(async () => 'never runs')).rejects.toBe(beginError);

        expect(beginSpy).toHaveBeenCalledTimes(1);
        expect(rollbackSpy).not.toHaveBeenCalled();
        expect(commitSpy).not.toHaveBeenCalled();

        await pool.end();
    });

    test('surfaces a rollback failure and keeps the original error as cause', async () => {
        const pool = new NzPool({ ...baseConfig, max: 2, idleTimeoutMillis: 0 });
        const original = new Error('original failure');
        const rollbackError = new Error('rollback failed');
        rollbackSpy.mockRejectedValueOnce(rollbackError);

        await expect(
            pool.transaction(async () => {
                throw original;
            })
        ).rejects.toBe(rollbackError);

        expect(rollbackError.cause).toBe(original);
        // A failed rollback means the session state is unknown.
        expect(pool.totalCount).toBe(0);

        await pool.end();
    });

    test('rejects a missing callback without taking a connection', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });

        await expect(pool.transaction(undefined)).rejects.toThrow(TypeError);
        expect(pool.totalCount).toBe(0);

        await pool.end();
    });

    test('works under pool contention with max: 1', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        const order = [];

        const first = pool.transaction(async (conn) => {
            order.push('first:start');
            await conn.query('SELECT 1');
            order.push('first:end');
            return 1;
        });
        const second = pool.transaction(async (conn) => {
            order.push('second:start');
            await conn.query('SELECT 2');
            order.push('second:end');
            return 2;
        });

        await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
        expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
        expect(pool.totalCount).toBe(1);

        await pool.end();
    });
});

describe('NzPool.healthCheck', () => {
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

    test('reports ok with a latency and keeps the connection', async () => {
        const querySpy = jest.spyOn(NzConnection.prototype, 'query').mockResolvedValue({ rows: [{ 1: 1 }], fields: [] });
        try {
            const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });

            const result = await pool.healthCheck();

            expect(result.ok).toBe(true);
            expect(result.error).toBeUndefined();
            expect(typeof result.latencyMs).toBe('number');
            expect(result.latencyMs).toBeGreaterThanOrEqual(0);
            expect(querySpy).toHaveBeenCalledWith('SELECT 1');
            expect(pool.idleCount).toBe(1);

            await pool.end();
        } finally {
            querySpy.mockRestore();
        }
    });

    test('reports the error and destroys the failed connection', async () => {
        const probeError = new Error('connection reset');
        const querySpy = jest.spyOn(NzConnection.prototype, 'query').mockRejectedValueOnce(probeError);
        try {
            const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });

            const result = await pool.healthCheck();

            expect(result.ok).toBe(false);
            expect(result.error).toBe(probeError);
            expect(result.latencyMs).toBeGreaterThanOrEqual(0);
            // Not returned to the idle queue: the next checkout must not get it.
            expect(pool.totalCount).toBe(0);
            expect(closeSpy).toHaveBeenCalledTimes(1);

            await pool.end();
        } finally {
            querySpy.mockRestore();
        }
    });

    test('reports ok: false when the checkout itself fails', async () => {
        connectSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });

        const result = await pool.healthCheck();

        expect(result.ok).toBe(false);
        expect(result.error).toBeInstanceOf(Error);
        expect(result.error.message).toContain('ECONNREFUSED');
        expect(pool.totalCount).toBe(0);

        await pool.end();
    });

    test('reports ok: false when the pool has already ended', async () => {
        const pool = new NzPool({ ...baseConfig, max: 1, idleTimeoutMillis: 0 });
        await pool.end();

        const result = await pool.healthCheck();

        expect(result.ok).toBe(false);
        expect(result.error.message).toContain('Cannot use a pool after calling end');
    });

    test('a failed probe does not poison the next healthy checkout', async () => {
        const probeError = new Error('transient reset');
        const querySpy = jest.spyOn(NzConnection.prototype, 'query').mockRejectedValueOnce(probeError);
        try {
            const pool = new NzPool({ ...baseConfig, max: 2, idleTimeoutMillis: 0 });

            expect((await pool.healthCheck()).ok).toBe(false);

            querySpy.mockResolvedValueOnce({ rows: [{ 1: 1 }], fields: [] });
            const second = await pool.healthCheck();
            expect(second.ok).toBe(true);

            await pool.end();
        } finally {
            querySpy.mockRestore();
        }
    });
});
