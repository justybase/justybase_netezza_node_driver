/**
 * Offline unit tests for statement splitting and transaction tracking.
 *
 * These rules decide whether a pooled connection is rolled back before it is
 * reused, so a `;` or an `END` inside a literal must never be read as a
 * transaction boundary.
 */

const {
    splitStatements,
    parseTransactionState,
    restoreTransactionStateOnError,
} = require('../dist/cjs/protocol/transactionState');

describe('splitStatements', () => {
    test('splits plain statements on semicolons', () => {
        expect(splitStatements('SELECT 1; SELECT 2')).toEqual(['SELECT 1', ' SELECT 2']);
    });

    test('keeps a trailing fragment without a terminator', () => {
        expect(splitStatements('BEGIN; SELECT 1')).toEqual(['BEGIN', ' SELECT 1']);
    });

    test('ignores semicolons inside single-quoted literals', () => {
        const statements = splitStatements("SELECT 'a;b' AS X; SELECT 2");
        expect(statements).toHaveLength(2);
        expect(statements[0]).toContain('SELECT');
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('ignores semicolons inside doubled quotes', () => {
        const statements = splitStatements("SELECT 'it''s; fine'; SELECT 2");
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('ignores semicolons inside a backslash-escaped literal', () => {
        const statements = splitStatements("SELECT 'a\\';b'; SELECT 2");
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('ignores semicolons inside quoted identifiers', () => {
        const statements = splitStatements('SELECT "weird;name" FROM T; SELECT 2');
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('ignores semicolons inside line comments', () => {
        const statements = splitStatements('SELECT 1 -- a; b\n; SELECT 2');
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('ignores semicolons inside block comments', () => {
        const statements = splitStatements('SELECT 1 /* a; b */; SELECT 2');
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('nests block comments like the server', () => {
        const statements = splitStatements('SELECT 1 /* outer /* inner; */ still outer; */; SELECT 2');
        expect(statements).toHaveLength(2);
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('ignores semicolons inside dollar-quoted bodies', () => {
        const statements = splitStatements('SELECT $$a;b$$; SELECT 2');
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('ignores semicolons inside tagged dollar-quoted bodies', () => {
        const statements = splitStatements('SELECT $tag$a;b$tag$; SELECT 2');
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('treats $1 as a parameter, not a dollar quote', () => {
        const statements = splitStatements('SELECT $1; SELECT $2');
        expect(statements).toHaveLength(2);
    });

    test('keeps a BEGIN_PROC ... END_PROC body in one statement', () => {
        const sql = 'CREATE PROCEDURE P AS BEGIN_PROC SELECT 1; END; END_PROC; SELECT 2';
        const statements = splitStatements(sql);
        expect(statements).toHaveLength(2);
        expect(statements[1].trim()).toBe('SELECT 2');
    });

    test('an unterminated BEGIN_PROC swallows the rest of the text', () => {
        const statements = splitStatements('CREATE PROCEDURE P AS BEGIN_PROC SELECT 1; SELECT 2');
        expect(statements).toHaveLength(1);
    });

    test('does not treat a suffix of a word as BEGIN_PROC', () => {
        const statements = splitStatements('SELECT XBEGIN_PROC; SELECT 2');
        expect(statements).toHaveLength(2);
    });
});

describe('parseTransactionState', () => {
    test.each([
        ['BEGIN', true],
        ['begin', true],
        ['  BEGIN  ', true],
        ['BEGIN TRANSACTION', true],
        ['START TRANSACTION', true],
    ])('%s opens a transaction', (sql, state) => {
        expect(parseTransactionState(sql)).toEqual({ state, hadStart: true });
    });

    test.each([['COMMIT'], ['ROLLBACK'], ['END'], ['ABORT'], ['commit']])('%s closes a transaction', (sql) => {
        expect(parseTransactionState(sql)).toEqual({ state: false, hadStart: false });
    });

    test.each([
        ['ROLLBACK TO SAVEPOINT sp1'],
        ['ROLLBACK TO sp1'],
        ['rollback to savepoint sp1'],
        ['ABORT TO SAVEPOINT sp1'],
        ['SAVEPOINT sp1'],
        ['RELEASE SAVEPOINT sp1'],
    ])('%s keeps the transaction open', (sql) => {
        // A savepoint unwind does not end the transaction. Reporting it as an
        // end made NzPool skip rollback-on-release and leak uncommitted data
        // into the next checkout.
        expect(parseTransactionState(sql)).toEqual({ state: null, hadStart: false });
        expect(parseTransactionState(`BEGIN; ${sql}`)).toEqual({ state: true, hadStart: true });
    });

    test('a savepoint unwind in the middle of a batch does not close it', () => {
        expect(parseTransactionState('BEGIN; ROLLBACK TO SAVEPOINT sp1; COMMIT')).toEqual({
            state: false,
            hadStart: true,
        });
        expect(parseTransactionState('BEGIN; ROLLBACK TO SAVEPOINT sp1')).toEqual({ state: true, hadStart: true });
    });

    test('returns null for ordinary statements', () => {
        expect(parseTransactionState('SELECT 1')).toEqual({ state: null, hadStart: false });
        expect(parseTransactionState('')).toEqual({ state: null, hadStart: false });
    });

    test('does not mistake CASE ... END for a transaction end', () => {
        expect(parseTransactionState('SELECT CASE WHEN 1=1 THEN 1 END')).toEqual({
            state: null,
            hadStart: false,
        });
    });

    test('does not mistake a statement ending in END for COMMIT', () => {
        expect(parseTransactionState('SELECT * FROM T /* END */')).toEqual({ state: null, hadStart: false });
    });

    test('does not treat BEGIN_PROC as BEGIN', () => {
        expect(parseTransactionState('CREATE PROCEDURE P AS BEGIN_PROC SELECT 1; END; END_PROC')).toEqual({
            state: null,
            hadStart: false,
        });
    });

    test('the last statement wins in a batch', () => {
        expect(parseTransactionState('BEGIN; SELECT 1; COMMIT')).toEqual({ state: false, hadStart: true });
        expect(parseTransactionState('COMMIT; BEGIN')).toEqual({ state: true, hadStart: true });
    });

    test('a statement with several boundaries settles on the final one', () => {
        expect(parseTransactionState('BEGIN; ROLLBACK; BEGIN; COMMIT')).toEqual({
            state: false,
            hadStart: true,
        });
    });

    test('ignores boundaries inside literals', () => {
        expect(parseTransactionState("SELECT 'COMMIT'")).toEqual({ state: null, hadStart: false });
    });
});

describe('restoreTransactionStateOnError', () => {
    test('a failed COMMIT keeps the transaction open when one was open', () => {
        expect(restoreTransactionStateOnError('COMMIT', true)).toBe(true);
    });

    test('a failed COMMIT with no previous transaction stays closed', () => {
        expect(restoreTransactionStateOnError('COMMIT', false)).toBe(false);
    });

    test('a failed BEGIN stays open (an extra ROLLBACK is harmless)', () => {
        expect(restoreTransactionStateOnError('BEGIN', false)).toBe(true);
    });

    test('a failed batch that opened a transaction stays open', () => {
        expect(restoreTransactionStateOnError('BEGIN; COMMIT', false)).toBe(true);
    });

    test('an unrelated failed statement keeps the previous state', () => {
        expect(restoreTransactionStateOnError('SELECT 1', true)).toBe(true);
        expect(restoreTransactionStateOnError('SELECT 1', false)).toBe(false);
    });
});
