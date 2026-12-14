/**
 * Offline tests for the TLS policy: `sslmode` → security level + certificate
 * policy, strict boolean/number parsing, and the handshake refusing a server
 * that forces TLS while the caller asked for plaintext.
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { Handshake } = require('../dist/cjs/Handshake');
const { parseConnectionString } = require('../dist/cjs/connectionString');
const {
    SslMode,
    normalizeSslMode,
    resolveTlsPolicy,
    resolveTlsServerName,
    sslModeToSecurityLevel,
} = require('../dist/cjs/sslMode');

/** Minimal duplex-ish fake: the handshake only reads bytes and writes frames. */
class FakeStream extends EventEmitter {
    constructor(bytes = Buffer.alloc(0)) {
        super();
        this.chunks = [Buffer.from(bytes)];
        this.writes = [];
        this.destroyed = false;
    }

    read() {
        return this.chunks.length > 0 ? this.chunks.shift() : null;
    }

    unshift(chunk) {
        this.chunks.unshift(Buffer.from(chunk));
    }

    write(data) {
        this.writes.push(Buffer.from(data));
        return true;
    }

    pause() {}

    resume() {}

    removeAllListeners(event) {
        super.removeAllListeners(event);
        return this;
    }
}

describe('normalizeSslMode', () => {
    test.each([
        ['disable', 'disable'],
        ['prefer', 'prefer'],
        ['allow', 'prefer'],
        ['require', 'require'],
        ['verify-ca', 'verify-ca'],
        ['verify-full', 'verify-full'],
    ])('maps %s to %s', (input, expected) => {
        expect(normalizeSslMode(input)).toBe(expected);
    });

    test('accepts any letter case and whitespace', () => {
        expect(normalizeSslMode('VERIFY-FULL')).toBe(SslMode.VerifyFull);
        expect(normalizeSslMode('  Require  ')).toBe(SslMode.Require);
    });

    test('rejects an unknown mode with the accepted list', () => {
        expect(() => normalizeSslMode('requier')).toThrow(/Invalid sslmode/);
        expect(() => normalizeSslMode('requier')).toThrow(/verify-full/);
    });

    test('rejects a non-string', () => {
        expect(() => normalizeSslMode(3)).toThrow(TypeError);
    });
});

describe('sslModeToSecurityLevel', () => {
    test.each([
        ['disable', 'OnlyUnsecuredSession'],
        ['prefer', 'PreferredUnsecured'],
        ['allow', 'PreferredUnsecured'],
        ['require', 'OnlySecuredSession'],
        ['verify-ca', 'OnlySecuredSession'],
        ['verify-full', 'OnlySecuredSession'],
    ])('maps %s to %s', (mode, level) => {
        expect(sslModeToSecurityLevel(mode)).toBe(level);
    });
});

describe('resolveTlsPolicy', () => {
    test('disable never validates anything', () => {
        expect(resolveTlsPolicy({ sslMode: 'disable' })).toEqual({
            rejectUnauthorized: false,
            verifyHostname: false,
        });
    });

    test('require verifies nothing by default, like libpq', () => {
        expect(resolveTlsPolicy({ sslMode: 'require' })).toEqual({
            rejectUnauthorized: false,
            verifyHostname: false,
        });
    });

    test('prefer verifies the chain but not the host', () => {
        expect(resolveTlsPolicy({ sslMode: 'prefer' })).toEqual({
            rejectUnauthorized: true,
            verifyHostname: false,
        });
    });

    test('verify-ca verifies the chain but not the host', () => {
        expect(resolveTlsPolicy({ sslMode: 'verify-ca' })).toEqual({
            rejectUnauthorized: true,
            verifyHostname: false,
        });
    });

    test('verify-full verifies the chain and the host', () => {
        expect(resolveTlsPolicy({ sslMode: 'verify-full' })).toEqual({
            rejectUnauthorized: true,
            verifyHostname: true,
        });
    });

    test('verify-ca and verify-full are distinguishable', () => {
        expect(resolveTlsPolicy({ sslMode: 'verify-ca' }).verifyHostname).toBe(false);
        expect(resolveTlsPolicy({ sslMode: 'verify-full' }).verifyHostname).toBe(true);
    });

    test('an explicit rejectUnauthorized=true is honoured by require', () => {
        expect(resolveTlsPolicy({ sslMode: 'require', rejectUnauthorized: true })).toEqual({
            rejectUnauthorized: true,
            verifyHostname: false,
        });
    });

    test('an explicit rejectUnauthorized=false is honoured by prefer', () => {
        expect(resolveTlsPolicy({ sslMode: 'prefer', rejectUnauthorized: false })).toEqual({
            rejectUnauthorized: false,
            verifyHostname: false,
        });
    });

    test.each(['verify-ca', 'verify-full'])(
        '%s refuses rejectUnauthorized=false instead of silently downgrading',
        (sslMode) => {
            expect(() => resolveTlsPolicy({ sslMode, rejectUnauthorized: false })).toThrow(
                /requires certificate validation/
            );
        }
    );

    test('without sslmode the driver keeps its historical chain-only default', () => {
        expect(resolveTlsPolicy({})).toEqual({ rejectUnauthorized: true, verifyHostname: false });
    });
});

