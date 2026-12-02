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
import { NzConnection, NzPool, type QueryResult, type NzPoolConfig } from '../../dist/cjs/index';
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
}

void connectionRows;
void poolRows;
