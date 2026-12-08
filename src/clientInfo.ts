import os from 'node:os';

/**
 * Human-readable name of this driver, sent in the client-info statement.
 *
 * Kept as a plain constant rather than read from `package.json`: the package is
 * built twice (CJS and ESM) and the two module systems disagree about how to
 * locate the manifest, so a runtime read would break one of them.
 */
export const CLIENT_INFO_LABEL = 'nz-node';

/**
 * The startup probe the vendor ODBC driver and the C# driver send.
 *
 * Netezza has no handshake field for the client OS account: the server copies
 * the text after `OS Username: ` out of a statement and writes it into
 * `_V_SESSION.CLIENT_OS_USERNAME`. The ODBC driver and the C# driver both issue
 * this exact SELECT on connect, so `version()` is kept first - it is the server
 * release, which is worth logging - and the label names the protocol rather than
 * this package, matching what those drivers send.
 *
 * @param osUser Local account name to report.
 */
export function buildClientInfoStatement(osUser: string): string {
    return (
        'select version(), ' +
        `'ODBC Client Version: ${CLIENT_INFO_LABEL}', ` +
        "'64-bit', " +
        `'OS Platform: ${process.platform}', ` +
        `'OS Username: ${osUser}'`
    );
}

/**
 * The local OS account, or an empty string when it cannot be determined.
 *
 * An empty value means the statement should be skipped rather than sent with a
 * blank marker: a blank `OS Username: ` leaves the column empty anyway, so
 * sending it only costs a round trip.
 */
export function detectOsUser(): string {
    try {
        return process.env.USERNAME || process.env.USER || os.userInfo().username || '';
    } catch {
        // `userInfo()` throws when the uid has no passwd entry (some containers).
        return process.env.USERNAME || process.env.USER || '';
    }
}

/**
 * Client types for which the appliance extracts the `OS Username: ` marker.
 *
 * The scrape is gated on the session type: the server only parses the marker for
 * types it recognises as SQL clients. Types it maps to `unknown` (including 15,
 * this driver's default) are skipped entirely, so the statement is accepted but
 * `_V_SESSION.CLIENT_OS_USERNAME` stays empty.
 *
 * Verified on Release 11.2.2.1 by sending the same statement under each type.
 */
export const MARKER_CLIENT_TYPES: readonly number[] = [2, 3, 9, 11, 12, 13];

/**
 * Reject `sendClientOsUser` on a client type the appliance ignores.
 *
 * Silently doing nothing would be the worst outcome for an audit feature: the
 * caller would believe the column is populated. The message names the usable
 * types so the fix is a one-line config change.
 */
export function assertClientOsUserSupported(sendClientOsUser: boolean | undefined, clientType: number): void {
    if (sendClientOsUser !== true) return;
    if (MARKER_CLIENT_TYPES.includes(clientType)) return;
    throw new RangeError(
        `sendClientOsUser requires a client type the appliance parses for the ` +
            `OS Username marker: ${MARKER_CLIENT_TYPES.join(', ')}. ` +
            `Type ${clientType} is mapped to "unknown", which the server skips, so ` +
            `_V_SESSION.CLIENT_OS_USERNAME would stay empty. ` +
            `Set clientType to one of those values or leave sendClientOsUser off.`
    );
}
