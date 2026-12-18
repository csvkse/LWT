import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { test } from 'node:test';
import {
  autoModeLabel,
  autoResolvedModeFor,
  availableModesFor,
  isCodeFile,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/previewTypes.js';
import { parsePptxArchive } from '../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/pptxCore.js';

const REPO_ROOT = new URL('../../', import.meta.url);
const APP_ROOT = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const appUrl = (rel) => new URL(rel, APP_ROOT);
const repoUrl = (rel) => new URL(rel, REPO_ROOT);
const readApp = (rel) => readFile(appUrl(rel), 'utf8');

// ---------------------------------------------------------------------------
// 1. previewTypes.js
// ---------------------------------------------------------------------------

test('OFFICE-HTML-01: previewTypes 为 HTML/Word/Excel/PPT 解析默认模式、可用模式与标签', () => {
  const cases = [
    ['.html', 'html', 'HTML'],
    ['.htm', 'html', 'HTML'],
    ['.docx', 'docx', 'Word'],
    ['.doc', 'docx', 'Word'],
    ['.xlsx', 'excel', 'Excel'],
    ['.xls', 'excel', 'Excel'],
    ['.ods', 'excel', 'Excel'],
    ['.pptx', 'pptx', 'PPT'],
    ['.ppt', 'pptx', 'PPT'],
  ];
  for (const [ext, mode, label] of cases) {
    const name = `sample${ext}`;
    assert.equal(autoResolvedModeFor(name), mode, `${name} autoResolvedModeFor`);
    assert.equal(autoResolvedModeFor({ fileName: name, binary: true }), mode, `${name} binary 仍按扩展格式解析`);
    assert.equal(autoModeLabel(name), label, `${name} autoModeLabel`);
  }
});

test('OFFICE-HTML-02: HTML 仍是代码文件，且可在 html/code/text/reader 间切换', () => {
  for (const name of ['index.html', 'page.HTM', 'docs/app.html']) {
    assert.equal(isCodeFile(name), true, `${name} 应为代码文件`);
    assert.deepEqual(availableModesFor(name), ['auto', 'html', 'code', 'text', 'reader']);
  }
  assert.deepEqual(availableModesFor('report.docx'), ['auto', 'docx']);
  assert.deepEqual(availableModesFor('legacy.doc'), ['auto', 'docx']);
  assert.deepEqual(availableModesFor('sheet.xlsx'), ['auto', 'excel']);
  assert.deepEqual(availableModesFor('legacy.xls'), ['auto', 'excel']);
  assert.deepEqual(availableModesFor('sheet.ods'), ['auto', 'excel']);
  assert.deepEqual(availableModesFor('deck.pptx'), ['auto', 'pptx']);
  assert.deepEqual(availableModesFor('legacy.ppt'), ['auto', 'pptx']);
  assert.equal(autoModeLabel('html'), 'HTML');
  assert.equal(autoModeLabel('code'), '代码');
});

// ---------------------------------------------------------------------------
// 2. HtmlPreviewPane.js security contract
// ---------------------------------------------------------------------------

test('OFFICE-HTML-03: HtmlPreviewPane iframe 沙箱禁止同源且脚本默认关闭', async () => {
  const source = await readApp('components/preview/HtmlPreviewPane.js');
  const iframe = source.match(/<iframe\b[^>]*>/);
  assert.ok(iframe, '缺少 <iframe> 模板');
  assert.match(iframe[0], /(?::sandbox|sandbox)=/, 'iframe 必须设置 sandbox');
  assert.match(iframe[0], /:sandbox="allowScripts \? 'allow-scripts' : ''"/, 'sandbox 只能选择 allow-scripts 或空');
  assert.doesNotMatch(source, /allow-same-origin/, '源码与模板严禁出现 allow-same-origin');
  assert.match(source, /const\s+allowScripts\s*=\s*ref\(false\)/, 'allowScripts 默认必须为 false');
  assert.match(source, /:srcdoc="renderedHtml"/, '必须通过 srcdoc 渲染');
});

// ---------------------------------------------------------------------------
// 3. pptxCore.js
// ---------------------------------------------------------------------------

function decodeXmlEntities(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 极简 XML 解析器：仅产出 pptxCore 需要的 localName/attributes/childNodes/textContent。 */
function makeMiniXmlParser() {
  return function parseMiniXml(xml) {
    const root = { nodeType: 9, localName: '#document', nodeName: '#document', attributes: {}, childNodes: [] };
    const stack = [root];
    const attachText = (node) => {
      if (node.nodeType === 3) {
        node.textContent = node.data || '';
        return;
      }
      let text = '';
      for (const child of node.childNodes) {
        attachText(child);
        text += child.textContent || '';
      }
      node.textContent = text;
    };
    const tokenRe = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(xml)) !== null) {
      const [, closeName, openName, rawAttrs, selfClosing, text] = match;
      if (closeName) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (openName) {
        const attributes = {};
        const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let attrMatch;
        while ((attrMatch = attrRe.exec(rawAttrs || '')) !== null) {
          attributes[attrMatch[1]] = decodeXmlEntities(attrMatch[2] ?? attrMatch[3] ?? '');
        }
        const node = {
          nodeType: 1,
          nodeName: openName,
          localName: openName.includes(':') ? openName.split(':').pop() : openName,
          attributes,
          childNodes: [],
        };
        stack[stack.length - 1].childNodes.push(node);
        if (!selfClosing) stack.push(node);
        continue;
      }
      if (text && text.trim()) {
        stack[stack.length - 1].childNodes.push({
          nodeType: 3,
          nodeName: '#text',
          data: decodeXmlEntities(text),
          childNodes: [],
        });
      }
    }
    attachText(root);
    return root;
  };
}

