const assert = require('node:assert/strict');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 850 } });
      page.setDefaultTimeout(4500);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/models', route => route.fulfill({ json: { models: [] } }));
      await page.goto(process.argv[2]);
      const click = name => page.getByRole('button', { name, exact: true }).click();
      await page.locator('[data-tab="novel"]').click();
      await page.locator('.list-item-title').getByText('潮声').click();
      const text = page.locator('[aria-label="正文"]');
      const body = '甲😀' + width + '\n\n第二段';
      await text.fill(body);
      await click('下一章');
      await click('上一章');
      assert.equal(await text.inputValue(), body);
      await text.evaluate(t => t.setSelectionRange(t.value.length, t.value.length));
      await click('改写本段 / 选区');
      await click('生成预览');
      await click('放弃');
      assert.equal(await text.inputValue(), body);
      await click('改写本段 / 选区');
      await click('生成预览');
      await click('采用全部修改');
      await page.waitForSelector('dialog', { state: 'detached' });
      assert.equal(await text.inputValue(), body.replace('第二段', '改写完成'));
      await click('撤销上次保存');
      await click('采用全部修改');
      await page.waitForSelector('dialog', { state: 'detached' });
      assert.equal(await text.inputValue(), body);
      assert.equal(await page.locator('.book-body').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      if (width === 390) {
        const apply = async () => {
          await click('采用全部修改');
          await page.waitForSelector('dialog', { state: 'detached' });
        };
        await click('作品对话');
        await page.locator('dialog select').selectOption('book');
        await page.locator('dialog textarea').fill('先问问林舟是谁');
        await click('只读提问');
        await page.getByText('助手 · 调整林舟', { exact: true }).waitFor();
        assert.equal(await page.locator('dialog .book-diff').count(), 0);
        await page.locator('dialog textarea').fill('改为船长');
        await click('提出修改');
        await apply();
        await page.locator('.book-body summary').click();
        assert.equal(await page.locator('[aria-label="人物、世界观和伏笔"]').inputValue(), '林舟是船长');
        await page.locator('[aria-label="从设定库选角色"]').selectOption({ index: 1 });
        await click('复制为固定快照');
        await apply();
        assert.match(await page.locator('.cast-row').innerText(), /固定快照/);
        assert.doesNotMatch(await page.locator('.cast-row').innerText(), /只给 RP/);
        await click('转为独立人物');
        await page.locator('[aria-label="人物姓名"]').fill('独立林舟');
        await click('预览人物');
        await apply();
        assert.match(await page.locator('.cast-row').innerText(), /独立林舟/);
        await click('移出本书');
        await apply();
        assert.equal(await page.locator('.cast-row').count(), 0);
        await click('生成总纲');
        await click('生成预览');
        await apply();
        await click('拆解章节');
        await click('生成预览');
        await apply();
        assert.equal(await page.locator('[aria-label="章节目录"] option').count(), 4);
        await click('历史版本');
        await page.locator('[aria-label="恢复历史版本"]').selectOption({ index: 2 });
        await apply();
        assert.equal(await page.locator('[aria-label="章节目录"] option').count(), 3);
        assert.equal(await page.locator('[aria-label="总纲"]').inputValue(), '');
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
