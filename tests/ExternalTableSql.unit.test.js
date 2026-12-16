/**
 * Unit tests for the statement classifier that gates external-table
 * transfers. Only a fully parseable statement naming EXTERNAL together with
 * REMOTESOURCE may receive a transfer, and a server-named path must equal a
 * literal path from that statement in the declared direction.
 */

const path = require('node:path');
const { ExternalTableSql } = require('../dist/cjs/external/ExternalTableSql');

describe('ExternalTableSql', () => {
    test.each([
        [null],
        [''],
        ['SELECT 1'],
        ['SELECT version()'],
        ['SELECT * FROM JUST_DATA.ADMIN.DIMDATE'],
        ["SELECT * FROM EXTERNAL 'C:\\data\\file.csv'"],
        ["SELECT * FROM T USING (REMOTESOURCE 'jdbc')"],
        ["CREATE EXTERNAL TABLE 'C:\\data\\out.dat' AS SELECT 1"],
        ["INSERT INTO TARGET SELECT * FROM T USING (REMOTESOURCE 'jdbc')"],
    ])('ordinary and incomplete statement %j does not allow transfers', (sql) => {
        const analysis = ExternalTableSql.analyze(sql);
        expect(analysis.allowsTransfer).toBe(false);
        expect(analysis.matchesPath("C:\\data\\file.csv")).toBe(false);
    });

    test('load statement allows transfer and matches its literal path in the load direction', () => {
        const sql =
            "INSERT INTO TARGET SELECT * FROM EXTERNAL 'C:\\data\\source.csv' " +
            "USING (REMOTESOURCE 'jdbc' DELIMITER '|' LOGDIR 'C:\\data\\logs')";
        const analysis = ExternalTableSql.analyze(sql);

        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesLoadPath('C:\\data\\source.csv')).toBe(true);
        expect(analysis.matchesPath('C:\\data\\source.csv')).toBe(true);
        expect(analysis.matchesUnloadPath('C:\\data\\source.csv')).toBe(false);
        expect(analysis.matchesPath('C:\\data\\other.csv')).toBe(false);
        expect(analysis.matchesLogDirectory('C:\\data\\logs')).toBe(true);
    });

    test('create external table allows transfer and matches target in the unload direction', () => {
        const sql =
            "CREATE EXTERNAL TABLE 'C:\\data\\target.dat' " +
            "USING (REMOTESOURCE 'jdbc' DELIMITER '|') AS SELECT * FROM SRC";
        const analysis = ExternalTableSql.analyze(sql);

        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesUnloadPath('C:\\data\\target.dat')).toBe(true);
        expect(analysis.matchesPath('C:\\data\\target.dat')).toBe(true);
        expect(analysis.matchesLoadPath('C:\\data\\target.dat')).toBe(false);
        expect(analysis.matchesPath('C:\\data\\another.dat')).toBe(false);
    });

    test('multiple external paths are all accepted', () => {
        const sql =
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') " +
            "UNION ALL SELECT * FROM EXTERNAL 'C:\\data\\b.csv' USING (REMOTESOURCE 'jdbc')";
        const analysis = ExternalTableSql.analyze(sql);

        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath('C:\\data\\a.csv')).toBe(true);
        expect(analysis.matchesPath('C:\\data\\b.csv')).toBe(true);
        expect(analysis.matchesPath('C:\\data\\c.csv')).toBe(false);
    });

    test('DATAOBJECT literal inside USING is accepted as a path for the construct direction', () => {
        const loadSql =
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' " +
            "USING (REMOTESOURCE 'jdbc' DATAOBJECT('C:\\data\\b.csv'))";
        const unloadSql =
            "CREATE EXTERNAL TABLE T USING (REMOTESOURCE 'jdbc' DATAOBJECT('C:\\data\\b.csv')) AS SELECT 1";

        const load = ExternalTableSql.analyze(loadSql);
        expect(load.allowsTransfer).toBe(true);
        expect(load.matchesLoadPath('C:\\data\\a.csv')).toBe(true);
        expect(load.matchesLoadPath('C:\\data\\b.csv')).toBe(true);
        expect(load.matchesUnloadPath('C:\\data\\b.csv')).toBe(false);

        const unload = ExternalTableSql.analyze(unloadSql);
        expect(unload.allowsTransfer).toBe(true);
        expect(unload.matchesUnloadPath('C:\\data\\b.csv')).toBe(true);
    });

    test('DATAOBJECT outside the USING option list does not authorize a path', () => {
        const trailing = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') " +
                "DATAOBJECT('C:\\data\\secret.dat')"
        );
        expect(trailing.allowsTransfer).toBe(true);
        expect(trailing.matchesLoadPath('C:\\data\\a.csv')).toBe(true);
        expect(trailing.matchesLoadPath('C:\\data\\secret.dat')).toBe(false);
        expect(trailing.matchesPath('C:\\data\\secret.dat')).toBe(false);

        const inSelect = ExternalTableSql.analyze(
            "SELECT dataobject('C:\\data\\secret.dat') FROM EXTERNAL 'C:\\data\\a.csv' " +
                "USING (REMOTESOURCE 'jdbc')"
        );
        expect(inSelect.matchesPath('C:\\data\\secret.dat')).toBe(false);
        expect(inSelect.matchesLoadPath('C:\\data\\a.csv')).toBe(true);
    });

    test('create external table identifier target with DATAOBJECT', () => {
        const analysis = ExternalTableSql.analyze(
            "CREATE EXTERNAL TABLE JUST_DATA.ADMIN.EXT (ID INT) USING (REMOTESOURCE 'jdbc' DELIMITER '|' " +
                "DATAOBJECT('C:\\data\\out.dat')) AS SELECT 1"
        );
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesUnloadPath('C:\\data\\out.dat')).toBe(true);
        expect(analysis.matchesLoadPath('C:\\data\\out.dat')).toBe(false);
    });

    test('quoted identifier target is accepted', () => {
        const analysis = ExternalTableSql.analyze(
            'CREATE EXTERNAL TABLE "My Ext" (ID INT) USING (REMOTESOURCE \'jdbc\' ' +
                "DATAOBJECT('C:\\data\\out.dat')) AS SELECT 1"
        );
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesUnloadPath('C:\\data\\out.dat')).toBe(true);
    });

    test.each([
        [
            "CREATE EXTERNAL TABLE demo_ext SAMEAS emp USING (REMOTESOURCE 'jdbc' DATAOBJECT('/tmp/demo.out') DELIMITER '|')",
        ],
        [
            "CREATE EXTERNAL TABLE schema.demo_ext (ID INT, VAL VARCHAR(20)) USING (REMOTESOURCE 'jdbc' DATAOBJECT('/tmp/demo.out'))",
        ],
        [
            'CREATE EXTERNAL TABLE "S"."T" SAMEAS "EMP" USING (DATAOBJECT(\'/tmp/demo.out\') REMOTESOURCE \'jdbc\')',
        ],
        ["CREATE EXTERNAL TABLE export_name '/tmp/demo.out' USING (REMOTESOURCE 'jdbc') AS SELECT 1"],
        [
            "CREATE EXTERNAL TABLE db.schema.demo_ext (ID INT) USING (DATAOBJECT('/tmp/demo.out') REMOTESOURCE 'jdbc')",
        ],
    ])('CREATE EXTERNAL TABLE identifier and SAMEAS forms are supported: %s', (sql) => {
        const analysis = ExternalTableSql.analyze(sql);
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesUnloadPath('/tmp/demo.out')).toBe(true);
        expect(analysis.matchesLoadPath('/tmp/demo.out')).toBe(false);
    });

    test('FROM EXTERNAL with an optional name before the literal is supported', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL src_name '/tmp/in.csv' " +
                "USING (REMOTESOURCE 'jdbc' LOGDIR '/tmp/logs')"
        );
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesLoadPath('/tmp/in.csv')).toBe(true);
        expect(analysis.matchesUnloadPath('/tmp/in.csv')).toBe(false);
        expect(analysis.matchesLogDirectory('/tmp/logs')).toBe(true);
        expect(analysis.hasDeclaredLogDirectory).toBe(true);
    });

    test.each([
        [
            "CREATE EXTERNAL TABLE t AS SELECT a FROM x JOIN y USING (REMOTESOURCE 'jdbc' DATAOBJECT('C:\\data\\secret.dat'))",
        ],
        ["CREATE EXTERNAL TABLE t extra USING (REMOTESOURCE 'jdbc' DATAOBJECT('C:\\data\\secret.dat'))"],
        ["CREATE EXTERNAL TABLE t SAMEAS USING (REMOTESOURCE 'jdbc' DATAOBJECT('C:\\data\\secret.dat'))"],
        [
            "CREATE EXTERNAL TABLE t SAMEAS emp extra USING (REMOTESOURCE 'jdbc' DATAOBJECT('C:\\data\\secret.dat'))",
        ],
        ["CREATE EXTERNAL TABLE t.x. USING (REMOTESOURCE 'jdbc' DATAOBJECT('C:\\data\\secret.dat'))"],
    ])('malformed CREATE EXTERNAL TABLE preamble does not authorize paths: %s', (sql) => {
        const analysis = ExternalTableSql.analyze(sql);
        expect(analysis.allowsTransfer).toBe(false);
        expect(analysis.matchesUnloadPath('C:\\data\\secret.dat')).toBe(false);
        expect(analysis.matchesPath('C:\\data\\secret.dat')).toBe(false);
    });

    test('LOGDIR is matched only when declared on either construct', () => {
        const exportWithLogDir =
            "CREATE EXTERNAL TABLE 'C:\\data\\target.dat' " +
            "USING (REMOTESOURCE 'jdbc' LOGDIR 'C:\\data\\logs') AS SELECT 1";
        const importWithLogDir =
            "INSERT INTO TARGET SELECT * FROM EXTERNAL 'C:\\data\\source.csv' " +
            "USING (REMOTESOURCE 'jdbc' LOGDIR 'C:\\data\\logs')";
        const importWithoutLogDir =
            "INSERT INTO TARGET SELECT * FROM EXTERNAL 'C:\\data\\source.csv' USING (REMOTESOURCE 'jdbc')";
        const exportWithoutLogDir =
            "CREATE EXTERNAL TABLE 'C:\\data\\target.dat' USING (REMOTESOURCE 'jdbc') AS SELECT 1";

        const exported = ExternalTableSql.analyze(exportWithLogDir);
        const imported = ExternalTableSql.analyze(importWithLogDir);
        const undeclaredImport = ExternalTableSql.analyze(importWithoutLogDir);
        const undeclaredExport = ExternalTableSql.analyze(exportWithoutLogDir);

        expect(exported.allowsTransfer).toBe(true);
        expect(exported.matchesLogDirectory('C:\\data\\logs')).toBe(true);
        expect(exported.matchesLogDirectory('C:\\data\\other')).toBe(false);
        expect(imported.allowsTransfer).toBe(true);
        expect(imported.matchesLogDirectory('C:\\data\\logs')).toBe(true);
        expect(imported.matchesLogDirectory('C:\\data\\other')).toBe(false);
        expect(undeclaredImport.allowsTransfer).toBe(true);
        expect(undeclaredImport.matchesLogDirectory('C:\\data\\logs')).toBe(false);
        expect(undeclaredImport.matchesLogDirectory(null)).toBe(false);
        expect(undeclaredImport.hasDeclaredLogDirectory).toBe(false);
        expect(undeclaredExport.allowsTransfer).toBe(true);
        expect(undeclaredExport.matchesLogDirectory('C:\\data\\logs')).toBe(false);
        expect(undeclaredExport.hasDeclaredLogDirectory).toBe(false);
        expect(exported.hasDeclaredLogDirectory).toBe(true);
        expect(imported.hasDeclaredLogDirectory).toBe(true);
    });

    test.each([
        ["SELECT * FROM T WHERE external = 'C:\\data\\secret.dat' AND remotesource = 1"],
        ["SELECT dataobject('C:\\data\\secret.dat') FROM T WHERE external = 'x' AND remotesource = 'y'"],
    ])('keywords in WHERE or DATAOBJECT outside an external construct do not authorize a path: %s', (sql) => {
        const analysis = ExternalTableSql.analyze(sql);
        expect(analysis.allowsTransfer).toBe(false);
        expect(analysis.matchesPath('C:\\data\\secret.dat')).toBe(false);
    });

    test('nested block comments hide external-table text inside them', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT 1 /* outer /* inner */ FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') */"
        );
        expect(analysis.allowsTransfer).toBe(false);
        expect(analysis.matchesPath('C:\\data\\a.csv')).toBe(false);
        expect(analysis.matchesLogDirectory('C:\\logs')).toBe(false);
    });

    test('LOGDIR accepts bare and equals forms', () => {
        const bare = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc' LOGDIR C:\\logs\\nz)"
        );
        const equals = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc' LOGDIR = '/var/log/nz')"
        );

        expect(bare.matchesLogDirectory('C:\\logs\\nz')).toBe(true);
        expect(bare.matchesLogDirectory('C:\\logs\\other')).toBe(false);
        expect(equals.matchesLogDirectory('/var/log/nz')).toBe(true);
        expect(equals.matchesLogDirectory('/var/log/other')).toBe(false);
    });

    test('escaped quote in a literal is decoded', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\it''s.csv' USING (REMOTESOURCE 'jdbc')"
        );
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath("C:\\data\\it's.csv")).toBe(true);
        expect(analysis.matchesPath('C:\\data\\its.csv')).toBe(false);
    });

    test('path normalization matches equivalent forms', () => {
        const declared = path.join('nested', '..', 'file.dat');
        const normalized = path.resolve('file.dat');
        const sql = `SELECT * FROM EXTERNAL '${declared.replace(/'/g, "''")}' USING (REMOTESOURCE 'jdbc')`;
        const analysis = ExternalTableSql.analyze(sql);

        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath(normalized)).toBe(true);
        expect(analysis.matchesPath(declared)).toBe(true);
        expect(analysis.matchesPath(path.resolve('other.dat'))).toBe(false);
    });

    test('path matching rejects prefix and trailing text', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc')"
        );
        expect(analysis.matchesPath('C:\\data\\a.csv.bak')).toBe(false);
        expect(analysis.matchesPath('C:\\data\\a.csv\\x')).toBe(false);
        expect(analysis.matchesPath('C:\\data\\')).toBe(false);
        expect(analysis.matchesPath('')).toBe(false);
    });

    test('path matching follows platform case rules', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\Data\\File.CSV' USING (REMOTESOURCE 'jdbc')"
        );
        const expected = process.platform === 'win32';
        expect(analysis.matchesPath('C:\\data\\file.csv')).toBe(expected);
    });

    test('missing path literal allows no server path', () => {
        const analysis = ExternalTableSql.analyze("SELECT * FROM EXTERNAL source USING (REMOTESOURCE 'jdbc')");
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath('source')).toBe(false);
        expect(analysis.matchesPath('')).toBe(false);
    });

    test.each([
        ["SELECT 'REMOTESOURCE' FROM EXTERNAL 'C:\\data\\a.csv'"],
        ["SELECT 'EXTERNAL' FROM T USING (REMOTESOURCE 'jdbc')"],
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' -- REMOTESOURCE 'jdbc'"],
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' /* REMOTESOURCE 'jdbc' */"],
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (\"REMOTESOURCE\" 'jdbc')"],
        ["SELECT $$REMOTESOURCE$$ FROM EXTERNAL 'C:\\data\\a.csv'"],
        ["SELECT * FROM T WHERE EXTERNAL = 1 AND NOTE = 'REMOTESOURCE'"],
        ["SELECT * FROM T WHERE X = 'FROM EXTERNAL ''C:\\data\\a.csv'''"],
    ])('words inside literals, identifiers, comments or wrong positions do not enable transfers', (sql) => {
        const analysis = ExternalTableSql.analyze(sql);
        expect(analysis.allowsTransfer).toBe(false);
    });

    test.each([
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') /* unterminated"],
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') 'unterminated"],
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') \"unterminated"],
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') $tag$unterminated"],
        ["SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') /* outer /* inner */"],
    ])('unterminated constructs fail closed: %s', (sql) => {
        const analysis = ExternalTableSql.analyze(sql);
        expect(analysis.allowsTransfer).toBe(false);
        expect(analysis.matchesPath('C:\\data\\a.csv')).toBe(false);
        expect(analysis.matchesLogDirectory('C:\\data\\logs')).toBe(false);
    });

    test('an unclosed USING option list allows no transfer', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc'"
        );
        expect(analysis.allowsTransfer).toBe(false);
        expect(analysis.matchesPath('C:\\data\\a.csv')).toBe(false);
    });

    test('comments between tokens are ignored without breaking the statement', () => {
        const sql =
            "SELECT * FROM /* c1 */ EXTERNAL 'C:\\data\\a.csv' -- c2\n" +
            "USING (REMOTESOURCE 'jdbc' /* c3 */ LOGDIR 'C:\\logs')";
        const analysis = ExternalTableSql.analyze(sql);

        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath('C:\\data\\a.csv')).toBe(true);
        expect(analysis.matchesLogDirectory('C:\\logs')).toBe(true);
    });

    test('nested block comments are skipped', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT /* outer /* inner */ still outer */ * FROM EXTERNAL 'C:\\data\\a.csv' " +
                "USING (REMOTESOURCE 'jdbc')"
        );
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath('C:\\data\\a.csv')).toBe(true);
    });

    test('dollar-quoted literal is decoded as a string token', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL $tag$C:\\data\\dollar.csv$tag$ USING (REMOTESOURCE 'jdbc')"
        );
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath('C:\\data\\dollar.csv')).toBe(true);
    });

    test('REMOTESOURCE must be inside the USING option list', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' WHERE X = 'REMOTESOURCE 'jdbc''"
        );
        expect(analysis.allowsTransfer).toBe(false);
    });

    test('a valid second construct still activates transfers when another is incomplete', () => {
        const analysis = ExternalTableSql.analyze(
            "SELECT * FROM EXTERNAL 'C:\\data\\a.csv' USING (REMOTESOURCE 'jdbc') " +
                "UNION ALL SELECT * FROM EXTERNAL 'C:\\data\\b.csv'"
        );
        expect(analysis.allowsTransfer).toBe(true);
        expect(analysis.matchesPath('C:\\data\\a.csv')).toBe(true);
        expect(analysis.matchesPath('C:\\data\\b.csv')).toBe(false);
    });
});
