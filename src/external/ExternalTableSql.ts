import * as path from 'node:path';

/**
 * Classifies one statement for external-table transfers and extracts the
 * literal local paths it names. A server-provided transfer message is only
 * honoured when the statement the driver just sent names an EXTERNAL table
 * with REMOTESOURCE and the path the server names equals a literal from that
 * statement, in the direction the statement declares: a load source
 * (`FROM EXTERNAL 'file'`) may only be sent to the server, an unload target
 * (`CREATE EXTERNAL TABLE 'file'`) may only be written locally. Without that
 * gate a compromised server could name any file the client's user can read or
 * write, in the answer to any statement.
 *
 * The scanner skips string literals, quoted identifiers, dollar-quoted
 * strings, line comments and nested block comments: a word such as EXTERNAL
 * inside a literal or comment must not activate transfers. Only
 * syntactically positioned constructs count: an EXTERNAL column in a WHERE
 * clause or a DATAOBJECT(...) call elsewhere in the statement does not name a
 * file. Unterminated constructs make the statement unparseable, and an
 * unparseable statement never permits a transfer (fail closed).
 */

const enum TokenKind {
    Word,
    String,
    Other,
}

interface Token {
    kind: TokenKind;
    value: string;
    start: number;
    end: number;
}

function tryNormalize(value: string): string | null {
    try {
        const resolved = path.resolve(value);
        if (path.parse(resolved).root !== resolved) {
            const stripped = resolved.replace(/[\\/]+$/, '');
            if (stripped.length > 0) return stripped;
        }
        return resolved;
    } catch {
        return null;
    }
}

function isWindows(): boolean {
    return process.platform === 'win32';
}

function equalPath(left: string, right: string): boolean {
    return isWindows() ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isLetter(ch: string): boolean {
    const code = ch.charCodeAt(0);
    if (code < 128) return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    return /\p{L}/u.test(ch);
}

function isDigit(ch: string): boolean {
    const code = ch.charCodeAt(0);
    if (code < 128) return code >= 48 && code <= 57;
    return /\p{Nd}/u.test(ch);
}

export class ExternalTableSqlAnalysis {
    static readonly None = new ExternalTableSqlAnalysis(false, [], [], [], false);

    private constructor(
        private readonly _allowsTransfer: boolean,
        private readonly _loadPaths: readonly string[],
        private readonly _unloadPaths: readonly string[],
        private readonly _logDirectories: readonly string[],
        private readonly _unparseable: boolean
    ) {}

    static create(
        allowsTransfer: boolean,
        loadPaths: string[],
        unloadPaths: string[],
        logDirectories: string[],
        unparseable: boolean
    ): ExternalTableSqlAnalysis {
        return new ExternalTableSqlAnalysis(
            allowsTransfer,
            loadPaths.slice(),
            unloadPaths.slice(),
            logDirectories.slice(),
            unparseable
        );
    }

    get allowsTransfer(): boolean {
        return this._allowsTransfer && !this._unparseable;
    }

    get unparseable(): boolean {
        return this._unparseable;
    }

    matchesLoadPath(serverPath: string | null | undefined): boolean {
        return !this._unparseable && matchPathIndex(serverPath, this._loadPaths) >= 0;
    }

    matchesUnloadPath(serverPath: string | null | undefined): boolean {
        return !this._unparseable && matchPathIndex(serverPath, this._unloadPaths) >= 0;
    }

    matchesPath(serverPath: string | null | undefined, direction?: ExternalTableDirection): boolean {
        if (direction === 'load') return this.matchesLoadPath(serverPath);
        if (direction === 'unload') return this.matchesUnloadPath(serverPath);
        return this.matchesLoadPath(serverPath) || this.matchesUnloadPath(serverPath);
    }

    matchesLogDirectory(serverLogDirectory: string | null | undefined): boolean {
        if (this._unparseable) return false;
        // A statement without LOGDIR accepts any server log directory: the log
        // file is always written inside localDataDir, never at the server path.
        return this._logDirectories.length === 0 || matchPathIndex(serverLogDirectory, this._logDirectories) >= 0;
    }
}

export type ExternalTableDirection = 'load' | 'unload';

function matchPathIndex(serverValue: string | null | undefined, declared: readonly string[]): number {
    if (serverValue === null || serverValue === undefined || declared.length === 0) return -1;
    for (let index = 0; index < declared.length; index++) {
        const candidate = declared[index];
        if (equalPath(candidate, serverValue)) return index;
        const declaredFull = tryNormalize(candidate);
        const serverFull = tryNormalize(serverValue);
        if (declaredFull !== null && serverFull !== null && equalPath(declaredFull, serverFull)) return index;
    }
    return -1;
}

class OptionValues {
    hasRemoteSource = false;
    dataObjects: string[] = [];
    logDirectories: string[] = [];
}

function isWord(token: Token, word: string): boolean {
    return token.kind === TokenKind.Word && token.value.toUpperCase() === word;
}

function isOther(token: Token, value: string): boolean {
    return token.kind === TokenKind.Other && token.value === value;
}

function hasQualifier(tokens: readonly Token[], index: number): boolean {
    return index > 0 && isOther(tokens[index - 1], '.');
}

function findMatchingParen(tokens: readonly Token[], openIndex: number): number {
    let depth = 0;
    for (let index = openIndex; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.kind !== TokenKind.Other) continue;
        if (token.value === '(') {
            depth++;
        } else if (token.value === ')') {
            depth--;
            if (depth === 0) return index;
        } else if (token.value === ';' && depth === 1) {
            return -1;
        }
    }
    return -1;
}

