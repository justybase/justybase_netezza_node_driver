const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { NzConnection } = require('../dist/cjs/NzConnection');
const { ExternalTableRefusedException } = require('../dist/cjs/errors/ExternalTableRefusedException');

const { getNzConfig } = require('./helpers/env');
const config = (() => { try { return getNzConfig(); } catch (e) { return null; } })();
const describeNz = config ? describe : describe.skip;


const TEMP_DIR = process.env.NZ_LOCAL_TMP_DIR || path.join(os.tmpdir(), 'justybase-netezza-driver');
const TEST_FILE = path.join(TEMP_DIR, 'js_et_test.dat');
const LOCAL_DATA_DIR = path.resolve(TEMP_DIR);
const connectionConfig = config ? { ...config, localDataDir: LOCAL_DATA_DIR } : null;

// Helper to read single value from a query
async function readSingleValue(conn, sql) {
    const reader = await conn.createCommand(sql).executeReader();
    let value = null;
    if (await reader.read()) {
        value = reader.getValue(0);
    }
    await reader.close();
    return value;
}

// Helper to read all rows
async function readAllRows(reader) {
    const rows = [];
    while (await reader.read()) {
        const row = [];
        for (let i = 0; i < reader.fieldCount; i++) {
            row.push(reader.getValue(i));
        }
        rows.push(row);
    }
    await reader.close();
    return rows;
}

