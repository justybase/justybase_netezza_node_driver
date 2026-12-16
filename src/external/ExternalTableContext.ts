import { ExternalTableRefusedException } from '../errors/ExternalTableRefusedException';
import { ExternalTableSql, ExternalTableSqlAnalysis } from './ExternalTableSql';

export interface ExternalTableOptionSource {
    localDataDir?: string;
    externalTableDirectory?: string;
    externalTableTransfers?: boolean;
}

function effectiveLocalDataDir(options: ExternalTableOptionSource): string | undefined {
    const value =
        options.localDataDir !== undefined && options.localDataDir.trim() !== ''
            ? options.localDataDir
            : options.externalTableDirectory;
    if (value === undefined || value.trim() === '') return undefined;
    return value;
}

/**
 * Per-statement authorization and connection-local policy for external-table
 * transfers. The statement analysis is computed from the SQL actually sent;
 * the kill switch and localDataDir come from the connection options.
 */
export class ExternalTableContext {
    private constructor(
        private readonly _analysis: ExternalTableSqlAnalysis,
        private readonly _localDataDir: string | undefined,
        private readonly _transfersEnabled: boolean
    ) {}

    static denyAll(): ExternalTableContext {
        return new ExternalTableContext(ExternalTableSqlAnalysis.None, undefined, true);
    }

    static forStatement(options: ExternalTableOptionSource, sql: string): ExternalTableContext {
        const enabled = options.externalTableTransfers !== false;
        return new ExternalTableContext(ExternalTableSql.analyze(sql), effectiveLocalDataDir(options), enabled);
    }

    get analysis(): ExternalTableSqlAnalysis {
        return this._analysis;
    }

    get localDataDir(): string | undefined {
        return this._localDataDir;
    }

    get transfersEnabled(): boolean {
        return this._transfersEnabled;
    }

    permitsTransfers(): boolean {
        return this._transfersEnabled && this._analysis.allowsTransfer;
    }

    describeRefusal(): string {
        return !this._transfersEnabled
            ? 'external-table transfers are disabled (externalTableTransfers=false)'
            : 'the current statement did not name an EXTERNAL table with REMOTESOURCE';
    }

    requireLoadPath(serverPath: string): void {
        if (!this._analysis.matchesLoadPath(serverPath)) {
            throw this.refuse(
                `the server named '${serverPath}', which the current statement did not name as a load source`
            );
        }
    }

    requireUnloadPath(serverPath: string): void {
        if (!this._analysis.matchesUnloadPath(serverPath)) {
            throw this.refuse(
                `the server named '${serverPath}', which the current statement did not name as an unload target`
            );
        }
    }

    requireLogDirectory(serverLogDirectory: string): void {
        if (!this._analysis.matchesLogDirectory(serverLogDirectory)) {
            throw this.refuse(
                `the server named log directory '${serverLogDirectory}', which the current statement did not declare in LOGDIR`
            );
        }
    }

    refuse(detail: string): ExternalTableRefusedException {
        return new ExternalTableRefusedException(detail);
    }
}
