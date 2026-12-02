/**
 * Build a Netezza simple Query ('P') packet:
 *   'P' + int32 commandNumber + utf8 sql + NUL
 *
 * The statement is NUL-terminated on the wire, so an embedded NUL would
 * truncate it: the server would execute a prefix of the intended query and
 * then keep reading the rest as protocol data. Reject it here, at the single
 * place every query packet is built.
 */
export function buildSimpleQueryPacket(sql: string, commandNumber: number): Buffer {
    if (sql.includes('\u0000')) {
        throw new TypeError('SQL text must not contain a NUL (\\u0000) character');
    }
    const queryBytes = Buffer.from(sql, 'utf8');
    const buf = Buffer.allocUnsafe(1 + 4 + queryBytes.length + 1);
    buf[0] = 'P'.charCodeAt(0);
    buf.writeInt32BE(commandNumber, 1);
    queryBytes.copy(buf, 5);
    buf[5 + queryBytes.length] = 0;
    return buf;
}
