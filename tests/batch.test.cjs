const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch, openPage, installScript } = require('./helpers.cjs');

const productionSource = fs.readFileSync(path.join(__dirname, '../src/batch_download.js'), 'utf8');
// Most fixture tests focus on already-discovered items; preload them explicitly
// in the test harness, not in the extension's production behavior.
const batchSource = productionSource.replace(
  '$(".fab").onclick = () => setOpen(true);',
  '$(".fab").onclick = () => { setOpen(true); (scanDom() || []).forEach(addItem); render(); };'
);
let browser;
let page;

before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await page?.close(); });

const grantDownloadFolder = page => page.evaluate(() => {
  window.downloadedFiles = [];
  const folder = {
    name: 'Destino',
    queryPermission: async () => 'granted',
    getDirectoryHandle: async () => folder,
    getFileHandle: async (name, options) => {
      if (!options?.create && !window.downloadedFiles.includes(name)) throw new DOMException('Not found', 'NotFoundError');
      return {
        getFile: async () => ({ size: 3 }),
        createWritable: async () => ({
          write: async () => {},
          close: async () => { window.downloadedFiles.push(name); },
          abort: async () => {},
        }),
      };
    },
  };
  window.showDirectoryPicker = async () => folder;
});

test('production does not collect items until Analyze is clicked', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:200px;overflow:auto">
    <div class="Message" data-mid="7"><video style="width:200px;height:150px" src="https://web.telegram.org/video"></video></div></div></main>`);
  await page.addScriptTag({ content: productionSource });
  const before = await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    const shadow = host.shadowRoot;
    return {
      tiles: shadow.querySelectorAll('.tile').length,
      message: shadow.querySelector('.empty').textContent.trim(),
      icon: !!shadow.querySelector('.empty svg'),
      headingVisible: !!shadow.querySelector('.results-heading').getClientRects().length,
      downloadDetailsVisible: !shadow.querySelector('.batch-details').hidden,
    };
  });
  assert.deepEqual(before, {
    tiles: 0,
    message: 'Nenhuma mídia encontrada',
    icon: true,
    headingVisible: false,
    downloadDetailsVisible: false,
  });
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.rescan').click());
  await page.waitForFunction(() => !!document.querySelector('#tel-batch-root').shadowRoot.querySelector('.tile.video'));
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.rescan').click());
});

test('preparing a post fills the Telegram preview but never sends it', async () => {
  page = await openPage(browser, `<main id="column-center">
    <div class="MessageList" style="height:200px"></div>
    <div class="input-message-input" contenteditable="true" style="height:40px"></div>
  </main>`, '/k/');
  await page.evaluate(() => {
    window.sentCount = 0;
    document.querySelector('#column-center .input-message-input').addEventListener('paste', event => {
      if (!event.clipboardData?.files.length) return;
      const popup = document.createElement('div');
      popup.className = 'popup-container';
      popup.innerHTML = '<div class="simple-message-input-input" contenteditable="true"></div><button class="simple-message-input-confirm">Send</button>';
      popup.querySelector('button').onclick = () => window.sentCount++;
      document.body.appendChild(popup);
    });
  });
  await page.addScriptTag({ content: productionSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.prepare-post').open = true;
  });
  await page.locator('#tel-batch-root').locator('.post-file').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from('image') });
  await page.locator('#tel-batch-root').locator('.post-caption').setInputFiles({ name: 'caption.txt', mimeType: 'text/plain', buffer: Buffer.from('Test caption') });
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.prepare-post-button').click());
  await page.waitForFunction(() => document.querySelector('.simple-message-input-input')?.textContent === 'Test caption');
  assert.equal(await page.evaluate(() => window.sentCount), 0);
  assert.match(await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.prepare-status').textContent), /envie manualmente/i);
});

test('explicit send option clicks Send only after caption preparation', async () => {
  page = await openPage(browser, `<main id="column-center"><div class="MessageList" style="height:200px"></div>
    <div class="input-message-input" contenteditable="true" style="height:40px"></div></main>`, '/k/');
  await page.evaluate(() => {
    window.sentText = null;
    document.querySelector('#column-center .input-message-input').addEventListener('paste', event => {
      if (!event.clipboardData?.files.length) return;
      const popup = document.createElement('div');
      popup.className = 'popup-container';
      popup.innerHTML = '<div class="simple-message-input-input" contenteditable="true"></div><button class="simple-message-input-confirm">Send</button>';
      popup.querySelector('button').onclick = () => { window.sentText = popup.querySelector('.simple-message-input-input').textContent; };
      document.body.appendChild(popup);
    });
  });
  await page.addScriptTag({ content: productionSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.prepare-post').open = true;
    host.shadowRoot.querySelector('.post-send').checked = true;
  });
  await page.locator('#tel-batch-root').locator('.post-file').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from('image') });
  await page.locator('#tel-batch-root').locator('.post-caption').setInputFiles({ name: 'caption.txt', mimeType: 'text/plain', buffer: Buffer.from('Send test') });
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.prepare-post-button').click());
  await page.waitForFunction(() => window.sentText !== null);
  assert.equal(await page.evaluate(() => window.sentText), 'Send test');
  assert.match(await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.prepare-status').textContent), /Confira.*entregue/i);
});

test('folder posting pairs captions in the same folder and sends sequentially', async () => {
  page = await openPage(browser, `<main id="column-center"><div class="MessageList" style="height:200px"></div>
    <div class="input-message-input" contenteditable="true" style="height:40px"></div></main>`, '/k/');
  await page.evaluate(() => {
    window.confirm = () => true;
    window.folderSent = [];
    document.querySelector('#column-center .input-message-input').addEventListener('paste', event => {
      const file = event.clipboardData?.files[0];
      if (!file) return;
      const popup = document.createElement('div');
      popup.className = 'popup-container';
      popup.innerHTML = '<div class="simple-message-input-input" contenteditable="true"></div><button class="simple-message-input-confirm">Send</button>';
      popup.querySelector('button').onclick = () => {
        window.folderSent.push({ name: file.name, caption: popup.querySelector('.simple-message-input-input').textContent });
        popup.remove();
      };
      document.body.appendChild(popup);
    });
  });
  await page.addScriptTag({ content: productionSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.tab-post').click();
    const data = new DataTransfer();
    for (const [path, contents, type] of [
      ['Course/lesson1.mp4', 'video', 'video/mp4'],
      ['Course/lesson1.txt', 'Caption one', 'text/plain'],
      ['Course/lesson2.mp4', 'video', 'video/mp4'],
      ['Other/lesson2.txt', 'Wrong caption', 'text/plain'],
    ]) {
      const file = new File([contents], path.split('/').pop(), { type });
      Object.defineProperty(file, 'webkitRelativePath', { value: path });
      data.items.add(file);
    }
    const input = shadow.querySelector('.post-folder');
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    shadow.querySelector('.folder-delay').value = '3000';
    shadow.querySelector('.folder-start').click();
  });
  await page.waitForFunction(() => window.folderSent.length === 2);
  assert.deepEqual(await page.evaluate(() => window.folderSent), [
    { name: 'lesson1.mp4', caption: 'Caption one' },
    { name: 'lesson2.mp4', caption: '' },
  ]);
});

test('folder posting limit and saved position allow a controlled continuation', async () => {
  page = await openPage(browser, `<main id="column-center"><div class="MessageList" style="height:200px"></div>
    <div class="input-message-input" contenteditable="true" style="height:40px"></div></main>`, '/k/');
  await page.evaluate(() => {
    window.confirm = () => true;
    window.postedNames = [];
    document.querySelector('#column-center .input-message-input').addEventListener('paste', event => {
      const file = event.clipboardData?.files[0];
      const popup = document.createElement('div');
      popup.className = 'popup-container';
      popup.innerHTML = '<div class="simple-message-input-input" contenteditable="true"></div><button class="simple-message-input-confirm">Send</button>';
      popup.querySelector('button').onclick = () => { window.postedNames.push(file.name); popup.remove(); };
      document.body.appendChild(popup);
    });
  });
  await page.addScriptTag({ content: productionSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.tab-post').click();
    const files = new DataTransfer();
    for (const name of ['1.mp4', '2.mp4']) {
      const file = new File(['video'], name, { type: 'video/mp4', lastModified: 123 });
      Object.defineProperty(file, 'webkitRelativePath', { value: `folder/${name}` });
      files.items.add(file);
    }
    const input = shadow.querySelector('.post-folder');
    input.files = files.files;
    input.dispatchEvent(new Event('change'));
    shadow.querySelector('.folder-limit').value = '1';
    shadow.querySelector('.folder-start').click();
  });
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot.querySelector('.folder-resume').disabled === false);
  assert.deepEqual(await page.evaluate(() => window.postedNames), ['1.mp4']);
  await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.folder-resume').click();
    shadow.querySelector('.folder-start').click();
  });
  await page.waitForFunction(() => window.postedNames.length === 2);
  assert.deepEqual(await page.evaluate(() => window.postedNames), ['1.mp4', '2.mp4']);
});

test('media launcher labels its action and exposes expanded state', async () => {
  page = await openPage(browser, '<main><div class="MessageList" style="height:200px"></div></main>');
  await page.addScriptTag({ content: productionSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    const button = shadow.querySelector('.fab');
    const before = button.getAttribute('aria-expanded');
    button.click();
    const open = button.getAttribute('aria-expanded');
    shadow.querySelector('.close').click();
    return { before, open, closed: button.getAttribute('aria-expanded'), text: button.textContent.trim(), icon: !!button.querySelector('.fab-icon svg') };
  });
  assert.deepEqual(result, { before: 'false', open: 'true', closed: 'false', text: 'Abrir mídias', icon: true });
});

test('DOM scan finds ZIP attachments and shows file-type controls', async () => {
  page = await openPage(browser, `
    <meta charset="utf-8"><main><div class="MessageList" style="height:600px;overflow:auto">
      <div class="Message" data-mid="42"><div class="document-container" style="width:300px;height:80px">
        <a download="collection.zip" href="https://web.telegram.org/files/collection.zip">collection.zip</a>
      </div></div>
    </div></main>`);
  await page.addScriptTag({ content: batchSource });

  const result = await page.locator('#tel-batch-root').evaluate((host) => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.chip[data-filter="file"]').click();
    const tile = shadow.querySelector('.tile');
    return {
      badge: shadow.querySelector('.fab .count').textContent,
      fileFilterLabel: shadow.querySelector('.chip[data-filter="file"]').getAttribute('aria-label'),
      type: tile?.classList.contains('file'),
      name: tile?.querySelector('.caption').textContent,
      selected: tile?.getAttribute('aria-pressed'),
      downloadLabel: shadow.querySelector('.start').getAttribute('aria-label'),
    };
  });

  assert.equal(result.badge, '1');
  assert.equal(result.fileFilterLabel, 'Arquivos');
  assert.equal(result.type, true);
  assert.equal(result.name, 'collection.zip');
  assert.equal(result.selected, 'false');
});

test('video tiles use a compact grid cell when no cover is available', async () => {
  page = await openPage(browser, `
    <main><div class="MessageList" style="height:600px;overflow:auto">
      <div class="Message" data-mid="73"><div class="media-video-container" style="width:300px;height:220px">
        <video style="width:300px;height:220px" src="blob:https://web.telegram.org/test-video"></video>
      </div></div>
    </div></main>`);
  await page.addScriptTag({ content: batchSource });

  const result = await page.locator('#tel-batch-root').evaluate((host) => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    const tile = shadow.querySelector('.tile');
    return {
      type: tile?.classList.contains('video'),
      hasThumbnailImage: !!tile?.querySelector('img'),
      hasPlayIcon: !!tile?.querySelector('.ph svg'),
      fullRow: getComputedStyle(tile).gridColumn,
      downloadColor: getComputedStyle(shadow.querySelector('.start')).backgroundColor,
    };
  });

  assert.equal(result.type, true);
  assert.equal(result.hasThumbnailImage, false);
  assert.equal(result.hasPlayIcon, true);
  assert.notEqual(result.fullRow, "1 / -1");
  assert.equal(result.downloadColor, "rgba(0, 0, 0, 0)");
});

test('select visible selects items and enables the download button', async () => {
  page = await openPage(browser, `<main><div class="MessageList">
    <div class="Message" data-mid="44"><video style="width:200px;height:150px" src="https://web.telegram.org/video"></video></div>
  </div></main>`);
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.toggle-all').click();
    return {
      selected: shadow.querySelector('.tile').getAttribute('aria-pressed'),
      enabled: !shadow.querySelector('.start').disabled,
      selectText: shadow.querySelector('.toggle-all').textContent,
    };
  });
  assert.equal(result.selected, 'true');
  assert.equal(result.enabled, true);
  assert.match(result.selectText, /Limpar seleção/);
});

test('media library shows a continuous grid and keeps selections when scrolled', async () => {
  const messages = Array.from({ length: 12 }, (_, i) => `<div class="Message" data-mid="${i + 1}">
    <video style="width:150px;height:100px" src="https://web.telegram.org/video${i}"></video></div>`).join('');
  page = await openPage(browser, `<main><div class="MessageList" style="height:200px">${messages}</div></main>`);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.tile').click();
    const body = shadow.querySelector('.workspace-body');
    body.scrollTop = body.scrollHeight;
    return {
      count: shadow.querySelectorAll('.tile').length,
      scrolled: body.scrollTop > 0,
      pagination: !!shadow.querySelector('.media-pagination'),
      selected: shadow.querySelector('.tile').getAttribute('aria-pressed'),
    };
  });
  assert.deepEqual(result, { count: 12, scrolled: true, pagination: false, selected: 'true' });
});

test('idle refresh preserves the selection preview and switching chats clears it', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:200px">
    <div class="Message" data-mid="8"><video style="width:150px;height:100px" src="/video.mp4"></video></div>
  </div></main>`);
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.tile').click();
    shadow.querySelector('.preview').open = true;
  });
  await root.locator('.preview-list li').waitFor({ state: 'attached' });
  const result = await root.evaluate(host => {
    const shadow = host.shadowRoot;
    const preview = shadow.querySelector('.preview-list');
    const row = preview.firstElementChild;
    window.refresh();
    const retained = row === preview.firstElementChild;
    history.replaceState(null, '', '#another-chat');
    window.refresh();
    return { retained, cards: shadow.querySelectorAll('.tile').length, previews: preview.children.length };
  });
  assert.deepEqual(result, { retained: true, cards: 0, previews: 0 });
});

