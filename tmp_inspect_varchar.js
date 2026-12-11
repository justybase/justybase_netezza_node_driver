const { NzConnection } = require('./dist/cjs');
const { loadWireFixture } = require('./tests/helpers/replay/NzReplayFixture');
const { NzReplayServer } = require('./tests/helpers/replay/NzReplayServer');

(async () => {
    const fixture = loadWireFixture('varchar_32767');
    const server = await new NzReplayServer(fixture, {}).start();
    const connection = new NzConnection(server.connectionConfig());
    try {
        await connection.connect();
        let index = 0;
        for (const sql of fixture.statements) {
            const reader = await connection.createCommand(sql).executeReader();
            while (await reader.read()) {
                const values = reader.getValues();
                console.log(index++, values.map((v) => `${typeof v}:${typeof v === 'string' ? v.length : v}`).join(','));
                for (const v of values) {
                    if (typeof v === 'string' && v.length > 100) {
                        console.log('  head', JSON.stringify(v.slice(0, 5)), 'tail', JSON.stringify(v.slice(-30)));
                    }
                }
            }
            await reader.close();
        }
    } finally {
        await connection.close();
        await server.stop();
    }
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
