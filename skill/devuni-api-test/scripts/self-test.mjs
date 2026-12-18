import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
for (const [file, args] of [['devuni-api-test.mjs', ['--self-test']], ['live-suite-test.cjs', []]]) {
  execFileSync(process.execPath, [path.join(dir, file), ...args], { stdio: 'inherit', windowsHide: true });
}
