/**
 * Offline tests for `NzMetadata` catalog and DDL helpers.
 *
 * Every method goes through `connection.query()`, so a fake connection that
 * returns canned catalog rows exercises the real mapping, quoting and error
 * handling without an appliance. The live behaviour is covered separately by
 * `tests/Metadata.smoke.test.js`.
 */

const { NzMetadata, normalizeObjectName } = require('../dist/cjs/metadata/NzMetadata');
const { NzDatabaseError } = require('../dist/cjs/errors/NzDatabaseError');

/**
 * Fake connection. `handler(sql)` returns the rows for that query, or throws.
 * `sqlSeen` records the generated SQL so quoting can be asserted.
 */
class FakeConnection {
    constructor(handler) {
        this.handler = handler;
        this.sqlSeen = [];
    }

    async query(sql) {
        this.sqlSeen.push(sql);
        const rows = await this.handler(sql);
        return { rows, rowCount: rows.length, fields: [], notices: [] };
    }
}

function meta(handler) {
    const connection = new FakeConnection(handler);
    return { connection, metadata: new NzMetadata(connection) };
}

const missingRelationError = () =>
    new NzDatabaseError({ message: 'relation does not exist', code: '42P01', raw: 'relation does not exist' });

describe('normalizeObjectName', () => {
    test('uppercases bare identifiers like the server does', () => {
        expect(normalizeObjectName('dimdate')).toEqual({ schema: null, name: 'DIMDATE' });
        expect(normalizeObjectName('admin.dimdate')).toEqual({ schema: 'ADMIN', name: 'DIMDATE' });
        expect(normalizeObjectName('db.admin.dimdate')).toEqual({ schema: 'ADMIN', name: 'DIMDATE' });
    });

    test('preserves quoted identifiers and their case', () => {
        expect(normalizeObjectName('"MixedCase"')).toEqual({ schema: null, name: 'MixedCase' });
        expect(normalizeObjectName('"a.b"."c"')).toEqual({ schema: 'a.b', name: 'c' });
    });

    test('keeps a procedure signature together', () => {
        expect(normalizeObjectName('proc(int, text)')).toEqual({ schema: null, name: 'PROC(INT, TEXT)' });
    });

    test('uses the explicit schema only for an unqualified name', () => {
        expect(normalizeObjectName('T', 'other')).toEqual({ schema: 'OTHER', name: 'T' });
        expect(normalizeObjectName('S.T', 'other')).toEqual({ schema: 'S', name: 'T' });
    });

    test('rejects an unbalanced or over-qualified name', () => {
        expect(() => normalizeObjectName('a.b.c.d')).toThrow(/Invalid qualified object name/);
        expect(() => normalizeObjectName('"unterminated')).toThrow(/Invalid qualified object name/);
        expect(() => normalizeObjectName('proc(1')).toThrow(/Invalid qualified object name/);
        expect(() => normalizeObjectName('   ')).toThrow();
    });
});