test('media wait offers additional durations and defaults to twelve seconds', async () => {
  page = await openPage(browser, '<main><div class="MessageList" style="height:200px"></div></main>');
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    const select = shadow.querySelector('.scan-wait');
    return { value: select.value, values: [...select.options].map(option => option.value) };
  });
  assert.equal(result.value, '12000');
  assert.ok(result.values.includes('5000'));
  assert.ok(result.values.includes('120000'));
});

test('the appearance follows the system and restores explicit light and dark choices', async () => {
  page = await openPage(browser, '<body style="background:#222831"><main><div class="MessageList" style="height:200px"></div></main></body>');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  const choice = root.getByRole('combobox', { name: 'Aparência' });
  const colors = () => root.evaluate(host => [
    getComputedStyle(host.shadowRoot.querySelector('.panel')).backgroundColor,
    getComputedStyle(document.querySelector('#tel-downloader-progress-bar-container')).backgroundColor,
    getComputedStyle(document.body).backgroundColor,
  ]);
  const dark = ['rgb(25, 27, 32)', 'rgb(25, 27, 32)', 'rgb(34, 40, 49)'];
  const light = ['rgb(246, 247, 249)', 'rgb(246, 247, 249)', 'rgb(34, 40, 49)'];
  assert.equal(await choice.inputValue(), 'system');
  assert.deepEqual(await colors(), dark);
  await choice.selectOption('light');
  assert.deepEqual(await colors(), light);
  await page.reload();
  await installScript(page);
  await page.addScriptTag({ content: batchSource });
  await root.locator('.fab').click();
  assert.equal(await choice.inputValue(), 'light');
  assert.deepEqual(await colors(), light);
  await choice.selectOption('dark');
  assert.deepEqual(await colors(), dark);
  await choice.selectOption('system');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.telAutoTheme === 'light');
  assert.deepEqual(await colors(), light);
});

test('panel typography and primary controls remain readable on narrow screens', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:200px">
    <div class="Message" data-mid="1"><video style="width:150px;height:100px" src="https://web.telegram.org/video"></video></div>
  </div></main>`);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    const panel = shadow.querySelector('.panel');
    const button = shadow.querySelector('.start');
    const folder = shadow.querySelector('.pick');
    const scan = shadow.querySelector('.rescan');
    const tile = shadow.querySelector('.tile .caption');
    return {
      width: panel.getBoundingClientRect().width,
      buttonHeight: button.getBoundingClientRect().height,
      buttonBottom: button.getBoundingClientRect().bottom,
      folderBottom: folder.getBoundingClientRect().bottom,
      cornerRadius: getComputedStyle(button).borderRadius,
      scanHeight: scan.getBoundingClientRect().height,
      textSize: parseFloat(getComputedStyle(tile).fontSize),
    };
  });
  assert.ok(result.width <= 360);
  assert.ok(result.buttonHeight >= 40);
  assert.ok(result.buttonBottom <= 640);
  assert.equal(result.folderBottom, result.buttonBottom);
  assert.equal(result.cornerRadius, '8px');
  assert.ok(result.scanHeight >= 38);
  assert.ok(result.textSize >= 14);
});

test('analysis settings can be opened by keyboard without hover', async () => {
  page = await openPage(browser, '<main><div class="MessageList" style="height:200px"></div></main>');
  await page.addScriptTag({ content: productionSource });
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.fab').click());
  const root = page.locator('#tel-batch-root');
  const toggle = root.locator('.scan-toggle');
  const settings = root.locator('.scan-settings');
  const before = await toggle.boundingBox();
  await toggle.focus();
  await page.keyboard.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await settings.isVisible(), true);
  assert.equal(await settings.getByRole('group', { name: 'Navegar no chat' }).count(), 0);
  assert.deepEqual(await toggle.boundingBox(), before);
  await page.keyboard.press('Tab');
  assert.equal(await settings.locator('.scan-direction').evaluate(el => el === el.getRootNode().activeElement), true);
});

test('wide layout keeps download action visible with expanded settings', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:200px">
    <div class="Message" data-mid="1"><video style="width:150px;height:100px" src="https://web.telegram.org/video"></video></div>
  </div></main>`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.scan-toggle').click();
    shadow.querySelector('.filter-toggle').click();
    const panel = shadow.querySelector('.panel').getBoundingClientRect();
    const action = shadow.querySelector('.start').getBoundingClientRect();
    shadow.querySelector('.tab-post').click();
    return {
      panelWidth: panel.width,
      actionBottom: action.bottom,
      postVisible: getComputedStyle(shadow.querySelector('.post-panel')).display !== 'none',
      downloadHidden: getComputedStyle(shadow.querySelector('.download-workspace')).display === 'none',
    };
  });
  assert.ok(result.panelWidth >= 500 && result.panelWidth <= 540);
  assert.ok(result.actionBottom <= 800);
  assert.equal(result.postVisible, true);
  assert.equal(result.downloadHidden, true);
});

test('clear filters restores the media list and displays the inventory summary', async () => {
  page = await openPage(browser, `<main><div class="MessageList"><div class="Message" data-mid="41">
    <video style="width:200px;height:150px" src="https://web.telegram.org/video"></video></div></div></main>`);
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    const toggle = shadow.querySelector('.filter-toggle');
    toggle.click();
    const extension = shadow.querySelector('.extension-filter');
    extension.value = 'inexistente';
    extension.dispatchEvent(new Event('input', { bubbles: true }));
    const badge = shadow.querySelector('.filter-count');
    const count = badge.textContent;
    const filtered = shadow.querySelectorAll('.tile').length;
    const emptyTitle = shadow.querySelector('.empty-title').textContent;
    shadow.querySelector('.reset-filters').click();
    return {
      filtered,
      emptyTitle,
      count,
      badgeHidden: badge.hidden,
      restored: shadow.querySelectorAll('.tile').length,
      ready: shadow.querySelector('.count-ready').textContent,
    };
  });
  assert.equal(result.filtered, 0);
  assert.equal(result.emptyTitle, 'Nenhuma mídia encontrada');
  assert.equal(result.count, '1');
  assert.equal(result.badgeHidden, true);
  assert.equal(result.restored, 1);
  assert.equal(result.ready, '1 pronto');
});

test('summary, status filter and caption editor respond to selection', async () => {
  page = await openPage(browser, `<main><div class="MessageList">
    <div class="Message" data-mid="44"><div class="text-content">Legenda original</div><video style="width:200px;height:150px" src="https://web.telegram.org/video"></video></div>
  </div></main>`);
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.tile').click();
    const editor = shadow.querySelector('.caption-editor textarea');
    const initial = editor.value;
    editor.value = 'Legenda revisada';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    const summary = shadow.querySelector('.batch-summary').textContent;
    shadow.querySelector('.organization').value = 'type';
    shadow.querySelector('.organization').dispatchEvent(new Event('change', { bubbles: true }));
    const organization = shadow.querySelector('.batch-summary').textContent;
    shadow.querySelector('.status-filter').value = 'error';
    shadow.querySelector('.status-filter').dispatchEvent(new Event('change', { bubbles: true }));
    return { initial, summary, organization, visible: shadow.querySelectorAll('.tile').length };
  });
  assert.equal(result.initial, 'Legenda original');
  assert.match(result.summary, /1 vídeo\b/);
  assert.match(result.organization, /Pasta escolhida/);
  assert.equal(result.visible, 0);
});

