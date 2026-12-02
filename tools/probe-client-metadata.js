#!/usr/bin/env node
/*
 * Netezza client-metadata probe.
 *
 * Answers two questions in one run, against any Netezza server you can reach:
 *   1. Which handshake version did the server negotiate? (v4/v6 send
 *      appName / osUser / clientHostName, v2/v3/v5 do not.)
 *   2. What did the server actually store? (_V_SESSION, _V_SESSION_DETAIL,
 *      _VT_DBOS_CONNECTION, plus optional _V_SESSION.* columns if present)
 *
 * It is a standalone diagnostic script: it does not modify the driver, it only
 * uses the public NzConnection API and a loopback TCP proxy.
 *
 * Usage (PowerShell):
 *   $env:NZ_PROBE_HOST = 'prod-nz'
 *   $env:NZ_PROBE_DATABASE = 'JUST_DATA'
 *   $env:NZ_PROBE_USER = 'admin'
 *   $env:NZ_PROBE_PASSWORD = '...'
 *   node tools/probe-client-metadata.js
 *
 * Optional:
 *   NZ_PROBE_PORT                  default 5480
 *   NZ_PROBE_SECURITY_LEVEL        default "OnlySecuredSession"
 *   NZ_PROBE_REJECT_UNAUTHORIZED   "0" to accept self-signed certs
 *   NZ_PROBE_APP_NAME              appName override for this run
 *   NZ_PROBE_OS_USER               osUser override for this run
 *   NZ_PROBE_CLIENT_HOST           clientHostName override for this run
 *   NZ_PROBE_NO_PROXY              "1" to connect directly (no wire capture)
 *   NZ_PROBE_DRIVER                path to dist/cjs/index.js (default: ../dist/cjs/index.js)
 *
 * Typical matrix, one run each, then compare the output:
 *   (unset overrides)              real OS login + real hostname
 *   NZ_PROBE_OS_USER=""            empty string -> sent verbatim (not the real login)
 *   NZ_PROBE_OS_USER="   "         spaces -> sent verbatim
 *   NZ_PROBE_OS_USER="app-service"  placeholder
 *
 * Compare the output against the same server reached by another driver
 * (for example the C# driver, whose handshake fields are covered by its own
 * tests); the point of the probe is to show what the server stored for a given
 * set of handshake fields.
 */
'use strict';

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

function loadDriver() {
    const candidates = [
        process.env.NZ_PROBE_DRIVER,
        path.resolve(__dirname, '..', 'dist', 'cjs', 'index.js'),
        '@justybase/netezza-driver',
    ].filter(Boolean);
    let lastError;
    for (const candidate of candidates) {
        try {
            return require(candidate);
        } catch (error) {
            lastError = error;
        }
    }
    throw new Error(
        `Cannot load the driver (${lastError && lastError.message}). Build it with "npm run build" or set NZ_PROBE_DRIVER.`
    );
}

const { NzConnection } = loadDriver();

const OPCODE_NAMES = {
    1: 'CLIENT_BEGIN',
    2: 'DB',
    3: 'USER',
    4: 'OPTIONS',
    6: 'REMOTE_PID',
    8: 'CLIENT_TYPE',
    9: 'PROTOCOL',
    11: 'SSL_NEGOTIATE',
    12: 'SSL_CONNECT',
    13: 'APPNAME',
    14: 'CLIENT_OS',
    15: 'CLIENT_HOST_NAME',
    16: 'CLIENT_OS_USER',
    17: '64BIT_VARLENA',
    1000: 'CLIENT_DONE',
};
const STRING_OPCODES = new Set([2, 3, 13, 14, 15, 16]);
const METADATA_OPCODES = new Set([13, 14, 15, 16]);

const env = process.env;
const upstreamHost = env.NZ_PROBE_HOST;
const upstreamPort = Number(env.NZ_PROBE_PORT || 5480);

