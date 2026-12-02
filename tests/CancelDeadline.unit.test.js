/**
 * Offline tests for the cancel request's own deadline.
 *
 * `cancel()` opens a second socket to the same host and writes a cancel
 * packet. A server that accepts that connection but never closes it used to
 * leave the promise pending forever, because the deadline was cleared as soon
 * as the socket connected. These tests use a real loopback TCP server, no
 * Netezza appliance.
 */

const net = require('node:net');
const { NzConnection, NzTimeoutError } = require('../dist/cjs/index');

describe('cancel request deadline', () => {
    let server;
    let port;
    const sockets = new Set();

    beforeAll(async () => {
        server = net.createServer((socket) => {
            // Accept the cancel connection and deliberately never close it.
            sockets.add(socket);
            socket.on('error', () => {});
            socket.on('close', () => sockets.delete(socket));
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    afterAll(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
    });

    function createConnection() {
        const connection = new NzConnection({
            host: '127.0.0.1',
            port,
            database: 'db',
            user: 'user',
            password: 'password',
            connectionTimeout: 1,
        });
        // cancel() only proceeds when the backend identity is known.
        connection._backendProcessId = 1234;
        connection._backendSecretKey = 5678;
        return connection;
    }

    test('rejects with NzTimeoutError when the server never closes the cancel socket', async () => {
        const connection = createConnection();

        await expect(connection.cancel()).rejects.toBeInstanceOf(NzTimeoutError);
    }, 15000);

    test('does nothing when the connection has no backend identity yet', async () => {
        const connection = new NzConnection({
            host: '127.0.0.1',
            port,
            database: 'db',
            user: 'user',
            password: 'password',
        });

        await expect(connection.cancel()).resolves.toBeUndefined();
    });

    test('skips a stale cancel for an older command generation', async () => {
        const connection = createConnection();
        connection._commandGeneration = 5;

        await expect(connection.cancel(4)).resolves.toBeUndefined();
    });
});