test('readiness filters update after a source changes without rescanning a quiet chat', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:280px">
    <div class="Message" data-mid="71"><video style="width:200px;height:100px" src="/arquivo.mp4"></video></div>
    <div class="Message" data-mid="72"><video id="changing" style="width:200px;height:100px" src="/playback.m3u8"></video></div>
  </div></main>`);
  await page.addScriptTag({ content: batchSource.replace(
    'const found = [];\n    const perMid',
    'if (readyPositions) window.readinessScans = (window.readinessScans || 0) + 1;\n    const found = [];\n    const perMid',
  ) });
  const root = page.locator('#tel-batch-root');
  const result = await root.evaluate(host => {
    const shadow = host.shadowRoot;
    const filter = shadow.querySelector('.status-filter');
    const count = value => {
      filter.value = value;
      filter.dispatchEvent(new Event('change'));
      return shadow.querySelectorAll('.tile').length;
    };
    shadow.querySelector('.fab').click();
    const ready = count('ready');
    const missing = count('no-source');
    window.refresh();
    const before = window.readinessScans;
    for (let i = 0; i < 5; i++) window.refresh();
    const quiet = window.readinessScans;
    document.querySelector('#changing').src = '/disponivel.mp4';
    window.refresh();
    return { ready, missing, before, quiet, after: window.readinessScans, readyAfter: count('ready') };
  });
  assert.deepEqual(result, { ready: 1, missing: 1, before: 1, quiet: 1, after: 2, readyAfter: 2 });
});

test('retry downloads a failed file while the error filter is active', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:240px">
    <div class="Message" data-mid="73"><div class="document-container" style="width:250px;height:60px">
      <a download="arquivo.zip" href="/arquivo.zip">arquivo.zip</a>
    </div></div>
  </div></main>`);
  await grantDownloadFolder(page);
  await page.evaluate(() => {
    window.attempts = 0;
    window.fetch = async () => ++window.attempts === 1 ? new Response(null, { status: 404 }) :
      response('application/zip', 'bytes 0-2/3');
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.tile').click();
  await root.locator('.start').click();
  await root.locator('.download-row-status').getByText('Falhou').waitFor();
  await root.locator('.status-filter').evaluate(input => {
    input.value = 'error';
    input.dispatchEvent(new Event('change'));
  });
  await root.locator('.retry-failed').click();
  await root.locator('.download-row-status').getByText('Salvo').waitFor();
  assert.deepEqual(await page.evaluate(() => window.downloadedFiles), ['arquivo.zip']);
});

test('preview shows selected caption and path, extension filter narrows files', async () => {
  page = await openPage(browser, `<meta charset="utf-8"><main><div class="MessageList" style="height:600px;overflow:auto">
    <div class="Message" data-mid="42"><div class="message-text">Aula 4</div>
      <div class="document-container" style="width:300px;height:80px"><a download="aula.zip" href="https://web.telegram.org/aula.zip">aula.zip</a></div>
    </div></div></main>`);
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.tile.file').click();
    shadow.querySelector('.preview').open = true;
  });
  await root.locator('.preview-list li').first().waitFor({ state: 'attached' });
  const result = await root.evaluate(host => {
    const shadow = host.shadowRoot;
    const preview = shadow.querySelector('.preview-list').textContent;
    const input = shadow.querySelector('.extension-filter');
    input.value = 'pdf';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return { preview, visible: shadow.querySelectorAll('.tile').length };
  });
  assert.match(result.preview, /aula\.zip/);
  assert.match(result.preview, /Aula 4/);
  assert.equal(result.visible, 0);
});

test('a video can be selected before its source is loaded', async () => {
  page = await openPage(browser, `<main><div class="MessageList"><div class="Message" data-mid="77">
    <video src="" style="width:200px;height:150px"><source src=""></video></div></div></main>`);
  await page.addScriptTag({ content: batchSource });
  const result = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    const tile = shadow.querySelector('.tile.video');
    tile.click();
    return { label: tile.querySelector('.availability').textContent, selected: tile.getAttribute('aria-pressed'), disabled: shadow.querySelector('.start').disabled };
  });
  assert.equal(result.label, '');
  assert.equal(result.selected, 'true');
  assert.equal(result.disabled, false);
  assert.equal(await page.locator('#tel-batch-root').locator('.review-videos').count(), 0);
});

test('video cover is not treated as a downloadable photo and becomes ready when video loads', async () => {
  page = await openPage(browser, `<main><div class="MessageList"><div class="Message" data-mid="77">
    <div class="media-video-container"><img src="https://web.telegram.org/cover.jpg" style="width:200px;height:150px"></div>
  </div></div></main>`);
  await page.addScriptTag({ content: batchSource });
  const initial = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    const tile = shadow.querySelector('.tile');
    return { isVideo: tile.classList.contains('video'), label: tile.querySelector('.availability').textContent };
  });
  assert.deepEqual(initial, { isVideo: true, label: '' });
  await page.evaluate(() => {
    document.querySelector('.media-video-container').innerHTML =
      '<video src="https://web.telegram.org/video" style="width:200px;height:150px"></video>';
  });
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.rescan').click());
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot.querySelector('.tile.video .availability')?.textContent === 'Pronto');
  assert.equal(await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelectorAll('.tile').length), 1);
});

test('analysis and folder preferences survive a new page', async () => {
  page = await openPage(browser, '<main><div class="MessageList" style="height:200px"></div></main>');
  await page.addScriptTag({ content: batchSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    for (const [selector, value] of [['.scan-direction', '-1'], ['.scan-wait', '30000'], ['.organization', 'type']]) {
      const input = shadow.querySelector(selector);
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  const prefs = await page.evaluate(() => localStorage.getItem('tel-batch-preferences-v1'));
  assert.deepEqual(JSON.parse(prefs), { direction: -1, pauseMs: 800, waitMs: 30000, organization: 'type' });
  await page.reload();
  await page.addScriptTag({ content: batchSource });
  const values = await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    return [shadow.querySelector('.scan-direction').value, shadow.querySelector('.scan-wait').value, shadow.querySelector('.organization').value];
  });
  assert.deepEqual(values, ['-1', '30000', 'type']);
});

test('scan button scrolls the Telegram message list and can stop the scan', async () => {
  const messages = Array.from({ length: 20 }, (_, i) => `<div style="height:80px">Mensagem ${i}</div>`).join("");
  page = await openPage(browser, `<main><div class="MessageList" style="height:120px;overflow:auto">${messages}</div></main>`);
  await page.evaluate(() => {
    const list = document.querySelector('.MessageList');
    list.scrollTop = 700;
    window.scanScrollTop = () => list.scrollTop;
  });
  await page.addScriptTag({ content: batchSource });
  const initialLabel = await page.locator('#tel-batch-root').evaluate((host) => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.rescan').click();
    return shadow.querySelector('.rescan').getAttribute('aria-label');
  });
  assert.equal(initialLabel, 'Parar análise');
  await page.waitForFunction(() => document.querySelector('#tel-batch-root')?.shadowRoot.querySelector('.root').classList.contains('scanning'));
  await page.waitForFunction(() => window.scanScrollTop() !== 700);

  const result = await page.locator('#tel-batch-root').evaluate((host) => {
    const shadow = host.shadowRoot;
    const position = window.scanScrollTop();
    const status = shadow.querySelector('.scan-status').textContent;
    if (shadow.querySelector('.root').classList.contains('scanning')) shadow.querySelector('.rescan').click();
    return { position, status };
  });
  assert.notEqual(result.position, 700);
  assert.equal(result.status, 'Analisando o chat…');
});

test('scroll uses the scrollable parent in the WebK layout', async () => {
  const messages = Array.from({ length: 20 }, (_, i) => `<div style="height:80px">Mensagem ${i}</div>`).join("");
  page = await openPage(browser, `<main><div id="scroller" style="height:120px;overflow-y:auto"><div class="bubbles-inner" style="height:120px;overflow:visible">${messages}</div></div></main>`);
  await page.evaluate(() => { document.querySelector('#scroller').scrollTop = 700; });
  await page.addScriptTag({ content: batchSource });
  await page.locator("#tel-batch-root").evaluate((host) => {
    host.shadowRoot.querySelector(".fab").click();
    host.shadowRoot.querySelector(".rescan").click();
  });
  await page.waitForFunction(() => document.querySelector("#scroller").scrollTop > 700);
  await page.locator("#tel-batch-root").evaluate((host) => host.shadowRoot.querySelector(".rescan").click());
});

test('WebK ignores a hidden MessageList and scrolls the visible chat', async () => {
  const messages = Array.from({ length: 20 }, () => '<div style="height:80px">Mensagem</div>').join('');
  page = await openPage(browser, `<main>
    <div class="MessageList" style="display:none;height:120px;overflow:auto">${messages}</div>
    <div id="webk-scroll" class="scrollable" style="height:120px;overflow-y:auto">
      <div class="bubbles-inner">${messages}</div>
    </div></main>`, '/k/');
  await page.evaluate(() => { document.querySelector('#webk-scroll').scrollTop = 700; });
  await page.addScriptTag({ content: batchSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.rescan').click();
  });
  await page.waitForFunction(() => document.querySelector('#webk-scroll').scrollTop > 700);
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.rescan').click());
});

test('WebK scrolls bubbles-scrollable instead of other scrollable panels', async () => {
  const content = Array.from({ length: 30 }, () => '<div style="height:80px">Mensagem</div>').join('');
  page = await openPage(browser, `<main style="display:flex;gap:10px">
    <div id="tabpanel-2" class="scrollable scrollable-y" style="width:200px;height:200px;overflow:auto">${content}</div>
    <div id="other" class="scrollable scrollable-y" style="width:200px;height:200px;overflow:auto">${content}</div>
    <div id="chat" class="scrollable scrollable-y bubbles-scrollable" style="width:200px;height:200px;overflow:auto"><div class="bubbles-inner">${content}</div></div>
  </main>`, '/k/');
  await page.evaluate(() => { document.querySelector('#chat').scrollTop = 412; });
  await page.addScriptTag({ content: batchSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.rescan').click();
  });
  await page.waitForFunction(() => document.querySelector('#chat').scrollTop > 412);
  const positions = await page.evaluate(() => ({
    chat: document.querySelector('#chat').scrollTop,
    other: document.querySelector('#other').scrollTop,
    sidebar: document.querySelector('#tabpanel-2').scrollTop,
  }));
  assert.ok(positions.chat > 412);
  assert.equal(positions.other, 0);
  assert.equal(positions.sidebar, 0);
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.rescan').click());
});

test('analysis finds media added when more chat messages load', async () => {
  const messages = Array.from({ length: 10 }, () => '<div style="height:80px">Mensagem</div>').join('');
  page = await openPage(browser, `<main><div class="scrollable" style="height:120px;overflow:auto"><div class="bubbles-inner">${messages}</div></div></main>`, '/k/');
  await page.evaluate(() => {
    const scroller = document.querySelector('.scrollable');
    scroller.scrollTop = 500;
    scroller.addEventListener('scroll', () => {
      if (scroller.dataset.loaded) return;
      scroller.dataset.loaded = 'yes';
      const post = document.createElement('div');
      post.className = 'bubble';
      post.dataset.mid = '300';
      post.innerHTML = '<div class="message-text">Aula nova</div><video src="https://web.telegram.org/video" style="width:200px;height:150px"></video>';
      document.querySelector('.bubbles-inner').append(post);
    });
  });
  await page.addScriptTag({ content: batchSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.rescan').click();
  });
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot.querySelector('.tile.video'));
  const text = await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.rescan').click();
    return host.shadowRoot.querySelector('.tile.video .caption').textContent;
  });
  assert.equal(text, 'Aula nova');
});