if (!upstreamHost) {
    console.error('Set NZ_PROBE_HOST (plus NZ_PROBE_USER / NZ_PROBE_PASSWORD / NZ_PROBE_DATABASE).');
    process.exit(1);
}

const overrides = {};
if (env.NZ_PROBE_APP_NAME !== undefined) overrides.appName = env.NZ_PROBE_APP_NAME;
if (env.NZ_PROBE_OS_USER !== undefined) overrides.osUser = env.NZ_PROBE_OS_USER;
if (env.NZ_PROBE_CLIENT_HOST !== undefined) overrides.clientHostName = env.NZ_PROBE_CLIENT_HOST;

const baseConfig = {
    database: env.NZ_PROBE_DATABASE || 'JUST_DATA',
    user: env.NZ_PROBE_USER || 'admin',
    password: env.NZ_PROBE_PASSWORD || '',
    securityLevel: env.NZ_PROBE_SECURITY_LEVEL || 'OnlySecuredSession',
    connectionTimeout: Number(env.NZ_PROBE_TIMEOUT || 30),
    ...overrides,
};
if (env.NZ_PROBE_REJECT_UNAUTHORIZED === '0') baseConfig.rejectUnauthorized = false;

/** Streaming parser for client -> server HSV2 frames. */
function createFrameParser(onFrame) {
    let buffer = Buffer.alloc(0);
    return (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
            if (buffer.length < 6) return;
            const length = buffer.readInt32BE(0);
            // Once the data protocol starts, lengths are no longer framed this way.
            if (length < 6 || length > 65536 || buffer.length < length) {
                buffer = Buffer.alloc(0);
                return;
            }
            const op = buffer.readInt16BE(4);
            const payload = buffer.subarray(6, length);
            let value = null;
            if (STRING_OPCODES.has(op)) {
                const end = payload[payload.length - 1] === 0 ? payload.length - 1 : payload.length;
                value = payload.subarray(0, end).toString('utf8');
            } else if (payload.length === 2) {
                value = payload.readInt16BE(0);
            } else if (payload.length === 4) {
                value = payload.readInt32BE(0);
            }
            onFrame({ op, name: OPCODE_NAMES[op] || `op${op}`, value });
            buffer = buffer.subarray(length);
        }
    };
}

