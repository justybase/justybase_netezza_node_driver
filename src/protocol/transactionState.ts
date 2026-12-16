/**
 * Statement splitting and explicit-transaction tracking.
 *
 * Netezza does not report the transaction status in `ReadyForQuery`, so the
 * driver has to infer it from the statements it sends. That inference must not
 * be fooled by a `;` or an `END` that belongs to a string literal, a comment,
 * a dollar-quoted body or a `BEGIN_PROC ... END_PROC` routine, which is why the
 * text is scanned rather than split naively.
 *
 * The module is intentionally free of connection state: it is a pure text
 * classifier that can be tested without a server or a socket.
 */

/**
 * A statement that opens an explicit transaction. Anchored at the start of a
 * statement so that `BEGIN_PROC`, `CASE ... END` and similar text cannot match.
 */
export const TRANSACTION_START_KEYWORD = /^(?:begin|start\s+transaction)\b/i;

/**
 * A statement that ends an explicit transaction (`END`/`ABORT` are COMMIT/ROLLBACK synonyms).
 *
 * `ROLLBACK TO [SAVEPOINT] name` is deliberately excluded: it unwinds to a
 * savepoint but leaves the transaction open, so treating it as an end let
 * `NzPool` skip its rollback-on-release and hand uncommitted data to the next
 * checkout. Only a bare `ROLLBACK` (optionally followed by a comment or the end
 * of the statement) closes the transaction.
 */
export const TRANSACTION_END_KEYWORD = /^(?:commit|rollback|end|abort)\b/i;

/** `ROLLBACK`/`ABORT` followed by `TO [SAVEPOINT]`, i.e. a savepoint unwind. */
const ROLLBACK_TO_SAVEPOINT = /^(?:rollback|abort)\s+to\b/i;

const BEGIN_PROC = /^begin_proc\b/i;
const END_PROC = /\bend_proc\b/i;
const DOLLAR_TAG = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;
const WORD_CHAR = /[A-Za-z0-9_$]/;

/**
 * Splits `sql` into statements, blanking out every region whose content is not
 * SQL syntax: string literals, quoted identifiers, dollar-quoted bodies and
 * comments.
 *
 * A plain `split(';')` is not usable here: a `;` inside a literal or a routine
 * body would start a fragment that begins with text such as `COMMIT')`, which
 * would then be read as a real transaction boundary. Quoting rules mirror
 * `substituteParameters` so both halves of the driver agree on what a literal
 * or a body is.
 */
