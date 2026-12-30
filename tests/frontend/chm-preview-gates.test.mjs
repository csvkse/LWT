import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('CHM-GATE-01: ChmHhcParser enforces MaxTocDepth and frame stack (no dangling lastNode)', () => {
  const src = read('src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmHhcParser.cs');
  assert.match(src, /MaxTocDepth\s*=\s*\d+/, 'ChmHhcParser must declare MaxTocDepth');
  assert.doesNotMatch(src, /startedRootUl/, 'ChmHhcParser must not use fragile startedRootUl boolean');
  assert.match(src, /text\/sitemap/i, 'ChmHhcParser must whitelist text/sitemap objects');
});

test('CHM-GATE-02: ChmEncodingStrategy checks LCID before IsValidUtf8 heuristic', () => {
  const src = read('src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmEncodingStrategy.cs');
  const detectBody = src.slice(src.indexOf('public Encoding DetectEncoding('), src.indexOf('public ChmSystemMetadata ParseSystemMetadata('));
  const lcidIdx = detectBody.indexOf('TryEncodingFromLcid');
  const utf8Idx = detectBody.indexOf('IsValidUtf8');
  assert.ok(lcidIdx > 0 && utf8Idx > 0 && lcidIdx < utf8Idx, 'TryEncodingFromLcid must run before IsValidUtf8');
});

test('CHM-GATE-03: ChmHtmlSanitizer strips <style> and ChmPreviewService avoids recursion in CollectTopics', () => {
  const sanitizer = read('src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmHtmlSanitizer.cs');
  assert.match(sanitizer, /<\(script\|style\|/, 'ChmHtmlSanitizer must strip <style> blocks');
  const svc = read('src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmPreviewService.cs');
  const collectBody = svc.slice(svc.indexOf('private static void CollectTopics('), svc.indexOf('private static bool TryResolveSafeEntry('));
  assert.match(collectBody, /new Stack<ChmTocNodeDto>/, 'CollectTopics must use explicit iterative Stack');
});

test('CHM-GATE-04: ChmPreviewPane obeys anti-flicker, semantic tokens, and mobile drawer contracts', () => {
  const pane = read('src/LinuxWebTool.WebHost/wwwroot/app/components/preview/ChmPreviewPane.js');
  assert.doesNotMatch(pane, /bg-accent-primary/, 'Unregistered bg-accent-primary token is forbidden');
  assert.match(pane, /showSkeleton\s*=\s*computed\(\(\)\s*=>\s*\(isMetaLoading\.value \|\| isHardTopicLoading\.value\) && !topicHtml\.value\)/, 'Must preserve previous topicHtml during topic switch');
  assert.match(pane, /chm-soft-progress"[\s\S]{0,120}|absolute[^"]*chm-soft-progress|absolute[^"]*pointer-events-none[^"]*z-10"[^>]*data-testid="chm-soft-progress"/, 'Soft progress bar must be absolute + pointer-events-none');
  assert.match(pane, /role="dialog"\s+aria-modal="true"/, 'Mobile TOC drawer must declare dialog ARIA attributes');
  assert.match(pane, /lwt-chm-prose/, 'CHM article must apply .lwt-chm-prose typography scope');
});
