import { NzDatabaseError } from './NzDatabaseError';

/**
 * A server-requested external-table file transfer was refused because the SQL
 * statement, path, directory, log metadata or kill switch did not pass the
 * transfer gate. The payload may only be half-read, so the connection is
 * faulted/closed and must be re-established instead of reused.
 */
export class ExternalTableRefusedException extends NzDatabaseError {
    constructor(detail: string) {
        const message =
            `Refusing a server-requested external-table file transfer: ${detail}.\n` +
            'The connection is no longer safe to reuse; reconnect is required. ' +
            'External-table files require localDataDir, and transfers are only accepted for ' +
            'statements that name an EXTERNAL table with REMOTESOURCE. ' +
            'Set externalTableTransfers=false if the application does not use external tables.';
        super({
            severity: 'ERROR',
            code: '08006',
            message,
            raw: message,
        });
        this.name = 'ExternalTableRefusedException';
        Object.setPrototypeOf(this, new.target.prototype);
    }
}