function tryReadOptionValue(
    sql: string,
    tokens: readonly Token[],
    startIndex: number,
    end: number
): { value: string; next: number } | null {
    let index = startIndex;
    if (index >= end) return null;
    if (isOther(tokens[index], '=')) index++;
    if (index >= end) return null;

    const token = tokens[index];
    if (token.kind === TokenKind.String) {
        return { value: token.value, next: index + 1 };
    }

    // Bare value: scan the source text up to a delimiter, staying inside the
    // option list.
    const start = token.start;
    const limit = tokens[end].start;
    let position = start;
    while (
        position < limit &&
        !/\s/.test(sql[position]) &&
        sql[position] !== ')' &&
        sql[position] !== ',' &&
        sql[position] !== ';'
    ) {
        position++;
    }
    if (position <= start) return null;
    const value = sql.slice(start, position);
    let next = index + 1;
    while (next < end && tokens[next].start < position) next++;
    return { value, next };
}

function tryReadStringValue(
    tokens: readonly Token[],
    startIndex: number,
    end: number
): { value: string; next: number } | null {
    let index = startIndex;
    if (index >= end) return null;
    if (isOther(tokens[index], '=') || isOther(tokens[index], '(')) index++;
    if (index >= end || tokens[index].kind !== TokenKind.String) return null;
    return { value: tokens[index].value, next: index + 1 };
}

function parseOptions(sql: string, tokens: readonly Token[], start: number, end: number): OptionValues {
    const options = new OptionValues();
    let depth = 0;
    for (let index = start; index < end; index++) {
        const token = tokens[index];
        if (token.kind === TokenKind.Other) {
            if (token.value === '(') depth++;
            else if (token.value === ')' && depth > 0) depth--;
            continue;
        }
        if (depth !== 0 || token.kind !== TokenKind.Word) continue;

        if (isWord(token, 'REMOTESOURCE')) {
            options.hasRemoteSource = true;
        } else if (isWord(token, 'LOGDIR')) {
            const read = tryReadOptionValue(sql, tokens, index + 1, end);
            if (read !== null) {
                options.logDirectories.push(read.value);
                index = read.next - 1;
            }
        } else if (isWord(token, 'DATAOBJECT')) {
            const read = tryReadStringValue(tokens, index + 1, end);
            if (read !== null) {
                options.dataObjects.push(read.value);
                index = read.next - 1;
            }
        }
    }
    return options;
}

