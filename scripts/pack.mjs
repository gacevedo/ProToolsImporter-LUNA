// Packs only the files listed here. ua-builder pack takes everything in the folder it is given,
// stray files that git ignores included.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = ['manifest.json', 'index.html', 'dist/main.js', 'vendor/luna.global.js', 'icon.png', 'screenshot.png', 'README.md', 'LICENSE', 'NOTICE', 'licenses/logic2ableton-MIT.txt'];

const root = resolve(fileURLToPath(import.meta.url), '../..');
const temporary = mkdtempSync(join(tmpdir(), 'protoolsimporter-'));
try {
  const folder = join(temporary, 'ProToolsImporter');
  mkdirSync(folder);
  for (const file of FILES) cpSync(join(root, file), join(folder, file));
  execFileSync('npx', ['ua-builder', 'pack', folder, '--out', join(root, 'ProToolsImporter.lunaaddon')], { cwd: root, stdio: 'inherit' });
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