describe('NzMetadata catalog queries', () => {
    test('getTables maps rows and escapes the schema and pattern', async () => {
        const { connection, metadata } = meta(() => [
            {
                schema: 'ADMIN',
                tablename: 'DIMDATE',
                owner: 'ADMIN',
                objtype: 'TABLE',
                objid: 42,
                reltuples: '3652',
            },
        ]);

        const tables = await metadata.getTables("ADMIN' OR 1=1 --", '%DIM%');

        expect(tables).toEqual([
            { schema: 'ADMIN', tableName: 'DIMDATE', owner: 'ADMIN', objectType: 'TABLE', objectId: 42, rowCount: 3652 },
        ]);
        // The injected quote must be doubled, not concatenated into the SQL.
        expect(connection.sqlSeen[0]).toContain("schema = 'ADMIN'' OR 1=1 --'");
        expect(connection.sqlSeen[0]).toContain("tablename LIKE '%DIM%'");
    });

    test('getColumns requires a unique schema when one is not given', async () => {
        const { metadata } = meta(() => [
            { schema: 'A', attname: 'ID', attnum: 1, format_type: 'INTEGER', attnotnull: 't', objid: 1 },
            { schema: 'B', attname: 'ID', attnum: 1, format_type: 'INTEGER', attnotnull: 't', objid: 2 },
        ]);

        await expect(metadata.getColumns('SAME_NAME')).rejects.toThrow(/several schemas/);
    });

    test('getColumns maps an unqualified name once the schema is unique', async () => {
        const { metadata } = meta(() => [
            { schema: 'ADMIN', attname: 'ID', attnum: '1', format_type: 'INTEGER', attnotnull: 't', objid: 9 },
        ]);

        await expect(metadata.getColumns('DIMDATE')).resolves.toEqual([
            { name: 'ID', ordinal: 1, typeName: 'INTEGER', nullable: false, objectId: 9 },
        ]);
    });

    test('getDetailedColumns maps flags, numbers and nulls', async () => {
        const { metadata } = meta(() => [
            {
                schema: 'ADMIN',
                attname: 'ID',
                attnum: '1',
                format_type: 'INTEGER',
                attnotnull: 't',
                coldefault: null,
                description: null,
            },
        ]);

        const columns = await metadata.getDetailedColumns('DIMDATE', 'ADMIN');
        expect(columns).toEqual([
            {
                schema: 'ADMIN',
                name: 'ID',
                ordinal: 1,
                typeName: 'INTEGER',
                notNull: true,
                defaultValue: null,
                description: null,
            },
        ]);
    });

    test('getTableKeys groups rows per constraint and skips missing catalog views', async () => {
        let call = 0;
        const { metadata } = meta(() => {
            call++;
            if (call === 1) {
                return [
                    {
                        constraintname: 'PK_DIMDATE',
                        contype: 'p',
                        attname: 'DATEKEY',
                        pkdatabase: null,
                        pkschema: null,
                        pkrelation: null,
                        pkattname: null,
                        updt_type: null,
                        del_type: null,
                    },
                    {
                        constraintname: 'PK_DIMDATE',
                        contype: 'p',
                        attname: 'SECOND',
                        pkdatabase: null,
                        pkschema: null,
                        pkrelation: null,
                        pkattname: null,
                        updt_type: null,
                        del_type: null,
                    },
                ];
            }
            return [];
        });

        const keys = await metadata.getTableKeys('DIMDATE', 'ADMIN');
        expect(keys).toHaveLength(1);
        expect(keys[0].name).toBe('PK_DIMDATE');
        expect(keys[0].keyType).toBe('PRIMARY KEY');
        expect(keys[0].columns).toEqual(['DATEKEY', 'SECOND']);
    });

    test('organize columns treat a missing view as an empty list', async () => {
        const { metadata } = meta(() => {
            throw missingRelationError();
        });

        await expect(metadata.getOrganizeColumns('DIMDATE', 'ADMIN')).resolves.toEqual([]);
    });

    test('a real database error is not swallowed by the missing-view handling', async () => {
        const { metadata } = meta(() => {
            throw new NzDatabaseError({ message: 'permission denied', code: '42501', raw: 'permission denied' });
        });

        await expect(metadata.getOrganizeColumns('DIMDATE', 'ADMIN')).rejects.toThrow(/permission denied/);
    });

    test('getQueryHistory validates the limit and embeds it as a number', async () => {
        const { connection, metadata } = meta(() => []);

        await expect(metadata.getQueryHistory(-1)).rejects.toBeInstanceOf(RangeError);
        await expect(metadata.getQueryHistory(1.5)).rejects.toBeInstanceOf(RangeError);

        await metadata.getQueryHistory(10, 'ADMIN');
        expect(connection.sqlSeen[0]).toContain('LIMIT 10');
        expect(connection.sqlSeen[0]).toContain("qh_user = 'ADMIN'");
    });
});