function skipExternalPreamble(tokens: readonly Token[], startCursor: number, targetIndex: number): number | null {
    let cursor = startCursor;
    if (cursor === targetIndex) {
        // Identifier target (possibly qualified and/or quoted). The target is
        // not a string literal, so it contributes no client path of its own.
        while (cursor < tokens.length) {
            const token = tokens[cursor];
            if (isWord(token, 'USING')) return cursor;
            if (isOther(token, '(')) break;
            if (isOther(token, '.') || token.kind === TokenKind.Word) {
                cursor++;
                continue;
            }
            if (token.kind === TokenKind.Other && token.start < token.end) {
                // Quoted identifier (the tokenizer emits an empty Other token).
                cursor++;
                continue;
            }
            return null;
        }
    }

    if (cursor >= tokens.length) return cursor;
    if (isOther(tokens[cursor], '(')) {
        const close = findMatchingParen(tokens, cursor);
        if (close < 0) return null;
        cursor = close + 1;
    }
    return cursor;
}

function parseConstruct(
    sql: string,
    tokens: readonly Token[],
    targetIndex: number,
    isCreate: boolean,
    state: {
        hasActiveTransfer: boolean;
        loadPaths: string[];
        unloadPaths: string[];
        logDirectories: string[];
    }
): void {
    if (targetIndex >= tokens.length) return;

    let targetPath: string | null = null;
    let cursor = targetIndex;
    if (tokens[cursor].kind === TokenKind.String) {
        targetPath = tokens[cursor].value;
        cursor++;
    }

    const afterPreamble = skipExternalPreamble(tokens, cursor, targetIndex);
    if (afterPreamble === null) return;
    cursor = afterPreamble;

    if (cursor >= tokens.length || !isWord(tokens[cursor], 'USING')) return;
    if (cursor + 1 >= tokens.length || !isOther(tokens[cursor + 1], '(')) return;

    const openIndex = cursor + 1;
    const closeIndex = findMatchingParen(tokens, openIndex);
    if (closeIndex < 0) return;

    const options = parseOptions(sql, tokens, openIndex + 1, closeIndex);
    if (!options.hasRemoteSource) return;

    state.hasActiveTransfer = true;
    const paths = isCreate ? state.unloadPaths : state.loadPaths;
    if (targetPath !== null) paths.push(targetPath);
    paths.push(...options.dataObjects);

    // Netezza's classic external-table syntax also allows DATAOBJECT('file')
    // right after the USING (...) clause. Accept that literal too, up to the
    // end of this construct.
    for (let index = closeIndex + 1; index < tokens.length; index++) {
        const token = tokens[index];
        if (isOther(token, ';')) break;
        if (
            token.kind === TokenKind.Word &&
            (isWord(token, 'SELECT') ||
                isWord(token, 'FROM') ||
                isWord(token, 'UNION') ||
                isWord(token, 'INTERSECT') ||
                isWord(token, 'MINUS') ||
                isWord(token, 'EXCEPT'))
        ) {
            break;
        }
        if (token.kind === TokenKind.Word && isWord(token, 'DATAOBJECT')) {
            const read = tryReadStringValue(tokens, index + 1, tokens.length);
            if (read !== null) {
                paths.push(read.value);
                index = read.next - 1;
            }
        }
    }

    state.logDirectories.push(...options.logDirectories);
}

