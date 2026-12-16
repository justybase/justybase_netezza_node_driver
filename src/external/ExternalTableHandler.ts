import * as fs from 'node:fs';
import { once } from 'node:events';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { ExtabSock } from '../protocol/constants';
import { PGUtil } from '../utils/PGUtil';
import { validateProtocolLength, validateProtocolLengthAfterOverhead } from '../protocol/ProtocolLength';
import { ExternalTableContext } from './ExternalTableContext';
import { ExternalTableRefusedException } from '../errors/ExternalTableRefusedException';
import createDebug from 'debug';

const debug = createDebug('nz:external');
const MAX_SERVER_FILE_NAME_BYTES = 32 * 1024;

/**
 * IO facade so ExternalTableHandler does not import NzConnection (avoids cycles).
 * Static stream registry stays on NzConnection; pass callbacks here.
 */
export interface ExternalTableIO {
    readBytes(n: number): Promise<Buffer>;
    readInt32(): Promise<number>;
    write(data: Buffer): Promise<void> | void;
    emit(event: string, ...args: unknown[]): boolean;
    getExportStream(): fs.WriteStream | null;
    setExportStream(s: fs.WriteStream | null): void;
    hasImportStream(id: string): boolean;
    getImportStream(id: string): Readable;
}

export function isDevicePath(filePath: string | null | undefined): boolean {
    return (
        typeof filePath === 'string' &&
        (filePath.startsWith('\\\\.\\') ||
            filePath.startsWith('\\\\?\\') ||
            filePath.startsWith('//./') ||
            filePath.startsWith('//?/'))
    );
}

/**
 * A named pipe is the one device path an external load/unload may use. It is
 * accepted only on Windows and only with a single, simple pipe name: no
 * separators, no drive/stream colon and no ".." that another platform could
 * step through.
 */
export function isNamedPipePath(filePath: string | null | undefined): boolean {
    if (process.platform !== 'win32' || typeof filePath !== 'string') return false;
    const prefix = '\\\\.\\';
    if (filePath.length <= prefix.length || filePath.slice(0, prefix.length).toLowerCase() !== prefix) {
        return false;
    }
    const rest = filePath.slice(prefix.length);
    const separator = rest.search(/[\\/]/);
    if (separator <= 0) return false;
    if (rest.slice(0, separator).toLowerCase() !== 'pipe') return false;
    const name = rest.slice(separator + 1);
    if (!name || name.includes('..') || name.includes('\0')) return false;
    for (let i = 0; i < name.length; i++) {
        const ch = name[i];
        if (ch === '\\' || ch === '/' || ch === ':') return false;
    }
    return true;
}

export function isLinkOrReparsePoint(target: string | null | undefined): boolean {
    if (typeof target !== 'string' || target.length === 0) return true;
    if (isNamedPipePath(target)) return false;
    if (isDevicePath(target)) return true;
    try {
        const stats = fs.lstatSync(target);
        return stats.isSymbolicLink();
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return false;
        // Fail closed: an uninspectable path is treated as unsafe.
        return true;
    }
}

function normalizedForCompare(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
    return normalizedForCompare(left) === normalizedForCompare(right);
}

function isWithinRoot(fullPath: string, root: string): boolean {
    const full = normalizedForCompare(fullPath);
    const base = normalizedForCompare(root);
    if (full === base) return true;
    const prefix = base.endsWith(path.sep) ? base : base + path.sep;
    return full.startsWith(prefix);
}

/**
 * Checks directories between the target and the localDataDir root. The
 * configured root itself is the operator's responsibility and is not probed;
 * checking it would also reject a root that is itself a mount or link
 * provided by the deployment.
 */
export function ensureNoLinkedAncestor(fullPath: string, root: string): void {
    if (samePath(fullPath, root)) return;
    let directory = path.dirname(fullPath);
    for (let depth = 0; depth < 256 && directory && directory.length > 0; depth++) {
        if (samePath(directory, root)) return;
        if (isLinkOrReparsePoint(directory)) {
            throw new ExternalTableRefusedException(
                `external-table path contains a symbolic link or reparse point: '${directory}'`
            );
        }
        const parent = path.dirname(directory);
        if (parent === directory) return;
        directory = parent;
    }
}

/**
 * Resolves an external-table path. Named pipes on Windows are handed through
 * untouched (probing them would consume the pipe instance). Every other path
 * needs localDataDir and must resolve inside it.
 */
