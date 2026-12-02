/**
 * Splits the fact200k read into its phases, to decide whether lazy column
 * decoding is worth implementing: how much time is spent per row on the
 * generator/protocol path vs. on decoding all columns.
 */
const path = require('node:path');
const { fork } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const entry = path.join(__dirname, '..', '..', 'dist', 'cjs');
const { NzConnection } = require(entry);
const { loadBenchFixture } = require('./fixtures');

async function startServer(fixtureName) {
    const child = fork(path.join(__dirname, 'server_process.js'), [fixtureName], { stdio: 'ignore' });
    const port = await new Promise((resolve, reject) => {
        child.once('message', (m) => resolve(m.port));
        child.once('exit', (code) => reject(new Error(`server exited ${code}`)));
    });
    return { child, port };
}

async function run(label, fn, samples = 9) {
    const times = [];
    for (let i = 0; i < 3; i++) await fn();
    for (let i = 0; i < samples; i++) {
        if (global.gc) global.gc();
        const t = performance.now();
        await fn();
        times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    console.log(`${label.padEnd(34)} min ${times[0].toFixed(2).padStart(7)}  median ${times[4].toFixed(2).padStart(7)} ms`);
}

(async () => {
    const query = loadBenchFixture('fact200k').query;
    const { child, port } = await startServer('fact200k');
    const connection = new NzConnection({
        host: '127.0.0.1',
        port,
        database: 'JUST_DATA',
        user: 'replay',
        password: 'replay',
        securityLevel: 'OnlyUnsecuredSession',
    });
    await connection.connect();
    try {
        await run('read only (no getValue)', async () => {
            const reader = await connection.createCommand(query).executeReader();
            let n = 0;
            while (await reader.read()) n++;
            await reader.close();
            if (n !== 200000) throw new Error(`rows ${n}`);
        });

        await run('read + getValue(0)', async () => {
            const reader = await connection.createCommand(query).executeReader();
            let n = 0;
            while (await reader.read()) {
                reader.getValue(0);
                n++;
            }
            await reader.close();
            if (n !== 200000) throw new Error(`rows ${n}`);
        });

        await run('read + all getValue', async () => {
            const reader = await connection.createCommand(query).executeReader();
            const fc = reader.fieldCount;
            let n = 0;
            while (await reader.read()) {
                for (let i = 0; i < fc; i++) reader.getValue(i);
                n++;
            }
            await reader.close();
            if (n !== 200000) throw new Error(`rows ${n}`);
        });

        await run('query() row objects', async () => {
            const r = await connection.query(query);
            if (r.rowCount !== 200000) throw new Error(`rows ${r.rowCount}`);
        });
    } finally {
        await connection.close();
        child.disconnect();
    }
})();