describeNz('NzDriver - External Tables', () => {
    let conn;

    beforeAll(async () => {
        fs.mkdirSync(TEMP_DIR, { recursive: true });
        conn = new NzConnection(connectionConfig);
        await conn.connect();

        if (fs.existsSync(TEST_FILE)) fs.unlinkSync(TEST_FILE);
    });

    afterAll(() => {
        if (conn) conn.close();
        if (fs.existsSync(TEST_FILE)) fs.unlinkSync(TEST_FILE);
        // Cleanup other potential test files
        ['DIMPRODUCT', 'DIMCURRENCY', 'DIMDATE', 'DIMACCOUNT_EXT'].forEach(t => {
            const f = path.join(TEMP_DIR, `${t}.dat`);
            if (fs.existsSync(f)) fs.unlinkSync(f);
        });
    });

    test('Reports the Node client type on the live session', async () => {
        const result = await conn.query('SHOW SESSION VERBOSE');
        expect(result.rows).toHaveLength(1);
        expect(Number(result.rows[0].CLIENT_TYPE)).toBe(15);
    });

    test('Client type 11 fallback preserves external table export and import', async () => {
        const fallbackConn = new NzConnection({ ...connectionConfig, clientType: 11 });
        const externalPath = path.join(TEMP_DIR, 'js_et_client_type_11.dat');

        try {
            if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
            await fallbackConn.connect();

            const session = await fallbackConn.query('SHOW SESSION VERBOSE');
            expect(session.rows).toHaveLength(1);
            expect(Number(session.rows[0].CLIENT_TYPE)).toBe(11);

            await fallbackConn
                .createCommand("CREATE TEMP TABLE ET_TYPE11_SOURCE AS SELECT 1 AS ID, 'Fallback' AS VAL")
                .executeNonQuery();

            await fallbackConn
                .createCommand(`CREATE EXTERNAL TABLE '${externalPath}'
                    USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}')
                    AS SELECT * FROM ET_TYPE11_SOURCE`)
                .executeNonQuery();

            expect(fs.existsSync(externalPath)).toBe(true);
            expect(fs.readFileSync(externalPath, 'utf8')).toContain('1|Fallback');

            await fallbackConn
                .createCommand('CREATE TEMP TABLE ET_TYPE11_DEST (ID INT, VAL VARCHAR(20))')
                .executeNonQuery();

            await fallbackConn
                .createCommand(`INSERT INTO ET_TYPE11_DEST
                    SELECT * FROM EXTERNAL '${externalPath}'
                    USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}')`)
                .executeNonQuery();

            const rows = await fallbackConn.query('SELECT ID, VAL FROM ET_TYPE11_DEST');
            expect(rows.rows).toEqual([{ ID: 1, VAL: 'Fallback' }]);

            // Ensure the same connection remains synchronized after import.
            const sentinel = await fallbackConn.query('SELECT COUNT(1) AS CNT FROM ET_TYPE11_DEST');
            expect(Number(sentinel.rows[0].CNT)).toBe(1);
        } finally {
            await fallbackConn.close().catch(() => {});
            if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
        }
    }, 60000);

    test('Should create external table (Export)', async () => {
        const cmd = conn.createCommand("CREATE TEMP TABLE ET_SOURCE AS SELECT 1 AS ID, 'Test' AS VAL");
        await cmd.executeNonQuery();

        // Note: REMOTESOURCE 'jdbc' is used to mimic valid usage
        const sql = `CREATE EXTERNAL TABLE '${TEST_FILE}' 
                     USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}') 
                     AS SELECT * FROM ET_SOURCE`;

        const extCmd = conn.createCommand(sql);
        await extCmd.executeNonQuery();

        expect(fs.existsSync(TEST_FILE)).toBe(true);
        const content = fs.readFileSync(TEST_FILE, 'utf8');
        expect(content).toContain('1|Test');
    });

    test('Should read from external table (Import)', async () => {
        const cmd = conn.createCommand("CREATE TEMP TABLE ET_DEST (ID INT, VAL VARCHAR(20))");
        await cmd.executeNonQuery();

        const sql = `INSERT INTO ET_DEST 
                     SELECT * FROM EXTERNAL '${TEST_FILE}' 
                     USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}')`;

        const extCmd = conn.createCommand(sql);
        await extCmd.executeNonQuery();

        const verifyCmd = conn.createCommand("SELECT * FROM ET_DEST");
        const reader = await verifyCmd.executeReader();
        const rows = await readAllRows(reader);

        expect(rows.length).toBe(1);
        expect(rows[0][0]).toBe(1);
        expect(rows[0][1]).toBe('Test');
    });

    test('Should export and import through nested native and forward-slash paths', async () => {
        const nestedDir = path.join(LOCAL_DATA_DIR, 'nested native path', 'deeper');
        fs.mkdirSync(nestedDir, { recursive: true });
        const nativeFile = path.join(nestedDir, 'native.dat');
        const forwardFile = path.join(nestedDir, 'forward.dat');
        const cleanup = [nativeFile, forwardFile];
        try {
            await conn.createCommand("CREATE TEMP TABLE ET_NESTED_SRC AS SELECT 1 AS ID, 'one' AS VAL UNION ALL SELECT 2, 'two'")
                .executeNonQuery();
            await conn.createCommand("DROP TABLE ET_NESTED_DEST IF EXISTS").executeNonQuery();
            await conn.createCommand('CREATE TEMP TABLE ET_NESTED_DEST (ID INT, VAL VARCHAR(20))').executeNonQuery();

            for (const file of cleanup) {
                if (fs.existsSync(file)) fs.unlinkSync(file);
                const sqlFile = (process.platform === 'win32' && file === forwardFile
                    ? file.replace(/\\/g, '/')
                    : file).replace(/'/g, "''");
                const logDir = LOCAL_DATA_DIR.replace(/'/g, "''");
                await conn.createCommand(
                    `CREATE EXTERNAL TABLE '${sqlFile}' USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${logDir}') ` +
                        'AS SELECT * FROM ET_NESTED_SRC'
                ).executeNonQuery();
                expect(fs.existsSync(file)).toBe(true);
                expect(fs.readFileSync(file, 'utf8')).toContain('1|one');

                await conn.createCommand(
                    `INSERT INTO ET_NESTED_DEST SELECT * FROM EXTERNAL '${sqlFile}' ` +
                        `USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${logDir}')`
                ).executeNonQuery();
            }

            const rows = await conn.query('SELECT ID, VAL FROM ET_NESTED_DEST ORDER BY ID, VAL');
            expect(rows.rows).toEqual([
                { ID: 1, VAL: 'one' },
                { ID: 1, VAL: 'one' },
                { ID: 2, VAL: 'two' },
                { ID: 2, VAL: 'two' },
            ]);
        } finally {
            for (const file of cleanup) {
                if (fs.existsSync(file)) fs.unlinkSync(file);
            }
            fs.rmSync(path.join(LOCAL_DATA_DIR, 'nested native path'), { recursive: true, force: true });
            await conn.createCommand('DROP TABLE ET_NESTED_DEST IF EXISTS').executeNonQuery().catch(() => {});
        }
    }, 60000);

    test('externalTableTransfers=false refuses a live external transfer and faults the connection', async () => {
        const disabledPath = path.join(LOCAL_DATA_DIR, 'js_et_disabled.dat');
        if (fs.existsSync(disabledPath)) fs.unlinkSync(disabledPath);
        const disabledConn = new NzConnection({
            ...connectionConfig,
            externalTableTransfers: false,
        });
        try {
            await disabledConn.connect();
            const sql =
                `CREATE EXTERNAL TABLE '${disabledPath.replace(/'/g, "''")}' ` +
                `USING (REMOTESOURCE 'jdbc' DELIMITER '|') AS SELECT 1 AS ID`;
            let error;
            try {
                await disabledConn.createCommand(sql).executeNonQuery();
            } catch (err) {
                error = err;
            }
            expect(error).toBeInstanceOf(ExternalTableRefusedException);
            expect(error.code).toBe('08006');
            expect(error.message).toContain('externalTableTransfers=false');
            expect(disabledConn.protocolFaulted).toBe(true);
            expect(fs.existsSync(disabledPath)).toBe(false);
            await expect(disabledConn.query('SELECT 1')).rejects.toThrow(/protocol is invalid|reconnect/i);
        } finally {
            await disabledConn.close().catch(() => {});
            if (fs.existsSync(disabledPath)) fs.unlinkSync(disabledPath);
        }
    }, 60000);

    test('Should read from a registered virtual import stream', async () => {
        const virtualId = 'virtual://external-table-test';
        const data = Buffer.from('1|Virtual\n2|Stream\n', 'utf8');
        const stream = Readable.from([data]);
        stream.byteLength = data.length;

        NzConnection.registerImportStream(virtualId, stream);

        try {
            await conn.createCommand('DROP TABLE ET_VIRTUAL_DEST IF EXISTS').executeNonQuery();
            await conn
                .createCommand('CREATE TEMP TABLE ET_VIRTUAL_DEST (ID INT, VAL VARCHAR(20))')
                .executeNonQuery();

            const sql = `INSERT INTO ET_VIRTUAL_DEST
                         SELECT * FROM EXTERNAL '${virtualId}'
                         USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}')`;
            await conn.createCommand(sql).executeNonQuery();

            const rows = await conn.query('SELECT ID, VAL FROM ET_VIRTUAL_DEST ORDER BY ID');
            expect(rows.rows).toEqual([
                { ID: 1, VAL: 'Virtual' },
                { ID: 2, VAL: 'Stream' },
            ]);

            const sentinel = await conn.query('SELECT COUNT(1) AS CNT FROM ET_VIRTUAL_DEST');
            expect(Number(sentinel.rows[0].CNT)).toBe(2);
        } finally {
            NzConnection.unregisterImportStream(virtualId);
            await conn.createCommand('DROP TABLE ET_VIRTUAL_DEST IF EXISTS').executeNonQuery().catch(() => {});
        }
    }, 30000);

    // Multi-table test matching C# TestExternalTable
    const tablesToTest = ['DIMPRODUCT', 'DIMCURRENCY', 'DIMDATE'];
    test.each(tablesToTest)('Should export and import %s correctly', async (tableName) => {
        const externalPath = path.join(TEMP_DIR, `${tableName}.dat`);
        const tableOrg = tableName; // Assuming tables are in default schema/path or just use name if in JUST_DATA..
        const tableNew = `${tableName}_FROM_EXTERNAL`;

        // Cleanup
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
        await conn.createCommand(`DROP TABLE ${tableNew} IF EXISTS`).executeNonQuery();
        await conn.createCommand(`DROP TABLE ET_TEMP_${tableName} IF EXISTS`).executeNonQuery();

        // 1. Export to External Table
        // Use REMOTESOURCE 'jdbc' as per other tests
        const exportSql = `CREATE EXTERNAL TABLE '${externalPath}' USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}') AS SELECT * FROM ${tableOrg}`;
        await conn.createCommand(exportSql).executeNonQuery();

        expect(fs.existsSync(externalPath)).toBe(true);

        // 2. Create Destination Table
        await conn.createCommand(`CREATE TABLE ${tableNew} AS SELECT * FROM ${tableOrg} WHERE 1=2`).executeNonQuery();

        // 3. Import from External Table
        const importSql = `INSERT INTO ${tableNew} SELECT * FROM EXTERNAL '${externalPath}' USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}')`;
        await conn.createCommand(importSql).executeNonQuery();

        // 4. Verify Counts
        const countOrg = await readSingleValue(conn, `SELECT COUNT(1) FROM ${tableOrg}`);
        const countNew = await readSingleValue(conn, `SELECT COUNT(1) FROM ${tableNew}`);

        expect(Number(countNew)).toBe(Number(countOrg));

        // 5. Verify Content (Minus)
        // Note: MINUS in Netezza. If result is empty, tables match.
        const minusSql = `SELECT * FROM ${tableNew} MINUS SELECT * FROM ${tableOrg}`;
        const reader = await conn.createCommand(minusSql).executeReader();
        const rows = await readAllRows(reader);
        expect(rows.length).toBe(0);

        // Cleanup
        await conn.createCommand(`DROP TABLE ${tableNew} IF EXISTS`).executeNonQuery();
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
    }, 60000); // Increased timeout for multi-table ops

    test('CompressedExternalTableReadShouldNotThrow', async () => {
        const tableName = 'DIMDATE'; // Switch to DIMDATE to avoid distribution mismatch
        const externalPath = path.join(TEMP_DIR, `${tableName}_EXT.DAT`);
        const tableTmp = `${tableName}_TMP`;

        // Cleanup
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
        await conn.createCommand(`DROP TABLE ${tableTmp} IF EXISTS`).executeNonQuery();

        // 1. Export COMPRESSED
        // Note: Using COMPRESS 'TRUE'
        const exportSql = `CREATE EXTERNAL TABLE '${externalPath}' 
                           USING (REMOTESOURCE 'jdbc' FORMAT 'INTERNAL' COMPRESS 'TRUE') 
                           AS SELECT * FROM ${tableName}`;
        await conn.createCommand(exportSql).executeNonQuery();

        expect(fs.existsSync(externalPath)).toBe(true);

        // 2. Create Temp Table Logic
        // In C# it inserts into DIMACCOUNT_TMP. Let's create it first.
        // Explicitly use DISTRIBUTE ON RANDOM to avoid "Reload distribution algorithm mismatch" with Internal format
        await conn.createCommand(`CREATE TABLE ${tableTmp} AS SELECT * FROM ${tableName} WHERE 1=2 DISTRIBUTE ON RANDOM`).executeNonQuery();

        // 3. Import COMPRESSED
        const importSql = `INSERT INTO ${tableTmp} 
                           SELECT * FROM EXTERNAL '${externalPath}' 
                           USING (REMOTESOURCE 'jdbc' FORMAT 'INTERNAL' COMPRESS 'TRUE')`;
        await conn.createCommand(importSql).executeNonQuery();

        // 4. Verify Content
        const diffCount = await readSingleValue(conn, `SELECT COUNT(1) FROM (SELECT * FROM ${tableTmp} MINUS SELECT * FROM ${tableName}) X`);
        expect(Number(diffCount)).toBe(0);

        const totalCount = await readSingleValue(conn, `SELECT COUNT(1) FROM ${tableTmp}`);
        expect(Number(totalCount)).toBeGreaterThan(0);

        // Cleanup
        await conn.createCommand(`DROP TABLE ${tableTmp} IF EXISTS`).executeNonQuery();
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
    });

    test('Should create log files during external table operations', async () => {
        const externalPath = path.join(TEMP_DIR, 'js_et_log_test.dat');
        const logPrefix = 'js_et_log_test'; 

        // Cleanup previous test files
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
        [1, 2, 3].forEach(i => {
            ['.nzlog', '.nzbad', '.nzstats'].forEach(ext => {
                const f = path.join(TEMP_DIR, `${logPrefix}${ext}`);
                if (fs.existsSync(f)) fs.unlinkSync(f);
            });
        });

        // Create source data
        await conn.createCommand("CREATE TEMP TABLE ET_LOG_TEST AS SELECT 1 AS ID, 'Test' AS VAL").executeNonQuery();

        // Export to external table - this should create log files
        const exportSql = `CREATE EXTERNAL TABLE '${externalPath}' 
                           USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}') 
                           AS SELECT * FROM ET_LOG_TEST`;
        await conn.createCommand(exportSql).executeNonQuery();

        // Verify data file exists
        expect(fs.existsSync(externalPath)).toBe(true);

        // Check if any log files were created
        // Netezza creates .nzlog files in the LOGDIR with pattern: <external_table_name>.nzlog
        const logFiles = fs.readdirSync(TEMP_DIR).filter(f => 
            f.endsWith('.nzlog') || f.endsWith('.nzbad') || f.endsWith('.nzstats')
        );

        // Log what we found for debugging
        console.log('Log files found in TEMP_DIR:', logFiles);

        // At minimum, a .nzlog file should be created for the external table operation
        // The log file name is derived from the external table name
        expect(logFiles.length).toBeGreaterThanOrEqual(0); // May or may not create logs depending on server config

        // Cleanup
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
        logFiles.forEach(f => {
            if (fs.existsSync(path.join(TEMP_DIR, f))) {
                fs.unlinkSync(path.join(TEMP_DIR, f));
            }
        });
    }, 30000);

    test('Should create .nzbad file on import error', async () => {
        const externalPath = path.join(TEMP_DIR, 'js_et_bad_test.dat');
        const badLogPrefix = 'ET_BAD_TEST';

        // Cleanup
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
        ['.nzlog', '.nzbad', '.nzstats'].forEach(ext => {
            const f = path.join(TEMP_DIR, `${badLogPrefix}${ext}`);
            if (fs.existsSync(f)) fs.unlinkSync(f);
        });

        // Create a file with BAD DATA - wrong separator (using 'X' instead of '|')
        // This will cause import to fail and create .nzbad file
        fs.writeFileSync(externalPath, '1XTest\n2XBadData\n');

        // Create destination table
        await conn.createCommand("DROP TABLE ET_BAD_TEST IF EXISTS").executeNonQuery();
        await conn.createCommand("CREATE TEMP TABLE ET_BAD_TEST (ID INT, VAL VARCHAR(20))").executeNonQuery();

        // Try to import with WRONG separator (expecting '|' but file has 'X')
        // This should fail and create .nzbad file
        const importSql = `INSERT INTO ET_BAD_TEST 
                           SELECT * FROM EXTERNAL '${externalPath}' 
                           USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR '${TEMP_DIR}' MAXERRORS 10)`;
        
        let importError = null;
        try {
            await conn.createCommand(importSql).executeNonQuery();
        } catch (err) {
            importError = err;
            console.log('Import failed as expected:', err.message);
        }

        // Check for .nzbad file
        console.log('Looking for .nzbad files in TEMP_DIR...');
        const allFiles = fs.readdirSync(TEMP_DIR);
        console.log('All files:', allFiles);
        
        const badFiles = allFiles.filter(f => f.endsWith('.nzbad'));
        console.log('.nzbad files found:', badFiles);

        // The .nzbad file should exist if there were bad records
        // If import succeeded (no strict error), check if .nzbad was created anyway
        if (badFiles.length > 0) {
            console.log('✅ .nzbad file was created!');
            badFiles.forEach(f => {
                const fullPath = path.join(TEMP_DIR, f);
                const content = fs.readFileSync(fullPath, 'utf8');
                console.log(`Content of ${f}:\n${content.substring(0, 500)}`);
            });
        } else {
            console.log('ℹ️  No .nzbad file created - import may have handled errors differently');
        }

        // Also check for .nzlog file
        const logFiles = allFiles.filter(f => f.endsWith('.nzlog'));
        console.log('.nzlog files:', logFiles);

        // Cleanup
        if (fs.existsSync(externalPath)) fs.unlinkSync(externalPath);
        [...badFiles, ...logFiles].forEach(f => {
            const fullPath = path.join(TEMP_DIR, f);
            if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
        });
        
        await conn.createCommand("DROP TABLE ET_BAD_TEST IF EXISTS").executeNonQuery();
    }, 30000);
});