describe('connection string parsing for the TLS policy', () => {
    test('sslmode=require still disables certificate verification', () => {
        const config = parseConnectionString('nz://u:p@h/db?sslmode=require');
        expect(config.securityLevel).toBe('OnlySecuredSession');
        expect(config.sslMode).toBe('require');
        expect(config.rejectUnauthorized).toBe(false);
    });

    test('sslmode=verify-full enables hostname checking', () => {
        const config = parseConnectionString('nz://u:p@h/db?sslmode=verify-full');
        expect(config.sslMode).toBe('verify-full');
        expect(config.rejectUnauthorized).toBe(true);
    });

    test('an explicit rejectUnauthorized=true wins regardless of key order', () => {
        const first = parseConnectionString('nz://u:p@h/db?rejectUnauthorized=true&sslmode=require');
        const second = parseConnectionString('nz://u:p@h/db?sslmode=require&rejectUnauthorized=true');
        expect(first.rejectUnauthorized).toBe(true);
        expect(second.rejectUnauthorized).toBe(true);
    });

    test('an explicit rejectUnauthorized=false wins for prefer too', () => {
        expect(parseConnectionString('nz://u:p@h/db?sslmode=prefer&rejectUnauthorized=false').rejectUnauthorized).toBe(
            false
        );
    });

    test.each(['TRUE', 'True', 'yes', 'on', '1'])('rejectUnauthorized=%s means true', (value) => {
        expect(parseConnectionString(`nz://u:p@h/db?rejectUnauthorized=${value}`).rejectUnauthorized).toBe(true);
    });

    test.each(['FALSE', 'no', 'off', '0'])('rejectUnauthorized=%s means false', (value) => {
        expect(parseConnectionString(`nz://u:p@h/db?rejectUnauthorized=${value}`).rejectUnauthorized).toBe(false);
    });

    test('a value that is neither true nor false is rejected', () => {
        expect(() => parseConnectionString('nz://u:p@h/db?rejectUnauthorized=maybe')).toThrow(
            /Invalid rejectUnauthorized/
        );
    });

    test('verify-full with verification disabled is rejected at parse time', () => {
        expect(() =>
            parseConnectionString('nz://u:p@h/db?sslmode=verify-full&rejectUnauthorized=false')
        ).toThrow(/requires certificate validation/);
    });

    test('clientMetadata uses the same strict boolean parser', () => {
        expect(parseConnectionString('nz://u:p@h/db?clientMetadata=NO').clientMetadata).toBe(false);
        expect(parseConnectionString('nz://u:p@h/db?clientMetadata=on').clientMetadata).toBe(true);
        expect(() => parseConnectionString('nz://u:p@h/db?clientMetadata=maybe')).toThrow(
            /Invalid clientMetadata/
        );
    });

    test('a non-numeric connectionTimeout is an error instead of a disabled deadline', () => {
        expect(() => parseConnectionString('nz://u:p@h/db?connectionTimeout=abc')).toThrow(
            /Invalid connectionTimeout/
        );
        expect(() => parseConnectionString('nz://u:p@h/db?connectionTimeout=-5')).toThrow(
            /Invalid connectionTimeout/
        );
        expect(() => parseConnectionString('nz://u:p@h/db?connectionTimeout=0')).toThrow(
            /Invalid connectionTimeout/
        );
        expect(parseConnectionString('nz://u:p@h/db?connectionTimeout=15').connectionTimeout).toBe(15);
    });
});

describe('handshake security policy enforcement', () => {
    /**
     * Drives `connSecureSession` with a scripted server answer. Only the 'S'
     * branch matters here: the rest of the upgrade needs a real TLS socket.
     */
    async function secureSessionAnswer(answer, securityLevel) {
        const stream = new FakeStream(Buffer.from(answer));
        const handshake = new Handshake(stream, stream, 'nz.example', { securityLevel });
        return handshake.connSecureSession();
    }

    test('OnlyUnsecuredSession fails when the server insists on TLS', async () => {
        await expect(secureSessionAnswer('S', 'OnlyUnsecuredSession')).rejects.toThrow(
            /server requires a TLS session, but OnlyUnsecuredSession was requested/i
        );
    });

    test('OnlySecuredSession fails when the server refuses TLS', async () => {
        await expect(secureSessionAnswer('N', 'OnlySecuredSession')).rejects.toThrow(
            /Server refused secure session/
        );
    });

    test('PreferredUnsecured accepts a plaintext session', async () => {
        await expect(secureSessionAnswer('N', 'PreferredUnsecured')).resolves.toBe(true);
    });

    test('PreferredSecuredSession accepts a plaintext session', async () => {
        await expect(secureSessionAnswer('N', 'PreferredSecuredSession')).resolves.toBe(true);
    });
});

