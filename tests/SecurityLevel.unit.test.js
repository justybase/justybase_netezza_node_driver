/**
 * Offline unit tests for the handshake security policy.
 *
 * A typo in `securityLevel` used to be ignored, which silently degraded a
 * secured session to plaintext. These tests pin the validation down before that
 * regression can come back.
 */

const {
    SecurityLevel,
    DEFAULT_SECURITY_LEVEL,
    normalizeSecurityLevel,
    allowsPlaintext,
} = require('../dist/cjs/securityLevel');

describe('normalizeSecurityLevel', () => {
    test('defaults to PreferredUnsecured when unset', () => {
        expect(normalizeSecurityLevel(undefined)).toBe(SecurityLevel.PreferredUnsecured);
        expect(DEFAULT_SECURITY_LEVEL).toBe(SecurityLevel.PreferredUnsecured);
    });

    test.each(Object.values(SecurityLevel))('accepts %s', (level) => {
        expect(normalizeSecurityLevel(level)).toBe(level);
    });

    test('accepts any letter case and surrounding whitespace', () => {
        expect(normalizeSecurityLevel('onlysecuredsession')).toBe(SecurityLevel.OnlySecuredSession);
        expect(normalizeSecurityLevel('ONLYSECUREDSESSION')).toBe(SecurityLevel.OnlySecuredSession);
        expect(normalizeSecurityLevel('  OnlySecuredSession  ')).toBe(SecurityLevel.OnlySecuredSession);
    });

    test('rejects a near miss instead of falling back to plaintext', () => {
        // The original bug: this connected successfully, without TLS.
        expect(() => normalizeSecurityLevel('OnlySecuredSesion')).toThrow(/Invalid securityLevel/);
        expect(() => normalizeSecurityLevel('OnlySecuredSession ')).not.toThrow();
        expect(() => normalizeSecurityLevel('PreferedUnsecured')).toThrow(/Invalid securityLevel/);
    });

    test('rejects non-string values', () => {
        expect(() => normalizeSecurityLevel(3)).toThrow(TypeError);
        expect(() => normalizeSecurityLevel(null)).toThrow(TypeError);
    });

    test('mentions the accepted values in the error', () => {
        expect(() => normalizeSecurityLevel('nope')).toThrow(/PreferredUnsecured, OnlyUnsecuredSession/);
    });

    test('allowsPlaintext covers only the unsecured policies', () => {
        expect(allowsPlaintext(SecurityLevel.PreferredUnsecured)).toBe(true);
        expect(allowsPlaintext(SecurityLevel.OnlyUnsecuredSession)).toBe(true);
        expect(allowsPlaintext(SecurityLevel.PreferredSecuredSession)).toBe(false);
        expect(allowsPlaintext(SecurityLevel.OnlySecuredSession)).toBe(false);
    });
});