export function splitStatements(sql: string): string[] {
    const statements: string[] = [];
    let current = '';
    // Plain SQL is copied in runs (`sql.slice(runStart, i)`) rather than one
    // character at a time; blanked regions become a single space.
    let runStart = 0;
    let i = 0;

    while (i < sql.length) {
        const ch = sql[i];

        if (ch === "'" || ch === '"') {
            current += `${sql.slice(runStart, i)} `;
            const quote = ch;
            i++;
            while (i < sql.length) {
                if (ch === "'" && sql[i] === '\\' && i + 1 < sql.length) {
                    i += 2;
                    continue;
                }
                if (sql[i] !== quote) {
                    i++;
                    continue;
                }
                if (sql[i + 1] === quote) {
                    i += 2; // doubled quote ('' or "")
                    continue;
                }
                i++;
                break;
            }
            runStart = i;
            continue;
        }

        // Netezza procedural body without dollar quoting:
        // `AS BEGIN_PROC ... END_PROC`. Its inner `;` and `END;` belong to the
        // body, so they must not be read as statement or transaction
        // boundaries. Only a whole word starts a body, and the region is
        // blanked up to `END_PROC` (or to the end of the text when it is
        // missing, in which case the statement is malformed anyway).
        if ((ch === 'b' || ch === 'B') && !WORD_CHAR.test(i > 0 ? sql[i - 1] : ' ') && BEGIN_PROC.test(sql.slice(i))) {
            current += `${sql.slice(runStart, i)} `;
            const body = sql.slice(i);
            const endProc = END_PROC.exec(body);
            i += endProc ? endProc.index + endProc[0].length : body.length;
            runStart = i;
            continue;
        }

        // Dollar-quoted body (`$$...$$` / `$tag$...$tag$`). A numeric suffix is
        // a parameter, not a tag, so it is left untouched.
        if (ch === '$') {
            const tag = sql.slice(i).match(DOLLAR_TAG)?.[0];
            if (tag !== undefined) {
                current += `${sql.slice(runStart, i)} `;
                const end = sql.indexOf(tag, i + tag.length);
                i = end === -1 ? sql.length : end + tag.length;
                runStart = i;
                continue;
            }
        }

        if (ch === '-' && sql[i + 1] === '-') {
            current += `${sql.slice(runStart, i)} `;
            const lineEnd = sql.indexOf('\n', i);
            i = lineEnd === -1 ? sql.length : lineEnd;
            runStart = i;
            continue;
        }

        if (ch === '/' && sql[i + 1] === '*') {
            current += `${sql.slice(runStart, i)} `;
            // Netezza/PostgreSQL block comments nest; the first `*/` only
            // closes the innermost comment.
            i += 2;
            let depth = 1;
            while (i < sql.length && depth > 0) {
                if (sql[i] === '/' && sql[i + 1] === '*') {
                    depth++;
                    i += 2;
                } else if (sql[i] === '*' && sql[i + 1] === '/') {
                    depth--;
                    i += 2;
                } else {
                    i++;
                }
            }
            runStart = i;
            continue;
        }

        if (ch === ';') {
            statements.push(current + sql.slice(runStart, i));
            current = '';
            i++;
            runStart = i;
            continue;
        }

        i++;
    }

    statements.push(current + sql.slice(runStart, i));
    return statements;
}

/** Result of classifying one command text against the transaction grammar. */
export interface TransactionState {
    /** `true` when the text leaves a transaction open, `false` when it closes one, `null` for neither. */
    state: boolean | null;
    /** True when any statement in the text opened a transaction, even if a later one closed it. */
    hadStart: boolean;
}

/**
 * Parses `sql` for an explicit-transaction boundary.
 *
 * Only a transaction-control keyword at the start of a statement counts, so
 * `CASE ... END` (or `END` inside a procedure body) cannot be mistaken for a
 * transaction boundary. When a text holds several statements the last one
 * wins, so multi-statement `BEGIN ... COMMIT` batches settle on the state they
 * actually leave the session in.
 */
export function parseTransactionState(sql: string): TransactionState {
    let state: boolean | null = null;
    let hadStart = false;
    for (const statement of splitStatements(sql)) {
        const text = statement.trim();
        if (!text) continue;
        if (TRANSACTION_START_KEYWORD.test(text)) {
            state = true;
            hadStart = true;
        } else if (ROLLBACK_TO_SAVEPOINT.test(text)) {
            // Unwinds to a savepoint but keeps the transaction open.
            continue;
        } else if (TRANSACTION_END_KEYWORD.test(text)) state = false;
    }
    return { state, hadStart };
}

/**
 * Repairs transaction tracking after a failed execution whose packet was
 * already sent.
 *
 * A failed `COMMIT`/`ROLLBACK`/`END`/`ABORT` must not clear an open
 * transaction, otherwise `NzPool` would skip its rollback-on-release and hand
 * the still-open transaction to the next checkout. The repair errs towards the
 * harmless extra `ROLLBACK`: a failed batch that opened a transaction
 * (`BEGIN ... COMMIT` that never committed) is left marked open.
 */
export function restoreTransactionStateOnError(query: string, previous: boolean): boolean {
    const { state, hadStart } = parseTransactionState(query);
    if (state === false) return previous || hadStart;
    if (state === null) return previous;
    // state === true: keep `true` (a failed BEGIN costs one extra ROLLBACK).
    return true;
}
