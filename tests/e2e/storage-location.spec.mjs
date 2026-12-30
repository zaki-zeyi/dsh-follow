import { test, expect } from '@playwright/test';

test('公司档案切换文件夹后刷新仍保留，支持恢复默认位置', async ({ page }) => {
  await page.goto('/?view=library');
  const edit = page.getByRole('button',{name:'修改存储位置'});
  await edit.click();
  const dialog = page.getByRole('dialog',{name:'修改存储位置'});
  const url = 'https://example.feishu.cn/drive/folder/LibraryCustom';
  await dialog.getByLabel('飞书文件夹链接').fill(url);
  await dialog.getByText('保存并刷新').click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.getByRole('link',{name:'指定公司档案文件夹'})).toHaveAttribute('href',url);
  await edit.click();
  await dialog.getByText('恢复默认位置').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.storage-overview')).toContainText('公司追踪 / 公司档案');
});

test('主题详情单独切换位置，空文件夹可生成总报', async ({page}) => {
  const topicId='af810000-0000-4000-9000-000000000001';
  const topic={topicId,question:'目录切换测试',sources:['全网'],workflowVersion:468};
  const url='https://example.feishu.cn/drive/folder/TopicCustom';
  let changed=false;
  await page.route('**/api/config',async route=>{
    const response=await route.fetch(), config=await response.json();
    config.feishuRoot.folderToken='ExistingRoot';
    if(changed) config.feishuRoot.locations={[topicId]:{url,question:topic.question}};
    await route.fulfill({json:config});
  });
  await page.route('**/api/topics{,?*}',route=>route.fulfill({json:{items:[{
    topic,id:topicId,topicPath:{rootName:'主题追踪',folderName:topic.question},dailyReports:[],
    totalReport:changed?null:{id:topicId,topic,status:'ready',publication:{url:'https://example.feishu.cn/docx/Old'}}
  }]}}));
  await page.route('**/api/storage-location', route=>{
    const body=route.request().postDataJSON();
    changed=body.topicId===topicId && body.folderUrl===url;
    return route.fulfill({json:{folderUrl:url}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await page.getByRole('button',{name:'查看主题：目录切换测试'}).click();
  await page.getByRole('button',{name:'修改存储位置'}).click();
  await page.getByLabel('飞书文件夹链接').fill(url);
  await page.getByText('保存并刷新').click();
  await expect(page.getByRole('link',{name:/指定主题文件夹/})).toHaveAttribute('href',url);
  await expect(page.getByRole('button',{name:'生成主题初始总报'})).toBeVisible();
  await checkStorageLayout(page);
});

async function checkStorageLayout(page) {
  const row = page.locator('.storage-row');
  await expect(row.getByRole('button', { name:'修改存储位置' })).toBeVisible();
  for (const width of [1440, 375]) {
    await page.setViewportSize({width,height:900});
    const [path, edit, sync] = await row.locator('.storage-path, button.location-edit:visible, .storage-sync')
      .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    if (width === 1440) {
      expect(path.right).toBeLessThan(edit.left);
      expect(edit.right).toBeLessThan(sync.left);
      expect(Math.abs(path.y-sync.y)).toBeLessThan(4);
    } else {
      expect(edit.top).toBeGreaterThan(path.bottom);
      expect(sync.left > edit.right || sync.top > edit.bottom).toBeTruthy();
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
    }
  }
  await page.setViewportSize({width:1440,height:900});
}

test('存储位置宽屏同行、窄屏换行，长路径不溢出', async ({page}) => {
  for (const view of ['library','analysis','daily','weekly','internal','topic']) {
    await page.goto('/?view='+view);
    await checkStorageLayout(page);
  }
  await page.setViewportSize({width:375,height:900});
  await page.locator('.storage-path strong').evaluate(el => {el.textContent='LongFolderName'.repeat(14);});
  expect(await page.locator('.storage-row').evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
});

for (const found of [true,false]) test('修改主题位置时'+(found?'自动发现根目录并使用新范围':'补设根目录，核对失败和重试都保留目标链接'),async({page})=>{
  const url='https://example.feishu.cn/drive/folder/TopicsCustom';
  const rootUrl='https://example.feishu.cn/drive/folder/RootCustom';
  let opened=false, resolved=false, saved=false, attempts=0;
  const requests=[];
  await page.route('**/api/config*',async route=>{
    const response=await route.fetch({url:route.request().url().split('?')[0]}), config=await response.json();
    if (opened && route.request().url().includes('resolveRootFor=') && found) resolved=true;
    config.documentScope=resolved?'new-scope':'old-scope';
    config.feishuRoot={rootName:'Existing',...(resolved?{folderToken:'RootCustom'}:{})};
    if (saved) config.feishuRoot.locations={topics:{url,token:'TopicsCustom'}};
    await route.fulfill({json:config});
  });
  await page.route('**/api/storage-location/root',async route=>{
    const body=route.request().postDataJSON();
    requests.push(body);
    if (++attempts===1) return route.fulfill({status:403,json:{error:'请检查访问权限'}});
    resolved=true;
    await route.fulfill({json:{documentScope:'new-scope'}});
  });
  await page.route('**/api/storage-location',async route=>{
    requests.push(route.request().postDataJSON());
    saved=true;
    await route.fulfill({json:{folderUrl:url}});
  });
  await page.goto('/?view=topic');
  const edit=page.locator('.storage-row').getByRole('button',{name:'修改存储位置'});
  await expect(edit).toBeVisible();
  opened=true;
  await edit.click();
  const dialog=page.getByRole('dialog',{name:'修改存储位置'});
  const target=dialog.getByLabel('飞书文件夹链接');
  await target.fill(url);
  if (found) {
    await dialog.getByRole('button',{name:'保存并刷新'}).click();
  } else {
    await dialog.getByLabel('飞书根目录链接').fill(rootUrl);
    const confirm=dialog.getByRole('button',{name:'设置根目录并保存位置'});
    await confirm.click();
    await expect(dialog.getByRole('alert')).toHaveText('请检查访问权限');
    await expect(target).toHaveValue(url);
    await expect(dialog.getByLabel('飞书根目录链接')).toHaveValue(rootUrl);
    expect(requests).toEqual([{scope:'old-scope',folderUrl:rootUrl,targetUrl:url}]);
    await confirm.click();
  }
  // A hidden dialog also matches the gap between old and new documents.
  // Wait until the reloaded workbench has read its new scope and destination.
  await expect(page.getByRole('link',{name:'指定主题追踪文件夹',exact:true})).toHaveAttribute('href',url);
  await expect(dialog).toBeHidden();
  expect(requests.at(-1)).toEqual({scope:'new-scope',category:'topics',folderUrl:url});
  expect(requests.length).toBe(found?1:3);
});
