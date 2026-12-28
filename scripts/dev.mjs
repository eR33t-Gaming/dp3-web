import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsxCli = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');

const children = [
  spawn(process.execPath, [tsxCli, 'watch', path.join(rootDir, 'apps', 'server', 'src', 'index.ts')], {
    cwd: rootDir,
    stdio: ['ignore', 'inherit', 'inherit'],
  }),
  spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', '5173'], {
    cwd: path.join(rootDir, 'apps', 'client'),
    stdio: ['ignore', 'inherit', 'inherit'],
  }),
];

function shutdown(code = 0) {
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
for (const child of children) {
  child.on('exit', (code) => {
    if (code && code !== 0) shutdown(code);
  });
}
