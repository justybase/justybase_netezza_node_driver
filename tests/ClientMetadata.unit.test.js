/**
 * Offline unit tests for the Guardium client metadata options.
 * Uses a scripted fake server so the exact handshake frames can be asserted.
 */

const { EventEmitter } = require('events');
const { Handshake } = require('../dist/cjs/Handshake');
const { BackendMessageCode, HandshakeCode } = require('../dist/cjs/protocol/constants');

class ReadSocket extends EventEmitter {
    constructor(bytes) {
        super();
        this.destroyed = false;
        this.chunks = [Buffer.from(bytes)];
        this.writes = [];
    }

    read() {
        if (this.chunks.length === 0) return null;
        return this.chunks.shift();
    }

    unshift(chunk) {
        this.chunks.unshift(Buffer.from(chunk));
    }

    write(data) {
        this.writes.push(Buffer.from(data));
        return true;
    }
}

function int32(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value, 0);
    return buffer;
}

/** Reads back the option frames written by the handshake. */
function optionFrames(writes) {
    const frames = [];
    const buffer = Buffer.concat(writes);
    let offset = 0;
    while (offset + 6 <= buffer.length) {
        const length = buffer.readInt32BE(offset);
        if (length < 6 || offset + length > buffer.length) break;
        const opcode = buffer.readInt16BE(offset + 4);
        const payload = buffer.subarray(offset + 6, offset + length);
        const text =
            payload.length > 0 && payload[payload.length - 1] === 0
                ? payload.subarray(0, payload.length - 1).toString('utf8')
                : null;
        frames.push({ opcode, text });
        offset += length;
    }
    return frames;
}

function metadata(frames) {
    const wanted = new Set([
        HandshakeCode.HSV2_APPNAME,
        HandshakeCode.HSV2_CLIENT_HOST_NAME,
        HandshakeCode.HSV2_CLIENT_OS_USER,
    ]);
    return frames.filter((frame) => wanted.has(frame.opcode)).map((frame) => frame.text);
}

/**
 * The server answers 'N' to every option, which drives the v4 handshake loop
 * to completion; only the option frames written before that matter here.
 */
function createHandshake(options) {
    const socket = new ReadSocket(Buffer.alloc(0));
    const handshake = new Handshake(socket, socket, 'host', options);
    return { handshake, socket };
}

async function runV4(options) {
    const { handshake, socket } = createHandshake(options);
    // The loop reads one acknowledgement per option; feed them all up front.
    socket.chunks = [Buffer.alloc(256, 'N'.charCodeAt(0))];
    await handshake.connSendHandshakeVersion4(4, 'dbuser');
    return metadata(optionFrames(socket.writes));
}

describe('Handshake client metadata', () => {
    test('detects the real OS values when nothing is configured', async () => {
        const [appName, clientHostName, osUser] = await runV4({});
        // Under Jest the process entry point is jest.js, so only assert that the
        // detected script name made it through rather than a hardcoded one.
        expect(appName).toBe(require('node:path').basename(process.argv[1] || 'node'));
        expect(clientHostName).toBe(require('node:os').hostname());
        expect(osUser).toBe(process.env.USERNAME || process.env.USER || 'unknown');
    });

    test('honours an explicit empty osUser instead of the OS login', async () => {
        const [, , osUser] = await runV4({ osUser: '' });
        expect(osUser).toBe('');
    });

    test('honours explicit empty appName and clientHostName', async () => {
        const [appName, clientHostName] = await runV4({ appName: '', clientHostName: '' });
        expect(appName).toBe('');
        expect(clientHostName).toBe('');
    });

    test('clientMetadata: false blanks all three fields', async () => {
        expect(await runV4({ clientMetadata: false })).toEqual(['', '', '']);
    });

    test('explicit values win over clientMetadata: false', async () => {
        const metadataFrames = await runV4({ clientMetadata: false, appName: 'MyApp', osUser: 'svc' });
        expect(metadataFrames).toEqual(['MyApp', '', 'svc']);
    });

    test('clientMetadata: true keeps the detected values', async () => {
        const [, clientHostName] = await runV4({ clientMetadata: true });
        expect(clientHostName).toBe(require('node:os').hostname());
    });

    test('an empty string is encoded as a one-byte frame', () => {
        // Sanity check on the wire format the assertions above rely on.
        const frames = optionFrames([Buffer.concat([int32(7), Buffer.from([0, 13, 0])])]);
        expect(frames).toEqual([{ opcode: 13, text: '' }]);
    });
});
