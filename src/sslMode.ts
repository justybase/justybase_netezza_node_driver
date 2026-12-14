/**
 * `sslmode` → handshake security level and TLS verification policy.
 *
 * The two things are separate on purpose:
 *
 * - `securityLevel` is the policy sent to the server in the handshake (it
 *   decides whether TLS is attempted at all);
 * - `verify` decides what the TLS layer does once the server has upgraded.
 *
 * Collapsing them (as the driver did before) made `verify-ca` and
 * `verify-full` indistinguishable, so `verify-full` could never check the
 * hostname. The mapping below follows libpq, which is the spelling this option
 * borrows:
 *
 * | `sslmode`     | TLS        | Chain | Hostname |
 * | ------------- | ---------- | ----- | -------- |
 * | `disable`     | never      | —     | —        |
 * | `allow`       | fallback   | —     | —        |
 * | `prefer`      | preferred  | yes   | no       |
 * | `require`     | required   | no    | no       |
 * | `verify-ca`   | required   | yes   | no       |
 * | `verify-full` | required   | yes   | yes      |
 *
 * `allow` is accepted as a synonym of `prefer`, like libpq does.
 */

import { SecurityLevel, type SecurityLevelValue } from './securityLevel';

/** Canonical `sslmode` values. */
export const SslMode = {
    Disable: 'disable',
    Prefer: 'prefer',
    Require: 'require',
    VerifyCa: 'verify-ca',
    VerifyFull: 'verify-full',
} as const;

export type SslModeValue = (typeof SslMode)[keyof typeof SslMode];

/** Every accepted spelling, including the libpq alias `allow`. */
export const SSL_MODE_NAMES: readonly string[] = [
    SslMode.Disable,
    'allow',
    SslMode.Prefer,
    SslMode.Require,
    SslMode.VerifyCa,
    SslMode.VerifyFull,
];

const SSL_MODE_BY_LOWER_CASE = new Map<string, SslModeValue>([
    ['disable', SslMode.Disable],
    ['allow', SslMode.Prefer],
    ['prefer', SslMode.Prefer],
    ['require', SslMode.Require],
    ['verify-ca', SslMode.VerifyCa],
    ['verify-full', SslMode.VerifyFull],
]);

/**
 * Resolve an `sslmode` value.
 *
 * Accepts any letter case and surrounding whitespace. An unknown mode is an
 * error: silently ignoring it would leave the connection unencrypted while the
 * caller believes TLS was requested.
 */
export function normalizeSslMode(mode: string): SslModeValue {
    if (typeof mode !== 'string') {
        throw new TypeError(`sslmode must be a string; received ${typeof mode}`);
    }
    const normalized = SSL_MODE_BY_LOWER_CASE.get(mode.trim().toLowerCase());
    if (normalized === undefined) {
        throw new RangeError(`Invalid sslmode "${mode}". Expected one of: ${SSL_MODE_NAMES.join(', ')}.`);
    }
    return normalized;
}

/**
 * Map an `sslmode` to the handshake security policy.
 *
 * `require`, `verify-ca` and `verify-full` all disagree about certificate
 * checking but agree that the session must be encrypted, so they share a
 * security level; the verification half is carried by {@link resolveTlsPolicy}.
 */
export function sslModeToSecurityLevel(mode: string): SecurityLevelValue {
    switch (normalizeSslMode(mode)) {
        case SslMode.Disable:
            return SecurityLevel.OnlyUnsecuredSession;
        case SslMode.Prefer:
            return SecurityLevel.PreferredUnsecured;
        case SslMode.Require:
        case SslMode.VerifyCa:
        case SslMode.VerifyFull:
            return SecurityLevel.OnlySecuredSession;
    }
}

/**
 * The name TLS presents (SNI) and, for `verify-full`, matches against the
 * server certificate: the configured `sslTargetHost` when given, else the
 * dialed host. The target only changes TLS naming — the TCP connection
 * always dials `host` — which is what makes `verify-full` work through a
 * loopback SSH tunnel or another forwarder whose address the certificate
 * does not name.
 */
export function resolveTlsServerName(host: string, sslTargetHost?: string): string {
    const target = sslTargetHost?.trim() ?? '';
    if (!target) {
        return host;
    }
    if (/\s/.test(target)) {
        throw new RangeError(
            `Invalid sslTargetHost "${sslTargetHost}". Expected a host name or IP address without whitespace.`
        );
    }
    return target;
}

/** What the TLS layer should do after the server agrees to upgrade. */
export interface TlsPolicy {
    /** Validate the certificate chain (Node's `rejectUnauthorized`). */
    rejectUnauthorized: boolean;
    /** Validate that the certificate matches the requested host. */
    verifyHostname: boolean;
}

/** Input for {@link resolveTlsPolicy}; mirrors the config fields that feed it. */
export interface TlsPolicyInput {
    sslMode?: SslModeValue;
    /** Legacy spelling; only consulted when `sslMode` is absent. */
    securityLevel?: SecurityLevelValue;
    /** Explicit caller override, already normalised to a boolean. */
    rejectUnauthorized?: boolean;
}

/**
 * Decide the TLS verification policy.
 *
 * An explicit `rejectUnauthorized` always wins over the mode's default, except
 * where it would contradict the mode: `verify-ca`/`verify-full` promise chain
 * validation, so disabling it there is an error rather than a silent downgrade.
 *
 * Hostname checking is only enabled for `verify-full`. `prefer` deliberately
 * keeps chain-only verification: that is libpq's behaviour and the driver's
 * long-standing one, and turning hostname checks on there would break clients
 * that connect by IP to a certificate issued for a DNS name.
 */
export function resolveTlsPolicy(input: TlsPolicyInput): TlsPolicy {
    const { sslMode, rejectUnauthorized } = input;

    if (sslMode === SslMode.Disable) {
        return { rejectUnauthorized: false, verifyHostname: false };
    }

    if (sslMode === SslMode.VerifyCa || sslMode === SslMode.VerifyFull) {
        if (rejectUnauthorized === false) {
            throw new RangeError(
                `sslmode=${sslMode} requires certificate validation; rejectUnauthorized=false is not allowed.`
            );
        }
        return {
            rejectUnauthorized: true,
            verifyHostname: sslMode === SslMode.VerifyFull,
        };
    }

    if (sslMode === SslMode.Require) {
        return { rejectUnauthorized: rejectUnauthorized ?? false, verifyHostname: false };
    }

    // No `sslmode`: the caller configured `securityLevel` directly. A plaintext
    // -only policy has no peer certificate to check, so nothing is verified.
    if (input.securityLevel === 'OnlyUnsecuredSession') {
        return { rejectUnauthorized: false, verifyHostname: false };
    }

    // `prefer`, or any other security level: verify the chain by default, as the
    // driver always has, but not the host.
    return { rejectUnauthorized: rejectUnauthorized ?? true, verifyHostname: false };
}