function makeMockZip(entries) {
  const normalize = (name) => String(name || '').replace(/^\//, '');
  return {
    files: Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, { async: async () => value }])),
    file(name) {
      const key = normalize(name);
      if (!(key in entries)) return null;
      return { async: async (type) => (type === 'string' ? entries[key] : entries[key]) };
    },
  };
}

const PRESENTATION_XML = `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rIdB"/>
    <p:sldId id="257" r:id="rIdA"/>
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`;

const PRESENTATION_RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdA" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rIdB" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`;

const SLIDE_1_XML = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Natural First Slide</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

const SLIDE_2_XML = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Presentation First Slide</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:nvPr/></p:nvSpPr>
      <p:txBody>
        <a:p><a:r><a:t>Alpha bullet</a:t></a:r></a:p>
        <a:p><a:r><a:t>Beta bullet</a:t></a:r></a:p>
      </p:txBody>
      <p:pic><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic>
    </p:sp>
    <p:graphicFrame>
      <a:tbl>
        <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell A1</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Cell A2</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
        <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell B1</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Cell B2</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      </a:tbl>
    </p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`;

const SLIDE_2_RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
  <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/>
</Relationships>`;

const NOTES_2_XML = `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>Speaker note two</a:t></a:r></a:p>
  </p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`;

test('OFFICE-HTML-04: parsePptxArchive 按 presentation.xml + rels 排序并抽取标题/段落/表格/图片/备注', async () => {
  const zip = makeMockZip({
    'ppt/presentation.xml': PRESENTATION_XML,
    'ppt/_rels/presentation.xml.rels': PRESENTATION_RELS,
    'ppt/slides/slide1.xml': SLIDE_1_XML,
    'ppt/slides/slide2.xml': SLIDE_2_XML,
    'ppt/slides/_rels/slide2.xml.rels': SLIDE_2_RELS,
    'ppt/notesSlides/notesSlide2.xml': NOTES_2_XML,
  });
  const result = await parsePptxArchive(zip, makeMiniXmlParser());
  assert.ok(Math.abs(result.aspectRatio - 16 / 9) < 1e-6, 'aspectRatio 应来自 sldSz');
  assert.equal(result.slides.length, 2);
  assert.deepEqual(result.slides.map((slide) => slide.index), [0, 1]);
  assert.deepEqual(
    result.slides.map((slide) => slide.title),
    ['Presentation First Slide', 'Natural First Slide'],
    '幻灯片顺序必须遵循 presentation.xml 的 sldIdLst 顺序',
  );

  const first = result.slides[0];
  assert.deepEqual(first.paragraphs, ['Alpha bullet', 'Beta bullet']);
  assert.equal(first.tables.length, 1);
  assert.deepEqual(first.tables[0], [['Cell A1', 'Cell A2'], ['Cell B1', 'Cell B2']]);
  assert.equal(first.tables[0].rows, first.tables[0], 'rows 别名应指向同一数组');
  assert.deepEqual(first.imageEntries, ['ppt/media/image1.png']);
  assert.equal(first.notes, 'Speaker note two');

  const second = result.slides[1];
  assert.deepEqual(second.paragraphs, []);
  assert.deepEqual(second.tables, []);
  assert.deepEqual(second.imageEntries, []);
  assert.equal(second.notes, '');
});

test('OFFICE-HTML-05: presentation.xml 缺失时按 slide 序号自然排序', async () => {
  const slideXml = (title) => `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp>
    <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody>
  </p:sp></p:spTree></p:cSld>
