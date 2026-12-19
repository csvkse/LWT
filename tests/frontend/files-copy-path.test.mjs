import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = process.cwd();
const filesViewPath = path.resolve(root, 'src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js');
const copyBtnPath = path.resolve(root, 'src/LinuxWebTool.WebHost/wwwroot/app/components/files/CopyPathButton.js');

const filesViewSource = fs.readFileSync(filesViewPath, 'utf8');
const copyBtnSource = fs.readFileSync(copyBtnPath, 'utf8');

test('FilesView registers and renders CopyPathButton for both desktop and mobile', () => {
  assert.match(filesViewSource, /import CopyPathButton from '\.\.\/components\/files\/CopyPathButton\.js';/);
  assert.match(filesViewSource, /components:\s*\{[^}]*\bCopyPathButton\b[^}]*\}/);
  assert.match(filesViewSource, /test-id="files-copy-path"/);
  assert.match(filesViewSource, /test-id="files-copy-path-mobile"/);
  assert.match(filesViewSource, /variant="toolbar"/);
});

test('CopyPathButton copies path with fallback helper, shows check state, and cleans timer', () => {
  assert.match(copyBtnSource, /import \{ copyToClipboard \} from '\.\.\/\.\.\/utils\/markdown\.js';/);
  assert.match(copyBtnSource, /toast\.success\(`已复制路径：\$\{target\}`\)/);
  assert.match(copyBtnSource, /toast\.error\('复制路径失败'\)/);
  assert.match(copyBtnSource, /copied \? 'check' : 'copy'/);
  assert.match(copyBtnSource, /clearTimeout\(timer\)/);
  assert.match(copyBtnSource, /aria-label="复制当前路径"/);
  assert.match(copyBtnSource, /hit-target/);
});

test('FilesView and components/files never call raw navigator.clipboard.writeText', () => {
  const filesCompDir = path.resolve(root, 'src/LinuxWebTool.WebHost/wwwroot/app/components/files');
  const candidates = [filesViewPath];
  for (const name of fs.readdirSync(filesCompDir)) {
    if (name.endsWith('.js')) candidates.push(path.join(filesCompDir, name));
  }
  for (const file of candidates) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      src,
      /navigator\.clipboard\.writeText\s*\(/,
      `${path.relative(root, file)} must use copyToClipboard so HTTP origins keep execCommand fallback`,
    );
  }
});