function tokenize(sql: string): Token[] | null {
    const tokens: Token[] = [];
    let index = 0;
    const length = sql.length;

    while (index < length) {
        const current = sql[index];

        if (/\s/.test(current)) {
            index++;
            continue;
        }

        if (current === "'") {
            const start = index;
            index++;
            let value = '';
            let closed = false;
            while (index < length) {
                const ch = sql[index];
                if (ch === "'") {
                    if (index + 1 < length && sql[index + 1] === "'") {
                        value += "'";
                        index += 2;
                        continue;
                    }
                    index++;
                    closed = true;
                    break;
                }
                value += ch;
                index++;
            }
            if (!closed) return null;
            tokens.push({ kind: TokenKind.String, value, start, end: index });
            continue;
        }

        if (current === '"') {
            const start = index;
            index++;
            let closed = false;
            while (index < length) {
                if (sql[index] === '"') {
                    if (index + 1 < length && sql[index + 1] === '"') {
                        index += 2;
                        continue;
                    }
                    index++;
                    closed = true;
                    break;
                }
                index++;
            }
            if (!closed) return null;
            // A quoted identifier is never a keyword or a path literal.
            tokens.push({ kind: TokenKind.Other, value: '', start, end: index });
            continue;
        }

        if (current === '-' && index + 1 < length && sql[index + 1] === '-') {
            index += 2;
            while (index < length && sql[index] !== '\n') index++;
            continue;
        }

        if (current === '/' && index + 1 < length && sql[index + 1] === '*') {
            // Netezza/PostgreSQL block comments nest.
            index += 2;
            let depth = 1;
            while (index < length && depth > 0) {
                if (index + 1 < length && sql[index] === '/' && sql[index + 1] === '*') {
                    depth++;
                    index += 2;
                } else if (index + 1 < length && sql[index] === '*' && sql[index + 1] === '/') {
                    depth--;
                    index += 2;
                } else {
                    index++;
                }
            }
            if (depth !== 0) return null;
            continue;
        }

        if (current === '$') {
            const start = index;
            let tagEnd = index + 1;
            while (tagEnd < length && (isLetter(sql[tagEnd]) || isDigit(sql[tagEnd]) || sql[tagEnd] === '_')) {
                tagEnd++;
            }
            if (tagEnd < length && sql[tagEnd] === '$') {
                const tag = sql.slice(index + 1, tagEnd);
                const terminator = `$${tag}$`;
                const contentStart = tagEnd + 1;
                const close = sql.indexOf(terminator, contentStart);
                if (close < 0) return null;
                tokens.push({
                    kind: TokenKind.String,
                    value: sql.slice(contentStart, close),
                    start,
                    end: close + terminator.length,
                });
                index = close + terminator.length;
                continue;
            }
            index++;
            continue;
        }

        if (isLetter(current) || current === '_') {
            const start = index;
            index++;
            while (
                index < length &&
                (isLetter(sql[index]) || isDigit(sql[index]) || sql[index] === '_' || sql[index] === '$')
            ) {
                index++;
            }
            tokens.push({ kind: TokenKind.Word, value: sql.slice(start, index), start, end: index });
            continue;
        }

        tokens.push({ kind: TokenKind.Other, value: current, start: index, end: index + 1 });
        index++;
    }

    return tokens;
}

export const ExternalTableSql = {
    analyze(sql: string | null | undefined): ExternalTableSqlAnalysis {
        if (!sql) return ExternalTableSqlAnalysis.None;
        const lower = sql.toLowerCase();
        if (!lower.includes('external') && !lower.includes('remotesource')) {
            return ExternalTableSqlAnalysis.None;
        }

        const tokens = tokenize(sql);
        if (tokens === null) {
            return ExternalTableSqlAnalysis.create(false, [], [], [], true);
        }

        const state = {
            hasActiveTransfer: false,
            loadPaths: [] as string[],
            unloadPaths: [] as string[],
            logDirectories: [] as string[],
        };

        for (let index = 0; index < tokens.length; index++) {
            const token = tokens[index];
            if (token.kind !== TokenKind.Word || hasQualifier(tokens, index)) continue;

            if (
                isWord(token, 'CREATE') &&
                index + 2 < tokens.length &&
                isWord(tokens[index + 1], 'EXTERNAL') &&
                isWord(tokens[index + 2], 'TABLE')
            ) {
                parseConstruct(sql, tokens, index + 3, true, state);
            } else if (isWord(token, 'FROM') && index + 1 < tokens.length && isWord(tokens[index + 1], 'EXTERNAL')) {
                parseConstruct(sql, tokens, index + 2, false, state);
            }
        }

        if (!state.hasActiveTransfer) {
            return ExternalTableSqlAnalysis.create(false, [], [], [], false);
        }
        return ExternalTableSqlAnalysis.create(true, state.loadPaths, state.unloadPaths, state.logDirectories, false);
    },
};
