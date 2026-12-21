import { test, expect } from '@playwright/test';

const workbenchNav = page => page.getByRole('navigation', { name: '研究空间' });
const companyNav = page => workbenchNav(page).getByRole('list', { name: '公司追踪' });
const heading = (page, name) => page.getByRole('heading', { name, level: 1, exact: true });
const companyViews = [
  ['library', '公司档案', /^公司档案\s*\d+$/],
  ['analysis', '友商分析', /^友商分析\s*\d+$/],
  ['internal', '其他资料', '其他资料'],
];

test('主题追踪默认显示，公司追踪子导航按顺序排列', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('资讯追踪平台');
  await expect(page.locator('.industry-brand')).toHaveText('资讯追踪');
  const nav = workbenchNav(page);
  const topic = nav.getByRole('button', { name: '主题追踪', exact: true });
  const company = nav.getByRole('button', { name: '公司追踪', exact: true });
  const children = companyNav(page);
  await expect(nav.locator(':scope > ul > li > button')).toHaveText([/^主题追踪\s*\d+$/, '公司追踪']);
  await expect(children.getByRole('button')).toHaveText(companyViews.map(([, title]) => new RegExp('^' + title + '\\s*\\d+$')));
  await expect(nav.getByText('历史 AI 任务', { exact: true })).toHaveCount(0);
  await expect(topic).toHaveAttribute('aria-current', 'page');
  await expect(topic).toHaveCSS('background-color', 'rgb(228, 237, 253)');
  const logo = page.locator('.industry-brand > img');
  await expect(logo).toBeVisible();
  await expect(logo).toHaveJSProperty('naturalWidth', 1254);
  const { center, corner } = await logo.evaluate(async image => {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return {
      center: [...context.getImageData(625, 625, 1, 1).data],
      corner: context.getImageData(0, 0, 1, 1).data[3],
    };
  });
  expect(center).toEqual([66, 118, 230, 255]);
  expect(corner).toBe(0);
  await expect(page.getByRole('button', { name: '启动主题追踪', exact: true })).toHaveCSS('background-color', 'rgb(72, 104, 178)');
  await expect(company).not.toHaveAttribute('aria-current', /.+/);
  await expect(heading(page, '主题追踪')).toBeVisible();
  await expect(page.locator('.industry-top')).not.toContainText('资讯追踪平台 / 主题追踪');

  await company.press('Enter');
  await expect(heading(page, '公司档案')).toBeVisible();
  for (const [, title, name] of companyViews) {
    const entry = children.getByRole('button', { name, exact: typeof name === 'string' });
    await entry.click();
    await expect(heading(page, title)).toBeVisible();
    await expect(company).toHaveAttribute('aria-current', 'true');
    await expect(entry).toHaveAttribute('aria-current', 'page');
  }

  const header = page.locator('.industry-top');
  await expect(header.getByRole('button', { name: /管理飞书绑定/ })).toBeVisible();
  await expect(header.getByRole('button', { name: '设置飞书根目录', exact: true })).toBeVisible();
  await header.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByRole('tablist', { name: '工作台设置' })).toBeVisible();
  await topic.click();
  await expect(heading(page, '主题追踪')).toBeVisible();
});