test('analysis scrolls despite a broken image in MessageList', async () => {
  const messages = Array.from({ length: 20 }, () => '<div style="height:80px">Mensagem</div>').join('');
  page = await openPage(browser, `<main><div id="scrollbox" class="MessageList" style="height:120px;overflow:auto"><img src="https://invalid.test/broken.jpg">${messages}</div></main>`);
  await page.evaluate(() => { document.querySelector('#scrollbox').scrollTop = 700; });
  await page.addScriptTag({ content: batchSource });
  await page.locator("#tel-batch-root").evaluate(host => {
    host.shadowRoot.querySelector(".fab").click();
    host.shadowRoot.querySelector(".rescan").click();
  });
  await page.waitForFunction(() => document.querySelector("#scrollbox").scrollTop > 700);
  await page.locator("#tel-batch-root").evaluate(host => host.shadowRoot.querySelector(".rescan").click());
});

test('analysis waits for visible video preloader before scrolling and finds loaded video', async () => {
  page = await openPage(browser, `<main><div class="bubbles-scrollable" style="width:300px;height:180px;overflow:auto">
    <div class="bubbles-inner"><div class="bubble" data-mid="567">
      <div class="media-video-container" style="width:200px;height:100px"><svg class="preloader-circular" style="width:40px;height:40px"></svg></div>
    </div><div style="height:1500px"></div></div></div></main>`, '/k/');
  await page.addScriptTag({ content: batchSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.rescan').click();
  });
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot.querySelector('.scan-status').textContent.includes('Aguardando'));
  assert.equal(await page.locator('.bubbles-scrollable').evaluate(el => el.scrollTop), 0);
  await page.evaluate(() => {
    const container = document.querySelector('.media-video-container');
    container.innerHTML = '<video src="https://web.telegram.org/video" style="width:200px;height:100px"></video>';
  });
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot.querySelector('.tile.video'));
  await page.waitForFunction(() => document.querySelector('.bubbles-scrollable').scrollTop > 0);
  await page.locator('#tel-batch-root').evaluate(host => host.shadowRoot.querySelector('.rescan').click());
});

test('whole-chat analysis finishes at quiet edges within the default wait budget', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:150px;overflow:auto">
    <div class="Message" data-mid="81"><video src="/ready.mp4" style="width:160px;height:80px"></video></div>
  </div></main>`);
  await page.evaluate(() => {
    window.elapsedScan = 0;
    const started = Date.now();
    Date.now = () => started + window.elapsedScan;
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => {
      if (delay === 800) {
        window.elapsedScan += delay;
        return original(fn, 0, ...args);
      }
      return original(fn, delay, ...args);
    };
  });
  await page.addScriptTag({ content: productionSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.rescan').click();
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.scan-status').textContent === 'Análise concluída.');
  assert.equal(await root.locator('.tile .availability').textContent(), 'Pronto');
  const simulatedMs = await page.evaluate(() => window.elapsedScan);
  assert.ok(simulatedMs >= 24000 && simulatedMs < 28000, `quiet scan waited ${simulatedMs} ms`);
});

test('analysis waits for more messages at the edge before the inactivity limit', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:120px;overflow:auto"><div style="height:600px">Chat</div></div></main>`);
  await page.evaluate(() => {
    document.querySelector('.MessageList').scrollTop = 9999;
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, delay >= 800 && delay < 1500 ? 20 : delay, ...args);
  });
  await page.addScriptTag({ content: batchSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.rescan').click();
  });
  await page.waitForTimeout(300);
  const running = await page.locator('#tel-batch-root').evaluate(host => {
    const root = host.shadowRoot;
    const active = root.querySelector('.root').classList.contains('scanning');
    root.querySelector('.rescan').click();
    return active;
  });
  assert.equal(running, true);
});

test('download revisits the selected message after analysis', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto">
    <div style="height:230px"></div>
    <div class="Message" data-mid="81" style="height:100px"><video id="late" style="width:200px;height:100px"></video></div>
    <div class="Message" data-mid="82" style="height:100px"><video style="width:200px;height:100px"></video></div>
    <div style="height:560px"></div>
  </div></main>`);
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => (now += 35000);
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, delay >= 250 && delay < 1500 ? 10 : delay, ...args);
    const chat = document.querySelector('.MessageList');
    let reachedEnd = false;
    chat.scrollBy = ({ top }) => {
      chat.scrollTop += top;
      for (const video of chat.querySelectorAll("video")) {
        video.style.display = chat.scrollTop < 320 ? "" : "none";
      }
      if (chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 1) reachedEnd = true;
      if (!reachedEnd || chat.scrollTop >= 320) return;
      const video = document.querySelector('#late');
      if (!video.src) video.src = 'https://web.telegram.org/stream/' + encodeURIComponent(JSON.stringify({
        location: { id: 81 }, fileName: 'aula.mp4', size: 2048,
      }));
    };
  });
  await page.addScriptTag({ content: productionSource });
  await grantDownloadFolder(page);
  const root = page.locator('#tel-batch-root');
  await root.evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.rescan').click();
  });
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.scan-status').textContent === 'Análise concluída.');
  await root.locator('.tile').first().click();
  await root.locator('.start').click();
  await root.locator('.tile.done').waitFor();
  const result = await root.evaluate(host => {
    const shadow = host.shadowRoot;
    return {
      labels: [...shadow.querySelectorAll('.tile.video .availability')].map(el => el.textContent),
      active: shadow.querySelector('.root').classList.contains('scanning'),
      status: shadow.querySelector('.scan-status').textContent,
    };
  });
  assert.deepEqual(result.labels, ['Baixado', '']);
  assert.equal(result.active, false);
  assert.doesNotMatch(result.status, /px|etapas|área/i);
});

test('download finds the selected video after older messages shift its saved position', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto;overflow-anchor:none">
    <div id="older" style="height:220px"></div>
    <div class="Message" data-mid="81" style="height:100px"><video style="width:200px;height:100px"></video></div>
    <div style="height:560px"></div>
  </div></main>`);
  await page.evaluate(() => {
    localStorage.setItem('tel-batch-preferences-v1', JSON.stringify({ direction: 1 }));
    let now = Date.now();
    Date.now = () => (now += 35000);
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, delay >= 250 && delay < 1500 ? 10 : delay, ...args);
    const chat = document.querySelector('.MessageList');
    const older = document.querySelector('#older');
    const video = chat.querySelector('video');
    let shifted = false;
    window.reviewOffsets = [];
    chat.scrollBy = ({ top }) => {
      chat.scrollTop += top;
      const atEnd = chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 1;
      if (!shifted && atEnd) {
        older.style.height = '920px';
        chat.scrollTop += 700;
        shifted = true;
      }
      const visible = Math.abs(chat.scrollTop - (shifted ? 880 : 180)) <= 160;
      video.style.display = visible ? '' : 'none';
      if (shifted && !atEnd) window.reviewOffsets.push(chat.scrollTop);
      if (shifted && visible) video.src = '/shifted.mp4';
    };
  });
  await page.addScriptTag({ content: productionSource });
  await grantDownloadFolder(page);
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.rescan').click();
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.scan-status').textContent === 'Análise concluída.');
  await root.locator('.tile').click();
  await root.locator('.start').click();
  await root.locator('.tile.done').waitFor();
  assert.deepEqual(await page.evaluate(() => window.reviewOffsets), [180, 880]);
});

test('download opens only the videos selected by the current filter', async () => {
  page = await openPage(browser, `<meta charset="utf-8"><main><div class="MessageList" style="height:150px;overflow:auto">
    <div class="Message" data-mid="71"><div class="text-content">Vídeo Alfa</div><video id="target" style="width:150px;height:100px"></video></div>
    <div style="height:350px"></div>
    <div class="Message" data-mid="72"><div class="text-content">Vídeo Beta</div><video style="width:150px;height:100px"></video></div>
    <div class="Message" data-mid="73"><video src="https://web.telegram.org/ready.mp4" style="width:150px;height:100px"></video></div>
  </div></main>`);
  await page.evaluate(() => {
    const chat = document.querySelector(".MessageList");
    window.reviewMoves = [];
    chat.scrollTop = 300;
    chat.scrollBy = ({ top }) => {
      chat.scrollTop += top;
      window.reviewMoves.push(chat.scrollTop);
      if (chat.scrollTop < 40) document.querySelector("#target").src = "https://web.telegram.org/alfa.mp4";
    };
  });
  await page.addScriptTag({ content: batchSource });
  await grantDownloadFolder(page);
  const root = page.locator("#tel-batch-root");
  await root.evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector(".fab").click();
    const status = shadow.querySelector(".status-filter");
    status.value = "pending";
    status.dispatchEvent(new Event("change"));
    const search = shadow.querySelector(".search");
    search.value = "Alfa";
    search.dispatchEvent(new Event("input"));
  });
  assert.equal(await root.locator(".tile").count(), 1);
  await root.locator(".tile").click();
  await root.locator(".start").click();
  await root.locator(".download-row-status").getByText("Salvo").waitFor();
  assert.equal(await root.locator(".tile").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.reviewMoves), [0]);
  await root.locator(".search").fill("");
  assert.equal(await root.locator(".tile .caption").first().textContent(), "Vídeo Beta");
});

test('the first scan recognizes a loaded player hidden behind its cover', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto">
    <div class="Message" data-mid="81"><div class="media-video-container">
      <img style="width:200px;height:100px" src="/poster.jpg">
      <video style="display:none" src="/ready.mp4"></video>
    </div></div>
  </div></main>`);
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['Pronto']);
  assert.equal(await root.locator('.review-videos').count(), 0);
});

test('Web A keeps the album position when a canvas placeholder becomes a small player', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto">
    <div class="Message" data-message-id="81">
      <div class="album-item"><div id="first-photo" class="media-inner" data-testid="message-photo" style="width:48px;height:72px">
        <canvas class="thumbnail" width="48" height="72"></canvas>
      </div></div>
      <div class="album-item"><div id="first-video" class="media-inner" data-testid="message-video" style="width:48px;height:72px">
        <canvas class="thumbnail" width="48" height="72"></canvas>
      </div></div>
      <div class="album-item"><div class="media-inner" data-testid="message-video">
        <video style="width:100px;height:100px" src="/already-ready.mp4"></video>
      </div></div>
    </div>
    <div class="Message" data-message-id="82"><video id="new-video" style="display:none" src="/new.mp4"></video></div>
  </div></main>`, '/a/');
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['', 'Pronto']);
  await root.locator('.tile').last().click();
  await page.evaluate(() => {
    const player = document.createElement('video');
    player.src = '/first-video.mp4';
    player.style.display = 'none';
    document.querySelector('#first-video').append(player);
    const photo = document.createElement('img');
    photo.src = '/album-photo.jpg';
    Object.assign(photo.style, { width: '48px', height: '72px' });
    document.querySelector('#first-photo').append(photo);
    document.querySelector('#new-video').style.display = 'block';
    window.refresh();
  });
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['Pronto', 'Pronto']);
  assert.equal(await root.locator('.tile').last().getAttribute('aria-pressed'), 'true');
});