describe('NzMetadata DDL reconstruction', () => {
    test('getTableDdl quotes identifiers and assembles distribution and comment', async () => {
        const { metadata } = meta((sql) => {
            if (sql.includes('FROM _v_relation_column')) {
                return [
                    {
                        schema: 'ADMIN',
                        attname: 'ID',
                        attnum: 1,
                        format_type: 'INTEGER',
                        attnotnull: 't',
                        coldefault: null,
                        description: null,
                    },
                    {
                        schema: 'ADMIN',
                        attname: 'NAME',
                        attnum: 2,
                        format_type: 'VARCHAR(10)',
                        attnotnull: 'f',
                        coldefault: "'x'",
                        description: 'display name',
                    },
                ];
            }
            if (sql.includes('_v_table_dist_map')) {
                return [{ attname: 'ID' }];
            }
            if (sql.includes('_v_table_organize_column')) {
                return [{ attname: 'NAME' }];
            }
            if (sql.includes('_v_relation_keydata')) {
                return [];
            }
            if (sql.includes('_v_table')) {
                return [{ description: "Owner's table" }];
            }
            return [];
        });

        const ddl = await metadata.getTableDdl('dimdate', 'admin', 'JUST_DATA');

        // Plain upper-case identifiers are emitted unquoted on purpose; only
        // names that need quoting are quoted.
        expect(ddl).toContain('CREATE TABLE JUST_DATA.ADMIN.DIMDATE');
        expect(ddl).toContain('ID INTEGER NOT NULL');
        expect(ddl).toContain("NAME VARCHAR(10) DEFAULT 'x'");
        expect(ddl).toContain('DISTRIBUTE ON (ID)');
        expect(ddl).toContain('ORGANIZE ON (NAME)');
        expect(ddl).toContain('COMMENT ON COLUMN JUST_DATA.ADMIN.DIMDATE.NAME');
        expect(ddl).toContain("IS 'display name';");
    });

    test('getTableDdl quotes an identifier that needs quoting', async () => {
        const { metadata } = meta((sql) => {
            if (sql.includes('FROM _v_relation_column')) {
                return [
                    {
                        schema: 'ADMIN',
                        attname: 'Mixed Column',
                        attnum: 1,
                        format_type: 'INTEGER',
                        attnotnull: 't',
                        coldefault: null,
                        description: null,
                    },
                ];
            }
            if (sql.includes('_v_table_dist_map') || sql.includes('_v_table_organize_column')) return [];
            if (sql.includes('_v_relation_keydata')) return [];
            if (sql.includes('_v_table')) return [];
            return [];
        });

        const ddl = await metadata.getTableDdl('""MixedTable""'.replace(/""/g, '"').replace(/"/g, '"'), 'ADMIN', 'DB');
        expect(ddl).toContain('"MixedTable"');
        expect(ddl).toContain('"Mixed Column" INTEGER');
    });

    test('getTableDdl fails when the table has no columns', async () => {
        const { metadata } = meta(() => []);
        await expect(metadata.getTableDdl('missing', 'ADMIN')).rejects.toThrow(/not found/);
    });

    test('getViewDdl rejects a view without a definition', async () => {
        const { metadata } = meta((sql) => {
            if (sql.includes('_v_view')) return [{ schema: 'ADMIN', viewname: 'V', definition: '   ' }];
            return [];
        });

        await expect(metadata.getViewDdl('V', 'ADMIN')).rejects.toThrow(/has no definition/);
    });

    test('batch DDL reports a per-object error instead of failing the batch', async () => {
        const { metadata } = meta((sql) => {
            if (sql.includes('FROM _v_table ') && sql.includes('tablename')) {
                return [
                    { schema: 'ADMIN', tablename: 'OK_TABLE' },
                    { schema: 'ADMIN', tablename: 'BROKEN_TABLE' },
                ];
            }
            if (sql.includes('_v_relation_column')) {
                return [
                    {
                        schema: 'ADMIN',
                        attname: 'ID',
                        attnum: 1,
                        format_type: 'INTEGER',
                        attnotnull: 't',
                        coldefault: null,
                        description: null,
                    },
                ];
            }
            if (sql.includes('_v_table_dist_map') || sql.includes('_v_table_organize_column')) return [];
            if (sql.includes('_v_relation_keydata')) return [];
            if (sql.includes('_v_table')) return [];
            return [];
        });

        // The second object is broken by making its column lookup empty.
        const original = metadata.getDetailedColumns.bind(metadata);
        let calls = 0;
        metadata.getDetailedColumns = async (...args) => {
            calls++;
            if (calls >= 2) return [];
            return original(...args);
        };

        const results = await metadata.getTablesDdl('ADMIN');
        expect(results).toHaveLength(2);
        expect(results[0].error).toBeNull();
        expect(results[0].ddl).toContain('CREATE TABLE');
        expect(results[1].name).toBe('BROKEN_TABLE');
        expect(results[1].error).toMatch(/not found/);
    });
});
