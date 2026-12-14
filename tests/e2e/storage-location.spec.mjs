import { test, expect } from '@playwright/test';

test('全量信息切换文件夹后刷新仍保留，支持恢复默认位置', async ({ page }) => {
  await page.goto('/?view=library');
  const edit = page.getByRole('button',{name:'修改存储位置'});
  await edit.click();
  const dialog = page.getByRole('dialog',{name:'修改存储位置'});
  const url = 'https://example.feishu.cn/drive/folder/LibraryCustom';
  await dialog.getByLabel('飞书文件夹链接').fill(url);
  await dialog.getByText('保存并刷新').click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.getByRole('link',{name:'指定全量信息文件夹'})).toHaveAttribute('href',url);
  await edit.click();
  await dialog.getByText('恢复默认位置').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.industry-storage')).toContainText('公司追踪 / 全量信息');
});

test('主题详情单独切换位置，空文件夹可生成总报', async ({page}) => {
  const topicId='af810000-0000-4000-9000-000000000001';
  const topic={topicId,question:'目录切换测试',sources:['全网'],workflowVersion:468};
  const url='https://example.feishu.cn/drive/folder/TopicCustom';
  let changed=false;
  await page.route('**/api/config',async route=>{
    const response=await route.fetch(), config=await response.json();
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
  await expect(page.getByRole('button',{name:'生成主题总报'})).toBeVisible();
});