test('whole-chat mode reaches older Web K messages when analysis starts at the latest message', async () => {
  page = await openPage(browser, `<div class="bubbles">
    <div class="bubbles-remover bubbles-inner" style="height:180px"><div class="bubble" data-mid="90">
      <video style="width:150px;height:100px" src="/outdated-chat.mp4"></video>
    </div></div>
    <div class="bubbles-scrollable" style="height:180px;overflow:auto">
      <div class="bubbles-inner">
        <div class="bubble" data-mid="81" style="height:100px"><video id="older-player" style="display:none" src="/older.mp4"></video></div>
        <div style="height:630px"></div>
        <div class="bubble" data-mid="82"><video style="width:150px;height:100px" src="/recent.mp4"></video></div>
      </div>
    </div>
  </div>`);
  await page.evaluate(() => {
    const chat = document.querySelector('.bubbles-scrollable');
    chat.scrollTop = chat.scrollHeight;
    chat.scrollBy = ({ top }) => {
      chat.scrollTop += top;
      document.querySelector('#older-player').style.display = chat.scrollTop < 100 ? '' : 'none';
      if (chat.scrollTop < 100) Object.assign(document.querySelector('#older-player').style, { width: '150px', height: '100px' });
    };
    let now = Date.now();
    Date.now = () => (now += 35000);
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, delay >= 250 && delay < 1500 ? 10 : delay, ...args);
  });
  await page.addScriptTag({ content: productionSource });
  const root = page.locator('#tel-batch-root');
  assert.equal(await root.locator('.scan-direction').inputValue(), '0');
  await root.locator('.fab').click();
  await root.locator('.rescan').click();
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.scan-status').textContent === 'Análise concluída.');
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['Pronto', 'Pronto']);
  assert.equal(await page.locator('.bubbles-scrollable').evaluate(element => element.scrollTop), 0);
});

test('batch saves ready files first, then opens selected videos including no-forwards', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:290px;overflow:auto">
    <div class="bubble" data-mid="81"><div class="attachment media-container"><span class="video-time">1:14</span>
      <img data-play="first" style="width:200px;height:80px" src="/first.jpg">
    </div></div>
    <div class="bubble" data-mid="82"><div class="attachment media-container"><span class="video-time">2:37</span>
      <img data-play="second" style="width:200px;height:80px" src="/second.jpg">
    </div></div>
    <div class="bubble no-forwards" data-mid="83"><div class="attachment media-container"><span class="video-time">2:37</span>
      <img data-play="no-forwards" style="width:200px;height:80px" src="/no-forwards.jpg">
    </div></div>
    <div class="bubble" data-mid="84"><video src="/already-ready.mp4" style="width:150px;height:80px"></video></div>
    <div class="bubble" data-mid="85"><div class="attachment media-container media-spoiler"><span class="video-time">2:37</span>
      <img data-play="spoiler" style="width:200px;height:80px" src="/spoiler.jpg">
    </div></div>
  </div></main>`);
  await page.evaluate(() => {
    window.viewerEvents = [];
    const original = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => original(callback, delay === 250 || delay === 200 ? 10 : delay, ...args);
    localStorage.setItem('tel-batch-preferences-v1', JSON.stringify({ waitMs: 2000 }));
    document.querySelector('main').addEventListener('click', ({ target }) => {
      const id = target.dataset.play;
      if (!id) return;
      if (id === 'first') window.readySavedBeforeOpening = window.downloadedFiles.length;
      viewerEvents.push('open ' + id);
      const viewer = document.createElement('div');
      viewer.className = 'media-viewer-whole active';
      viewer.innerHTML = '<div class="media-viewer-topbar"><div class="media-viewer-buttons"><button class="btn-icon" aria-label="Close">X</button></div></div>' +
        '<div class="media-viewer-movers"><div class="media-viewer-mover active" style="width:200px;height:100px"></div></div>';
      original(() => {
        const mover = viewer.querySelector('.media-viewer-mover');
        mover.innerHTML = '<div class="media-viewer-aspecter"><video style="width:200px;height:100px"></video></div>';
        mover.querySelector('video').src = '/' + id + '.mp4';
      }, 60);
      viewer.querySelector('button').onclick = () => { viewerEvents.push('close ' + id); viewer.remove(); };
      document.body.append(viewer);
    });
  });
  await page.addScriptTag({ content: batchSource });
  await grantDownloadFolder(page);
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.toggle-all').click();
  await root.locator('.start').click();
  await root.locator('.completion-report').waitFor();
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['Baixado', 'Baixado', 'Baixado', 'Baixado', 'Falhou']);
  assert.deepEqual(await page.evaluate(() => window.viewerEvents), [
    'open first', 'close first', 'open second', 'close second', 'open no-forwards', 'close no-forwards',
  ]);
  assert.ok(await page.evaluate(() => window.requests.some(request => request.url.endsWith('/no-forwards.mp4'))));
  assert.equal(await page.evaluate(() => window.readySavedBeforeOpening), 2);
  assert.match(await root.locator('.download-row-error').filter({ hasText: 'spoiler' }).textContent(), /Revele-o no Telegram/);
});

const reviewWithOpenViewer = async (knownViewer) => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:275px;overflow:auto">
    <div class="bubble" data-mid="81"><div class="media-container"><span class="video-time">2:14</span>
      <img id="review-origin" style="width:200px;height:80px" src="/first.jpg">
    </div></div>
    <div class="bubble" data-mid="82"><div class="media-container"><span class="video-time">2:15</span>
      <img id="review-next" style="width:200px;height:80px" src="/second.jpg">
    </div></div>
  </div></main>`);
  await page.evaluate(() => {
    const original = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => original(callback, delay === 250 || delay === 200 ? 10 : delay, ...args);
    window.openReviewViewer = (origin, mid) => {
      const root = document.createElement('div');
      root.className = 'media-viewer-whole active';
      root.innerHTML = '<div class="media-viewer-topbar"><button aria-label="Close">x</button></div>' +
        '<div class="media-viewer-mover"><video class="ckin__video" style="width:200px;height:80px"></video></div>';
      root.querySelector('video').src = '/' + mid + '.mp4';
      root.querySelector('button').onclick = () => root.remove();
      document.body.append(root);
      window.appMediaViewer = { wholeDiv: root, target: { element: origin, mid },
        content: { mover: root.querySelector('.media-viewer-mover') },
        videoPlayer: { video: root.querySelector('video') } };
    };
    document.querySelector('#review-origin').addEventListener('click', event => openReviewViewer(event.currentTarget, 81));
    document.querySelector('#review-next').addEventListener('click', event => openReviewViewer(event.currentTarget, 82));
  });
  await page.addScriptTag({ content: batchSource });
  await grantDownloadFolder(page);
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await page.evaluate(known => openReviewViewer(known ? document.querySelector('#review-origin') : null, known ? 81 : 999), knownViewer);
  await root.locator('.toggle-all').click();
  await root.locator('.start').click();
  if (!knownViewer) {
    await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
      .querySelector('.scan-status').textContent.includes('Aguardando o visualizador'));
    assert.equal(await root.locator('.tile.done').count(), 0);
    assert.equal(await page.locator('.media-viewer-whole').count(), 1);
    await page.locator('.media-viewer-whole button').click();
  }
  await root.locator('.completion-report').waitFor();
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['Baixado', 'Baixado']);
  assert.equal(await page.locator('.media-viewer-whole').count(), 0);
};

test('download closes an identified viewer and continues automatically', () => reviewWithOpenViewer(true));
test('download resumes automatically when an unrelated viewer is closed', () => reviewWithOpenViewer(false));

test('opening a known pending video directly updates its card without a retry click', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto">
    <div class="bubble" data-mid="81"><div class="attachment media-container"><span class="video-time">1:14</span>
      <img id="direct-cover" style="width:200px;height:80px" src="/cover.jpg">
    </div></div>
  </div></main>`);
  await page.evaluate(() => {
    document.querySelector('#direct-cover').addEventListener('click', () => {
      const viewer = document.createElement('div');
      viewer.className = 'media-viewer-whole active';
      viewer.innerHTML = '<div class="media-viewer-movers"><div class="media-viewer-mover active" style="width:200px;height:100px"></div></div>';
      document.body.append(viewer);
      setTimeout(() => {
        viewer.insertAdjacentHTML('beforeend',
          '<div class="ckin__player"><video class="ckin__video" style="width:200px;height:100px"></video></div>');
        viewer.querySelector('.ckin__video').setAttribute('src', 'stream/' + encodeURIComponent(JSON.stringify({
          dcId: 1, location: { _: 'inputDocumentFileLocation', id: '9123456789012345678' },
          size: 1048576, mimeType: 'video/mp4', fileName: 'Aula 100% concluída.mp4',
        })));
      }, 350);
    });
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  assert.equal(await root.locator('.tile .availability').textContent(), '');
  await page.locator('#direct-cover').click();
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.tile .availability').textContent === 'Pronto');
  assert.equal(await root.locator('.tile .caption').textContent(), 'Aula 100% concluída.mp4');
  assert.equal(await page.locator('.media-viewer-whole').count(), 1);
});

test('a stream already playing updates the exact Web K message, even with another slide mounted', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:240px;overflow:auto">
    <div class="bubble" data-mid="81"><div class="attachment media-container"><span class="video-time">1:14</span>
      <img id="origin-a" style="width:200px;height:80px" src="/cover-a.jpg">
    </div></div>
    <div class="bubble" data-mid="82"><div class="attachment media-container"><span class="video-time">1:14</span>
      <img id="origin-b" style="width:200px;height:80px" src="/cover-b.jpg">
    </div></div>
  </div></main><div class="media-viewer-whole active">
    <div class="media-viewer-mover active"><video class="ckin__video" src="/wrong.mp4" style="width:200px;height:80px"></video></div>
    <div id="current-mover" class="media-viewer-mover active"><video class="ckin__video" style="width:200px;height:80px"></video></div>
  </div>`);
  await page.evaluate(() => {
    window.appMediaViewer = {
      wholeDiv: document.querySelector('.media-viewer-whole'),
      target: { element: document.querySelector('#origin-b') },
      content: { mover: document.querySelector('#current-mover') },
    };
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['', '']);
  await page.evaluate(() => {
    const video = document.querySelector('#current-mover video');
    video.setAttribute('src', 'stream/' + encodeURIComponent(JSON.stringify({
      location: { id: '9123456789012345678' }, fileName: 'Segundo vídeo.mp4',
    })));
    video.dispatchEvent(new Event('playing'));
  });
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['', 'Pronto']);
  assert.equal(await root.locator('.tile').last().locator('.caption').textContent(), 'Segundo vídeo.mp4');
});

