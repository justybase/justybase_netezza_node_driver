/**
 * Live test for the client type / client metadata interaction.
 *
 * Run with NZ_DEV_HOST + NZ_DEV_PASSWORD (skips when no server is configured):
 *   npx jest --runInBand --config jest.config.js --runTestsByPath tests/ClientMetadata.live.test.js
 *
 * What it pins down:
 * - clientType=3 (JDBC) is reported as sql-jdbc and does not leak the OS login
 *   via the handshake;
 * - the server sniffs a "OS Username: <value>" SQL literal for JDBC-like client
 *   types only, never for the Node default (15);
 * - clientMetadata:false keeps the handshake fields empty;
 * - a JDBC identity still supports normal queries and metadata.
 */

const { NzConnection } = require('../dist/cjs/index');
const { getNzConfig } = require('./helpers/env');

const config = (() => {
    try {
        return getNzConfig();
    } catch {
        return null;
    }
})();

const describeLive = config ? describe : describe.skip;

const LITERAL = "select 'OS Username: live_probe'";

describeLive('client type 3 (sql-jdbc) against a live server', () => {
    jest.setTimeout(120_000);

    async function sessionRow(connection) {
        const sid = (await connection.query('SELECT CURRENT_SID AS SID')).rows[0].SID;
        const detail = (
            await connection.query(
                `SELECT CLIENT_OS_USERNAME, CLIENT_PID, CLIENT_TYPE, CLIENT_TYPE_NAME, CLIENT_HOST
                 FROM _V_SESSION_DETAIL WHERE SESSION_ID = ${Number(sid)}`
            )
        ).rows[0];
        const session = (
            await connection.query(`SELECT TYPE, USERNAME, CLIENT_OS_USERNAME FROM _V_SESSION WHERE ID = ${Number(sid)}`)
        ).rows[0];
        return { sid, detail, session };
    }

    async function withConnection(clientType, extra, body) {
        const connection = new NzConnection({ ...config, clientType, ...extra });
        await connection.connect();
        try {
            return await body(connection);
        } finally {
            await connection.close();
        }
    }

    test('reports sql-jdbc and does not leak the OS login', async () => {
        const { detail, session } = await withConnection(3, {}, sessionRow);
        expect(detail.CLIENT_TYPE).toBe(3);
        expect(detail.CLIENT_TYPE_NAME).toBe('sql-jdbc');
        expect(session.TYPE).toBe('sql-jdbc');
        expect(detail.CLIENT_OS_USERNAME).toBe('');
    });

    test('clientMetadata:false keeps the handshake fields empty', async () => {
        const { detail } = await withConnection(3, { clientMetadata: false }, sessionRow);
        expect(detail.CLIENT_OS_USERNAME).toBe('');
        expect(detail.CLIENT_TYPE_NAME).toBe('sql-jdbc');
    });

    test('an explicit empty osUser is honoured', async () => {
        const { detail } = await withConnection(3, { osUser: '' }, sessionRow);
        expect(detail.CLIENT_OS_USERNAME).toBe('');
    });

    test('the server sniffs an OS Username literal for jdbc', async () => {
        const { detail } = await withConnection(3, {}, async (connection) => {
            await connection.query(LITERAL);
            return sessionRow(connection);
        });
        expect(detail.CLIENT_OS_USERNAME).toBe('live_probe');
    });

    test('the server ignores the literal for the Node client type', async () => {
        const { detail } = await withConnection(15, {}, async (connection) => {
            await connection.query(LITERAL);
            return sessionRow(connection);
        });
        expect(detail.CLIENT_TYPE_NAME).toBe('unknown');
        expect(detail.CLIENT_OS_USERNAME).toBe('');
    });

    test('CLIENT_PID matches this process', async () => {
        const { detail } = await withConnection(3, {}, sessionRow);
        expect(Number(detail.CLIENT_PID)).toBe(process.pid);
    });

    test('jdbc identity supports queries and metadata', async () => {
        await withConnection(3, {}, async (connection) => {
            const result = await connection.query("SELECT 1 AS I, 'x' AS S");
            expect(result.rows[0]).toMatchObject({ I: 1, S: 'x' });

            const schemas = await connection.meta.getSchemas();
            expect(Array.isArray(schemas)).toBe(true);
            expect(schemas.length).toBeGreaterThan(0);
        });
    });
});