test('工作台完整侧栏使用单行短标题和两行导航留白', async ({ page }) => {
  await page.goto('/');
  const sidebar = page.locator('.industry-sidebar');
  await expect(sidebar.getByRole('link', { name: '资讯追踪', exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  for (const [width, sidebarWidth] of [[1440, 200], [1024, 185]]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(async () => {
      const layout = await sidebar.evaluate(node => {
        const brand = node.querySelector('.industry-brand');
        const title = document.createRange();
        title.selectNode(brand.lastChild);
        const star = node.querySelector('.industry-star-link');
        const caption = node.querySelector('.side-caption');
        return {
          width: node.getBoundingClientRect().width,
          titleLines: title.getClientRects().length,
          titleFits: title.getBoundingClientRect().right <= brand.getBoundingClientRect().right,
          gap: caption.getBoundingClientRect().top - star.getBoundingClientRect().bottom,
          lineHeight: parseFloat(getComputedStyle(caption).lineHeight),
        };
      });
      expect(layout).toMatchObject({ width: sidebarWidth, titleLines: 1, titleFits: true });
      expect(layout.gap).toBe(layout.lineHeight * 2);
    }).toPass({ timeout: 5000 });
  }
});

test('顶部操作在窄窗口仍保持一行，并优先收短模型名称', async ({ page }) => {
  const modelName = 'deepseek-v4.1-flash-1017';
  await page.route('**/api/feishu-binding', route => route.fulfill({
    json: { available: true, bound: true, userName: '测试账号', appName: '测试行研应用', canRepairPrivateChat: true },
  }));
  await page.route('**/api/workbench-model', route => route.fulfill({
    json: { available: true, selection: { name: modelName } },
  }));
  await page.goto('/');
  const header = page.locator('.industry-top');
  const picker = header.getByRole('button', { name: '选择模型', exact: true });
  const actions = header.locator('.industry-top-actions > :is(button, [role="status"])');
  const modelLabel = picker.getByText(modelName, { exact: true });
  await expect(actions).toHaveCount(5);
  await expect(header.getByRole('button', { name: '绑定微信', exact: true })).toBeVisible();
  await expect(modelLabel).toBeVisible();
  const fullModelWidth = await modelLabel.evaluate(label => label.scrollWidth);

  for (const width of [1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const row = await header.locator('.industry-top-actions').boundingBox();
    const controls = await actions.evaluateAll(elements => elements.map(element => {
      const { top, left, right, height } = element.getBoundingClientRect();
      return { center: top + height / 2, left, right };
    }));
    for (const [index, control] of controls.entries()) {
      expect(control.center).toBeCloseTo(controls[0].center, 0);
      expect(control.left).toBeGreaterThanOrEqual(controls[index - 1]?.right ?? row.x);
      expect(control.right).toBeLessThanOrEqual(row.x + row.width);
    }
  }

  expect(await modelLabel.evaluate(label => label.clientWidth)).toBeLessThan(fullModelWidth);
  await expect(header.getByRole('button', { name: /管理飞书绑定/ })).toBeVisible();
  await expect(picker).toHaveAttribute('title', `当前工作台模型：${modelName}`);
  await header.getByRole('button', { name: '设置飞书根目录', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '设置飞书根目录', exact: true })).toBeVisible();
});

test('公司档案空状态可启动公司追踪，飞书根目录优先使用已有设置', async ({ page }) => {
  let feishuRoot = null;
  let discoverRoot = false;
  let discoveryScope;
  await page.route('**/api/config*', async route => {
    const response = await route.fetch();
    const config = await response.json();
    const expectedScope = new URL(route.request().url()).searchParams.get('resolveRootFor');
    if (discoverRoot && expectedScope) {
      discoveryScope = expectedScope;
      await route.fulfill({ response, json: { ...config, documentScope: 'resolved', feishuRoot: { ...feishuRoot, folderToken: 'ExistingRoot' } } });
      return;
    }
    await route.fulfill({ response, json: { ...config, feishuRoot } });
  });
  await page.route('**/api/industry/library*', route => route.fulfill({ json: { companies: [] } }));
  await page.goto('/?view=library');
  await expect(page.getByText('飞书云盘 / 信息追踪平台 / 公司追踪 / 公司档案', { exact: true })).toBeVisible();
  await page.locator('.industry-empty').getByRole('button', { name: '启动公司追踪', exact: true }).click();
  const tracking = page.getByRole('dialog', { name: '启动公司追踪', exact: true });
  await expect(tracking).toBeVisible();
  await tracking.getByRole('button', { name: '关闭调研配置' }).click();

  const openRootSettings = () => page.getByRole('button', { name: '设置飞书根目录', exact: true }).click();
  const rootSettings = page.getByRole('dialog', { name: '设置飞书根目录', exact: true });
  await openRootSettings();
  await expect(rootSettings.getByLabel('根目录名字')).toHaveValue('信息追踪平台');
  await expect(rootSettings.getByText(/^默认“信息追踪平台”/)).toBeVisible();

  feishuRoot = { rootName: '行研工作台' };
  await page.reload();
  await expect(page.getByText('飞书云盘 / 行研工作台 / 公司追踪 / 公司档案', { exact: true })).toBeVisible();
  await openRootSettings();
  await expect(rootSettings.getByLabel('根目录名字')).toHaveValue('行研工作台');
  discoverRoot = true;
  await page.reload();
  await expect(page.getByText('飞书云盘 / 行研工作台 / 公司追踪 / 公司档案', { exact: true })).toBeVisible();
  expect(discoveryScope).toBeTruthy();
});

test('旧视图链接可直达，历史 AI 任务仍嵌套在公司档案中', async ({ page }) => {
  for (const [view, title, name] of companyViews) {
    await page.goto('/?view=' + view);
    await expect(heading(page, title)).toBeVisible();
    await expect(companyNav(page).getByRole('button', { name, exact: typeof name === 'string' })).toHaveAttribute('aria-current', 'page');
  }
  for (const [view, label] of [['daily', '历史日报'], ['weekly', '历史周报']]) {
    await page.goto('/?view=' + view);
    await expect(heading(page, label)).toBeVisible();
    await expect(companyNav(page).getByRole('button', { name: /^公司档案/ })).toHaveAttribute('aria-current', 'page');
    await page.getByRole('button', { name: '返回公司档案' }).click();
    await expect(heading(page, '公司档案')).toBeVisible();
  }
  await page.goto('/?view=topic');
  await expect(heading(page, '主题追踪')).toBeVisible();
  await page.goto('/?view=settings');
  await expect(page.getByRole('tablist', { name: '工作台设置' })).toBeVisible();

  await page.goto('/?view=history');
  await expect(companyNav(page).getByRole('button', { name: /^公司档案/ })).toHaveAttribute('aria-current', 'page');
  const libraryTabs = page.getByRole('tablist', { name: '公司档案视图' });
  const history = libraryTabs.getByRole('tab', { name: '历史 AI 任务' });
  await expect(history).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: '历史 AI 任务' })).toBeVisible();
  await history.press('Home');
  await expect(libraryTabs.getByRole('tab', { name: '公司档案' })).toBeFocused();
  await expect(libraryTabs.getByRole('tab', { name: '公司档案' })).toHaveAttribute('aria-selected', 'true');
});