test('playing the video during analysis still updates the original pending card', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto">
    <div class="bubble" data-mid="81"><div class="media-container"><span class="video-time">1:14</span>
      <img id="play-during-scan" style="width:200px;height:80px" src="/cover.jpg">
    </div></div>
  </div></main>`);
  await page.evaluate(() => {
    document.querySelector('#play-during-scan').addEventListener('click', ({ isTrusted }) => {
      if (!isTrusted) return;
      const viewer = document.createElement('div');
      viewer.className = 'media-viewer-whole active';
      viewer.innerHTML = '<video class="ckin__video" src="/active-scan.mp4" style="width:200px;height:100px"></video>';
      document.body.append(viewer);
    });
  });
  await page.addScriptTag({ content: productionSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.rescan').click();
  await root.locator('.tile.video').waitFor();
  assert.equal(await root.locator('.rescan').getAttribute('aria-label'), 'Parar análise');
  await page.locator('#play-during-scan').click();
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.tile .availability').textContent === 'Pronto');
  await root.locator('.rescan').click();
});

test('an inline player merges an imported stream with its original pending card', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto">
    <div class="bubble" data-mid="81"><div class="text-content">Legenda original</div>
      <div id="inline-video-box" class="media-container"><span class="video-time">1:14</span>
        <img style="width:200px;height:80px" src="/cover.jpg">
      </div></div>
  </div></main>`);
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await page.evaluate(() => {
    window.sameStream = 'stream/' + encodeURIComponent(JSON.stringify({
      location: { id: '8123456789012345678' }, fileName: 'Vídeo importado.mp4',
    }));
    const viewer = document.createElement('div');
    viewer.className = 'media-viewer-whole active';
    viewer.innerHTML = '<video class="ckin__video" style="width:200px;height:100px"></video>';
    viewer.querySelector('video').setAttribute('src', window.sameStream);
    document.body.append(viewer);
    window.refresh();
  });
  await root.locator('.use-open-video').click();
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['Pronto', '']);
  await root.locator('.tile').first().click();
  await page.evaluate(() => {
    document.querySelector('.media-viewer-whole').remove();
    const player = document.createElement('video');
    player.className = 'ckin__video';
    player.style.cssText = 'width:200px;height:100px';
    player.setAttribute('src', window.sameStream);
    document.querySelector('#inline-video-box').append(player);
    player.dispatchEvent(new Event('playing'));
  });
  assert.equal(await root.locator('.tile').count(), 1);
  assert.equal(await root.locator('.tile .availability').textContent(), 'Pronto');
  assert.equal(await root.locator('.tile .caption').textContent(), 'Legenda original');
  assert.equal(await root.locator('.tile').getAttribute('aria-pressed'), 'true');
});

test('the active Web K player resolves a replaced chat bubble by message and peer', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:240px;overflow:auto">
    <div class="bubble" data-mid="81" data-peer-id="-1200"><div class="attachment media-container">
      <span class="video-time">1:14</span><img style="width:200px;height:80px" src="/cover-a.jpg">
    </div></div>
    <div class="bubble" data-mid="82" data-peer-id="-1200"><div class="attachment media-container">
      <span class="video-time">1:14</span><img style="width:200px;height:80px" src="/cover-b.jpg">
    </div></div></div></main>`, '/k/#-1200');
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await page.evaluate(() => {
    const viewer = document.createElement('div');
    viewer.className = 'media-viewer-whole active';
    viewer.innerHTML = '<div class="media-viewer-mover"><video class="ckin__video" style="width:200px;height:80px"></video></div>';
    document.body.append(viewer);
    const video = viewer.querySelector('video');
    video.setAttribute('src', 'stream/' + encodeURIComponent(JSON.stringify({
      location: { id: '8123456789012345678' }, fileName: 'Vídeo da mensagem substituída.mp4',
    })));
    const bubble = document.querySelector('[data-mid="82"]');
    const oldCover = bubble.querySelector('img');
    bubble.replaceWith(bubble.cloneNode(true));
    window.appMediaViewer = {
      wholeDiv: viewer,
      target: { mid: 82, peerId: -1300, element: oldCover },
      content: { mover: viewer.firstElementChild },
      videoPlayer: { video },
    };
    video.dispatchEvent(new Event('playing'));
  });
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['', '']);
  assert.match(await root.locator('.player-status').textContent(), /Fonte disponível/);
  await page.evaluate(() => {
    window.appMediaViewer.target.peerId = -1200;
    window.appMediaViewer.videoPlayer.video.dispatchEvent(new Event('playing'));
  });
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['', 'Pronto']);
  assert.equal(await root.locator('.tile').last().locator('.caption').textContent(), 'Vídeo da mensagem substituída.mp4');
  assert.equal(await root.locator('.player-status').textContent(), 'Vídeo identificado na biblioteca.');
});

test('an already open Web K stream can be added once and saved through the batch download', async () => {
  const source = 'stream/' + encodeURIComponent(JSON.stringify({
    dcId: 1, location: { _: 'inputDocumentFileLocation', id: '9123456789012345678' },
    size: 3, mimeType: 'video/mp4', fileName: 'Vídeo 100%.mp4',
  }));
  page = await openPage(browser, `<meta charset="utf-8"><main><div class="MessageList" style="height:180px">
    <div class="bubble" data-mid="81">Mensagem do chat</div>
    </div></main><div class="media-viewer-whole active"><div class="ckin__player">
      <video class="ckin__video" playsinline="true" autoplay src="${source}" style="width:200px;height:100px"></video>
    </div></div>`);
  await page.evaluate(() => {
    window.batchFiles = {};
    const folder = {
      name: 'Destino',
      queryPermission: async () => 'granted',
      getDirectoryHandle: async () => folder,
      getFileHandle: async (name, options) => {
        if (!options?.create) throw new DOMException('Not found', 'NotFoundError');
        return { createWritable: async () => ({
          write: async bytes => { window.batchFiles[name] = await new Blob([bytes]).text(); },
          close: async () => {},
          abort: async () => {},
        }) };
      },
    };
    window.showDirectoryPicker = async () => folder;
  });
  await page.addScriptTag({ content: productionSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.use-open-video').click();
  await page.evaluate(() => window.refresh());
  assert.equal(await root.locator('.use-open-video').isVisible(), false);
  assert.equal(await root.locator('.tile').count(), 1);
  assert.equal(await root.locator('.tile .availability').textContent(), 'Pronto');
  await root.locator('.tile').click();
  await root.locator('.start').click();
  await page.waitForFunction(() => window.batchFiles['Vídeo 100%.mp4'] === 'abc');
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.tile .availability').textContent === 'Baixado');
  assert.equal(await page.evaluate(() => window.requests[0].url), new URL(source, 'https://web.telegram.org/k/').href);
});

test('download refreshes an expired Web K source and keeps the player open for all file ranges', async () => {
  page = await openPage(browser, `<main><div class="bubbles-scrollable" style="height:220px;overflow:auto">
    <div class="bubbles-inner"><div class="bubble" data-mid="81"><div class="media-video-container">
      <video src="/k/expired.mp4" style="width:200px;height:100px"></video>
    </div></div></div>
  </div></main>`);
  await grantDownloadFolder(page);
  await page.evaluate(() => {
    const chunkSize = 512 * 1024;
    const size = chunkSize + 3;
    const stream = 'stream/' + encodeURIComponent(JSON.stringify({
      location: { id: '9123456789012345678' }, size, mimeType: 'video/mp4', fileName: 'Vídeo.mp4',
    }));
    const origin = document.querySelector('.media-video-container video');
    origin.onclick = () => {
      const viewer = document.createElement('div');
      viewer.className = 'media-viewer-whole active';
      viewer.innerHTML = '<div class="media-viewer-topbar"><button aria-label="Close">Close</button></div>' +
        '<div class="media-viewer-mover"><video class="ckin__video" style="width:200px;height:100px"></video></div>';
      const video = viewer.querySelector('video');
      video.src = stream;
      viewer.querySelector('button').onclick = () => viewer.remove();
      document.body.append(viewer);
      window.appMediaViewer = { wholeDiv: viewer, target: { element: origin, mid: 81 },
        content: { mover: viewer.querySelector('.media-viewer-mover') }, videoPlayer: { video } };
    };
    window.fetch = async (url, options) => {
      const range = options?.headers?.Range;
      requests.push(range);
      if (url.endsWith('/expired.mp4')) return new Response(null, { status: 404 });
      if (!document.querySelector('.media-viewer-whole')) return new Response(null, { status: 410 });
      const match = range.match(/^bytes=(\d+)-(\d+)$/);
      if (!match) return new Response(null, { status: 416 });
      const start = Number(match[1]);
      const end = Math.min(size - 1, Number(match[2]));
      return response('video/mp4', `bytes ${start}-${end}/${size}`, new Uint8Array(end - start + 1));
    };
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.tile.video').click();
  await root.locator('.start').click();
  await root.locator('.completion-report').waitFor();
  assert.equal(await root.locator('.download-row-status').textContent(), 'Salvo');
  assert.deepEqual(await page.evaluate(() => window.downloadedFiles), ['Vídeo.mp4', 'Vídeo.txt']);
  assert.deepEqual(await page.evaluate(() => window.requests), ['bytes=0-524287', 'bytes=0-524287', 'bytes=524288-524290']);
  assert.equal(await page.locator('.media-viewer-whole').count(), 0);
});

for (const mode of ['sem player', 'com player', 'com falha do cache']) {
  test(`download prioritizes the cached Web K document (${mode})`, async () => {
    page = await openPage(browser, `<main><div class="MessageList" style="height:220px">
      <div class="bubble no-forwards" data-mid="81"><div class="media-container"><span class="video-time">1:14</span>
        <img src="/capa.jpg" style="width:200px;height:100px">
        ${mode === 'sem player' ? '' : '<video src="/player.mp4" style="width:200px;height:100px"></video>'}
      </div></div>
    </div></main>`);
    await grantDownloadFolder(page);
    await page.evaluate(cacheFails => {
      window.lookups = [];
      window.opens = 0;
      document.querySelector('main img').onclick = () => window.opens++;
      window.appImManager = { chat: { peerId: -123 } };
      window.apiManagerProxy = { getMessageByPeer(peer, mid) {
        window.lookups.push([peer, mid]);
        return { mid, media: { _: 'messageMediaDocument', document: {
          id: '9123456789012345678', dc_id: 1, access_hash: '10', file_reference: new Uint8Array([6, 8]),
          size: 6, mime_type: 'video/mp4', file_name: 'Aula.mp4',
        } } };
      } };
      window.fetch = async (url, options) => {
        const range = options.headers.Range;
        if (url.endsWith('/player.mp4')) {
          requests.push({ range, player: true });
          return response('video/mp4', 'bytes 0-2/3');
        }
        const filename = new URL(url).pathname.split('/').pop();
        const descriptor = JSON.parse(decodeURIComponent(filename));
        requests.push({ descriptor, range });
        if (cacheFails) return new Response(null, { status: 503 });
        if (range === 'bytes=0-') return response('video/mp4', 'bytes 0-2/6');
        if (range === 'bytes=3-') return response('video/mp4', 'bytes 3-5/6', 'def');
        return new Response(null, { status: 416 });
      };
    }, mode === 'com falha do cache');
    await page.addScriptTag({ content: batchSource });
    const root = page.locator('#tel-batch-root');
    await root.locator('.fab').click();
    await root.locator('.tile.video').click();
    await root.locator('.start').click();
    await root.locator('.download-row-status').getByText('Salvo').waitFor();
    const result = await page.evaluate(() => ({ opens, lookups, requests, downloadedFiles }));
    assert.equal(result.opens, 0);
    assert.deepEqual(result.lookups, [[-123, 81]]);
    assert.deepEqual(result.requests[0].descriptor.location.file_reference, [6, 8]);
    if (mode === 'com falha do cache') {
      assert.deepEqual(result.downloadedFiles, ['video_81.mp4', 'video_81.txt']);
      assert.equal(result.requests[0].range, 'bytes=0-');
      assert.deepEqual(result.requests.slice(1), [{ range: 'bytes=0-524287', player: true }]);
    } else {
      assert.deepEqual(result.downloadedFiles, ['Aula.mp4', 'Aula.txt']);
      assert.deepEqual(result.requests.map(request => request.range), ['bytes=0-', 'bytes=3-']);
    }
  });
}

test('download activates the Telegram Web A frame and saves its inline player', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:180px;overflow:auto">
    <div class="Message" data-message-id="81"><div data-testid="message-video" style="height:90px;width:180px">
      <canvas class="thumbnail"></canvas>
    </div></div>
  </div></main>`, '/a/');
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => (now += 35000);
    const original = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => original(callback, delay === 250 ? 10 : delay, ...args);
    document.querySelector('[data-testid="message-video"]').addEventListener('click', event => {
      const video = document.createElement('video');
      video.src = '/inline.mp4';
      event.currentTarget.append(video);
    });
  });
  await page.addScriptTag({ content: batchSource });
  await grantDownloadFolder(page);
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  assert.equal(await root.locator('.tile .availability').textContent(), '');
  await root.locator('.tile').click();
  await root.locator('.start').click();
  await root.locator('.tile.done').waitFor();
  assert.equal(await root.locator('.tile .availability').textContent(), 'Baixado');
});