describe('resolveTlsServerName', () => {
    test('defaults to the dialed host', () => {
        expect(resolveTlsServerName('127.0.0.1')).toBe('127.0.0.1');
        expect(resolveTlsServerName('127.0.0.1', '')).toBe('127.0.0.1');
        expect(resolveTlsServerName('127.0.0.1', '   ')).toBe('127.0.0.1');
    });

    test('the configured target wins and is trimmed', () => {
        expect(resolveTlsServerName('127.0.0.1', '  nps.example ')).toBe('nps.example');
    });

    test('embedded whitespace is rejected', () => {
        expect(() => resolveTlsServerName('127.0.0.1', 'nz prod')).toThrow(
            /Invalid sslTargetHost/
        );
    });
});

describe('connection string sslTargetHost', () => {
    test.each(['sslTargetHost', 'ssl_target_host', 'tlsTargetHost', 'TLS_TARGET_HOST'])(
        '%s parses and leaves the dialed host unchanged',
        (key) => {
            const config = parseConnectionString(`nz://u:p@127.0.0.1/db?${key}=nps.example`);
            expect(config.sslTargetHost).toBe('nps.example');
            expect(config.host).toBe('127.0.0.1');
        }
    );

    test('absent by default', () => {
        expect(parseConnectionString('nz://u:p@h/db').sslTargetHost).toBeUndefined();
    });

    test('embedded whitespace is rejected at parse time', () => {
        expect(() => parseConnectionString('nz://u:p@h/db?sslTargetHost=nz%20prod')).toThrow(
            /Invalid sslTargetHost/
        );
    });
});

describe('TLS upgrade against sslTargetHost', () => {
    const certPath = path.join(__dirname, 'fixtures', 'tls', 'localhost-cert.pem');
    const keyPath = path.join(__dirname, 'fixtures', 'tls', 'localhost-key.pem');

    // Paused-mode exact reads: the client sends its TLS ClientHello
    // immediately after the SSL_CONNECT frame, so surplus bytes must stay
    // in the stream buffer for the TLSSocket that takes over this socket.
    // A flowing 'data' reader would swallow the ClientHello and deadlock.
    function readExact(socket, count) {
        return new Promise((resolve, reject) => {
            const tryRead = () => {
                const buf = socket.read(count);
                if (buf) {
                    socket.off('readable', tryRead);
                    socket.off('error', onError);
                    resolve(buf);
                }
            };
            const onError = (err) => {
                socket.off('readable', tryRead);
                reject(err);
            };
            socket.on('readable', tryRead);
            socket.on('error', onError);
            tryRead();
        });
    }

    async function readFrame(socket) {
        const head = await readExact(socket, 4);
        const rest = await readExact(socket, head.readInt32BE(0) - 4);
        return rest.readInt16BE(0);
    }

    /**
     * Minimal scripted peer for `connSecureSession`: HSV2 SSL negotiate →
     * 'S' → TLS server socket (fixture cert: SAN DNS localhost, IP
     * 127.0.0.1) → 'N'. Returns the opcodes it saw and the SNI names sent.
     */
    async function runUpgrade(sslTargetHost) {
        const cert = fs.readFileSync(certPath);
        const key = fs.readFileSync(keyPath);
        const seenSni = [];
        const seenOpcodes = [];
        const tlsServer = tls.createServer(
            {
                cert,
                key,
                SNICallback: (servername, callback) => {
                    seenSni.push(servername);
                    callback(null);
                },
            },
            (secureSocket) => {
                secureSocket.on('error', () => {});
                secureSocket.write('N');
            }
        );
        tlsServer.on('tlsClientError', () => {});

        const netServer = net.createServer((socket) => {
            socket.on('error', () => {});
            (async () => {
                seenOpcodes.push(await readFrame(socket)); // HSV2_SSL_NEGOTIATE
                socket.write('S');
                seenOpcodes.push(await readFrame(socket)); // HSV2_SSL_CONNECT
                tlsServer.emit('connection', socket);
            })().catch(() => {});
        });
        await new Promise((resolve) => netServer.listen(0, '127.0.0.1', resolve));
        const { port } = netServer.address();

        const socket = new net.Socket();
        try {
            await new Promise((resolve, reject) => {
                socket.once('error', reject);
                socket.connect(port, '127.0.0.1', resolve);
            });
            const handshake = new Handshake(socket, socket, '127.0.0.1', {
                securityLevel: 'OnlySecuredSession',
                verifyHostname: true,
                rejectUnauthorized: true,
                sslCerFilePath: certPath,
                sslTargetHost,
            });
            const result = await handshake.connSecureSession();
            return { result, seenSni, seenOpcodes };
        } finally {
            socket.destroy();
            netServer.closeAllConnections?.();
            await new Promise((resolve) => netServer.close(resolve));
            tlsServer.close();
        }
    }

    test('accepts a certificate naming the target while dialing loopback, and sends it as SNI', async () => {
        const { result, seenSni, seenOpcodes } = await runUpgrade('localhost');
        expect(result).toBe(true);
        expect(seenOpcodes).toEqual([11, 12]);
        expect(seenSni).toContain('localhost');
    });

    test('rejects when the target does not match, even though the dialed IP is in the SAN', async () => {
        await expect(runUpgrade('wrong.example')).rejects.toThrow();
    });
});
