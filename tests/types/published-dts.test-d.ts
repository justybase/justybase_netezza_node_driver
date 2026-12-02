/**
 * Consumer-side declaration tests.
 *
 * `tests/types/typed-api.test-d.ts` imports `../../src`, which validates the
 * source but never the published package: `exports`, the per-condition `types`
 * and the rewritten `.d.ts` specifiers could all be wrong and CI would stay
 * green. This file is compiled against the built declaration files exactly as
 * a consumer sees them.
 *
 * Run by `npm run typecheck:types` after `npm run build`.
 */
import { NzConnection, NzPool, type QueryResult, type NzPoolConfig, type PoolHealthCheckResult } from '../../dist/cjs/index';
import { SecurityLevel } from '../../dist/cjs/securityLevel';

interface Row {
    ID: number;
    NAME: string;
}

async function connectionRows(): Promise<void> {
    const connection = new NzConnection({
        host: 'h',
        database: 'd',
        user: 'u',
        password: 'p',
        securityLevel: SecurityLevel.OnlySecuredSession,
        commandTimeout: 5,
    });
    const result: QueryResult<Row> = await connection.query<Row>('SELECT 1');
    const id: number = result.rows[0].ID;
    const name: string = result.rows[0].NAME;
    void id;
    void name;

    // @ts-expect-error - unknown column is not part of the row shape
    void result.rows[0].MISSING;
}

async function poolRows(): Promise<void> {
    const config: NzPoolConfig = {
        host: 'h',
        database: 'd',
        user: 'u',
        password: 'p',
        max: 4,
        min: 1,
    };
    const pool = new NzPool(config);
    const result = await pool.query<Row>('SELECT 1');
    const id: number = result.rows[0].ID;
    void id;

    // transaction() keeps the callback's return type.
    const count: number = await pool.transaction(async (conn) => {
        const inner: QueryResult<Row> = await conn.query<Row>('SELECT 1');
        const innerId: number = inner.rows[0].ID;
        void innerId;
        return 1;
    });
    void count;

    // healthCheck() reports a discriminated result, not a throw.
    const health = await pool.healthCheck();
    const ok: boolean = health.ok;
    const latency: number = health.latencyMs;
    const probeError: Error | undefined = health.error;
    void ok;
    void latency;
    void probeError;

    const typedHealth: PoolHealthCheckResult = health;
    void typedHealth;

    // @ts-expect-error - the callback receives an NzConnection, not a string
    await pool.transaction(async (conn: string) => conn);
}

void connectionRows;
void poolRows;
