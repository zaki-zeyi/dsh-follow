import { test, expect } from '@playwright/test';

test('bind, activate, push a published report, and disable WeChat', async ({ page }) => {
  const before = await page.request.get('/api/wechat');
  expect(before.headers()['cache-control']).toBe('no-store');
  expect(await before.json()).toEqual({ state: 'unbound' });
  const rejected = await page.request.post('/api/wechat/bind', { headers: { Origin: 'https://outside.example' }, data: {} });
  expect(rejected.status()).toBe(403);
  expect((await page.request.post('/api/wechat/bind', { data: 'text/plain' })).status()).toBe(415);

  try {
    await page.goto('/');
    const entry = page.locator('.industry-top').getByRole('button', { name: '绑定微信' });
    await entry.click();
    const dialog = page.getByRole('dialog', { name: '绑定微信' });
    await expect(dialog.getByRole('img', { name: '个人微信绑定二维码' })).toHaveAttribute('src', /^data:image\/png;base64,/);
    await expect(dialog.getByRole('note', { name: '飞书账号使用提示' })).toHaveCount(0);
    await dialog.getByRole('button', { name: '关闭微信绑定' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(entry).toBeFocused();
    await expect(entry).toHaveAccessibleName('继续绑定微信');
    const again=page.waitForRequest('**/api/wechat/bind');
    await entry.click();
    await expect(dialog.getByRole('img', { name: '个人微信绑定二维码' })).toBeVisible();
    expect((await again).postDataJSON()).toMatchObject({entry:'toolbar',reopened:true});
    await page.getByRole('textbox', { name: '微信验证码' }).fill('123456');
    await page.getByRole('button', { name: '提交验证码' }).click();
    await expect(dialog.getByText('已绑定微信，可以在微信里与 DSH Agent 对话。')).toBeVisible();

    await expect(dialog.getByRole('region', { name: '消息连接' })).toContainText('已连接');

    const started = await page.request.post('/api/topics', { data: { question: '微信通知验收主题', sources: ['全网'] } });
    expect(started.ok(), await started.text()).toBe(true);
    const { id } = await started.json();
    await expect.poll(async () => (await (await page.request.get('/api/tasks/' + id)).json()).task?.publication?.status).toBe('published');
    await expect(page.getByText('最近一次推送：已发送。')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭微信绑定' }).click();
    await page.getByRole('button', { name: '已绑定微信' }).click();
    await expect(dialog.getByText('已绑定微信：当前用户')).toBeVisible();
    await expect(dialog.getByRole('img',{name:'个人微信绑定二维码'})).toHaveCount(0);
    await dialog.getByRole('button',{name:'重新绑定'}).click();
    await expect(dialog.getByText(/新账号确认前仍保留原绑定/)).toBeVisible();
    await dialog.getByRole('button', { name: '取消扫码' }).click();
    await expect(dialog.getByText('已绑定微信，可以在微信里与 DSH Agent 对话。')).toBeVisible();
    await dialog.getByRole('button', { name: '解绑微信' }).click();
    await expect(page.getByText('尚未绑定个人微信。')).toBeVisible();
  } finally {
    await page.request.delete('/api/wechat', { data: {} });
  }
});

for (const mode of ['图片被拦截', '仅返回二维码方格']) test(`微信绑定${mode}时绘制相同的二维码，保留扫码会话`, async ({ page }) => {
  let starts = 0, waiting;
  const renderEvents=[],cancelEvents=[];
  page.on('request', request=>{
    if (request.url().endsWith('/api/wechat/qr-render')) renderEvents.push(request.postDataJSON());
    if (request.url().endsWith('/api/wechat/cancel')) cancelEvents.push(request.postDataJSON());
  });
  await page.route('**/api/wechat/bind', async route => {
    starts++;
    const response = await route.fetch();
    waiting = await response.json();
    if (mode === '仅返回二维码方格') delete waiting.flow.qr;
    await route.fulfill({ response, json: waiting });
  });
  await page.route('**/api/wechat', route => waiting ? route.fulfill({ json: waiting }) : route.continue());
  try {
    await page.goto('/');
    await page.evaluate(() => {
      const meta = document.createElement('meta');
      meta.httpEquiv = 'Content-Security-Policy';
      meta.content = "img-src 'self'";
      document.head.appendChild(meta);
    });
    await page.locator('.industry-top').getByRole('button', { name: '绑定微信' }).click();
    const qr = page.locator('svg[aria-label="个人微信绑定二维码"]');
    await expect(qr).toBeVisible();
    await expect(page.getByText(/关闭后本次扫码将取消/)).toContainText(/二维码剩余 \d+ 秒/);
    const actual = await qr.evaluate(svg => {
      const size = svg.viewBox.baseVal.width - 8;
      const path = svg.querySelector('path');
      return Array.from({ length: size * size }, (_, i) =>
        Number(path.isPointInFill(new DOMPoint(i % size + 4.5, Math.floor(i / size) + 4.5)))).join('');
    });
    expect(actual).toBe(waiting.flow.modules);
    expect(actual).toContain('1');
    expect(starts).toBe(1);
    await expect.poll(()=>renderEvents).toEqual([{id:waiting.flow.id,result:'modules'}]);
    await page.getByRole('button', { name: '取消扫码' }).click();
    await expect(qr).toHaveCount(0);
    expect(cancelEvents).toEqual([{id:waiting.flow.id,source:'cancel_scan'}]);
  } finally {
    if (waiting) await page.request.post('/api/wechat/cancel', { data: { id: waiting.flow.id } });
  }
});

test('工作台提示当前微信待补发和等待回复数量，更新状态后移除',async({page})=>{
  let delivery={pending:3,waitingReply:2};
  await page.route('**/api/wechat',route=>route.fulfill({json:{state:'ready',userName:'测试',delivery}}));
  await page.goto('/');
  const hint=page.getByRole('status').filter({hasText:'微信有 3 条报告通知待补发'});
  await expect(hint).toContainText('自动尝试补发其中 2 条');
  await hint.getByRole('button',{name:'查看微信补发状态'}).click();
  await expect(page.getByRole('dialog')).toContainText('共 3 条待补发，其中 2 条等待私聊回复');
  delivery={pending:3,waitingReply:0,waitingAuthorization:3,oldestMinutes:65};
  await page.reload();
  await expect(hint).toContainText('微信授权已过期');
  await expect(hint).toContainText('最早一条已等待 65 分钟');
  await expect(hint).not.toContainText('私聊中给机器人');
  delivery=undefined;
  await page.reload();
  await expect(page.getByRole('button',{name:'已绑定微信',exact:true})).toBeVisible();
  await expect(hint).toHaveCount(0);
});

test('微信绑定仅在长回复中断时展示补发进度，送达不明时先让用户核对段号', async ({ page }) => {
  let pendingReply = { sent: 1, total: 3, uncertain: false };
  await page.route('**/api/wechat', route => route.fulfill({ json: { state: 'ready', userName: '测试', pendingReply } }));
  await page.goto('/');
  await page.getByRole('button', { name: '已绑定微信', exact: true }).click();
  const progress = page.getByRole('dialog', { name: '绑定微信' }).getByText('微信长回复共 3 段');
  await expect(progress).toContainText('第 2 段未发出');
  await expect(progress).toContainText('回复「补发剩余」');
  pendingReply.uncertain = true;
  await expect(progress).toContainText('第 2 段送达情况不确定');
  await expect(progress).toContainText('补发剩余 1');
  await expect(progress).toContainText('补发剩余 2');
  pendingReply = undefined;
  await expect(progress).toHaveCount(0);
});

test('微信私聊引导可跳过，被拒绝后告知可用原账号私聊恢复',async ({page})=>{
  let status={state:'waiting_message',userName:'测试',guide:true};
  const events=[];
  await page.route('**/api/wechat',route=>route.fulfill({json:status}));
  await page.route('**/api/wechat/guide',route=>{
    events.push(route.request().postDataJSON().action);
    return route.fulfill({json:{ok:true}});
  });
  await page.goto('/');
  const entry=page.getByRole('button',{name:'已绑定微信',exact:true});
  await entry.click();
  const dialog=page.getByRole('dialog',{name:'绑定微信'});
  await expect(dialog.getByText(/跳过后仍会尝试推送/)).toBeVisible();
  await expect.poll(()=>events).toEqual(['shown']);
  await dialog.getByRole('button',{name:'暂时跳过'}).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(()=>events).toEqual(['shown','skipped']);
  status={...status,guide:false,delivery:{pending:2,waitingReply:2,rejectedCount:1}};
  await entry.click();
  await expect(dialog.getByText(/待发送的报告将自动补发/)).toBeVisible();
  await expect(dialog).toContainText('1 条被微信拒收，其余 1 条已暂缓发送');
  await expect(dialog).not.toContainText('直接尝试推送');
  await expect(dialog.getByRole('button',{name:'暂时跳过'})).toHaveCount(0);
});
