/**
 * Offline tests for the external-table path policy: device paths other than
 * a simple Windows named pipe are refused, ordinary files require localDataDir
 * and must stay inside it, and symlinked ancestors below the root are rejected.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExternalTableHandler } = require('../dist/cjs/external/ExternalTableHandler');
const { ExternalTableRefusedException } = require('../dist/cjs/errors/ExternalTableRefusedException');

function newTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'nz-external-path-'));
}

function removeTree(target) {
    try {
        fs.rmSync(target, { recursive: true, force: true });
    } catch {
        // best effort cleanup
    }
}

function tryCreateDirectoryLink(linkPath, targetPath) {
    try {
        fs.symlinkSync(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
    } catch {
        return false;
    }
}

describe('external-table device path classification', () => {
    test('recognizes Windows device path prefixes', () => {
        expect(ExternalTableHandler.isDevicePath('\\\\.\\pipe\\JDE_probe')).toBe(true);
        expect(ExternalTableHandler.isDevicePath('\\\\.\\COM1')).toBe(true);
        expect(ExternalTableHandler.isDevicePath('\\\\?\\C:\\data\\file.csv')).toBe(true);
        expect(ExternalTableHandler.isDevicePath('//./C:/data/file.csv')).toBe(true);
        expect(ExternalTableHandler.isDevicePath('//?/C:/data/file.csv')).toBe(true);
        expect(ExternalTableHandler.isDevicePath('C:\\data\\file.csv')).toBe(false);
        expect(ExternalTableHandler.isDevicePath('\\\\server\\share\\file.csv')).toBe(false);
    });

    test('named pipes accept only a simple Windows pipe name', () => {
        const expected = process.platform === 'win32';
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\pipe\\JDE_probe')).toBe(expected);
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\PIPE\\JDE_probe')).toBe(expected);
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\COM1')).toBe(false);
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\pipe\\')).toBe(false);
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\pipe\\name\\child')).toBe(false);
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\pipe\\name/child')).toBe(false);
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\pipe\\..\\x')).toBe(false);
        expect(ExternalTableHandler.isNamedPipePath('\\\\.\\pipe\\name:stream')).toBe(false);
        expect(ExternalTableHandler.isNamedPipePath('//./pipe/name')).toBe(false);
        expect(ExternalTableHandler.isNamedPipePath('\\\\?\\pipe\\name')).toBe(false);
    });

    test('device paths other than Windows named pipes are refused', () => {
        const refused = [
            '\\\\.\\C:\\Windows\\win.ini',
            '\\\\.\\COM1',
            '\\\\?\\C:\\Windows\\win.ini',
            '//./C:/Windows/win.ini',
            '//?/C:/Windows/win.ini',
            '\\\\.\\pipe\\name\\child',
            '\\\\.\\pipe\\..\\escape',
            '\\\\.\\pipe\\name:stream',
        ];
        for (const candidate of refused) {
            expect(() => ExternalTableHandler.resolveLocalPath(undefined, candidate)).toThrow(
                ExternalTableRefusedException
            );
            expect(() => ExternalTableHandler.resolveLocalPath(undefined, candidate)).toThrow(/device paths/);
        }
        if (process.platform !== 'win32') {
            expect(() => ExternalTableHandler.resolveLocalPath(undefined, '\\\\.\\pipe\\JDE_probe')).toThrow(
                /device paths/
            );
        }
    });

    test('leaves a simple Windows named pipe untouched without localDataDir', () => {
        const pipePath = '\\\\.\\pipe\\JDE_resolve_probe';
        if (process.platform === 'win32') {
            expect(ExternalTableHandler.resolveLocalPath(undefined, pipePath)).toBe(pipePath);
            expect(ExternalTableHandler.resolveLocalPath('C:\\unused-root', pipePath)).toBe(pipePath);
            expect(ExternalTableHandler.isLinkOrReparsePoint(pipePath)).toBe(false);
        } else {
            expect(() => ExternalTableHandler.resolveLocalPath(undefined, pipePath)).toThrow(/device paths/);
        }
    });
});

describe('external-table localDataDir confinement', () => {
    test('regular files are refused without localDataDir', () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'no-root.dat');
            const error = (() => {
                try {
                    ExternalTableHandler.resolveLocalPath(undefined, file);
                    return null;
                } catch (err) {
                    return err;
                }
            })();
            expect(error).toBeInstanceOf(ExternalTableRefusedException);
            expect(error.code).toBe('08006');
            expect(error.message).toContain('localDataDir is not configured');
        } finally {
            removeTree(root);
        }
    });

    test('accepts a file directly inside and nested below localDataDir', () => {
        const root = newTempDir();
        try {
            const direct = path.join(root, 'data.csv');
            const nested = path.join(root, 'sub', 'deeper', 'data.csv');
            expect(ExternalTableHandler.resolveLocalPath(root, direct)).toBe(path.resolve(direct));
            expect(ExternalTableHandler.resolveLocalPath(root, nested)).toBe(path.resolve(nested));
        } finally {
            removeTree(root);
        }
    });

    test('rejects parent escapes, absolute outsiders and sibling-prefix paths', () => {
        const parent = newTempDir();
        const root = path.join(parent, 'root');
        const sibling = path.join(parent, 'root-sibling');
        fs.mkdirSync(root);
        fs.mkdirSync(sibling);
        try {
            expect(() => ExternalTableHandler.resolveLocalPath(root, path.join(root, '..', 'escape.dat'))).toThrow(
                /outside the configured localDataDir/
            );
            expect(() => ExternalTableHandler.resolveLocalPath(root, path.join(sibling, 'data.csv'))).toThrow(
                /outside the configured localDataDir/
            );
            expect(() => ExternalTableHandler.resolveLocalPath(root, path.resolve(os.tmpdir(), 'elsewhere.csv'))).toThrow(
                /outside the configured localDataDir/
            );
        } finally {
            removeTree(parent);
        }
    });

    test('rejects a symlinked ancestor below the root but not the root itself', () => {
        const parent = newTempDir();
        const root = path.join(parent, 'root');
        const outside = path.join(parent, 'outside');
        fs.mkdirSync(root);
        fs.mkdirSync(outside);
        const linked = path.join(root, 'linked');
        try {
            if (!tryCreateDirectoryLink(linked, outside)) return;
            expect(() => ExternalTableHandler.resolveLocalPath(root, path.join(linked, 'file.dat'))).toThrow(
                /symbolic link or reparse point/
            );

            const linkedRoot = path.join(parent, 'root-link');
            if (!tryCreateDirectoryLink(linkedRoot, root)) return;
            const file = path.join(linkedRoot, 'file.dat');
            expect(ExternalTableHandler.resolveLocalPath(linkedRoot, file)).toBe(path.resolve(file));
        } finally {
            removeTree(parent);
        }
    });

    test('classifies regular and missing paths as non-links and symlinks as links', () => {
        const root = newTempDir();
        try {
            const file = path.join(root, 'regular.dat');
            fs.writeFileSync(file, 'x');
            expect(ExternalTableHandler.isLinkOrReparsePoint(file)).toBe(false);
            expect(ExternalTableHandler.isLinkOrReparsePoint(path.join(root, 'missing.dat'))).toBe(false);
            expect(ExternalTableHandler.isLinkOrReparsePoint('\\\\.\\C:\\Windows\\win.ini')).toBe(true);
        } finally {
            removeTree(root);
        }
    });

    test('deprecated externalTableDirectory alias maps to localDataDir', () => {
        const { ExternalTableContext } = require('../dist/cjs/external/ExternalTableContext');
        const context = ExternalTableContext.forStatement(
            { externalTableDirectory: '/tmp/errors-alias-test' },
            "INSERT INTO T SELECT * FROM EXTERNAL '/tmp/errors-alias-test/a.csv' USING (REMOTESOURCE 'jdbc')"
        );
        expect(context.localDataDir).toBe('/tmp/errors-alias-test');
    });
});
