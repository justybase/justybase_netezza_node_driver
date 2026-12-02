const { NzPool } = require('../dist/cjs/NzPool');

const { getNzConfig } = require('./helpers/env');
const config = (() => {
    try {
        return getNzConfig({ max: 2, idleTimeoutMillis: 5000 });
    } catch (e) {
        return null;
    }
})();
const describeNz = config ? describe : describe.skip;


describeNz('NzPool Tests', () => {
    let pool;

    beforeEach(() => {
        pool = new NzPool(config);
    });

    afterEach(async () => {
        if (pool) {
            await pool.end();
        }
    });

    test('NzPool basics - executeNonQuery and query', async () => {
        // Test executeNonQuery
        const result = await pool.executeNonQuery('SELECT 1');
        expect(result.rowsAffected).toBeDefined();

        // Test query — returns buffered QueryResult and auto-releases
        const queryResult = await pool.query('SELECT 12345 AS val');
        expect(queryResult.rowCount).toBe(1);
        const row = queryResult.rows[0];
        expect(row.val ?? row.VAL).toBe(12345);

        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);
    }, 30000);

    test('NzPool max connections and queueing', async () => {
        // Max is 2
        const p1 = pool.connect();
        const p2 = pool.connect();

        const { client: c1, release: r1 } = await p1;
        const { client: c2, release: r2 } = await p2;

        expect(pool.totalCount).toBe(2);
        expect(pool.idleCount).toBe(0);

        // Third connect should block until one is released
        let p3Resolved = false;
        const p3 = pool.connect().then((res) => {
            p3Resolved = true;
            return res;
        });

        // Sleep briefly to ensure p3 doesn't resolve yet
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(p3Resolved).toBe(false);
        expect(pool.waitingCount).toBe(1);

        // Release c1
        r1();

        // Now p3 should resolve
        const { client: c3, release: r3 } = await p3;
        expect(p3Resolved).toBe(true);
        expect(pool.totalCount).toBe(2);
        expect(pool.idleCount).toBe(0);

        r2();
        r3();

        expect(pool.idleCount).toBe(2);
    }, 30000);

    test('keeps a healthy session after a SQL error instead of reconnecting', async () => {
        const removed = [];
        pool.on('remove', (client) => removed.push(client));

        const { client, release } = await pool.connect();
        await client.execute('CREATE TEMP TABLE POOL_KEEP_ALIVE (X INT)');
        await client.execute('INSERT INTO POOL_KEEP_ALIVE VALUES (1)');
        release();

        await expect(pool.query('SELECT * FROM NO_SUCH_TABLE_XYZ')).rejects.toThrow(/relation does not exist/i);

        // A clean SQL failure must not tear the connection down.
        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);
        expect(removed).toHaveLength(0);

        // TEMP tables are session-scoped, so finding the row proves the same
        // backend session was reused rather than reconnected.
        const result = await pool.query('SELECT X FROM POOL_KEEP_ALIVE');
        expect(result.rowCount).toBe(1);
        expect(Number(result.rows[0].X ?? result.rows[0].x)).toBe(1);
    }, 30000);

    test('rolls back an open transaction before the next checkout', async () => {
        // max: 1 forces the next checkout to wait for the recycling connection
        // instead of growing the pool with a fresh session.
        const single = new NzPool({ ...config, max: 1 });
        try {
            const first = await single.connect();
            await first.client.execute('CREATE TEMP TABLE POOL_TX_PROBE (X INT)');
            expect(first.client.inTransaction).toBe(false);

            await first.client.execute('BEGIN');
            expect(first.client.inTransaction).toBe(true);
            await first.client.execute('INSERT INTO POOL_TX_PROBE VALUES (1)');
            expect(await countRows(first.client, 'POOL_TX_PROBE')).toBe(1);
            first.release();

            // Not reusable until the rollback has run.
            expect(single.idleCount).toBe(0);

            const second = await single.connect();
            // Same session, but the transaction must have been closed.
            expect(second.client).toBe(first.client);
            expect(second.client.inTransaction).toBe(false);
            expect(await countRows(second.client, 'POOL_TX_PROBE')).toBe(0);
            second.release();
        } finally {
            await single.end();
        }
    }, 30000);

    test('pool.transaction commits on success', async () => {
        const single = new NzPool({ ...config, max: 1 });
        try {
            await single.executeNonQuery('CREATE TEMP TABLE POOL_HELPER_TX (X INT)');

            const result = await single.transaction(async (conn) => {
                await conn.execute('INSERT INTO POOL_HELPER_TX VALUES (1)');
                await conn.execute('INSERT INTO POOL_HELPER_TX VALUES (2)');
                return 'committed';
            });

            expect(result).toBe('committed');
            expect(await countRows(single, 'POOL_HELPER_TX')).toBe(2);
            expect(single.idleCount).toBe(1);
        } finally {
            await single.end();
        }
    }, 30000);

    test('pool.transaction rolls back and rethrows when the callback fails', async () => {
        const single = new NzPool({ ...config, max: 1 });
        try {
            await single.executeNonQuery('CREATE TEMP TABLE POOL_HELPER_RB (X INT)');
            const boom = new Error('business failure');

            await expect(
                single.transaction(async (conn) => {
                    await conn.execute('INSERT INTO POOL_HELPER_RB VALUES (1)');
                    expect(conn.inTransaction).toBe(true);
                    throw boom;
                })
            ).rejects.toBe(boom);

            // The row must be gone, and the session must be clean and reusable.
            expect(await countRows(single, 'POOL_HELPER_RB')).toBe(0);
            expect(single.idleCount).toBe(1);

            const after = await single.query('SELECT 5 AS N');
            expect(Number(after.rows[0].N ?? after.rows[0].n)).toBe(5);
        } finally {
            await single.end();
        }
    }, 30000);

    test('pool.transaction rolls back on a real SQL error and keeps the connection usable', async () => {
        const single = new NzPool({ ...config, max: 1 });
        try {
            await single.executeNonQuery('CREATE TEMP TABLE POOL_HELPER_SQLERR (X INT)');

            await expect(
                single.transaction(async (conn) => {
                    await conn.execute('INSERT INTO POOL_HELPER_SQLERR VALUES (1)');
                    // A genuine NzDatabaseError from the server.
                    await conn.execute('INSERT INTO POOL_HELPER_SQLERR VALUES (1/0)');
                })
            ).rejects.toThrow();

            expect(await countRows(single, 'POOL_HELPER_SQLERR')).toBe(0);
            // max: 1 means the next checkout can only succeed if the failed
            // transaction was rolled back and the session returned to the pool.
            const next = await single.query('SELECT 6 AS N');
            expect(Number(next.rows[0].N ?? next.rows[0].n)).toBe(6);
        } finally {
            await single.end();
        }
    }, 30000);

    test('pool.transaction serializes under contention with max: 1', async () => {
        const single = new NzPool({ ...config, max: 1 });
        const order = [];
        try {
            await single.executeNonQuery('CREATE TEMP TABLE POOL_HELPER_SERIAL (X INT)');

            const first = single.transaction(async (conn) => {
                order.push('a:start');
                await conn.execute('INSERT INTO POOL_HELPER_SERIAL VALUES (1)');
                order.push('a:end');
                return 1;
            });
            const second = single.transaction(async (conn) => {
                order.push('b:start');
                await conn.execute('INSERT INTO POOL_HELPER_SERIAL VALUES (2)');
                order.push('b:end');
                return 2;
            });

            await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
            expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
            expect(await countRows(single, 'POOL_HELPER_SERIAL')).toBe(2);
        } finally {
            await single.end();
        }
    }, 60000);

    test('healthCheck reports ok with a latency and reuses the connection', async () => {
        const probe = await pool.healthCheck();

        expect(probe.ok).toBe(true);
        expect(probe.error).toBeUndefined();
        expect(Number.isFinite(probe.latencyMs)).toBe(true);
        expect(probe.latencyMs).toBeGreaterThanOrEqual(0);
        // The probe connection is returned to the idle queue.
        expect(pool.idleCount).toBeGreaterThanOrEqual(1);
    }, 30000);

    test('healthCheck reports ok: false after the pool ends', async () => {
        const single = new NzPool({ ...config, max: 1 });
        await single.executeNonQuery('SELECT 1');
        await single.end();

        const probe = await single.healthCheck();
        expect(probe.ok).toBe(false);
        expect(probe.error.message).toContain('Cannot use a pool after calling end');
    }, 30000);

    test('healthCheck recovers after the idle connection died', async () => {
        const single = new NzPool({ ...config, max: 1, idleTimeoutMillis: 0 });
        try {
            const { client, release } = await single.connect();
            release();
            expect(single.idleCount).toBe(1);

            // Simulate the server vanishing while the connection sits idle.
            client._socket.destroy();
            await new Promise((resolve) => setTimeout(resolve, 200));

            // The dead client is removed by its close handler, and the probe
            // opens a fresh connection instead of failing the pool.
            const probe = await single.healthCheck();
            expect(probe.ok).toBe(true);
            expect(single.idleCount).toBe(1);
        } finally {
            await single.end();
        }
    }, 30000);

    test('healthCheck reports ok: false when the server is unreachable', async () => {
        const unreachable = new NzPool({
            ...config,
            port: 1, // nothing listens here
            max: 1,
            connectionTimeoutMillis: 3000,
            idleTimeoutMillis: 0,
        });

        const probe = await unreachable.healthCheck();

        expect(probe.ok).toBe(false);
        expect(probe.error).toBeInstanceOf(Error);
        expect(unreachable.totalCount).toBe(0);

        await unreachable.end();
    }, 30000);

    test('tracks transaction state for statements issued directly', async () => {
        const { client, release } = await pool.connect();

        await client.execute('BEGIN');
        expect(client.inTransaction).toBe(true);
        await client.execute('COMMIT');
        expect(client.inTransaction).toBe(false);

        await client.execute('BEGIN');
        await client.query('SELECT 1 AS n');
        expect(client.inTransaction).toBe(true);
        await client.rollback();
        expect(client.inTransaction).toBe(false);

        release();
    }, 30000);

    test('ROLLBACK TO SAVEPOINT parsing keeps the transaction open (offline contract)', () => {
        // Netezza itself rejects SAVEPOINT ("found SAVEPOINT ... expecting a
        // keyword"), so this cannot be a live test. The parser still treats the
        // form defensively for servers/proxies that do accept it; the offline
        // coverage lives in tests/TransactionState.unit.test.js.
        const { parseTransactionState } = require('../dist/cjs/protocol/transactionState');
        expect(parseTransactionState('BEGIN; ROLLBACK TO SAVEPOINT sp1')).toEqual({ state: true, hadStart: true });
        expect(parseTransactionState('ROLLBACK')).toEqual({ state: false, hadStart: false });
    });

    test('a released reader keeps the connection out of the idle queue', async () => {
        const single = new NzPool({ ...config, max: 1 });
        try {
            const first = await single.connect();
            // Opening a reader leaves the connection executing until it is closed.
            const reader = await first.client.executeReader(
                first.client.createCommand('SELECT 1 AS X FROM JUST_DATA..DIMDATE LIMIT 5')
            );
            await reader.read();

            first.release();
            // The busy session must be removed, not idled: the next checkout
            // would otherwise collide with the still-open reader.
            expect(single.totalCount).toBe(0);

            await reader.close();

            const second = await single.connect();
            expect(second.client).not.toBe(first.client);
            second.release();
        } finally {
            await single.end();
        }
    }, 30000);

    test('release() twice is a no-op', async () => {
        const { release } = await pool.connect();
        release();
        expect(() => release()).not.toThrow();
        expect(pool.totalCount).toBe(1);
    }, 30000);

    test('commandTimeout from the config rejects a slow query and keeps the session', async () => {
        const timed = new NzPool({ ...config, max: 1, commandTimeout: 1 });
        try {
            await expect(
                timed.query('SELECT COUNT(*) FROM (SELECT F1.* FROM JUST_DATA..FACTPRODUCTINVENTORY F1, JUST_DATA..DIMDATE D1) T')
            ).rejects.toThrow(/timeout/i);

            // A cancelled command must not poison the pooled session.
            const after = await timed.query('SELECT 42 AS N');
            expect(Number(after.rows[0].N)).toBe(42);
        } finally {
            await timed.end();
        }
    }, 60000);

    test('a connection can reconnect after close on the same instance', async () => {
        const { NzConnection } = require('../dist/cjs/NzConnection');
        const connection = new NzConnection(config);
        await connection.connect();
        const before = await connection.query('SELECT 1 AS N');
        expect(Number(before.rows[0].N)).toBe(1);

        await connection.close();
        await connection.connect();

        // Session state (including the protocol fault flag) must be reset.
        const after = await connection.query('SELECT 2 AS N');
        expect(Number(after.rows[0].N)).toBe(2);
        await connection.close();
    }, 30000);
});

/** COUNT(*) comes back as a BIGINT, so it is normalized for comparisons. */
async function countRows(client, table) {
    const result = await client.query(`SELECT COUNT(*) AS N FROM ${table}`);
    const row = result.rows[0];
    return Number(row.N ?? row.n);
}
