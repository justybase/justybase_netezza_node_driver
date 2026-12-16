import type { NzConnectionConfig } from './NzConnection';
import { normalizeSecurityLevel } from './securityLevel';
import { normalizeCharVarcharEncoding } from './utils/textDecode';
import {
    normalizeSslMode,
    resolveTlsPolicy,
    resolveTlsServerName,
    sslModeToSecurityLevel,
    type SslModeValue,
} from './sslMode';

export { sslModeToSecurityLevel } from './sslMode';

/**
 * Parse a strict boolean from a connection-string value.
 *
 * `?rejectUnauthorized=TRUE` used to read as `false` (only the lowercase
 * spelling matched), which silently disabled certificate verification on a
 * security option. Accept the spellings people actually type, reject the rest
 * instead of guessing.
 */
function parseBoolean(value: string, name: string): boolean {
    switch (value.trim().toLowerCase()) {
        case 'true':
        case '1':
        case 'yes':
        case 'on':
            return true;
        case 'false':
        case '0':
        case 'no':
        case 'off':
            return false;
        default:
            throw new RangeError(`Invalid ${name} "${value}". Expected true or false.`);
    }
}

/**
 * Parse a positive integer (seconds, ports). An invalid value is an error: a
 * silently `NaN` timeout disables the deadline entirely.
 */
function parsePositiveInt(value: string, name: string): number {
    const parsed = Number(value.trim());
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new RangeError(`Invalid ${name} "${value}". Expected a positive integer.`);
    }
    return parsed;
}

/**
 * Parse a Netezza connection URI into NzConnectionConfig.
 *
 * Supported forms:
 * - netezza://user:pass@host:5480/database?sslmode=require&appName=myapp
 * - nz://user:pass@host/database
 *
 * Query keys map onto NzConnectionConfig (camelCase or snake_case).
 */
export function parseConnectionString(connectionString: string): NzConnectionConfig {
    const trimmed = connectionString.trim();
    let url: URL;
    try {
        // URL requires a known scheme; normalize aliases
        const normalized = trimmed.replace(/^(nz|netezza):\/\//i, 'http://');
        url = new URL(normalized);
    } catch {
        throw new Error('Invalid connection string');
    }

    if (!url.hostname) {
        throw new Error('Connection string must include a host');
    }

    const database = decodeURIComponent((url.pathname || '').replace(/^\//, ''));
    if (!database) {
        throw new Error('Connection string must include a database path, e.g. netezza://user:pass@host/db');
    }

    const config: NzConnectionConfig = {
        host: url.hostname,
        port: url.port ? parsePositiveInt(url.port, 'port') : undefined,
        database,
        user: decodeURIComponent(url.username || ''),
        password: decodeURIComponent(url.password || ''),
    };

    if (!config.user) {
        throw new Error('Connection string must include a user');
    }

    // Collected separately so `sslMode`/`securityLevel` can be validated even
    // when the other one appears later in the query string.
    let sslMode: SslModeValue | undefined;
    let rejectUnauthorized: boolean | undefined;

    for (const [key, value] of url.searchParams.entries()) {
        switch (key.toLowerCase()) {
            case 'securitylevel':
            case 'security_level':
                // Validated here so a typo fails loudly instead of degrading to plaintext.
                config.securityLevel = normalizeSecurityLevel(value, 'securityLevel');
                break;
            case 'sslcerfilepath':
            case 'ssl_cert':
            case 'sslcert':
                config.sslCerFilePath = value;
                break;
            case 'ssltargethost':
            case 'ssl_target_host':
            case 'tlstargethost':
            case 'tls_target_host':
                // Validated (and trimmed) here so a mistyped value fails at
                // parse time, not mid-handshake; empty means "use host".
                config.sslTargetHost = resolveTlsServerName('', value) || undefined;
                break;
            case 'rejectunauthorized':
            case 'reject_unauthorized':
                rejectUnauthorized = parseBoolean(value, 'rejectUnauthorized');
                break;
            case 'sslmode':
                sslMode = normalizeSslMode(value);
                config.securityLevel = sslModeToSecurityLevel(sslMode);
                break;
            case 'connectiontimeout':
            case 'connection_timeout':
                config.connectionTimeout = parsePositiveInt(value, 'connectionTimeout');
                break;
            case 'commandtimeout':
            case 'command_timeout':
                config.commandTimeout = parsePositiveInt(value, 'commandTimeout');
                break;
            case 'appname':
            case 'application_name':
                config.appName = value;
                break;
            case 'osuser':
            case 'os_user':
                config.osUser = value;
                break;
            case 'clienthostname':
            case 'client_hostname':
                config.clientHostName = value;
                break;
            case 'clientmetadata':
            case 'client_metadata':
                config.clientMetadata = parseBoolean(value, 'clientMetadata');
                break;
            case 'sendclientosuser':
            case 'send_client_os_user':
                config.sendClientOsUser = parseBoolean(value, 'sendClientOsUser');
                break;
            case 'charvarcarencoding':
            case 'char_varchar_encoding':
            case 'charvarencoding':
                config.charVarcharEncoding = normalizeCharVarcharEncoding(value);
                break;
            case 'localdatadir':
            case 'local_data_dir':
                config.localDataDir = value;
                break;
            case 'externaltabledirectory':
            case 'external_table_directory':
                config.externalTableDirectory = value;
                break;
            case 'externaltabletransfers':
            case 'external_table_transfers':
                config.externalTableTransfers = parseBoolean(value, 'externalTableTransfers');
                break;
            default:
                break;
        }
    }

    // The two spellings are independent: `sslmode` picks the level and the
    // certificate policy, an explicit `rejectUnauthorized` only adjusts the
    // policy for modes that allow it. Resolve here so `sslmode=require`
    // carries `rejectUnauthorized: false` (libpq semantics) rather than
    // depending on the order the query keys appeared in.
    if (sslMode !== undefined) {
        config.sslMode = sslMode;
        // Throws for `verify-ca`/`verify-full` + rejectUnauthorized=false.
        const policy = resolveTlsPolicy({
            sslMode,
            securityLevel: config.securityLevel,
            rejectUnauthorized,
        });
        config.rejectUnauthorized = policy.rejectUnauthorized;
    } else if (rejectUnauthorized !== undefined) {
        config.rejectUnauthorized = rejectUnauthorized;
    }

    return config;
}