export function resolveLocalPath(localDataDir: string | undefined, fileName: string): string {
    if (fileName === null || fileName === undefined || fileName.length === 0) {
        throw new ExternalTableRefusedException('the server supplied an empty external-table file path');
    }
    if (isNamedPipePath(fileName)) return fileName;
    if (isDevicePath(fileName)) {
        throw new ExternalTableRefusedException(
            `external-table file '${fileName}': device paths are not allowed. ` +
                'Only a Windows named pipe (\\\\.\\pipe\\NAME) is accepted'
        );
    }
    if (localDataDir === undefined || localDataDir.trim() === '') {
        throw new ExternalTableRefusedException(
            `external-table file '${fileName}': localDataDir is not configured. ` +
                'Set localDataDir to the directory external-table files may use'
        );
    }
    let root: string;
    let full: string;
    try {
        root = path.resolve(localDataDir);
        full = path.resolve(fileName);
    } catch {
        throw new ExternalTableRefusedException(`external-table file '${fileName}': invalid local path`);
    }
    if (!isWithinRoot(full, root)) {
        throw new ExternalTableRefusedException(
            `external-table file '${fileName}' is outside the configured localDataDir '${localDataDir}'`
        );
    }
    ensureNoLinkedAncestor(full, root);
    return full;
}

export function ensureNotLink(filePath: string): void {
    if (isNamedPipePath(filePath)) return;
    if (isLinkOrReparsePoint(filePath)) {
        throw new ExternalTableRefusedException(
            `external-table file '${filePath}' is a symbolic link or reparse point`
        );
    }
}

export function resolveLocalFile(localDataDir: string | undefined, fileName: string): string {
    const resolved = resolveLocalPath(localDataDir, fileName);
    ensureNotLink(resolved);
    return resolved;
}

function validateLogFileName(fileName: string): void {
    if (
        typeof fileName !== 'string' ||
        fileName.trim() === '' ||
        fileName === '.' ||
        fileName === '..' ||
        fileName.includes('..') ||
        fileName.includes('\\') ||
        fileName.includes('/') ||
        fileName.includes(':') ||
        fileName.includes('\0')
    ) {
        throw new ExternalTableRefusedException('the server supplied an invalid external-table log file name');
    }
}

export class ExternalTableHandler {
    private _unloadRequestSeen = false;
    private _pendingCreatedPath: string | null = null;
    private _cleanupPromise: Promise<void> | null = null;

    constructor(
        private readonly _io: ExternalTableIO,
        private readonly _context: ExternalTableContext = ExternalTableContext.denyAll()
    ) {}

    async cleanupPendingExport(): Promise<void> {
        if (this._cleanupPromise) return this._cleanupPromise;
        this._cleanupPromise = this._performCleanupPendingExport();
        try {
            await this._cleanupPromise;
        } finally {
            this._cleanupPromise = null;
        }
    }

    private async _performCleanupPendingExport(): Promise<void> {
        const stream = this._io.getExportStream();
        const created = this._pendingCreatedPath;
        this._pendingCreatedPath = null;
        this._unloadRequestSeen = false;
        this._io.setExportStream(null);
        await this._closeExportStream(stream);
        if (created) {
            try {
                if (fs.existsSync(created) && !isLinkOrReparsePoint(created)) {
                    fs.unlinkSync(created);
                }
            } catch (err) {
                debug('Failed to remove created unload file:', err);
            }
        }
    }