test('opening a video changes only its original card', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:260px;overflow:auto">
    <div class="Message" data-mid="81"><div class="media-video-container">
      <img id="target-cover" style="width:200px;height:100px" src="/target.jpg">
    </div></div>
    <div class="Message" data-mid="82"><div class="media-video-container">
      <img id="other-cover" style="width:200px;height:100px" src="/other.jpg">
    </div></div>
  </div></main>`);
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => (now += 35000);
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, delay === 250 ? 10 : delay, ...args);
    document.querySelector('main').addEventListener('click', ({ target, isTrusted }) => {
      if (!isTrusted || !target.matches('.media-video-container img')) return;
      const viewer = document.createElement('div');
      viewer.className = 'media-viewer-whole';
      viewer.innerHTML = '<div class="media-viewer-movers"><div class="media-viewer-aspecter">' +
        '<video style="width:200px;height:100px"></video></div></div>';
      viewer.querySelector('video').src = '/' + target.id + '.mp4';
      document.body.append(viewer);
    });
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.tile').first().click();
  await page.locator('#other-cover').click();
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelectorAll('.tile .availability')[1].textContent === 'Pronto');
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['', 'Pronto']);
  await page.locator('.media-viewer-whole').evaluate(viewer => viewer.remove());
  await page.locator('#target-cover').click();
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.scan-status').textContent === 'Vídeo pronto.');
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot
    .querySelector('.tile .availability').textContent === 'Pronto');
  assert.deepEqual(await root.locator('.tile .availability').allTextContents(), ['Pronto', 'Pronto']);
});

test('automatic download never opens a folder picker without prior permission', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:200px;overflow:auto">
    <div class="Message" data-mid="44"><video style="width:200px;height:150px" src="https://web.telegram.org/video"></video></div></div></main>`);
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => (now += 35000);
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, delay >= 800 && delay < 1500 ? 5 : delay, ...args);
    window.pickerCalls = 0;
    window.showDirectoryPicker = () => { window.pickerCalls++; throw new Error('Unexpected picker'); };
  });
  await page.addScriptTag({ content: productionSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    const auto = shadow.querySelector('.auto-download');
    auto.checked = true;
    auto.dispatchEvent(new Event('change', { bubbles: true }));
    shadow.querySelector('.rescan').click();
  });
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot.querySelector('.scan-status').textContent.includes('escolha e autorize'));
  assert.equal(await page.evaluate(() => window.pickerCalls), 0);
});

