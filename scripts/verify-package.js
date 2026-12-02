/**
 * Verifies the published tarball without publishing it.
 *
 * A `files` whitelist can silently drop a file that the README links to, or
 * ship one that should stay internal. Run from `prepublishOnly` and CI:
 *
 *   npm run build && node scripts/verify-package.js
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..');

const REQUIRED = [
    'package.json',
    'README.md',
    'CHANGELOG.md',
    '.env.example',
    'LICENSE',
    'NOTICE',
    'images/netezza-driver-badge-node.png',
    'dist/cjs/index.js',
    'dist/cjs/index.d.ts',
    'dist/cjs/package.json',
    'dist/esm/index.js',
    'dist/esm/index.d.ts',
    'dist/esm/package.json',
];

const FORBIDDEN = [/^src\//, /^tests\//, /^tools\//, /^benchmarks\//, /^examples\//, /^\.github\//];

function npmCliPath() {
    // `npm_execpath` is set when the script runs through npm; fall back to the
    // CLI next to the Node executable for a direct `node scripts/verify-package.js`.
    if (process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)) {
        return process.env.npm_execpath;
    }
    const candidate = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(candidate)) return candidate;
    return null;
}

function main() {
    if (!fs.existsSync(path.join(root, 'dist', 'cjs', 'index.js'))) {
        console.error('dist/cjs/index.js is missing; run "npm run build" first.');
        process.exit(1);
    }

    const npmCli = npmCliPath();
    if (!npmCli) {
        console.error('Cannot locate npm-cli.js; run this script through "npm run verify:package".');
        process.exit(1);
    }

    const output = execFileSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
    });

    const [manifest] = JSON.parse(output);
    const files = new Set(manifest.files.map((entry) => entry.path));
    const errors = [];

    for (const required of REQUIRED) {
        if (!files.has(required)) errors.push(`missing from the tarball: ${required}`);
    }

    for (const file of files) {
        if (FORBIDDEN.some((pattern) => pattern.test(file))) {
            errors.push(`internal path in the tarball: ${file}`);
        }
    }

    if (!files.has('dist/esm/package.json')) {
        errors.push('dist/esm/package.json is missing; the ESM build would be read as CommonJS');
    } else {
        const esmPackage = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'esm', 'package.json'), 'utf8'));
        if (esmPackage.type !== 'module') errors.push('dist/esm/package.json must declare "type": "module"');
    }

    if (errors.length > 0) {
        console.error('Package verification failed:');
        for (const error of errors) console.error(` - ${error}`);
        process.exit(1);
    }

    console.log(
        `Package verification passed: ${manifest.entryCount} files, ` +
            `${(manifest.size / 1024).toFixed(1)} kB packed, ${(manifest.unpackedSize / 1024).toFixed(1)} kB unpacked.`
    );
}

main();
