/**
 * Short-value string decoding for row hot paths.
 */

/**
 * `buf.toString('utf8', start, end)` with a JS fast path for 1-4 byte ASCII
 * values, where the native call costs more than the decoding itself.
 */
export function decodeUtf8(buf: Buffer, start: number, end: number): string {
    const n = end - start;
    if (n > 0 && n <= 4 && end <= buf.length) {
        const c0 = buf[start];
        if (n === 1) {
            if (c0 < 0x80) return String.fromCharCode(c0);
        } else {
            const c1 = buf[start + 1];
            if (n === 2) {
                if ((c0 | c1) < 0x80) return String.fromCharCode(c0, c1);
            } else {
                const c2 = buf[start + 2];
                if (n === 3) {
                    if ((c0 | c1 | c2) < 0x80) return String.fromCharCode(c0, c1, c2);
                } else {
                    const c3 = buf[start + 3];
                    if ((c0 | c1 | c2 | c3) < 0x80) return String.fromCharCode(c0, c1, c2, c3);
                }
            }
        }
    }
    return buf.toString('utf8', start, end);
}

/** `buf.toString('latin1', start, end)` with the same short-value fast path (every byte maps to one char). */
export function decodeLatin1(buf: Buffer, start: number, end: number): string {
    const n = end - start;
    if (n > 0 && n <= 4 && end <= buf.length) {
        if (n === 1) return String.fromCharCode(buf[start]);
        if (n === 2) return String.fromCharCode(buf[start], buf[start + 1]);
        if (n === 3) return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2]);
        return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2], buf[start + 3]);
    }
    return buf.toString('latin1', start, end);
}

/**
 * Bytes where ISO-8859-15 (LATIN9) differs from ISO-8859-1 (LATIN1).
 *
 * Netezza's non-Unicode database charset is LATIN9, not LATIN1. The two codecs
 * agree for ASCII and for almost every high byte, but these eight positions
 * carry the characters a LATIN9 database can store and LATIN1 cannot.
 */
const LATIN9_OVERRIDES: Readonly<Record<number, string>> = {
    0xa4: '€',
    0xa6: 'Š',
    0xa8: 'š',
    0xb4: 'Ž',
    0xb8: 'ž',
    0xbc: 'Œ',
    0xbd: 'œ',
    0xbe: 'Ÿ',
};

/** Decode ISO-8859-15 (LATIN9), the Netezza non-Unicode database charset. */
export function decodeLatin9(buf: Buffer, start: number, end: number): string {
    let value = '';
    for (let index = start; index < end; index++) {
        const byte = buf[index];
        value += LATIN9_OVERRIDES[byte] ?? String.fromCharCode(byte);
    }
    return value;
}

/** Character set used for DBOS CHAR/VARCHAR bytes. */
export type CharVarcharEncoding = 'latin1' | 'latin9' | 'utf8';

/** Parse and validate a `charVarcharEncoding` option. */
export function normalizeCharVarcharEncoding(
    value: unknown,
    source = 'charVarcharEncoding'
): CharVarcharEncoding {
    const normalized = String(value).trim().toLowerCase().replace(/[-_]/g, '');
    switch (normalized) {
        case 'latin1':
        case 'iso88591':
            return 'latin1';
        case 'latin9':
        case 'iso885915':
            return 'latin9';
        case 'utf8':
        case 'utf':
            return 'utf8';
        default:
            throw new RangeError(
                `${source} must be latin1, latin9 or utf8 (got ${JSON.stringify(value)})`
            );
    }
}

/** Decoder for the selected DBOS CHAR/VARCHAR charset. */
export function charVarcharDecoder(
    encoding: CharVarcharEncoding
): (buf: Buffer, start: number, end: number) => string {
    switch (encoding) {
        case 'latin9':
            return decodeLatin9;
        case 'utf8':
            return decodeUtf8;
        default:
            return decodeLatin1;
    }
}
