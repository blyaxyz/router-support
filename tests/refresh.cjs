const { chromium } = require('playwright-core'),
  path = require('path'),
  assert = require('assert');
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(2500);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const now = Date.now() / 1000;
      const metrics = {
        cpu: 10,
        ram: 31,
        flash: 256,
        uptime: 3302,
        temp: 34,
        tx: 1240,
        rx: 18444,
        loss: 0,
        wifi: 8,
        nfqws2: 1,
      };
      let active = true;
      const r = {
        uuid: 'aa012345-ffff-0000-bbbb-102345678901',
        name: 'Office East',
        model: 'Archer C6',
        agent_version: '2026.12.26.2',
        status: 'online',
        tunnel_status: 'connected',
        firmware: '23.05.2',
        public_ip: '192.0.2.1',
        metrics,
        sample_at: now,
        ram_mb: 128,
        notes: '',
        last_seen: new Date().toISOString(),
      };
      await page.route('https://panel.test/**', async (route) => {
        const u = new URL(route.request().url()),
          p = u.pathname;
        if (!p.startsWith('/api/'))
          return route.fulfill({
            path: path.join(process.cwd(), 'frontend', p === '/' ? 'index.html' : p),
          });
        let json = [];
        if (p === '/api/accounts/me') json = { role: 'admin', name: 'admin' };
        if (p === '/api/routers')
          json = [
            r,
            { ...r, name: 'Home', status: 'offline', uuid: 'test2' },
            { ...r, name: 'Lab', uuid: 'test3' },
          ];
        if (p.endsWith('connection-token'))
          json = { token: 'test', ssh_host: 'example.test', ssh_port: 22 };
        if (active && p.endsWith('/active'))
          json = [{ id: 1, uuid: r.uuid, started_at: new Date().toISOString() }];
        if (p.endsWith('/metrics'))
          json = Array.from({ length: 60 }, (_, i) => ({
            ...metrics,
            cpu: i % 17,
            stamp: now - i * 60,
          })).reverse();
        if (p.endsWith('/ticket')) json = { ticket: 'test' };
        if (p.endsWith('/files')) json = { free: 34500000, files: [{ name: 'example', bytes: 12 }] };
        if (p === '/api/updates')
          json = { installed: '2026.12.26.2', channel: 'Stable', interval_hours: 6 };
        if (p.endsWith('/jobs')) json = { configured: true, items: [] };
        await route.fulfill({ json });
      });
      await page.routeWebSocket('wss://panel.test/**', (ws) => {
        ws.onMessage((m) => {
          if (typeof m === 'string') ws.send(m);
        });
        ws.send('Router test');
      });
      await page.goto('https://panel.test/');
      await page.waitForSelector('.router-card');
      const click = async (text) =>
        page.getByRole('button', { name: text, exact: true }).first().click();

      await click('Устройства');
      await click('Office East');
      await page.waitForSelector('canvas');
      const period = page.locator('#workspace select').nth(1);
      await period.selectOption('168');
      async function check(online, session) {
        active = session;
        r.status = online ? 'online' : 'offline';
        await page.evaluate(async () => await loadRouters());
        const area = page.locator('#workspace');
        assert.equal(
          await area.locator('h3').first().textContent(),
          r.model + ' · ' + (online ? 'Онлайн' : 'Офлайн')
        );
        for (const name of [
          'SSH',
          'Файлы',
          'Запустить диагностику',
          'Завершить поддержку',
          'Начать поддержку',
        ]) {
          const expected =
            name === 'Завершить поддержку'
              ? session
              : name === 'Начать поддержку'
                ? online && !session
                : online && session;
          assert.equal(
            await area.getByRole('button', { name, exact: true }).count(),
            Number(expected),
            name
          );
        }
        assert.equal(await period.inputValue(), '168');
      }
      await check(true, true);
      await check(false, true);
      await check(true, false);
      await check(true, true);
      await check(false, false);
      assert.deepEqual(errors, []);
      console.log(width, 'OK');
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