test('automatic download saves ready items even when filtered out', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:200px;overflow:auto">
    <div class="Message" data-mid="44"><video style="width:200px;height:150px" src="https://web.telegram.org/video"></video></div></div></main>`);
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => (now += 35000);
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, delay >= 800 && delay < 1500 ? 10 : delay, ...args);
    window.autoSaved = [];
    const directory = () => ({
      name: 'Destination',
      queryPermission: async () => 'granted',
      getDirectoryHandle: async () => directory(),
      getFileHandle: async (name, options) => {
        if (!options?.create) throw new DOMException('Not found', 'NotFoundError');
        return { createWritable: async () => ({
          write: async () => {}, close: async () => { window.autoSaved.push(name); }, abort: async () => {},
        }) };
      },
    });
    window.showDirectoryPicker = async () => directory();
  });
  await page.addScriptTag({ content: productionSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.fab').click();
    shadow.querySelector('.pick').click();
  });
  await page.waitForFunction(() => document.querySelector('#tel-batch-root').shadowRoot.querySelector('.dir span').textContent === 'Destination');
  await page.locator('#tel-batch-root').evaluate(host => {
    const shadow = host.shadowRoot;
    shadow.querySelector('.chip[data-filter="photo"]').click();
    const auto = shadow.querySelector('.auto-download');
    auto.checked = true;
    auto.dispatchEvent(new Event('change', { bubbles: true }));
    shadow.querySelector('.rescan').click();
  });
  await page.waitForFunction(() => window.autoSaved.length > 0);
  assert.match((await page.evaluate(() => window.autoSaved))[0], /\.mp4$/);
});

test('batch download skips Telegram hashtags and keeps real attachments in the same chat', async () => {
  page = await openPage(browser, `<main><div class="MessageList" style="height:400px">
    <div class="Message" data-mid="40"><div class="attachment" style="width:300px;height:55px">
      <a href="tg://search_hashtag?hashtag=Doc001">#Doc001</a>
    </div></div>
    <div class="Message" data-mid="41"><div class="document-container" style="width:300px;height:55px">
      <a href="#Doc002">#Doc002</a>
    </div></div>
    <div class="Message" data-mid="42"><div class="document-container" style="width:300px;height:55px"
      data-download-url="files/arquivo.zip" data-file-name="arquivo.zip">
      <a href="tg://search_hashtag?hashtag=Doc003">#Doc003</a>
    </div></div>
  </div></main>`);
  await grantDownloadFolder(page);
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  assert.equal(await root.locator('.tile').count(), 1);
  await root.locator('.tile').click();
  await root.locator('.start').click();
  await root.locator('.download-row-status').getByText('Salvo').waitFor();
  assert.deepEqual(await page.evaluate(() => window.downloadedFiles), ['arquivo.zip']);
  assert.deepEqual(await page.evaluate(() => window.requests.map(request => request.url)),
    ['https://web.telegram.org/k/files/arquivo.zip']);
});

test('batch saves a video after the browser refuses its original filename', async () => {
  const stream = 'stream/' + encodeURIComponent(JSON.stringify({
    location: { id: '12345' }, size: 3, mimeType: 'video/mp4', fileName: 'CON.mp4',
  }));
  page = await openPage(browser, `<main><div class="MessageList" style="height:280px">
    <div class="Message" data-mid="99"><div class="text-content">CON</div>
      <video src="${stream}" style="width:200px;height:90px"></video></div>
  </div></main>`);
  await page.evaluate(() => {
    window.attemptedNames = [];
    window.savedByName = {};
    const folder = (path = '') => ({
      name: 'Destino',
      queryPermission: async () => 'granted',
      getDirectoryHandle: async name => folder(path + name + '/'),
      getFileHandle: async (name, options) => {
        window.attemptedNames.push(name);
        if (name === '_CON.mp4') throw new TypeError('Name is not allowed.');
        if (!options?.create) throw new DOMException('Not found', 'NotFoundError');
        const parts = [];
        return { createWritable: async () => ({
          write: async bytes => parts.push(bytes),
          close: async () => { window.savedByName[path + name] = await new Blob(parts).text(); },
          abort: async () => {},
        }) };
      },
    });
    window.showDirectoryPicker = async () => folder();
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.tile.video').click();
  await root.locator('.start').click();
  await root.locator('.download-row-status').getByText('Salvo').waitFor();
  assert.equal(await root.locator('.download-row-name').textContent(), 'video_99.mp4');
  assert.deepEqual(await page.evaluate(() => window.savedByName), {
    'video_99.mp4': 'abc',
    'video_99.txt': 'CON',
  });
  assert.ok(await page.evaluate(() => window.attemptedNames.includes('_CON.mp4') && !window.attemptedNames.includes('CON.mp4')));
});

for (const failure of ['subfolder', 'writable', 'caption', 'destination']) {
  test(`batch handles a missing ${failure} while saving an attachment`, async () => {
    page = await openPage(browser, `<main><div class="MessageList" style="height:280px">
      <div class="Message" data-mid="99"><div class="text-content">Legendas</div>
        <div class="document-container" style="width:250px;height:70px"><a download="aula.zip" href="/aula.zip">aula.zip</a></div></div>
    </div></main>`);
    await page.evaluate(failure => {
      window.savedFiles = {};
      const missing = () => new DOMException('A requested file or directory could not be found at the time an operation was processed.', 'NotFoundError');
      const folder = (path = '') => ({
        name: 'Destino',
        queryPermission: async () => 'granted',
        getDirectoryHandle: async name => {
          if (failure === 'subfolder' || failure === 'destination') throw missing();
          return folder(path + name + '/');
        },
        getFileHandle: async (name, options) => {
          const key = path + name;
          if (!options?.create && !(key in window.savedFiles)) throw missing();
          if (failure === 'destination' || (failure === 'caption' && name.endsWith('.txt'))) throw missing();
          return { getFile: async () => new Blob([window.savedFiles[key] || '']), createWritable: async () => {
            const parts = [];
            return {
              write: async data => parts.push(data),
              close: async () => {
                if (failure === 'writable' && path) throw missing();
                window.savedFiles[key] = await new Blob(parts).text();
              },
              abort: async () => {},
            };
          } };
        },
      });
      window.showDirectoryPicker = async () => folder();
    }, failure);
    await page.addScriptTag({ content: batchSource });
    const root = page.locator('#tel-batch-root');
    await root.locator('.fab').click();
    await root.locator('.tile.file').click();
    await root.locator('.start').click();
    if (failure === 'destination') {
      await root.locator('.download-row-status').getByText('Falhou').waitFor();
      assert.match(await root.locator('.download-row-error').textContent(), /Escolha a pasta novamente/);
      assert.deepEqual(await page.evaluate(() => window.savedFiles), {});
    } else {
      await root.locator('.download-row-status').getByText('Salvo').waitFor();
      if (failure === 'caption') {
        assert.match(await root.locator('.download-row-error').textContent(), /Não foi possível gravar a legenda/);
        assert.deepEqual(await page.evaluate(() => window.savedFiles), { 'Chat - Chat/Legendas/Arquivos/aula.zip': 'abc' });
      } else {
        assert.match(await root.locator('.download-row-error').textContent(), /Salvo diretamente na pasta escolhida/);
        assert.deepEqual(await page.evaluate(() => window.savedFiles), { 'file_99.bin': 'abc', 'file_99.legenda.txt': 'Legendas' });
      }
      assert.equal(await page.evaluate(() => window.requests.length), failure === 'writable' ? 2 : 1);
    }
  });
}

test('videos and sidecars are always saved together, even with the old per-post preference', async () => {
  const stream = 'stream/' + encodeURIComponent(JSON.stringify({
    location: { id: '7123456' }, size: 3, mimeType: 'video/mp4', fileName: 'telegram.mp4',
  }));
  page = await openPage(browser, `<meta charset="utf-8"><main><div class="MessageList" style="height:280px">
    <div class="Message" data-mid="91"><div class="text-content">01 - Introdução<br>Nota da aula</div>
      <video style="width:200px;height:90px" src="${stream}"></video></div>
    <div class="Message" data-mid="92">
      <video style="width:200px;height:90px" src="/aula2.mp4"></video></div>
  </div></main>`);
  await page.evaluate(() => {
    window.subfolderCalls = 0;
    window.courseFiles = {};
    localStorage.setItem('tel-batch-preferences-v1', JSON.stringify({ organization: 'post' }));
    window.showDirectoryPicker = async () => ({
      name: 'Curso de Exemplo', queryPermission: async () => 'granted',
      getDirectoryHandle: async () => { window.subfolderCalls++; throw new Error('Unexpected subfolder'); },
      getFileHandle: async (name, options) => {
        if (!options?.create) throw new DOMException('Not found', 'NotFoundError');
        const parts = [];
        return { createWritable: async () => ({
          write: async data => parts.push(data),
          close: async () => { window.courseFiles[name] = await new Blob(parts).text(); },
          abort: async () => {},
        }) };
      },
    });
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  assert.equal(await root.locator('.organization').inputValue(), 'post');
  await root.locator('.toggle-all').click();
  await root.locator('.start').click();
  await root.locator('.completion-report').waitFor();
  assert.equal(await root.locator('.batch-destination').textContent(), 'Curso de Exemplo');
  assert.deepEqual(await page.evaluate(() => window.courseFiles), {
    '01 - Introdução.mp4': 'abc', '01 - Introdução.txt': '01 - Introdução\nNota da aula',
    'video_92.mp4': 'abc', 'video_92.txt': '',
  });
  assert.equal(await page.evaluate(() => window.subfolderCalls), 0);
});

test('batch download streams the video to disk and saves its caption in the same directory', async () => {
  page = await openPage(browser, `<meta charset="utf-8"><main><div class="MessageList" style="height:600px;overflow:auto">
    <div class="Message" data-mid="91"><div class="text-content">Aula 4<br>Texto da aula</div>
    <video style="width:300px;height:220px" src="https://web.telegram.org/video"></video></div></div></main>`);
  await page.evaluate(() => {
    window.testFiles = {};
    window.videoWrites = 0;
    const fetchGate = new Promise(resolve => { window.releaseFile = resolve; });
    window.fetch = async () => {
      await fetchGate;
      const body = new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array([97]));
        window.releaseTail = () => {
          controller.enqueue(new Uint8Array([98, 99]));
          controller.close();
        };
      } });
      return response('video/mp4', 'bytes 0-2/3', body);
    };
    const directory = (path = '') => ({
      name: 'Destino',
      queryPermission: async () => 'granted',
      getDirectoryHandle: async name => directory(path + name + '/'),
      getFileHandle: async (name, options) => {
        const key = path + name;
        if (!options?.create && !(key in window.testFiles)) throw new DOMException('Not found', 'NotFoundError');
        return {
          getFile: async () => ({ size: window.testFiles[key]?.size || 0 }),
          createWritable: async () => {
            const parts = [];
            return {
              write: async data => {
                parts.push(data);
                if (key.endsWith('.mp4')) window.videoWrites++;
              },
              close: async () => { window.testFiles[key] = new Blob(parts); },
              abort: async () => {},
            };
          },
        };
      },
    });
    window.showDirectoryPicker = async () => directory();
  });
  await page.addScriptTag({ content: batchSource });
  await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    host.shadowRoot.querySelector('.tile.video').click();
    host.shadowRoot.querySelector('.start').click();
  });
  const root = page.locator('#tel-batch-root');
  await root.locator('.download-row-progress').waitFor();
  assert.equal(await root.locator('.download-row-status').textContent(), '0%');
  assert.equal(await root.getByRole('progressbar', { name: 'Progresso do lote' }).getAttribute('value'), '0');
  assert.equal(await root.locator('.tile .availability').textContent(), '');
  assert.match(await root.locator('.tile').getAttribute('aria-label'), /Baixando/);
  await page.evaluate(() => window.releaseFile());
  await page.waitForFunction(() => window.videoWrites === 1);
  assert.equal(await page.evaluate(() => Object.keys(window.testFiles).length), 0);
  await root.locator('.download-row-status').getByText('33%').waitFor();
  await page.evaluate(() => window.refresh());
  assert.equal(await root.locator('.overall-percent').textContent(), '33%');
  await page.evaluate(() => window.releaseTail());
  await page.waitForFunction(() => Object.keys(window.testFiles).some(key => key.endsWith('.txt')));
  const files = await page.evaluate(async () => Object.fromEntries(await Promise.all(
    Object.entries(window.testFiles).map(async ([key, blob]) => [key, await blob.text()])
  )));
  assert.equal(files['Aula 4.mp4'], 'abc');
  assert.equal(files['Aula 4.txt'], 'Aula 4\nTexto da aula');
  await root.locator('.finished').waitFor({ state: 'attached' });
  assert.equal(await root.locator('.batch-details').evaluate(details => details.open), true);
  assert.equal(await root.locator('.download-row-name').textContent(), 'Aula 4.mp4');
  assert.equal(await root.locator('.download-row-status').textContent(), 'Salvo');
  assert.equal(await root.locator('.overall-percent').textContent(), '100%');
  assert.equal(await root.locator('.batch-details-count').textContent(), '1/1');
});

test('the download queue groups active, failed, queued and saved files as they change status', async () => {
  const files = Array.from({ length: 6 }, (_, index) => `
    <div class="Message" data-mid="${index + 1}"><div class="document-container" style="width:240px;height:40px">
      <a href="/file${index}.zip" download="file${index}.zip">Arquivo ${index + 1}</a>
    </div></div>`).join('');
  page = await openPage(browser, `<main><div class="MessageList" style="height:300px">${files}</div></main>`);
  await grantDownloadFolder(page);
  await page.evaluate(() => {
    window.releaseFile = {};
    window.fetch = url => new Promise(resolve => {
      const name = new URL(url).pathname.split('/').pop();
      window.releaseFile[name] = () => resolve(name === 'file1.zip' ? new Response(null, { status: 404 }) :
        response('application/zip', 'bytes 0-2/3'));
    });
  });
  await page.addScriptTag({ content: batchSource });
  const root = page.locator('#tel-batch-root');
  await root.locator('.fab').click();
  await root.locator('.toggle-all').click();
  await root.locator('.start').click();
  await page.waitForFunction(() => Object.keys(window.releaseFile).length === 3);
  await page.evaluate(() => { window.releaseFile['file0.zip'](); window.releaseFile['file1.zip'](); });
  await page.waitForFunction(() => Object.keys(window.releaseFile).length === 5);
  const groups = root.locator('.download-group:not([hidden])');
  assert.deepEqual(await groups.evaluateAll(sections => sections.map(section => [section.dataset.group,
    [...section.querySelectorAll('.download-row-name')].map(node => node.textContent).sort(),
  ])), [
    ['active', ['file2.zip', 'file3.zip', 'file4.zip']], ['errors', ['file1.zip']],
    ['queued', ['file5.zip']], ['saved', ['file0.zip']],
  ]);
  await page.evaluate(() => Object.values(window.releaseFile).forEach(release => release()));
  await page.waitForFunction(() => typeof window.releaseFile['file5.zip'] === 'function');
  await page.evaluate(() => window.releaseFile['file5.zip']());
  await root.locator('.completion-report').waitFor();
  assert.deepEqual(await groups.evaluateAll(sections => sections.map(section => section.dataset.group)), ['errors', 'saved']);
});

test('video posts keep the complete multiline caption', async () => {
  page = await openPage(browser, `
    <main><div class="MessageList" style="height:600px;overflow:auto">
      <div class="Message" data-mid="91">
        <div class="text-content">#F001 Aula 00 (1)<br>Direito Previdenciário - 2022 (Pós-Edital) - Profº Rubens Maurício<br>=Aula 00</div>
        <video style="width:300px;height:220px" src="blob:https://web.telegram.org/aula"></video>
      </div>
    </div></main>`);
  await page.addScriptTag({ content: batchSource });
  const title = await page.locator("#tel-batch-root").evaluate((host) => {
    const shadow = host.shadowRoot;
    shadow.querySelector(".fab").click();
    return shadow.querySelector(".tile.video .caption")?.textContent;
  });
  assert.match(title, /#F001 Aula 00 \(1\)/);
  assert.match(title, /Direito Previdenci.* - 2022/);
  assert.match(title, /=Aula 00/);
});

test('WebK caption uses message text source without reactions or posting time', async () => {
  page = await openPage(browser, `<main><div class="bubbles-scrollable" style="height:600px;overflow:auto"><div class="bubbles-inner">
    <div class="bubble" data-mid="123">
      <video src="https://web.telegram.org/video" style="width:200px;height:150px"></video>
      <div class="message spoilers-container"><div data-message-text-source><span>#Block022<br><br>19. BONUS Formação Hacker<br><a>00:00:00</a> 143. Um Norte para Continuar</span></div>
        <reactions-element class="reactions"><span class="time">12:06</span></reactions-element>
      </div>
    </div></div></div></main>`, '/k/');
  await page.addScriptTag({ content: batchSource });
  const caption = await page.locator('#tel-batch-root').evaluate(host => {
    host.shadowRoot.querySelector('.fab').click();
    return host.shadowRoot.querySelector('.tile.video .caption').textContent;
  });
  assert.match(caption, /#Block022/);
  assert.match(caption, /00:00:00/);
  assert.match(caption, /Um Norte para Continuar/);
  assert.doesNotMatch(caption, /12:06/);
});

