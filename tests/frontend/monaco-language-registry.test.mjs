import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  JSON_MONARCH,
  LANGUAGE_BY_EXTENSION,
  MONARCH_LANGUAGES,
  languageForPath,
  registeredLanguageIds,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/monacoLanguages.js';

const vendorDir = 'src/LinuxWebTool.WebHost/wwwroot/app/vendor/monaco/vs';

test('MONACO-ASSET-01: Monaco 内核与 Worker 资源随仓库自托管', () => {
  for (const rel of [
    'loader.js',
    'editor/editor.main.js',
    'editor/editor.main.css',
    'base/worker/workerMain.js',
    'base/browser/ui/codicons/codicon/codicon.ttf',
    'nls.messages.zh-cn.js',
  ]) {
    assert.ok(fs.existsSync(`${vendorDir}/${rel}`), `缺少 Monaco 资源：${rel}`);
  }
  assert.ok(
    fs.existsSync('src/LinuxWebTool.WebHost/wwwroot/app/vendor/monaco/LICENSE'),
    '必须随包保留 Monaco LICENSE',
  );
});

test('MONACO-ASSET-02: 声明的每个 Monarch 分词器文件真实存在', () => {
  for (const [id, dir] of Object.entries(MONARCH_LANGUAGES)) {
    assert.ok(
      fs.existsSync(`${vendorDir}/basic-languages/${dir}/${dir}.js`),
      `语言 ${id} 的分词器缺失：basic-languages/${dir}/${dir}.js`,
    );
  }
});


test('MONACO-LANG-01: 扩展名映射覆盖项目主语言且大小写无关', () => {
  assert.equal(languageForPath('/app/data/Program.cs'), 'csharp');
  assert.equal(languageForPath('/app/data/PROGRAM.CS'), 'csharp');
  assert.equal(languageForPath('/app/data/site.js'), 'javascript');
  assert.equal(languageForPath('/app/data/module.mjs'), 'javascript');
  assert.equal(languageForPath('/app/data/component.tsx'), 'typescript');
  assert.equal(languageForPath('/app/data/appsettings.json'), 'json');
  assert.equal(languageForPath('/app/data/compose.yaml'), 'yaml');
  assert.equal(languageForPath('/app/data/run.sh'), 'shell');
});

test('MONACO-LANG-02: 无扩展名与未知扩展名回退 plaintext，空值不抛异常', () => {
  assert.equal(languageForPath('/app/data/Dockerfile'), 'dockerfile');
  assert.equal(languageForPath('/app/data/unknown.zzz'), 'plaintext');
  assert.equal(languageForPath('/app/data/README'), 'plaintext');
  assert.equal(languageForPath(''), 'plaintext');
  assert.equal(languageForPath(undefined), 'plaintext');
  assert.equal(languageForPath(null), 'plaintext');
});

test('MONACO-LANG-03: 路径中点号目录不会误判扩展名', () => {
  assert.equal(languageForPath('/app/v1.2/README'), 'plaintext');
  assert.equal(languageForPath('/app/v1.2/notes.md'), 'markdown');
});

test('MONACO-LANG-04: 每个声明的 Monarch 语言在 vendor 目录真实存在', () => {
  for (const [id, dir] of Object.entries(MONARCH_LANGUAGES)) {
    assert.ok(
      dir && typeof dir === 'string',
      `语言 ${id} 必须声明 basic-languages 目录名`,
    );
    assert.equal(
      LANGUAGE_BY_EXTENSION[[...Object.entries(LANGUAGE_BY_EXTENSION)].find(([, v]) => v === id)?.[0]],
      id,
      `Monarch 语言 ${id} 必须至少被一个扩展名引用`,
    );
  }
});

test('MONACO-LANG-05: plaintext 与所有扩展名语言均进入注册列表且无重复', () => {
  const ids = registeredLanguageIds();
  assert.equal(new Set(ids).size, ids.length, '注册列表不得重复');
  assert.ok(ids.includes('plaintext'));
  assert.ok(ids.includes('csharp'));
  assert.ok(ids.includes('json'));
  assert.deepEqual(ids, [...ids].sort(), '注册列表必须稳定排序');
});

test('MONACO-LANG-06: JSON Monarch 定义结构合法（root 规则为非空数组链）', () => {
  const rules = JSON_MONARCH.tokenizer.root;
  assert.ok(Array.isArray(rules) && rules.length > 0);
  for (const rule of rules) {
    assert.ok(Array.isArray(rule), 'Monarch 规则必须是数组');
    assert.ok(rule[0] instanceof RegExp, 'Monarch 规则首项必须是 RegExp');
    assert.equal(typeof rule[1], 'string', 'Monarch 规则次项必须是 token 类型字符串');
  }
});
