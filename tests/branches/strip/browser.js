'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

const assets = path.resolve(__dirname, '../../../assets/workbench');
const repositoryId = '/dev-docs/.git';

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CODEX_TEST_CHROMIUM });
  try {
    const context = await browser.newContext();
    await context.route('https://branch-picker.test/', route => route.fulfill({
      contentType: 'text/html', body: `<main class="monaco-workbench">
        <div class="part panel scm-view"><button>Pick branch</button></div></main>`
    }));

    async function openWorkbench(branch, delayBase = false) {
      const page = await context.newPage();
      await page.goto('https://branch-picker.test/');
      await page.addStyleTag({ path: path.join(assets, 'branch-strip.css') });
      await page.addScriptTag({ path: path.join(assets, 'branch-strip.js') });
      await page.evaluate(({ branch, repositoryId, delayBase }) => {
        const trigger = document.querySelector('button');
        const makeBranch = (name, modified) => ({ name, modified, local: true });
        const branches = [makeBranch('main', 300), makeBranch('helia', 1),
          ...Array.from({ length: 45 }, (_, index) => makeBranch(`branch-${index}`, 200 - index))];
        const commands = { async executeCommand(command, uri, options) {
          if (command === 'sweetiebot.branchStripRepositoryId') return repositoryId;
          if (options.localOnly) return { branches, repositoryId };
          return new Promise(resolve => {
            window.finishRefresh = () => resolve({ repositoryId, prStatus: 'available',
              remoteStatus: 'available', branches: [makeBranch('new-branch', 299), ...branches] });
          });
        } };
        const picker = scmToolkitCreateBranchStrip({ element: trigger }, commands, {},
          { horizontalBranchSelector: true, remote: 'origin' }, () => {}, trigger);
        const uri = `file:///dev-docs/${branch}`;
        window.resolveBase = () => picker.update(uri, branch, 'main', true);
        picker.update(uri, branch, delayBase ? undefined : 'main', true);
        trigger.onclick = () => {
          if (!picker.toggle()) window.nativeOpened = true;
        };
      }, { branch, repositoryId, delayBase });
      return page;
    }

    const main = await openWorkbench('main', true);
    await main.waitForFunction(id => JSON.parse(localStorage.getItem(`sweetiebot.branchRecent.v1:${id}`))?.main,
      repositoryId);
    const helia = await openWorkbench('helia');
    await helia.waitForFunction(id => JSON.parse(localStorage.getItem(`sweetiebot.branchRecent.v1:${id}`))?.helia,
      repositoryId);
    await main.bringToFront();
    await main.getByRole('button', { name: 'Pick branch' }).click();
    assert.equal(await main.evaluate(() => window.nativeOpened), undefined);
    await main.getByText('Loading local branches…').waitFor();
    await main.evaluate(() => window.resolveBase());

    const rows = main.locator('[data-branch]');
    await rows.first().waitFor();
    const firstBranches = await rows.evaluateAll(nodes => nodes.slice(0, 2).map(node => node.dataset.branch));
    assert.deepEqual(firstBranches.sort(), ['helia', 'main']);

    const scroll = main.locator('.scm-toolkit-branch-strip-scroll');
    await scroll.hover();
    await main.mouse.wheel(0, 550);
    await main.waitForFunction(() => document.querySelector('.scm-toolkit-branch-strip-scroll').scrollTop > 400);
    const visibleRow = () => scroll.evaluate(list => {
      const top = list.getBoundingClientRect().top;
      const row = [...list.querySelectorAll('[data-branch]')].find(item => item.getBoundingClientRect().bottom > top);
      return { name: row.dataset.branch, offset: row.getBoundingClientRect().top - top };
    });
    const before = await visibleRow();
    // Unrelated layout mutations also run the workbench's placement observer.
    await main.evaluate(() => document.querySelector('main').append(document.createElement('div')));
    assert.deepEqual(await visibleRow(), before);
    await main.evaluate(() => window.finishRefresh());
    await main.locator('[data-branch="new-branch"]').waitFor({ state: 'attached' });
    assert.deepEqual(await visibleRow(), before);
    console.log('branch picker cross-window recency and scrolling tests passed');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