test('旧任务链接打开会话并返回相应视图', async ({ page }) => {
  const id = '64670000-0000-4000-8000-000000000001';
  const direction = '导航验收任务';
  await page.route('**/api/tasks/' + id, route => route.fulfill({
    json: { task: { id, direction, status: 'ready', createdAt: '2026-11-12T00:00:00Z' } },
  }));
  for (const [query, returnTitle] of [['', '公司档案'], ['?view=history', '历史 AI 任务']]) {
    await page.goto('/' + query + '#' + id + '/legacy');
    await expect(heading(page, direction)).toBeVisible();
    await page.getByRole('button', { name: '← 返回工作台', exact: true }).click();
    await expect(heading(page, returnTitle)).toBeVisible();
    expect(new URL(page.url()).hash).toBe('');
  }
});

test('窄屏保留紧凑侧栏，并仍可访问公司追踪子导航', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const sidebar = page.locator('.industry-sidebar');
  await expect(sidebar).toHaveCSS('width', '64px');
  await expect(sidebar.locator('.industry-brand')).toHaveCSS('font-size', '0px');
  await expect(sidebar.getByText('研究空间', { exact: true })).toBeHidden();
  const company = companyNav(page);
  await company.getByRole('button', { name: '其他资料', exact: true }).click();
  await expect(heading(page, '其他资料')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('侧栏从本地缓存统计主题和其他资料，切换及搜索不改变总数', async ({ page }) => {
  const topics = ['芯片', '汽车'].map((question, i) => ({
    id: 'topic-' + i, topic: { topicId: 't' + i, question }, dailyReports: [], schedule: { enabled: false },
  }));
  const materials = ['访谈', '研报', '公告'].map((sourceTitle, i) => ({
    id: 'material-' + i, direction: sourceTitle, status: 'ready', createdAt: '2026-12-18T01:00:00Z',
    internal: { sourceLabel: sourceTitle, sourceType: 'url', source: 'https://example.com/' + i },
    publication: { sourceTitle },
  }));
  const syncs = [];
  for (const [path, items] of [['topics', topics], ['internal-materials', [...materials, { id: 'other' }]]]) {
    await page.route('**/api/' + path + '{,?*}', route => {
      if (route.request().url().includes('refresh=true')) syncs.push(path);
      return route.fulfill({ json: { items, syncedAt: '2020-01-01T00:00:00Z' } });
    });
  }
  await page.goto('/?view=library');
  const nav = workbenchNav(page);
  const topic = nav.getByRole('button', { name: '主题追踪', exact: true });
  const internal = nav.getByRole('button', { name: '其他资料', exact: true });
  await expect(topic.locator('span')).toHaveText('2');
  await expect(internal.locator('span')).toHaveText('3');
  await expect(topic).toHaveAccessibleDescription('2');
  await expect(internal).toHaveAccessibleDescription('3');
  expect(syncs).toEqual([]);
  await topic.click();
  await page.getByRole('textbox', { name: '搜索主题' }).fill('芯片');
  await expect(page.locator('.topic-card')).toHaveCount(1);
  await expect(topic.locator('span')).toHaveText('2');
  await internal.click();
  await page.getByRole('textbox', { name: '搜索其他资料' }).fill('访谈');
  await expect(page.locator('.materials-page article')).toHaveCount(1);
  await expect(internal.locator('span')).toHaveText('3');
  await expect(topic.locator('span')).toHaveText('2');
  await expect.poll(() => syncs).toEqual(['topics', 'internal-materials']);
});

test('四个栏目均按最近启动排序，旧任务较晚结束或新增日报不置顶', async ({page}) => {
  const rows = ['早启动', '晚启动'].map((name,i) => ({
    id:'d'+i, name, direction:name, title:name, status:'ready', dimensions:[],
    createdAt:'2026-12-18T0'+i+':00:00Z',updatedAt:'2026-12-18T0'+(4-i)+':00:00Z',
    url:'https://example.feishu.cn/docx/Item'+i,
  }));
  const topics = rows.map((r,i) => ({
    ...r, createdAt:r.updatedAt, topic:{question:r.name,topicId:r.id},
    totalReport:{...r,topic:{question:r.name,topicId:r.id},publication:{url:r.url,status:'published'}},
    dailyReports:[],schedule:{enabled:false},
  }));
  for (const [path, json] of [
    ['tasks?limit=100',{items:[],activeCompanies:[{...rows[0],status:'running',taskId:'task'}]}],
    ['industry/library*',{companies:rows}],
    ['analysis/reports*',{tasks:[{...rows[0],status:'failed',taskId:'task',url:null}],reports:[rows[1]]}],
    ['topics{,?*}',{items:topics}],
    ['internal-materials{,?*}',{items:rows.map(r=>({...r,internal:{sourceLabel:r.name,sourceType:'url',source:r.url},publication:{sourceTitle:r.name}}))}],
  ]) await page.route('**/api/'+path,route=>route.fulfill({json}));
  for (const [view, selector] of [['library','.industry-company .company-title'],['analysis','.analysis-report .company-title'],
      ['internal','.materials-page article'],['topic','.topic-card-title']]) {
    await page.goto('/?view='+view);
    await expect(page.locator(selector)).toContainText(['晚启动','早启动']);
  }
});

test('侧栏鲸尾每三秒摆动一次，减少动态效果时保留静态 Logo', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  const brand = page.locator('.industry-brand');
  await expect(brand).toBeVisible();
  const whale = brand.locator('.industry-whale path');
  await expect(whale).toBeVisible();
  await expect(whale).toHaveCSS('animation-name', 'whale-tail');
  const motion = await whale.evaluate(async path => {
    const [tail] = path.getAnimations();
    await tail.ready;
    const { duration, iterations } = tail.effect.getTiming();
    tail.pause();
    const sample = time => {
      tail.currentTime = time;
      return { stem: path.getPointAtLength(100).x, tip: path.getBBox().y };
    };
    return {
      duration, repeats: iterations === Infinity,
      rest: sample(0), down: sample(1890), up: sample(2370), next: sample(3000),
    };
  });
  expect(motion).toMatchObject({ duration: 3000, repeats: true });
  expect(motion.next).toEqual(motion.rest);
  expect(motion.down.stem).toBeGreaterThan(motion.up.stem);
  expect(motion.up.tip).toBeLessThan(motion.rest.tip);
  expect(motion.down.tip).toBeGreaterThan(motion.rest.tip);
  await expect(brand.locator('img')).toHaveCSS('transform', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(brand.locator('img')).toBeVisible();
  await expect(brand.locator('.industry-whale')).toBeHidden();
  await expect.poll(() => brand.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
});
