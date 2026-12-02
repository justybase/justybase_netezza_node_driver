/**
 * Session security policy sent in the handshake.
 *
 * Kept as a named union so a typo cannot silently degrade a secured connection
 * to plaintext: the value is validated when the connection is constructed.
 */
export const SecurityLevel = {
    /**
     * Default. Ask the server for a plaintext session; accept a TLS upgrade if
     * the server insists on one. (Numeric handshake value 0.)
     */
    PreferredUnsecured: 'PreferredUnsecured',
    /**
     * Plaintext only: fail if the server requires TLS instead of upgrading.
     * (Numeric handshake value 1.)
     */
    OnlyUnsecuredSession: 'OnlyUnsecuredSession',
    /**
     * Ask for TLS, but accept a plaintext session if the server refuses to
     * upgrade. (Numeric handshake value 2.)
     */
    PreferredSecuredSession: 'PreferredSecuredSession',
    /**
     * Require TLS; fail if the server refuses a secured session.
     * (Numeric handshake value 3.)
     */
    OnlySecuredSession: 'OnlySecuredSession',
} as const;

export type SecurityLevelValue = (typeof SecurityLevel)[keyof typeof SecurityLevel];

export const DEFAULT_SECURITY_LEVEL: SecurityLevelValue = SecurityLevel.PreferredUnsecured;

const SECURITY_LEVEL_BY_LOWER_CASE = new Map<string, SecurityLevelValue>(
    Object.values(SecurityLevel).map((value) => [value.toLowerCase(), value])
);

/** Human-readable list of accepted values, used in validation errors. */
export const SECURITY_LEVEL_NAMES: readonly SecurityLevelValue[] = Object.values(SecurityLevel);

/**
 * Resolve a configured security level.
 *
 * Accepts the canonical names in any letter case, because connection strings
 * are frequently typed by hand and Netezza's own tools are inconsistent about
 * case. Anything else is rejected instead of being treated as the default:
 * silently falling back to `PreferredUnsecured` would send the password over a
 * plaintext socket after a one-character typo.
 */
export function normalizeSecurityLevel(value: string | undefined, source = 'securityLevel'): SecurityLevelValue {
    if (value === undefined) return DEFAULT_SECURITY_LEVEL;
    if (typeof value !== 'string') {
        throw new TypeError(`${source} must be a string; received ${typeof value}`);
    }
    const normalized = SECURITY_LEVEL_BY_LOWER_CASE.get(value.trim().toLowerCase());
    if (normalized === undefined) {
        throw new RangeError(`Invalid ${source} "${value}". Expected one of: ${SECURITY_LEVEL_NAMES.join(', ')}.`);
    }
    return normalized;
}

/**
 * True when the resolved policy may leave the session unencrypted.
 *
 * `PreferredUnsecured` can still end up encrypted if the server forces the
 * upgrade, so this is "may be plaintext", not "will be plaintext".
 */
export function allowsPlaintext(level: SecurityLevelValue): boolean {
    return level === SecurityLevel.PreferredUnsecured || level === SecurityLevel.OnlyUnsecuredSession;
}
