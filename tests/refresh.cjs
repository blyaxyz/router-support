const { chromium } = require('playwright-core'),
  path = require('path'),
  assert = require('assert');
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const width of [1440, 1024, 390, 320]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(2500);
      const errors = [];
      let actor = { role: 'admin', name: 'admin' };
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
      const decisions = [];
      let resumed = 0;
      let backupCount = 10,
        accountCount = 14,
        listFailure = false,
        finishComparison;

      let serverCalls = 0,
        failServer = false;

      let holdActions;
      let actionVersion = 0;
      const submissions = [];
      const serverSubmissions = [];
      let serverJob = null;
      let jobs = [],
        releaseChecks = 0;
      const server = {
        tag: 'server-2099.1.1.1',
        version: '2099.1.1.1',
        url: 'https://example.test/release',
        command: 'manual',
      };
      const customers = Array.from({ length: 13 }, (_, i) => ({
        id: i + 1,
        name: 'Клиент ' + (i + 1),
        contact: 'контакт ' + i,
        address: 'Улица Мира, ' + (i + 1),
      }));
      const savedCustomers = [];
      const cases = [];
      const logQueries = [];
      const r = {
        uuid: 'aa012345-ffff-0000-bbbb-102345678901',
        name: 'Office East',
        hardware: {
          cpu: 'MIPS 1004Kc',
          soc: 'MT7621',
          arch: 'mips',
          packages: 'mipsel_24kc',
          logical: 4,
        },
        model: 'Archer C6',
        agent_version: '2026.12.26.2',
        agent_tag: 'v2026.12.26.4',
        agent_update: '2026.12.26.4',
        updates_configured: true,
        managed_updates: true,
        status: 'online',
        tunnel_status: 'connected',
        firmware: '23.05.2',
        ssh_port: 22001,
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
        if (p === '/api/routers/' + r.uuid + '/notes' && route.request().method() === 'PUT') {
          r.notes = route.request().postDataJSON().notes;
          return route.fulfill({ json: { notes: r.notes } });
        }
        if (p.endsWith('/support/start')) {
          assert.equal(p, '/api/routers/' + r.uuid + '/support/start');
          resumed++;
          active = true;
          return route.fulfill({
            json: { id: 2, expires_at: new Date(Date.now() + 3600000).toISOString() },
          });
        }
        if (p.endsWith('/actions/12/decision')) {
          assert.equal(p, '/api/routers/' + r.uuid + '/actions/12/decision');
          assert(active);
          decisions.push(route.request().postDataJSON().decision);
          return route.fulfill({ json: { ok: true } });
        }
        if (p.endsWith('/actions')) {
          const version = ++actionVersion;
          if (holdActions) await holdActions;
          return route.fulfill({
            json: Array.from({ length: 25 }, (_, i) => ({
              id: i + 1,
              kind: 'dns',
              status: 'done',
              due: now,
              actor: 'admin',
              detail: 'Версия ' + version,
            })),
          });
        }
        if (listFailure && (p === '/api/accounts' || p.endsWith('/backups')))
          return route.fulfill({ status: 503, json: { detail: 'Тестовый сбой списка' } });
        if (p.endsWith('/compare')) {
          if (u.searchParams.get('first') === '2')
            await new Promise((resolve) => (finishComparison = resolve));
          return route.fulfill({ json: { diff: 'pair ' + u.search } });
        }
        if (p.endsWith('/backups'))
          return route.fulfill({
            json: Array.from({ length: backupCount }, (_, i) => ({
              id: i + 1,
              actor: 'admin',
              stamp: now,
              reason: 'Сохранение конфигурации '.repeat(5),
            })),
          });
        if (p === '/api/tasks')
          return route.fulfill({
            json: {
              total: 1,
              items: [
                {
                  id: 12,
                  uuid: r.uuid,
                  name: r.name,
                  actor: 'admin',
                  due: now,
                  kind: 'dns',
                  value: 'auto',
                  status: 'waiting',
                  deadline: now + 120,
                  detail: 'Ожидание',
                },
              ],
            },
          });
        if (p === '/healthz') return route.fulfill({ json: { ok: true } });
        if (p.startsWith('/api/clients/') && p.endsWith('/files')) return route.fulfill({ json: [] });
        if (p.endsWith('/network'))
          return route.fulfill({
            json: {
              wifi: [{ name: 'phy0', clients: 1, load: 87 }],
              stations: {
                '11:22:33:44:55:66': { name: 'Television', ip: '192.168.1.5', signal: '-60 dBm' },
              },
              radios: { radio0: { band: '2g', channel: '6' } },
            },
          });
        if (p.endsWith('/timeline'))
          return route.fulfill({ json: [{ kind: 'Связь', stamp: now, detail: 'degraded' }] });
        if (p === '/api/certificate')
          return route.fulfill({ json: { domain: 'panel.test', days: 12, expires: now + 12 * 86400 } });
        if (p === '/api/infrastructure') {
          serverCalls++;
          if (failServer) return route.fulfill({ status: 503, json: { detail: 'Тестовый сбой' } });
          return route.fulfill({
            json: {
              stamp: now,
              cpu: 42,
              ram: 55,
              disk: 50,
              db: 1024000,
              devices: 100,
              online: 98,
              offline: 1,
              degraded: 1,
              cores: 4,
              services: { 'router-support': 'active', ssh: 'active', sshd: 'inactive' },
              sessions: 1,
              errors: 3,
              failures: 1,
              pending: 2,
              updates: 0,
              errors_by_category: { ssh_tunnel: 3 },
              backup: now - 7200,
              history:
                u.searchParams.get('history') === 'true'
                  ? [
                      { stamp: now - 7200, cpu: 95 },
                      { stamp: now - 120, cpu: 20 },
                      { stamp: now - 60, cpu: 60 },
                    ]
                  : undefined,
            },
          });
        }
        if (p.endsWith('/files')) return route.fulfill({ json: { free: 10485760, files: [] } });
        if (p.endsWith('/scp'))
          return route.fulfill({
            json: { bytes: 4, method: 'scp -O', verified: true, path: '/tmp/support-demo' },
          });
        if (!p.startsWith('/api/'))
          return route.fulfill({
            path: path.join(process.cwd(), 'frontend', p === '/' ? 'index.html' : p),
          });
        let json = [];
        if (p === '/api/migration')
          json = {
            devices: [
              { ...r, imported: 1, received_at: new Date().toISOString() },
              { ...r, uuid: 'waiting', name: 'Offline', imported: 1 },
            ],
            sessions: 0,
            jobs: 0,
          };
        if (p === '/api/clients') {
          if (route.request().method() === 'POST') {
            const data = route.request().postDataJSON();
            savedCustomers.push(data);
            json = { id: data.id || customers.length + 1 };
            const { routers, expected_routers, ...fields } = data;
            const current = customers.find((c) => c.id === json.id);
            if (current) Object.assign(current, fields);
            else customers.push({ ...fields, ...json });
            if (data.routers) r.client_id = data.routers.includes(r.uuid) ? json.id : null;
          } else json = customers;
        }
        if (p === '/api/cases') {
          const items = cases.filter(
            (t) =>
              (u.searchParams.get('mine') !== 'true' || t.assignee === actor.name) &&
              (!u.searchParams.get('q') || t.note.includes(u.searchParams.get('q')))
          );
          json = { items, page: 1, pages: 1, total: items.length };
        } else if (p.endsWith('/cases')) {
          if (route.request().method() === 'POST') {
            const cid = Number(p.split('/')[3]);
            cases.push({
              ...route.request().postDataJSON(),
              id: cases.length + 1,
              client_id: cid,
              client: customers.find((c) => c.id === cid).name,
              actor: 'admin',
              stamp: now,
            });
            json = { saved: true };
          } else json = cases;
        }
        if (p === '/api/sessions') {
          const page = Number(u.searchParams.get('page')),
            size = Number(u.searchParams.get('size'));
          const example = {
            uuid: r.uuid,
            name: r.name,
            started_at: new Date(Date.now() - 120000).toISOString(),
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          };
          const total = u.searchParams.get('status') === 'failed' ? 1 : 125;
          const items = Array.from({ length: Math.min(size, total - (page - 1) * size) }, (_, i) => ({
            ...example,
            id: total - (page - 1) * size - i,
            status: i ? 'stopped' : 'failed',
            ended_at: new Date().toISOString(),
          }));
          json = {
            active: [{ ...example, id: 126, status: 'active' }],
            items,
            page,
            total,
            pages: Math.ceil(total / size),
            snapshot: 125,
          };
        }
        if (p === '/api/logs/search') {
          logQueries.push(Object.fromEntries(u.searchParams));
          const event = {
            id: 11,
            level: 'WARNING',
            category: 'ssh_tunnel',
            router_name: r.name,
            router_uuid: r.uuid,
            created_at: new Date().toISOString(),
            message:
              'phase=running, reason=forward, port=22001, expected=22001, attempts=2, restarts=1',
          };
          json = u.searchParams.has('after')
            ? { new: 2 }
            : {
                total: 1,
                items: [event],
                offset: 0,
                counts: { WARNING: 1 },
                devices: [r],
                categories: ['ssh_tunnel'],
                snapshot: 11,
              };
        }
        if (p === '/api/accounts/me') json = actor;
        if (p === '/api/accounts')
          json = [
            actor,
            ...Array.from({ length: accountCount }, (_, i) => ({
              name: 'engineer-' + i,
              role: 'engineer',
              scope: r.uuid,
              expires: now - 60,
            })),
          ];
        if (p === '/api/routers')
          json = [
            r,
            { ...r, name: 'Home', status: 'offline', uuid: 'test2' },
            { ...r, name: 'Lab', uuid: 'test3' },
          ];
        if (p.endsWith('connection-token'))
          json = { token: 'test', ssh_host: 'example.test', ssh_port: 22 };
        if (active && p.endsWith('/active'))
          json = [
            {
              id: resumed ? 2 : 1,
              uuid: r.uuid,
              actor: 'admin',
              expires_at: new Date(Date.now() + 3600000).toISOString(),
              started_at: new Date().toISOString(),
            },
          ];
        if (p.endsWith('/metrics'))
          json = Array.from({ length: 60 }, (_, i) => ({
            ...metrics,
            cpu: i % 17,
            stamp: now - i * 60,
          })).reverse();
        if (p.endsWith('/availability'))
          json = [
            { status: 'degraded', observed_at: new Date().toISOString(), tunnel_diag: r.tunnel_diag },
          ];
        if (p.endsWith('/ticket')) json = { ticket: 'test' };
        if (p.startsWith('/api/clients/') && p.endsWith('/files')) return route.fulfill({ json: [] });
        if (p.endsWith('/network'))
          return route.fulfill({
            json: {
              wifi: [{ name: 'phy0', clients: 1, load: 87 }],
              stations: {
                '11:22:33:44:55:66': { name: 'Television', ip: '192.168.1.5', signal: '-60 dBm' },
              },
              radios: { radio0: { band: '2g', channel: '6' } },
            },
          });
        if (p.endsWith('/timeline'))
          return route.fulfill({ json: [{ kind: 'Связь', stamp: now, detail: 'degraded' }] });

        if (p.endsWith('/files')) json = { free: 34500000, files: [{ name: 'example', bytes: 12 }] };
        if (p === '/api/updates/check') releaseChecks++;
        if (p === '/api/updates' || p === '/api/updates/check')
          json = {
            installed: '2026.12.26.2',
            channel: 'Stable',
            interval_hours: 6,
            server_update: true,
            server_enabled: true,
            server,
            server_job: serverJob,
            agent: { version: r.agent_update, tag: r.agent_tag, command: 'manual', url: server.url },
          };
        if (p === '/api/updates/server') {
          serverSubmissions.push(route.request().postDataJSON());
          serverJob = { tag: server.tag, status: 'checking', detail: 'Проверяем выпуск' };
          json = serverJob;
        }
        if (p.endsWith('/jobs')) json = { configured: true, items: jobs };
        if (p === '/api/updates/jobs/1' && route.request().method() === 'DELETE') {
          jobs[0].status = 'cancelled';
          delete r.agent_job;
          json = { cancelled: true };
        }
        if (p.endsWith('/jobs') && route.request().method() === 'POST') {
          submissions.push(route.request().postDataJSON());
          r.agent_job = 'queued';
          r.job_version = r.agent_update;
          jobs = route
            .request()
            .postDataJSON()
            .routers.map((uuid, i) => ({
              uuid,
              id: i + 1,
              name: [r.name, 'Home', 'Lab'][i],
              status: 'queued',
              version: r.agent_update,
              actor: 'admin',
              changed: now,
              detail: 'Ожидание связи',
            }));
          json = { count: jobs.length };
        }
        await route.fulfill({ json });
      });
      await page.routeWebSocket('wss://panel.test/**', (ws) => {
        ws.onMessage((m) => {
          if (m === '\r') ws.send('\nroot@RouteRich:~# ');
          else if (typeof m === 'string') ws.send(m);
        });
        ws.send('BusyBox v1.36.1\n██████╗\r\nRouteRich 24.10.6\nroot@RouteRich:~# ');
      });
      await page.goto('https://panel.test/');
      await page.waitForSelector('.router-card');
      const click = async (text) =>
        page.getByRole('button', { name: text, exact: true }).first().click();

      const mode = async (name) => {
        const button = page.locator('#fleet-modes [data-mode="' + name + '"]');
        await button.click();
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          name + ' overflow ' + width
        );
      };
      assert(!(await page.locator('#auto').isChecked()));
      const mobile = width <= 980;
      const navigate = async (title) => {
        if (mobile) await page.locator('#rail-open').click();
        await page.locator('#nav').getByRole('button', { name: title, exact: true }).click();
        assert(!(await page.locator('#rail-drawer').isVisible()));
      };
      const support = async (name) => {
        const tabs = page.locator('.support-tabs');
        if (!(await tabs.isVisible())) await navigate('Поддержка');
        const b = tabs.getByRole('button', { name, exact: true });
        await b.click();
        assert.equal(await b.getAttribute('aria-pressed'), 'true');
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          'support overflow ' + name + ' ' + width
        );
      };
      assert.equal(await page.locator('#nav .rail-item').count(), 4);
      await page.locator('#rail-overview[aria-current="page"]').waitFor({ state: 'attached' });
      await page.locator('#rail-updates .rail-count:not([hidden])').waitFor({ state: 'attached' });
      if (mobile) {
        const nav = page.locator('#quick-nav');
        assert.equal(await nav.locator('button').count(), 4);
        for (const [w, h] of [
          [width, 650],
          [740, 360],
          [width, 900],
        ]) {
          await page.setViewportSize({ width: w, height: h });
          await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          await page.waitForFunction(
            () =>
              getComputedStyle(document.documentElement).getPropertyValue('--quick-nav-height') ===
              byId('quick-nav').offsetHeight + 'px'
          );
          assert(
            await nav.evaluate((el) => Math.abs(el.getBoundingClientRect().bottom - innerHeight) < 1)
          );
          assert(
            await page
              .locator('#on-duty')
              .evaluate((el) => el.getBoundingClientRect().top === 0 && el.offsetHeight > 0)
          );
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        }
        await page.locator('#quick-nav [data-section="Поддержка"]').click();
        await page.locator('#quick-nav [data-section="Обзор"]').click();
        await page.locator('#rail-open').click();
        assert.equal(await page.locator('#rail-open').getAttribute('aria-expanded'), 'true');
        await page.keyboard.press('Escape');
        await page.locator('#rail-drawer').waitFor({ state: 'hidden' });
      } else {
        const toggle = page.locator('#rail-toggle');
        await toggle.click();
        assert(await page.evaluate(() => pref('compact-menu', false)));
        assert.equal((await page.locator('#rail').boundingBox()).width, 60);
        if (width === 1024) {
          await page.setViewportSize({ width: 390, height: 700 });
          await page.locator('#rail-open').click();
          await page.setViewportSize({ width, height: 900 });
          await page.locator('body.compact-menu #rail').waitFor();
          assert(!(await page.locator('#rail-drawer').isVisible()));
        }
        await toggle.click();
      }
      const card = page.locator('.router-card').filter({ hasText: r.name });
      assert((await card.locator('.cpu-details').innerText()).includes('MT7621'));
      assert.deepEqual(
        await card.locator('progress').evaluateAll((nodes) => nodes.map((el) => el.value)),
        [10, (31 * 100) / 128]
      );
      await page.evaluate(() =>
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (v) => {
              window.copiedIp = v;
            },
          },
        })
      );
      await card.locator('.public-ip').click();
      assert.equal(await page.evaluate(() => window.copiedIp), r.public_ip);
      const offline = page.locator('.router-card').filter({ hasText: 'Home' });
      assert.match(await offline.locator('.sample-label').textContent(), /Архив/);
      await offline.locator('.support-button').click();
      await page.locator('#history-dialog form button').click();
      await page.locator('#search').fill('mipsel_24kc');
      assert(await card.isVisible());
      await page.locator('#search').fill('aarch64');
      assert((await card.count()) === 0);
      await page.locator('#clear-filters').click();
      await page.locator('.metric-offline').click();
      assert((await page.locator('.router-card').count()) === 1);
      await page.locator('.metric-total').click();
      await page.evaluate(() => {
        state.routers.push(
          ...Array.from({ length: 47 }, (_, i) => ({
            ...state.routers[0],
            uuid: 'fixture-' + i,
            name: 'Test ' + i,
          }))
        );
        render();
      });
      await page.locator('#pages-top').getByText('9', { exact: true }).click();
      assert((await page.locator('.router-card').count()) === 2);
      await page.evaluate(async () => await loadRouters());
      assert((await page.locator('.router-card').count()) === 3);
      r.status = 'degraded';
      r.tunnel_status = 'disconnected';
      r.tunnel_diag = { phase: 'running', reason: 'forward', port: 22001, attempts: 2, restarts: 1 };
      await page.evaluate(async () => await loadRouters());
      assert.match(await card.locator('.card-alerts').innerText(), /отказе проброса/);
      await card.locator('.connection-status').click();
      const diagnosis = page.locator('#connection-info');
      assert.match(await diagnosis.textContent(), /отказе проброса/);
      await page.locator('#history-list summary').click();
      assert.match(await page.locator('#history-list details').textContent(), /отказе проброса/);
      r.tunnel_status = 'connected';
      await page.evaluate(async () => await loadRouters());
      assert.match(await diagnosis.textContent(), /Порт 22001 открыт/);
      r.status = 'online';
      await page.evaluate(async () => await loadRouters());
      assert.doesNotMatch(await diagnosis.textContent(), /отказе проброса/);
      await page.locator('#history-journal').click();
      const journal = page.locator('#logs-dialog');
      const event = journal.locator('.journal-event');
      await event.waitFor();
      assert.equal(logQueries[0].device, r.uuid);
      assert.match(await event.textContent(), /отказе проброса/);
      await journal.locator('#journal-extra summary').click();
      await journal.locator('#journal-cause').selectOption('forward');
      await page.waitForFunction(() =>
        document.querySelector('#journal-count').textContent.includes('из 1')
      );
      assert(logQueries.some((q) => q.cause === 'forward' && q.category === 'ssh_tunnel'));
      await event.locator('summary').click();
      await event.getByText('События ±15 мин').click();
      await journal.locator('.event-focus[open]').waitFor();
      assert(logQueries.some((q) => q.focus === '11' && q.start && q.end && q.order === 'asc'));
      assert(
        await journal.locator('#journal-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        'journal overflow ' + width
      );
      await journal.locator('#journal-back').click();
      await page.waitForFunction(() =>
        document.querySelector('#journal-count').textContent.includes('из 1')
      );
      assert.equal(await journal.locator('#journal-cause').inputValue(), 'forward');
      const download = page.waitForEvent('download');
      await journal.locator('#journal-export').click();
      assert.equal((await download).suggestedFilename(), 'router-events-11.json');
      await journal.locator('#logs-close').click();
      await page.locator('#history-dialog form button').click();
      await card.locator('.router-journal').click();
      await event.waitFor();
      assert.equal(await journal.locator('#journal-device').inputValue(), r.uuid);
      await journal.locator('#logs-close').click();
      const info = card.locator('.device-extra');
      const sheet = page.locator('#device-sheet');
      const notes = sheet.locator('.notes');
      await info.scrollIntoViewIfNeeded();
      const positions = () =>
        page
          .locator('.router-card')
          .evaluateAll((cards) => cards.map((c) => [c.offsetTop, c.offsetHeight, c.offsetWidth]));
      const before = await positions();
      const scroll = await page.evaluate(() => window.scrollY);
      await info.click();
      assert.deepEqual(await positions(), before);
      assert.match(await sheet.locator('#sheet-hardware').innerText(), /1004Kc/);
      assert.match(await sheet.locator('#sheet-hardware').innerText(), /mipsel_24kc/);
      assert(await sheet.locator('.sheet-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await sheet.getByText('Привязать клиента').click();
      const chooser = page.getByRole('dialog', { name: 'Выбор клиента' });
      await chooser.getByText('Новый клиент').click();
      const newClient = page.locator('.client-editor[open]');
      assert.equal(await newClient.locator('.customer-chips button').count(), 1);
      await newClient.locator('[name=name]').fill('Клиент 1');
      assert.match(await newClient.locator('.client-warning').innerText(), /совпадение/);
      await newClient.getByText('Закрыть').click();
      assert.equal(savedCustomers.length, 0);
      await notes.fill('Тестовый черновик');
      await notes.evaluate((el) => el.setSelectionRange(2, 5));
      await page.evaluate(async () => await loadRouters());
      assert.deepEqual(
        await notes.evaluate((el) => [
          document.activeElement === el,
          el.selectionStart,
          el.selectionEnd,
        ]),
        [true, 2, 5]
      );
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => window.scrollY), scroll);
      assert.match(await info.textContent(), /Черновик/);
      await page.locator('.router-card').filter({ hasText: 'Home' }).locator('.device-extra').click();
      assert.equal(await notes.inputValue(), '');
      await sheet.getByRole('button', { name: 'Закрыть' }).click();
      await info.click();
      assert.equal(await notes.inputValue(), 'Тестовый черновик');
      await notes.press('Control+Enter');
      await sheet.getByText('Сохранено', { exact: true }).waitFor();
      assert.equal(r.notes, 'Тестовый черновик');
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      assert.doesNotMatch(await info.textContent(), /Черновик/);
      await card.locator('.agent-update').click();
      await card.getByText('В очереди · 2026.12.26.4').waitFor();
      assert.deepEqual(submissions, [{ routers: [r.uuid], tag: r.agent_tag }]);

      await card.locator('.terminal-link').first().click();
      await page.getByText('Подключено', { exact: true }).waitFor();
      await page.evaluate(() => selectedTab.terminal.focus());
      for (let i = 0; i < 5; i++) await page.keyboard.press('Enter');
      await page.waitForFunction(() => selectedTab.terminal.buffer.active.cursorY >= 8);
      const lines = await page.evaluate(() => {
        const buf = selectedTab.terminal.buffer.active;
        return Array.from({ length: 9 }, (_, i) => buf.getLine(i).translateToString(true).trimEnd());
      });
      assert.deepEqual(lines, [
        'BusyBox v1.36.1',
        '██████╗',
        'RouteRich 24.10.6',
        ...Array(6).fill('root@RouteRich:~#'),
      ]);
      const cursor = await page.evaluate(async () => {
        const terminal = selectedTab.terminal;
        const write = (data) => new Promise((resolve) => terminal.write(data, resolve));
        await write('\x1b[?1049h\x1b[Habc\n');
        const col = terminal.buffer.active.cursorX;
        await write('\x1b[?1049l\n');
        return [col, terminal.buffer.active.cursorX];
      });
      assert.deepEqual(cursor, [3, 0]);
      await page.keyboard.press('Control+f');
      await page.locator('#term-query').fill('RouteRich');
      await page.locator('#term-next').click();
      assert.match(await page.locator('#term-found').textContent(), /Строка/);
      await page.locator('#kit-close').click();
      await click('+ Вкладка');
      await click('A+');
      assert.equal(await page.locator('#tabs span').count(), 2);
      assert(
        await page
          .locator('.term-tools, .term-tools button')
          .evaluateAll((controls) => controls.every((el) => el.scrollWidth <= el.clientWidth + 1)),
        'Toolbar clipping at ' + width
      );
      assert(
        await page
          .locator('#terminal-output')
          .evaluate((el) => el.clientHeight > 200 && el.scrollWidth <= el.clientWidth + 1)
      );
      await page.locator('#terminal-scp').click();
      await page
        .locator('#scp-file')
        .setInputFiles(
          ['one', 'two'].map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('test') }))
        );
      await page.locator('#scp-mode').selectOption('legacy');
      await page.getByText('Передать в /tmp', { exact: true }).click();
      await page.locator('.file-result').filter({ hasText: 'SHA-256 совпадает' }).nth(1).waitFor();
      await page.locator('#scp-dialog form[method=dialog] button').click();
      await page.locator('#terminal-close').click();
      delete r.agent_job;
      jobs = [];
      await page.evaluate(async () => await loadRouters());
      await page.locator('#open-updates').click();
      const releases = page.locator('#update-center');
      const chooseAll = releases.locator('.update-bulk input');
      await chooseAll.waitFor();
      assert.equal(await releases.locator('.update-router').count(), 3);
      await releases.locator('#server-controls').getByText('Сессии · 1').waitFor();
      const updateFilter = releases.getByLabel('Фильтр обновлений');
      await updateFilter.selectOption('online');
      assert.equal(await releases.locator('.update-router').count(), 2);
      await releases.getByText('Обновить все · 2').waitFor();
      await updateFilter.selectOption('available');
      active = false;
      await releases.getByText('Проверить сейчас').click();
      await releases.getByText('Обновить сервер до ' + server.version).waitFor();
      assert.equal(releaseChecks, 1);
      await page.evaluate(() => {
        state.routers[0].managed_updates = false;
        byId('update-center').paint();
      });
      await releases.getByRole('button', { name: 'Вручную' }).click();
      await page.locator('#updates-dialog code').waitFor();
      await page.locator('#updates-dialog').getByText('Закрыть').click();
      await page.evaluate(async () => await loadRouters());
      const query = releases.getByLabel('Поиск в обновлениях');
      await query.fill('office');
      await chooseAll.check();
      assert.equal(await releases.locator('.update-router input:checked').count(), 1);
      await query.fill('Home');
      await releases.getByText('Вне фильтра выбрано · 1').waitFor();
      await query.fill('');
      assert(await chooseAll.evaluate((el) => el.indeterminate));
      await chooseAll.check();
      assert(await releases.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      page.once('dialog', (d) => d.accept());
      await releases.getByText('Обновить выбранные · 3').click();
      await releases.locator('.update-job').first().waitFor();
      await releases.locator('.update-job summary').first().click();
      await releases.getByText(/#1 · admin · Ожидание связи/).waitFor();
      page.once('dialog', (d) => d.accept());
      await releases.getByText('Отменить', { exact: true }).first().click();
      await releases.locator('.update-tabs button[data-mode=history] span').getByText('1').waitFor();
      await releases.getByRole('button', { name: 'История', exact: true }).click();
      await releases.locator('.update-job .cancelled').waitFor();
      assert.deepEqual(submissions[1], { routers: [r.uuid, 'test2', 'test3'], tag: r.agent_tag });
      page.once('dialog', (d) => d.accept());
      await page.locator('#server-controls button').click();
      await page
        .locator('#server-controls')
        .getByText(/Проверяем выпуск/)
        .waitFor();
      assert.deepEqual(serverSubmissions, [{ tag: server.tag }]);
      assert.equal(await page.locator('#server-controls button').count(), 0);
      serverJob = { tag: server.tag, status: 'done', detail: 'Сервер обновлён' };
      await page.evaluate(async () => await loadReleases());
      await page
        .locator('#server-controls')
        .getByText(/Сервер обновлён/)
        .waitFor();
      active = true;
      await page.evaluate(async () => await loadRouters());
      await navigate('Обзор');
      await page.locator('#search').fill('office');
      await mode('table');
      assert.equal(await page.locator('.inventory-row').count(), 1);
      await mode('monitor');
      assert.equal(await page.locator('#search').inputValue(), 'office');
      const display = page.locator('.monitor-tools select').first();
      if (width <= 760) {
        assert.equal(await display.inputValue(), 'compact');
        const fold = page.locator('.monitor-fold').first();
        await fold.locator('summary').click();
        await page.evaluate(() => loadRouters());
        assert(await fold.evaluate((el) => el.open));
        assert.equal(await page.getByLabel('Роутеров на странице мониторинга').inputValue(), '5');
      }
      await display.selectOption('table');
      assert.equal(await page.locator('.monitor-list tbody tr').count(), 1);
      await display.selectOption('cards');
      await page.evaluate(async () => await loadRouters());
      assert.equal(await page.locator('.monitor-device').count(), 1);
      assert.equal(await page.locator('.monitor-device dd').count(), 12);
      assert(
        await page.locator('.monitor-groups').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)
      );
      await page.locator('.monitor-name').click();
      await click('← К мониторингу');
      assert.equal(await page.locator('.monitor-device').count(), 1);
      await page.locator('#clear-filters').click();
      await mode('cards');
      await support('Клиенты');
      await page.locator('.customer-row').first().waitFor();
      assert.equal(await page.locator('.customer-row').count(), width <= 600 ? 5 : 10);
      await page.getByLabel('Следующая страница').click();
      await click('Добавить клиента');
      const editor = page.locator('.customer-dialog[open]');
      assert(
        await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        'customer form overflow ' + width
      );
      await editor.locator('[name=name]').fill('Магазин');
      await editor.locator('[name=name]').press('Enter');
      const saved = page.locator('.customer-row.saved');
      await saved.waitFor();
      assert.equal(savedCustomers[0].name, 'Магазин');
      await page.locator('.customer-modes [data-mode=empty]').click();
      await page.getByLabel('Поиск клиентов').fill('Магазин');
      await page.locator('.link-router').click();
      assert(
        await editor.locator('.customer-picker input').evaluate((el) => el === document.activeElement)
      );
      await editor.getByText('Закрыть').click();
      await page.locator('.customer-modes [data-mode=free]').click();
      await page.getByLabel('Поиск свободных роутеров').fill('office');
      await page.locator('.customer-row').getByText('Привязать').click();
      await chooser.getByLabel('Найти клиента').fill('магазин');
      await chooser.locator('.client-results button').click();
      assert.equal(await editor.locator('.customer-chips button').count(), 1);
      await editor.locator('.customer-chips button').click();
      assert.equal(await editor.locator('.customer-chips button').count(), 0);
      await editor.locator('[name=notes]').fill('Вход со двора');
      await editor.locator('[name=contact]').fill('contact');
      const picker = editor.locator('.customer-picker input');
      await picker.fill('office');
      await editor.locator('.customer-options button').first().click();
      assert.equal(await editor.locator('.customer-chips button').count(), 1);
      await editor.locator('.customer-extra summary').click();
      await editor.locator('[name=tags]').fill('Выезд');
      await editor.getByText('Сохранить', { exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
      assert.deepEqual(savedCustomers[1].routers, [r.uuid]);
      assert.deepEqual(savedCustomers[1].expected_routers, []);
      assert.equal(savedCustomers[1].notes, 'Вход со двора');
      const clientSearch = page.getByLabel('Поиск клиентов');
      await clientSearch.fill('office');
      assert.equal(await page.locator('.customer-row').count(), 1);
      await page.locator('.customer-edit').click();
      assert.equal(await editor.locator('[name=tags]').inputValue(), 'Выезд');
      await editor.locator('[name=contact]').fill('new contact');
      await editor.getByText('Сохранить', { exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
      assert(!('routers' in savedCustomers[2]));
      await saved.getByText('Обращения').click();
      await editor.locator('textarea').fill('Проверено');
      await editor.getByText('Записать').click();
      await editor.locator('article summary').getByText('Проверено').waitFor();
      await editor.getByText('Закрыть').click();
      await support('Заявки');
      const tickets = page.locator('#support-tickets');
      await tickets.locator('.ticket summary').first().click();
      await tickets.getByText('Изменить заявку').waitFor();
      await tickets.getByText('Мои', { exact: true }).click();
      await tickets.getByText('Новая заявка', { exact: true }).click();
      await editor.getByLabel('Найти клиента').fill('магазин');
      assert.equal(await editor.getByLabel('Клиент', { exact: true }).inputValue(), '14');
      await editor.locator('textarea').fill('Новая проверка');
      await editor.getByText('Записать').click();
      await tickets.locator('.ticket').nth(1).waitFor();
      await support('Клиенты');
      assert.equal(await clientSearch.inputValue(), 'office');
      await support('Заявки');
      assert.equal(
        await tickets.getByText('Мои', { exact: true }).getAttribute('aria-pressed'),
        'true'
      );
      const system = (name) =>
        page.locator('.system-nav').getByRole('button', { name, exact: true }).click();
      await navigate('Сервер');
      await navigate('Обзор');
      await page.locator('#search').fill('office');
      await navigate('Сервер');
      await page.locator('[data-metric=online]').click();
      await page.getByText('Роутеры без SSH', { exact: true }).click();
      assert.equal(await page.locator('#filter').inputValue(), 'degraded');
      await page.locator('#return-fleet').click();
      assert.equal(await page.locator('#search').inputValue(), 'office');
      await page.locator('#search').fill('');
      await navigate('Сервер');
      await system('Доступ');
      const accounts = page.locator('#system-accounts');
      await accounts.getByText('Это вы').waitFor();
      assert.equal(await accounts.locator('.account-row').count(), 10);
      accountCount = 1;
      await page.locator('#refresh').click();
      await page.waitForFunction(() => document.querySelectorAll('.account-row').length === 2);
      listFailure = true;
      await page.evaluate(() => refreshPage());
      await accounts.locator('.list-sync.stale').waitFor();
      assert.equal(await accounts.locator('.account-row').count(), 2);
      listFailure = false;
      accountCount = 14;
      await page.evaluate(() => refreshPage());
      await accounts.getByLabel('Следующая страница').click();
      assert.equal(await accounts.locator('.account-row').count(), 5);
      await accounts.getByLabel('Срок доступа').selectOption('active');
      assert.equal(await accounts.locator('.account-row').count(), 1);
      await accounts.getByLabel('Срок доступа').selectOption('expired');
      await accounts.getByLabel('Поиск по учётным записям').fill('engineer-13');
      assert.equal(await accounts.locator('.account-row').count(), 1);
      await accounts.getByLabel('Фильтр по роли').selectOption('admin');
      assert.equal(await accounts.locator('.account-row').count(), 0);
      await accounts.locator('summary').click();
      await accounts.locator('.account-form select').first().selectOption('admin');
      assert(await accounts.locator('.account-form select').last().isDisabled());
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await system('Журнал');
      await journal.locator('#logs-close').click();
      assert(await accounts.isVisible());
      await navigate('Обслуживание');
      await system('Копии');
      await page.getByLabel('Роутер для резервных копий').waitFor();
      await page.getByText('Сравнить', { exact: true }).waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const compare = page.locator('.backup-list .system-tools button');
      const first = page.getByLabel('Исходная копия');
      await Promise.all([page.waitForRequest(/compare\?/), compare.click()]);
      await first.selectOption('8');
      assert(finishComparison);
      finishComparison();
      await page.waitForFunction(
        () => !document.querySelector('.backup-list .system-tools button').disabled
      );
      assert.equal(await page.locator('.backup-list pre').textContent(), '');
      await compare.click();
      await page.locator('.backup-list pre').filter({ hasText: /pair/ }).waitFor();
      assert.match(await page.locator('.backup-list pre').textContent(), /№ 8/);
      await first.selectOption('3');
      assert.equal(await page.locator('.backup-list pre').textContent(), '');
      backupCount = 4;
      await page.locator('#refresh').click();
      await page.waitForFunction(() => document.querySelectorAll('.backup-list tbody tr').length === 4);
      assert.equal(await first.inputValue(), '3');
      listFailure = true;
      await page.evaluate(() => refreshPage());
      await page.locator('.list-sync.stale').waitFor();
      assert.equal(await page.locator('.backup-list tbody tr').count(), 4);
      listFailure = false;
      backupCount = 10;
      await system('Переезд');
      await page.getByText('Подключён', { exact: true }).first().waitFor();
      await page.getByLabel('Состояние переезда').selectOption('waiting');
      await page.getByText('Offline', { exact: true }).first().waitFor();
      await page.locator('.move-guide summary').click();
      assert.equal(await page.locator('.move-command').count(), 3);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await support('Сессии');
      const history = page.locator('.session-history');
      const pageSize = width <= 600 ? 5 : 10;
      await page.locator('.session-state.active').waitFor();
      assert.equal(await history.locator('details').count(), pageSize);
      await page.getByLabel('Следующая страница').click();
      await history.locator('[aria-current=page]').filter({ hasText: '2' }).waitFor();
      const session = history.locator('details[data-id="' + (125 - pageSize) + '"]');
      await session.locator('summary').click();
      await page.evaluate(async () => await loadRouters());
      assert(await session.locator('.session-detail').isVisible());
      assert(
        await history.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        'session overflow ' + width
      );
      await support('Задачи');
      await page.locator('.support-task summary').click();
      await page.evaluate(async () => await loadRouters());
      assert(await page.locator('.support-task details[open]').isVisible());
      await support('Сессии');
      await session.getByText('Журнал сессии').click();
      await event.waitFor();
      assert.equal(await journal.locator('#journal-session').inputValue(), String(125 - pageSize));
      await journal.locator('#logs-close').click();
      await page.getByLabel('Статус сессии').selectOption('failed');
      await history.getByText('1–1 из 1').waitFor();
      assert.equal(await history.locator('details').count(), 1);
      await navigate('Обзор');
      await mode('table');
      const inventory = page.locator('#table');
      const names = inventory.locator('.row-name');
      const view = async (name) => {
        await page.locator('#inventory-views [data-view=' + name + ']').click();
        assert(await inventory.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      };
      await view('network');
      assert.match(await inventory.innerText(), /22001/);
      await page.keyboard.press('Control+k');
      assert(await page.locator('#search').evaluate((el) => el === document.activeElement));
      await page.locator('#search').fill('22001');
      const toggle = page.locator('#inventory-toggle');
      if (await toggle.isVisible()) await toggle.click();
      assert(await inventory.isVisible());
      await page.locator('#filter').selectOption('offline');
      assert.deepEqual(await names.allTextContents(), ['Home']);
      assert.equal(await page.locator('#search').inputValue(), '22001');
      await page.locator('#clear-filters').click();
      await view('hardware');
      assert.match(await inventory.innerText(), /mipsel_24kc/);
      await inventory.locator('.device-extra').first().click();
      assert.equal(await page.locator('#sheet-name').innerText(), 'Home');
      await page.keyboard.press('Escape');
      await view('support');
      await page.evaluate(() => {
        state.routers.push(
          ...Array.from({ length: 20 }, (_, i) => ({
            ...state.routers[0],
            name: 'Test ' + i,
            uuid: 'fixture-' + i,
            metrics: { cpu: i + 50, ram: 50 },
          }))
        );
        render();
      });
      await page.locator('#inventory-size').selectOption('10');
      assert.equal(await names.count(), 10);
      await page.locator('#inventory-sort').selectOption('cpu');
      assert.equal(await names.first().innerText(), 'Test 19');
      await page.locator('#inventory-direction').click();
      await page.locator('#pages-top').getByText('3', { exact: true }).click();
      assert.equal(await names.last().innerText(), 'Home');
      await page.locator('#clear-filters').click();
      await page.evaluate(async () => await loadRouters());
      await inventory.locator('.row-name').filter({ hasText: 'Office East' }).click();
      await click('← К списку устройств');
      assert.equal(await page.locator('#inventory-size').inputValue(), '10');
      await click('Office East');
      await page.waitForSelector('canvas');
      const device = page.locator('.device-layout');
      const sections = device.locator('.device-nav');
      const section = (name) => sections.getByRole('button', { name, exact: true }).click();
      const more = async (name) => {
        await sections.locator('summary').click();
        await section(name);
      };
      const period = device.getByLabel('Период графика');
      assert.equal(await sections.locator('[aria-current=page]').innerText(), 'Обзор');
      assert(await sections.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await device.locator('.device-extra').click();
      assert.equal(await page.locator('#sheet-name').innerText(), r.name);
      await page.keyboard.press('Escape');
      await device.locator('.device-tile').filter({ hasText: 'RAM' }).click();
      assert.equal(await device.getByLabel('Показатель', { exact: true }).inputValue(), 'ram');
      assert.equal(await page.locator('#on-duty').isVisible(), mobile);
      await period.selectOption('168');
      async function check(online, session) {
        active = session;
        r.status = online ? 'online' : 'offline';
        await page.evaluate(async () => await loadRouters());
        const area = page.locator('#workspace');
        assert((await area.locator('.device-caption').innerText()).includes(r.model));
        assert.equal(
          await area.locator('.device-heading .status').innerText(),
          online ? 'Онлайн' : 'Офлайн'
        );
        assert.equal(await device.getByLabel('Показатель', { exact: true }).inputValue(), 'ram');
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
      await check(true, true);
      await section('LAN и Wi-Fi');
      await page.getByText('Television', { exact: true }).waitFor();
      await device.getByLabel('Поиск по IP, MAC или имени').fill('other');
      await device.getByText('Нет совпадений').waitFor();
      await device.getByLabel('Поиск по IP, MAC или имени').fill('192.168');
      await device.locator('.station summary').click();
      assert(await device.locator('.station dl').isVisible());
      await device.getByRole('button', { name: 'Wi-Fi', exact: true }).click();
      await page.getByText('87%', { exact: true }).waitFor();
      assert(await device.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      assert(page.url().endsWith('/wifi'));
      active = false;
      await page.evaluate(async () => await loadRouters());
      await device.getByText('Локальная сеть и Wi-Fi', { exact: true }).waitFor();
      active = true;
      await page.evaluate(async () => await loadRouters());
      await page.getByText('87%', { exact: true }).waitFor();
      await section('Действия');
      await device.locator('.scroll-table tbody tr').last().waitFor();
      const scrollDown = () =>
        page.evaluate(() => {
          window.scrollTo(0, Math.floor((document.documentElement.scrollHeight - innerHeight) * 0.7));
          return window.scrollY;
        });
      const y = () => page.evaluate(() => window.scrollY);
      const beforeActions = await scrollDown();
      assert(beforeActions > 500);
      let releaseActions;
      holdActions = new Promise((resolve) => {
        releaseActions = resolve;
      });
      active = false;
      const requested = page.waitForRequest((req) => req.url().endsWith('/actions'));
      await page.evaluate(async () => await loadRouters());
      await requested;
      assert.equal(await y(), beforeActions, 'position during refresh');
      const moved = await page.evaluate(() => {
        window.scrollBy(0, 90);
        return window.scrollY;
      });
      releaseActions();
      holdActions = null;
      await device
        .getByText('Версия ' + actionVersion, { exact: true })
        .first()
        .waitFor();
      assert.equal(await y(), moved, 'late response must not undo user scrolling');
      r.status = 'degraded';
      await page.evaluate(async () => await loadRouters());
      assert.equal(await y(), moved, 'position after status change');
      r.status = 'online';
      await page.evaluate(async () => await loadRouters());
      await page.getByText('Восстановить SSH', { exact: true }).waitFor();
      assert.equal(await page.getByText('Перезагрузить роутер', { exact: true }).count(), 0);
      active = true;
      await page.evaluate(async () => await loadRouters());
      await device.getByText('Wi-Fi · каналы, SSID и пароль', { exact: true }).click();
      await click('Выбрать канал Wi-Fi');
      await page.getByText('Сменить канал', { exact: true }).waitFor();
      await section('Графики');
      await device.locator('canvas').waitFor();
      for (const [tab, key] of [
        ['WAN', 'rx'],
        ['Wi-Fi', 'wifi'],
        ['SSH', 'ssh_process_s'],
      ]) {
        await device.locator('.telemetry-groups').getByText(tab, { exact: true }).click();
        assert.equal(await device.getByLabel('Показатель', { exact: true }).inputValue(), key);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await section('Интернет');
      await device.getByText('Нет данных о подключении').waitFor();
      await more('Резервные копии');
      await device.getByText('Сравнить', { exact: true }).waitFor();
      const backupOffset = await scrollDown();
      assert(backupOffset > 0);
      active = false;
      await page.evaluate(async () => await loadRouters());
      assert(await device.getByText('Создать копию', { exact: true }).isDisabled());
      assert.equal(await y(), backupOffset, 'backup position on session end');
      active = true;
      await page.evaluate(async () => await loadRouters());
      await more('Настройки');
      await device.getByText('Политика устройства').waitFor();
      await more('Диагностика');
      await device.getByText('Запустить диагностику').waitFor();
      await more('Хронология');
      await page.locator('.op-event').waitFor();
      await support('Клиенты');
      await page.locator('.customer-row').first().getByText('Карточка', { exact: true }).click();
      await page.getByText('Документы и фотографии', { exact: true }).click();
      await page.getByText('Загрузить', { exact: true }).waitFor();
      await click('← Клиенты');
      assert(await page.locator('.customer-list').isVisible());
      await support('Задачи');
      await page.locator('.guard-clock').waitFor();
      await page.getByText('Откатить', { exact: true }).waitFor();
      // The WAN reload terminated the previous SSH session while the page was open.
      active = false;
      const dialogs = [];
      const agree = async (dialog) => {
        dialogs.push(dialog.message());
        await dialog.accept();
      };
      page.on('dialog', agree);
      const decide = async (label) => {
        const request = page.waitForResponse((response) =>
          response.url().endsWith('/actions/12/decision')
        );
        await page.locator('.support-task').getByRole('button', { name: label, exact: true }).click();
        await request;
        await page.waitForFunction(() => !decidingTasks.size);
      };
      await decide('Проверить');
      await decide('Оставить');
      page.off('dialog', agree);
      assert.match(dialogs[0], /Открыть новую сессию/);
      assert.deepEqual(decisions, ['check', 'confirm']);
      assert.equal(resumed, 1);
      await navigate('Сервер');
      const serverView = page.locator('#server-view');
      await serverView.getByText('98 / 100', { exact: true }).waitFor();
      await serverView.getByText('Среднее · 40%').waitFor();
      await serverView.locator('[data-check=services]').getByText('2 / 2').waitFor();
      const graph = serverView.getByRole('slider');
      await graph.press('ArrowLeft');
      await page.evaluate(() => refreshPage());
      assert(await graph.evaluate((el) => document.activeElement === el));
      assert.match(await graph.getAttribute('aria-valuetext'), /20%/);
      await serverView.getByText('6 ч', { exact: true }).click();
      await serverView.getByText('Пик · 95%').waitFor();
      await serverView.locator('[data-check=tls]').click();
      await serverView.getByText('panel.test', { exact: true }).waitFor();
      await serverView.locator('[data-metric=errors]').click();
      await serverView.getByText('Ошибки в журнале').click();
      await page.waitForFunction(() =>
        document.querySelector('#journal-count').textContent.includes('из 1')
      );
      assert.equal(logQueries.at(-1).level, 'ERROR');
      assert.equal(await page.locator('#journal-period').inputValue(), '24');
      await page.locator('#logs-close').click();
      const cadence = serverView.locator('.infra-head select');
      assert.equal(await cadence.inputValue(), '30');
      failServer = true;
      await serverView.getByRole('button', { name: 'Обновить', exact: true }).click();
      await serverView.getByText(/Тестовый сбой/).waitFor();
      assert(await serverView.getByText('98 / 100', { exact: true }).isVisible());
      failServer = false;
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width === 1440) {
        await page.clock.install();
        await page.reload();
        await page.locator('#table .row-name').first().waitFor();
        const revisionBefore = await page.evaluate(() => revision);
        await page.clock.fastForward(31000);
        assert.equal(await page.evaluate(() => revision), revisionBefore);
        await page.locator('#refresh').click();
        await page.waitForFunction(() => !loading);
        assert.equal(await page.evaluate(() => revision), revisionBefore + 1);
        await page.locator('#auto').check();
        await page.clock.fastForward(31000);
        await page.waitForFunction(() => !loading);
        assert.equal(await page.evaluate(() => revision), revisionBefore + 2);
        await page.locator('#auto').uncheck();
        await navigate('Сервер');
        await serverView.locator('.infra-plot svg').waitFor();
        const calls = serverCalls;
        await page.clock.fastForward(31000);
        await page.waitForFunction(() => !document.querySelector('.infra-head button').disabled);
        assert.equal(serverCalls, calls + 1);
        await cadence.selectOption('0');
        await page.clock.fastForward(65000);
        assert.equal(serverCalls, calls + 1);
        await cadence.selectOption('15');
        await page.waitForFunction(() => !document.querySelector('.infra-head button').disabled);
        assert.equal(serverCalls, calls + 2);
        await navigate('Обзор');
        await page.clock.fastForward(30000);
        assert.equal(serverCalls, calls + 2);
        for (actor of [
          { role: 'observer', name: 'viewer' },
          { role: 'engineer', name: 'tech', scope: r.uuid },
        ]) {
          await page.reload();
          await page.locator('#rail-updates').waitFor();
          const sections = await page
            .locator('#nav .rail-item')
            .evaluateAll((items) => items.map((b) => b.dataset.section));
          const sectionName = actor.role === 'observer' ? 'Обновления' : 'Обслуживание';
          assert.deepEqual(sections, ['Обзор', 'Поддержка', sectionName]);
          await navigate(sectionName);
          assert.deepEqual(
            await page.locator('.system-nav button').allTextContents(),
            actor.role === 'observer' ? [] : ['Обновления', 'Копии']
          );
          await page.locator('#update-center .update-product').first().waitFor();
          assert.equal(
            await page.locator('#update-check,#server-controls button,.update-router>button').count(),
            0
          );
          assert.equal(await page.locator('#update-center .update-tabs button').count(), 1);
          await navigate('Поддержка');
          assert.deepEqual(
            await page
              .locator('.support-tabs button')
              .evaluateAll((items) => items.map((b) => b.getAttribute('aria-label'))),
            actor.role === 'observer' ? ['Сессии'] : ['Сессии', 'Задачи']
          );
        }
      }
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