    private async _closeExportStream(stream: fs.WriteStream | null): Promise<void> {
        if (!stream) return;
        let closed: Promise<void> | null = null;
        if (stream instanceof fs.WriteStream && !stream.closed) {
            closed = once(stream, 'close').then(() => undefined);
        }
        try {
            if (!stream.closed) stream.destroy();
        } catch {
            // best effort on a dying stream
        }
        if (closed) {
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    closed,
                    new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, 2000);
                    }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        }
    }

    private _assertPermitted(): void {
        if (!this._context.permitsTransfers()) {
            throw this._context.refuse(this._context.describeRefusal());
        }
    }

    private async _readCString(): Promise<string> {
        const bytes: number[] = [];
        while (true) {
            const byte = (await this._io.readBytes(1))[0];
            if (byte === 0) break;
            if (bytes.length >= MAX_SERVER_FILE_NAME_BYTES) {
                throw this._context.refuse(
                    `the server supplied a file name longer than ${MAX_SERVER_FILE_NAME_BYTES} bytes`
                );
            }
            bytes.push(byte);
        }
        return Buffer.from(bytes).toString('utf8');
    }

    private async _drainLogPayload(): Promise<void> {
        while (true) {
            const len = validateProtocolLength(PGUtil.readInt32(await this._io.readBytes(4)), 'externalTableLogChunk');
            if (len === 0) return;
            await this._io.readBytes(len);
        }
    }

    async handleLogMessage(): Promise<void> {
        this._assertPermitted();
        await this._io.readBytes(4); // shared backend header

        const len = PGUtil.readInt32(await this._io.readBytes(4));
        const logDirectoryLength = validateProtocolLengthAfterOverhead(
            len,
            1,
            'fileTransfer.logDirectoryLength',
            'fileTransfer.logDirectoryPayloadLength'
        );
        const logDirectory = (await this._io.readBytes(logDirectoryLength)).toString('utf8');
        await this._io.readBytes(1); // NUL terminator

        const filename = await this._readCString();
        const logType = PGUtil.readInt32(await this._io.readBytes(4));

        if (!this._context.analysis.hasDeclaredLogDirectory) {
            // No LOGDIR was declared by the user: drain and ignore the server's
            // log file without writing anything locally and without faulting
            // the connection.
            debug('Ignoring server log file transfer for %s: the statement did not declare LOGDIR', logDirectory);
            await this._drainLogPayload();
            return;
        }

        this._context.requireLogDirectory(logDirectory);
        await this.saveLog(filename, logType);
    }

    async saveLog(filename: string, logType: number): Promise<void> {
        this._assertPermitted();
        validateLogFileName(filename);
        let extension: string;
        if (logType === 1) {
            extension = '.nzlog';
        } else if (logType === 2) {
            extension = '.nzbad';
        } else if (logType === 3) {
            extension = '.nzstats';
        } else {
            throw this._context.refuse(`unknown external-table log type ${logType}`);
        }
        this._context.claimLogTransfer(filename, logType);

        const localDataDir = this._context.localDataDir;
        if (localDataDir === undefined || localDataDir.trim() === '') {
            throw this._context.refuse('localDataDir is not configured');
        }

        const base = resolveLocalPath(localDataDir, path.join(path.resolve(localDataDir), filename + extension));
        let candidate = base;
        let suffix = 2;
        let fd: number | null = null;
        for (let attempt = 0; attempt < 10_000; attempt++) {
            ensureNotLink(candidate);
            try {
                fd = fs.openSync(candidate, 'wx');
                break;
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
                    candidate = `${base}.${suffix++}`;
                    continue;
                }
                debug('Error opening external table log:', err);
                await this._drainLogPayload();
                return;
            }
        }
        if (fd === null) {
            debug('Too many existing external table log files for:', base);
            await this._drainLogPayload();
            return;
        }
        if (candidate !== base) {
            debug('External table log exists; writing to:', candidate);
        }
        debug('Saving external table log to:', candidate);

        const writeStream = fs.createWriteStream(candidate, { fd, encoding: 'utf8', autoClose: true });
        let hasError = false;
        writeStream.on('error', (err) => {
            hasError = true;
            debug('Error writing external table log:', err);
        });

        try {
            while (true) {
                const lenBuf = await this._io.readBytes(4);
                const len = validateProtocolLength(PGUtil.readInt32(lenBuf), 'externalTableLogChunk');
                if (len === 0) break; // EOF

                const data = await this._io.readBytes(len);
                if (!hasError) {
                    try {
                        writeStream.write(data);
                    } catch (err) {
                        hasError = true;
                        debug('Error writing external table log:', err);
                    }
                }
            }

            if (hasError || writeStream.destroyed) {
                writeStream.destroy();
                return;
            }
            await new Promise<void>((resolve) => {
                let settled = false;
                const done = () => {
                    if (settled) return;
                    settled = true;
                    resolve();
                };
                writeStream.once('error', (err) => {
                    debug('Error finishing external table log:', err);
                    done();
                });
                writeStream.end(done);
            });
        } catch (err) {
            writeStream.destroy();
            debug('Error saving external table log:', err);
            throw err;
        }
    }

    async handleExportStart(): Promise<void> {
        this._assertPermitted();
        await this._io.readBytes(4);
        await this._io.readBytes(10);
        await this._io.readBytes(16);
        const len = validateProtocolLength(
            PGUtil.readInt32(await this._io.readBytes(4)),
            'externalTableExportFilename',
            { allowZero: false }
        );
        if (len > MAX_SERVER_FILE_NAME_BYTES) {
            throw this._context.refuse(`the server named an overlong unload target (${len} bytes)`);
        }
        const filename = (await this._io.readBytes(len)).toString('utf8');
        this._context.requireUnloadPath(filename, this._unloadRequestSeen);
        if (this._io.hasImportStream(filename)) {
            throw this._context.refuse(`a virtual import stream cannot be used as an export target: '${filename}'`);
        }
        const resolved = resolveLocalFile(this._context.localDataDir, filename);
        const pipe = isNamedPipePath(resolved);
        debug('ExternalTable Export Start. File:', resolved);

        this._unloadRequestSeen = false;
        this._pendingCreatedPath = null;
        const existed = pipe || fs.existsSync(resolved);
        let fd: number | null = null;
        try {
            fd = fs.openSync(resolved, 'w');
            if (!pipe && !existed) this._pendingCreatedPath = resolved;
            const exportStream = fs.createWriteStream(resolved, { fd, autoClose: true });
            fd = null;
            this._io.setExportStream(exportStream);
            exportStream.on('error', (err: Error) => {
                exportStream.destroy();
                if (this._io.getExportStream() === exportStream) this._io.setExportStream(null);
                debug('Export Stream Error:', err);
            });
            const buf = Buffer.alloc(4);
            await this._io.write(buf);
            this._unloadRequestSeen = true;
            if (pipe) debug('Exporting to named pipe:', resolved);
        } catch (e) {
            if (fd !== null) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // ignore
                }
            }
            debug('Error opening export file:', e);
            await this.cleanupPendingExport();
            const buf = Buffer.alloc(4);
            PGUtil.writeInt32(buf, 1, 0);
            await this._io.write(buf);
        }
    }

    private async _writeExportChunk(writeStream: fs.WriteStream, data: Buffer): Promise<void> {
        if (!writeStream.write(data)) {
            await once(writeStream, 'drain');
        }
    }

    private async _finishExportStream(writeStream: fs.WriteStream): Promise<void> {
        if (writeStream.writableFinished) return;

        const finished = once(writeStream, 'finish').then(() => undefined);
        let timeout: NodeJS.Timeout | undefined;
        writeStream.end();
        try {
            await Promise.race([
                finished,
                new Promise<void>((_resolve, reject) => {
                    timeout = setTimeout(() => {
                        writeStream.destroy();
                        reject(new Error('Timed out waiting for external export stream to finish.'));
                    }, 5000);
                }),
            ]);
        } finally {
            if (timeout) clearTimeout(timeout);
        }
        if (writeStream instanceof fs.WriteStream && !writeStream.closed) {
            let closeTimeout: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    once(writeStream, 'close').then(() => undefined),
                    new Promise<void>((resolve) => {
                        closeTimeout = setTimeout(resolve, 2000);
                    }),
                ]);
            } finally {
                if (closeTimeout) clearTimeout(closeTimeout);
            }
        }
    }

    async handleExportData(): Promise<void> {
        this._assertPermitted();
        if (!this._unloadRequestSeen) {
            throw this._context.refuse('an unload data block arrived without a matching unload request');
        }
        debug('Handle Export Data: Skipping 8 bytes...');
        const skip1 = await this._io.readBytes(4);
        debug('Skipped 4:', skip1.toString('hex'));
        const skip2 = await this._io.readBytes(4);
        debug('Skipped 4 (2):', skip2.toString('hex'));

        const exportStream = this._io.getExportStream();
        let completed = false;
        try {
            completed = await this._consumeData(exportStream);
        } finally {
            this._unloadRequestSeen = false;
            const created = completed ? null : this._pendingCreatedPath;
            this._pendingCreatedPath = null;
            this._io.setExportStream(null);
            await this._closeExportStream(exportStream);
            if (created) {
                try {
                    if (fs.existsSync(created) && !isLinkOrReparsePoint(created)) {
                        fs.unlinkSync(created);
                    }
                } catch (err) {
                    debug('Failed to remove failed unload file:', err);
                }
            }
        }
    }

    private async _consumeData(writeStream: fs.WriteStream | null): Promise<boolean> {
        debug('Entering Consume Loop');
        while (true) {
            debug('Reading status...');
            const statusBuf = await this._io.readBytes(4);
            const status = PGUtil.readInt32(statusBuf);
            debug('ExtTab Status:', status);

            if (status === ExtabSock.DATA) {
                const numBytes = validateProtocolLength(
                    PGUtil.readInt32(await this._io.readBytes(4)),
                    'externalTableExportDataChunk'
                );
                debug('Block Length:', numBytes);
                const data = await this._io.readBytes(numBytes);
                if (writeStream) {
                    await this._writeExportChunk(writeStream, data);
                }
            } else if (status === ExtabSock.DONE) {
                debug('ExternalTable Data Done');
                if (writeStream) {
                    await this._finishExportStream(writeStream);
                }
                return true;
            } else if (status === ExtabSock.ERROR) {
                const msgLen = validateProtocolLength(
                    PGUtil.readInt16(await this._io.readBytes(2)),
                    'externalTableErrorMessage'
                );
                const msg = (await this._io.readBytes(msgLen)).toString('utf8');
                const objLen = validateProtocolLength(
                    PGUtil.readInt16(await this._io.readBytes(2)),
                    'externalTableErrorObject'
                );
                const obj = (await this._io.readBytes(objLen)).toString('utf8');
                debug('ExternalTable Data Error:', msg, obj);
                throw new Error(`Unload error: ${msg}. Object: ${obj}`);
            } else {
                debug('Unknown ExtTab Status:', status);
                throw new Error(`Unknown unload status code: ${status}`);
            }
        }
    }

    async handleImport(): Promise<void> {
        this._assertPermitted();
        await this._io.readBytes(8);

        const filename = await this._readCString();
        this._context.requireLoadPath(filename);
        debug('ExternalTable Import Start. File:', filename);

        const virtualStream = this._io.hasImportStream(filename);
        let resolved: string | null = null;
        let pipe = false;
        if (!virtualStream) {
            resolved = resolveLocalFile(this._context.localDataDir, filename);
            pipe = isNamedPipePath(resolved);
        }

        const hostVersion = PGUtil.readInt32(await this._io.readBytes(4));
        debug('Host Version:', hostVersion);
        const clientVerBuf = Buffer.alloc(4);
        PGUtil.writeInt32(clientVerBuf, 1, 0);
        await this._io.write(clientVerBuf);
        debug('Sent Client Version');

        const format = PGUtil.readInt32(await this._io.readBytes(4));
        const bufSize = validateProtocolLength(
            PGUtil.readInt32(await this._io.readBytes(4)),
            'externalTableImportBufferSize'
        );

        debug('ExtTab Import Config:', { hostVersion, format, bufSize });

        let totalSize = 0;
        let readStream: Readable;

        if (virtualStream) {
            debug('Using virtual import stream for:', filename);
            readStream = this._io.getImportStream(filename);
            totalSize = (readStream as Readable & { byteLength?: number }).byteLength || 0;
        } else if (pipe) {
            debug('Reading from named pipe:', resolved);
            readStream = fs.createReadStream(resolved as string, { highWaterMark: bufSize || 65536 });
        } else {
            if (!fs.existsSync(resolved as string)) {
                debug('Import file not found:', resolved);
                const errBuf = Buffer.alloc(4);
                PGUtil.writeInt32(errBuf, ExtabSock.ERROR, 0);
                await this._io.write(errBuf);
                return;
            }
            const fileStats = fs.statSync(resolved as string);
            totalSize = fileStats.size;
            readStream = fs.createReadStream(resolved as string, { highWaterMark: bufSize || 65536 });
        }

        let bytesSent = 0;

        try {
            // Consume the stream sequentially. The previous data/end event
            // implementation could emit DONE while an asynchronous DATA write
            // was still pending, especially for already-buffered virtual streams.
            for await (const chunk of readStream) {
                const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                const header = Buffer.alloc(8);
                PGUtil.writeInt32(header, ExtabSock.DATA, 0);
                PGUtil.writeInt32(header, chunkBuf.length, 4);

                await this._io.write(header);
                await this._io.write(chunkBuf);

                bytesSent += chunkBuf.length;
                this._io.emit('importProgress', {
                    bytesSent,
                    totalSize,
                    percentComplete: totalSize > 0 ? Math.round((bytesSent / totalSize) * 100) : 0,
                });
            }

            debug('Import Stream End');
            const doneBuf = Buffer.alloc(4);
            PGUtil.writeInt32(doneBuf, ExtabSock.DONE, 0);
            await this._io.write(doneBuf);
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            debug('Import Stream Error:', error);

            try {
                const errBuf = Buffer.alloc(4);
                PGUtil.writeInt32(errBuf, ExtabSock.ERROR, 0);
                await this._io.write(errBuf);

                const message = Buffer.from(error.message || 'Error', 'utf8');
                const messageLength = Math.min(message.length, 0x7fff);
                const lenBuf = Buffer.alloc(2);
                lenBuf.writeInt16BE(messageLength);
                await this._io.write(lenBuf);
                await this._io.write(message.subarray(0, messageLength));
            } catch (protocolError) {
                debug('Error sending import stream failure:', protocolError);
            }

            throw err;
        }
    }

    static isDevicePath = isDevicePath;
    static isNamedPipePath = isNamedPipePath;
    static isLinkOrReparsePoint = isLinkOrReparsePoint;
    static resolveLocalPath = resolveLocalPath;
    static ensureNotLink = ensureNotLink;
    static resolveLocalFile = resolveLocalFile;
    static ensureNoLinkedAncestor = ensureNoLinkedAncestor;
}