</p:sld>`;
  const zip = makeMockZip({
    'ppt/slides/slide10.xml': slideXml('Slide 10'),
    'ppt/slides/slide2.xml': slideXml('Slide 2'),
    'ppt/slides/slide1.xml': slideXml('Slide 1'),
  });
  const result = await parsePptxArchive(zip, makeMiniXmlParser());
  assert.ok(Math.abs(result.aspectRatio - 16 / 9) < 1e-6, '缺少 sldSz 时回退 16:9');
  assert.deepEqual(result.slides.map((slide) => slide.title), ['Slide 1', 'Slide 2', 'Slide 10']);
  assert.deepEqual(result.slides.map((slide) => slide.index), [0, 1, 2]);
});

// ---------------------------------------------------------------------------
// 4. FilePreviewModal.js & ExtraFormatPreview.js & officeVendorLoader.js
// ---------------------------------------------------------------------------

test('OFFICE-HTML-06: FilePreviewModal 路由四种新模式，needsTextContent 跳过二进制 Office 但保留 html', async () => {
  const source = await readApp('components/FilePreviewModal.js');
  const isExtraLine = source.match(/const\s+isExtraMode\s*=\s*computed\(\(\)\s*=>\s*\[([^\]]*)\]\.includes/);
  assert.ok(isExtraLine, '缺少 isExtraMode 定义');
  for (const mode of ['html', 'docx', 'excel', 'pptx']) {
    assert.match(isExtraLine[1], new RegExp(`'${mode}'`), `isExtraMode 应包含 ${mode}`);
  }
  assert.match(source, /<ExtraFormatPreview\b[^>]*:kind="effectiveMode"/, '应渲染 ExtraFormatPreview 并传递 effectiveMode');
  assert.match(source, /<ExtraFormatPreview\b[^>]*@download="emitDownload\(\)"/, 'ExtraFormatPreview 应转发下载事件');

  const needsMatch = source.match(/const\s+needsTextContent\s*=\s*\(targetMode\)\s*=>\s*(.+);/);
  assert.ok(needsMatch, '缺少 needsTextContent 定义');
  // eslint-disable-next-line no-new-func
  const needsTextContent = new Function('targetMode', `return (${needsMatch[1]});`);
  assert.equal(needsTextContent('html'), true, 'html 需要文本内容用于 srcdoc');
  for (const mode of ['docx', 'excel', 'pptx']) {
    assert.equal(needsTextContent(mode), false, `${mode} 二进制格式不应拉取文本`);
  }

  for (const label of ['网页预览', 'Word 文档', 'Excel 表格', 'PPT 演示']) {
    assert.ok(source.includes(label), `模式下拉应包含 ${label}`);
  }
});

test('OFFICE-HTML-07: ExtraFormatPreview 将 html/docx/excel/pptx 分发到对应预览面板', async () => {
  const source = await readApp('components/preview/ExtraFormatPreview.js');
  const routes = [
    ['html', 'HtmlPreviewPane', 'raw-text'],
    ['docx', 'DocxPreviewPane', 'file-path'],
    ['excel', 'ExcelPreviewPane', 'file-path'],
    ['pptx', 'PptxPreviewPane', 'file-path'],
  ];
  for (const [kind, component, prop] of routes) {
    assert.match(source, new RegExp(`import\\s+${component}\\s+from\\s+'\\./${component}\\.js'`), `缺少 ${component} 导入`);
    assert.match(source, new RegExp(`<${component}\\b[^>]*v-(?:else-)?if="kind === '${kind}'"`), `${kind} 未路由到 ${component}`);
    assert.match(source, new RegExp(`<${component}\\b[^>]*:${prop}=`), `${component} 缺少 ${prop} 绑定`);
  }
});

test('OFFICE-HTML-08: officeVendorLoader 仅使用本地 vendor 路径并限制预览字节数', async () => {
  const source = await readApp('components/preview/officeVendorLoader.js');
  assert.doesNotMatch(source, /https?:\/\//, 'vendor 加载器不得包含外部 http/https 地址');
  assert.match(source, /script\.src\s*=\s*`\.\/vendor\/office\/\$\{spec\.file\}`/, '脚本 src 必须指向本地 ./vendor/office/');
  const vendorBlock = source.match(/const\s+VENDOR_SCRIPTS\s*=\s*\{([\s\S]*?)\};/);
  assert.ok(vendorBlock, '缺少 VENDOR_SCRIPTS');
  for (const file of ['jszip.min.js', 'docx-preview.min.js', 'xlsx.full.min.js']) {
    assert.match(vendorBlock[1], new RegExp(`file:\\s*'${file.replace(/\./g, '\\.')}'`), `VENDOR_SCRIPTS 缺少 ${file}`);
  }
  assert.match(source, /export\s+const\s+OFFICE_PREVIEW_MAX_BYTES\s*=\s*20\s*\*\s*1024\s*\*\s*1024/, '预览上限应为 20MB');
  for (const pane of ['DocxPreviewPane.js', 'ExcelPreviewPane.js', 'PptxPreviewPane.js']) {
    const paneSource = await readApp(`components/preview/${pane}`);
    assert.match(paneSource, /OFFICE_PREVIEW_MAX_BYTES/, `${pane} 必须引用 OFFICE_PREVIEW_MAX_BYTES`);
    assert.match(paneSource, />\s*OFFICE_PREVIEW_MAX_BYTES/, `${pane} 必须执行超过上限判断`);
  }
});

// ---------------------------------------------------------------------------
// 5. 离线 vendor 文件存在性
// ---------------------------------------------------------------------------

test('OFFICE-HTML-09: 离线 vendor 文件均存在于 wwwroot/app/vendor/office', async () => {
  for (const file of ['jszip.min.js', 'docx-preview.min.js', 'xlsx.full.min.js']) {
    const info = await stat(appUrl(`vendor/office/${file}`));
    assert.ok(info.isFile(), `${file} 应为文件`);
    assert.ok(info.size > 0, `${file} 不应为空`);
  }
  const loaderExists = await stat(repoUrl('src/LinuxWebTool.WebHost/wwwroot/app/components/preview/officeVendorLoader.js'));
  assert.ok(loaderExists.isFile());
});