/** Transparent TCP proxy that records every client -> server frame. */
function startProxy(frames) {
    return new Promise((resolve, reject) => {
        const server = net.createServer((client) => {
            const upstream = net.connect(upstreamPort, upstreamHost);
            client.on('data', createFrameParser((frame) => frames.push(frame)));
            client.on('data', (chunk) => upstream.write(chunk));
            upstream.on('data', (chunk) => client.write(chunk));
            client.on('error', () => upstream.destroy());
            upstream.on('error', () => client.destroy());
            client.on('close', () => upstream.destroy());
            upstream.on('close', () => client.destroy());
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function toJsonValue(value) {
    return typeof value === 'bigint' ? value.toString() : value;
}

async function queryBlock(connection, sql) {
    try {
        const result = await connection.query(sql);
        return result.rows.map((row) => {
            const out = {};
            for (const [key, value] of Object.entries(row)) out[key] = toJsonValue(value);
            return out;
        });
    } catch (error) {
        return { error: error.message };
    }
}

async function probeServer(host, port) {
    const connection = new NzConnection({ ...baseConfig, host, port });
    await connection.connect();
    const blocks = {};
    try {
        const sidRow = await connection.query('SELECT CURRENT_SID AS SID');
        const sessionId = Number(sidRow.rows[0].SID);

        blocks['VERSION()'] = await queryBlock(connection, 'SELECT VERSION() AS V');
        blocks['_V_SESSION'] = await queryBlock(connection, `SELECT * FROM _V_SESSION WHERE ID = ${sessionId}`);
        blocks['_V_SESSION_DETAIL'] = await queryBlock(
            connection,
            `SELECT CLIENT_HOST, CLIENT_IP, CLIENT_PID, CLIENT_TYPE, CLIENT_TYPE_NAME,
                    CLIENT_OS_USERNAME, SESSION_USERNAME, CURRENT_USERNAME,
                    OPERATING_USERNAME, SESSION_SOURCE_NAME
             FROM _V_SESSION_DETAIL WHERE SESSION_ID = ${sessionId}`
        );
        blocks['_VT_DBOS_CONNECTION'] = await queryBlock(
            connection,
            `SELECT CLIENT_IP_ADDR, USERNAME, CLIENT_APPLICATION_NAME,
                    CLIENT_WORKSTATION_NAME, CLIENT_ACCOUNTING_STRING
             FROM _VT_DBOS_CONNECTION WHERE SESSION = ${sessionId}`
        );
    } finally {
        await connection.close();
    }
    return { blocks };
}

function printHeader(frames, failure) {
    const negotiated = [...frames].reverse().find((frame) => frame.op === 1);
    const metadata = frames.filter((frame) => METADATA_OPCODES.has(frame.op));

    console.log('='.repeat(78));
    console.log('NETEZZA CLIENT METADATA PROBE');
    console.log('='.repeat(78));
    console.log(`target             ${upstreamHost}:${upstreamPort}/${baseConfig.database} as ${baseConfig.user}`);
    console.log(`securityLevel      ${baseConfig.securityLevel}`);
    console.log(`local OS user      ${JSON.stringify(process.env.USERNAME || process.env.USER)}`);
    console.log(`local hostname     ${JSON.stringify(os.hostname())}`);
    console.log(`overrides          ${JSON.stringify(overrides)}`);
    console.log('');
    if (frames.length === 0) {
        console.log('handshake version  not captured (NZ_PROBE_NO_PROXY=1)');
    } else {
        console.log(`handshake version  ${negotiated ? negotiated.value : 'unknown'}`);
    }
    console.log('');
    console.log('-- what the DRIVER sent on the wire ------------------------------');
    if (frames.length === 0) {
        console.log('  (wire capture disabled)');
    } else if (metadata.length === 0) {
        console.log('  (no APPNAME / CLIENT_OS / CLIENT_HOST_NAME / CLIENT_OS_USER frames)');
        console.log('  => handshake path v2/v3/v5: the driver does not send metadata here');
    } else {
        for (const frame of metadata) console.log(`  ${frame.name.padEnd(18)} = ${JSON.stringify(frame.value)}`);
    }
    if (failure) {
        console.log('');
        console.log(`connection failed before metadata could be read: ${failure}`);
    }
    return { metadata };
}

function printBlocks(blocks) {
    console.log('');
    console.log('-- what the SERVER stored -----------------------------------------');
    for (const [label, block] of Object.entries(blocks)) {
        console.log(`  [${label}]`);
        if (!Array.isArray(block)) {
            console.log(`    error: ${block.error}`);
            continue;
        }
        if (block.length === 0) console.log('    (no rows)');
        for (const row of block) {
            for (const [key, value] of Object.entries(row)) console.log(`    ${key.padEnd(26)} ${JSON.stringify(value)}`);
            console.log('');
        }
    }
    console.log('='.repeat(78));
}

async function main() {
    const noProxy = env.NZ_PROBE_NO_PROXY === '1';

    if (noProxy) {
        let probe;
        let failure = null;
        try {
            probe = await probeServer(upstreamHost, upstreamPort);
        } catch (error) {
            failure = error.message;
        }
        printHeader([], failure);
        if (probe) printBlocks(probe.blocks);
        if (failure) process.exitCode = 1;
        return;
    }

    const frames = [];
    const server = await startProxy(frames);
    const port = server.address().port;
    let probe;
    let failure = null;
    try {
        probe = await probeServer('127.0.0.1', port);
    } catch (error) {
        failure = error.message;
    } finally {
        server.close();
    }

    printHeader(frames, failure);
    if (probe) printBlocks(probe.blocks);
    if (failure) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
