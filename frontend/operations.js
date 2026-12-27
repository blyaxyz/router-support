const taskNames = {
  repair: 'Восстановление SSH',
  dns: 'DNS WAN',
  channel: 'Канал Wi-Fi',
  reboot: 'Перезагрузка',
};
const taskStates = {
  queued: 'В очереди',
  running: 'Выполняется',
  failed: 'Ошибка',
  expired: 'Просрочено',
  sent: 'Отправлено',
  cancelled: 'Отменено',
};
function toolPage(r, title) {
  const root = page(title + ' · ' + r.name, 'Устройства');
  const bar = block(root);
  bar.append(action('← К устройству', () => devicePage(r.uuid)));
  return root;
}
async function timelinePage(r) {
  const root = toolPage(r, 'Хронология'),
    bar = block(root),
    list = block(root);
  bar.classList.add('op-fields');
  const types = ['Связь', 'Система', 'Сессия', 'Копия', 'Диагностика', 'Действие', 'Обновление'];
  if (canCustomers()) types.push('Заявка');
  if (admin()) types.push('Журнал');
  const kind = choice([['', 'Все события'], ...types.map((t) => [t, t])]);
  const days = choice(
    [
      [1, 'Сутки'],
      [7, 'Неделя'],
      [30, '30 дней'],
      [90, '90 дней'],
    ],
    7
  );
  bar.append(kind, days);
  const actor = field(bar, 'Инженер');
  const ticket = canCustomers() ? field(bar, '№ заявки', '', 'number') : null;
  async function load(n) {
    const params = new URLSearchParams({
      kind: kind.value,
      days: days.value,
      actor: actor.value,
      ticket: ticket?.value || 0,
      page: n,
    });
    const rows = await api(`/api/routers/${r.uuid}/timeline?${params}`);
    list.replaceChildren();
    for (const e of rows.slice(0, 50)) {
      const item = node('div', '', 'op-event');
      item.append(
        node('time', readableTime(e.stamp)),
        node('strong', e.kind),
        node('span', (labels[e.detail] || e.detail) + (e.actor ? ' · ' + e.actor : ''))
      );
      list.append(item);
    }
    if (!rows.length) list.append(node('p', 'За выбранный период событий нет'));
    if (n > 1) list.append(action('← Назад', () => load(n - 1)));
    if (rows.length > 50) list.append(action('Далее →', () => load(n + 1)));
  }
  bar.append(action('Показать', () => load(1)));
  await load(1);
}
async function actionsPage(r) {
  const uuid = r.uuid,
    root = toolPage(r, 'Быстрые действия');
  const health = block(root, 'Связь с роутером'),
    summary = node(
      'p',
      'HTTPS · ' + new Date(r.last_seen).toLocaleString('ru') + ' · порт ' + r.ssh_port
    );
  const result = node('p');
  health.append(
    summary,
    action('Проверить SSH', async () => {
      const x = await api(`/api/routers/${uuid}/ssh-check`, 'POST');
      result.textContent = !x.port
        ? 'Порт закрыт'
        : x.ssh
          ? 'SSH отвечает на открытом порту · вход не проверялся'
          : 'Порт открыт, SSH не ответил';
    }),
    result
  );
  if (!operator()) return;
  const session = state.sessions.get(uuid);
  if (!session)
    health.append(
      action('Восстановить SSH', async () => {
        if (!confirm('Переподключить туннель ' + r.name + ' при следующем ответе агента?')) return;
        await api(`/api/routers/${uuid}/repair`, 'POST');
        await load();
      })
    );
  const form = block(root, 'Изменения на роутере');
  const list = block(root, 'Задачи');
  const body = node('div');
  list.append(action('Обновить список', load), body);
  async function load() {
    const rows = await api(`/api/routers/${uuid}/actions`);
    body.replaceChildren();
    if (!rows.length) body.append(node('p', 'Задач пока нет'));
    else
      grid(
        body,
        ['Запуск', 'Действие', 'Автор', 'Состояние', ''],
        rows.map((t) => [
          readableTime(t.due),
          taskNames[t.kind] + ' ' + t.value,
          t.actor,
          taskStates[t.status] + ' ' + t.detail,
          t.status === 'queued' && (admin() || t.actor === profile.name)
            ? action('Отменить', async () => {
                await api(`/api/routers/${uuid}/actions/${t.id}/cancel`, 'POST');
                await load();
              })
            : '',
        ])
      );
  }
  refreshPage = load;
  if (session && !session.external) {
    form.append(
      node(
        'p',
        'Перед изменением настроек создаётся копия. Связь может прерваться. Задачи выполняются только в этой сессии, пока действует доступ.'
      )
    );
    const fields = node('div', '', 'op-fields');
    const delay = field(fields, 'Через сколько минут (0 — сейчас)', '0', 'number');
    delay.min = 0;
    delay.max = 1440;
    form.append(fields);
    async function enqueue(kind, value = '') {
      if (!delay.reportValidity() || delay.value === '') return;
      if (
        !confirm(
          r.name +
            ' · ' +
            taskNames[kind] +
            ' ' +
            value +
            ' · ' +
            (Number(delay.value) ? 'через ' + delay.value + ' мин' : 'сейчас') +
            '? Подключение может прерваться.'
        )
      )
        return;
      await api(`/api/routers/${uuid}/actions`, 'POST', {
        kind,
        value,
        delay: Number(delay.value),
        confirm: true,
      });
      await load();
    }
    const dns = field(fields, 'DNS WAN · IPv4 через пробел или auto', 'auto');
    fields.append(action('Применить DNS', () => enqueue('dns', dns.value.trim())));
    const wifi = node('div', '', 'op-fields');
    form.append(
      wifi,
      action('Перезагрузить роутер', () => enqueue('reboot'))
    );
    wifi.append(
      action('Выбрать канал Wi-Fi', async () => {
        const data = await api(`/api/routers/${uuid}/network`, 'POST');
        wifi.replaceChildren(node('p', 'Текущий DNS WAN · ' + (data.dns || 'автоматически')));
        for (const [radio, info] of Object.entries(data.radios)) {
          const options =
            info.band === '2g'
              ? Array.from({ length: 13 }, (_, i) => i + 1)
              : info.band === '5g'
                ? [36, 40, 44, 48]
                : [];
          const select = choice([['auto', 'Авто'], ...options.map((n) => [n, 'Канал ' + n])]);
          wifi.append(
            node('span', radio + ' · ' + (info.band || '—') + ' · сейчас ' + (info.channel || 'авто')),
            select,
            action('Сменить канал', () => enqueue('channel', radio + ' ' + select.value))
          );
        }
        if (!Object.keys(data.radios).length) wifi.append(node('p', 'Радиомодули radioN не найдены'));
      })
    );
  } else form.append(action('Для изменений откройте свою сессию →', () => devicePage(uuid)));
  await load();
}
async function networkPage(r) {
  const uuid = r.uuid,
    root = toolPage(r, 'Локальная сеть и Wi-Fi'),
    bar = block(root),
    radios = block(root),
    clients = block(root);
  const search = field(bar, 'Поиск по IP, MAC или имени', '', 'search');
  const remember = check(bar, 'Запоминать MAC и даты наблюдений при обновлении', false);
  let data;
  async function load() {
    data = await api(`/api/routers/${uuid}/network?remember=${remember.checked}`, 'POST');
    radios.replaceChildren(node('h3', 'Радиоинтерфейсы · ' + new Date().toLocaleTimeString()));
    grid(
      radios,
      ['Интерфейс', 'Частота и ширина', 'Шум, дБм', 'Занятость', 'Клиенты', 'Рекомендация'],
      data.wifi.map((w) => [
        w.name,
        w.channel,
        w.noise,
        w.load == null ? '—' : w.load + '%',
        w.clients,
        w.load >= 80 ? 'Проверьте другой канал' : '—',
      ])
    );
    if (!data.wifi.length)
      radios.append(node('p', 'Нет данных iw. Проверьте драйвер и состояние Wi-Fi.'));
    radios.append(
      node(
        'p',
        'Занятость рассчитана по накопленным счётчикам драйвера. DHCP и записи соседей не подтверждают текущее подключение.'
      )
    );
    renderRows();
  }
  function renderRows() {
    if (!data) return;
    const rows = Object.entries(data.stations).filter(([mac, s]) =>
      [mac, s.name, s.ip, s.alias].join(' ').toLowerCase().includes(search.value.toLowerCase())
    );
    clients.replaceChildren(node('h3', 'Устройства · ' + rows.length));
    grid(
      clients,
      [
        'Название',
        'IP',
        'MAC',
        'Источник',
        'Аренда до',
        'Сигнал',
        'Приём / передача',
        'Время',
        'Ошибки / повторы',
        'Первое / последнее наблюдение',
      ],
      rows.map(([mac, s]) => [
        s.first_seen
          ? action(s.alias || s.name || 'Назвать', async () => {
              const name = prompt('Имя устройства', s.alias || '');
              if (name === null) return;
              await api(`/api/routers/${uuid}/alias`, 'POST', { mac, name });
              await load();
            })
          : s.name,
        s.ip,
        mac,
        s.link,
        Number(s.expires) ? readableTime(s.expires) : s.expires === '0' ? 'Без срока' : '—',
        node('span', s.signal || '—', parseInt(s.signal) < -75 ? 'stale' : ''),
        [s['rx bitrate'], s['tx bitrate']].join(' / '),
        s['connected time'],
        [s['tx failed'], s['tx retries']].join(' / '),
        s.first_seen ? readableTime(s.first_seen) + ' / ' + readableTime(s.last_seen) : '—',
      ])
    );
  }
  search.oninput = renderRows;
  bar.append(
    action('Обновить', load),
    action('Очистить историю', async () => {
      if (!confirm('Удалить имена и историю локальных устройств?')) return;
      remember.checked = false;
      await api(`/api/routers/${uuid}/forget`, 'POST');
      await load();
    })
  );
  await load();
}
async function serverPage() {
  const root = page('Состояние сервера', 'Сервер');
  const bar = block(root),
    stats = block(root),
    services = block(root);
  const tls = node('p', 'Проверяем сертификат…');
  async function load() {
    const begin = performance.now();
    const x = await api('/api/infrastructure');
    const latency = Math.round(performance.now() - begin);
    stats.replaceChildren();
    const tiles = node('div', '', 'op-tiles');
    stats.append(tiles);
    function tile(label, value, warn = false) {
      const el = node('div');
      el.append(node('small', label), node('strong', String(value ?? '—'), warn ? 'stale' : ''));
      tiles.append(el);
    }
    for (const [k, title] of [
      ['cpu', 'CPU'],
      ['ram', 'ОЗУ'],
      ['disk', 'Диск'],
    ])
      tile(title, x[k] == null ? '—' : x[k] + '%', x[k] >= 90);
    tile('Свободно', prettySize(x.free));
    tile('SQLite', prettySize(x.db));
    tile(
      'Изменение SQLite за сутки',
      x.growth == null ? 'Нет замера' : (x.growth < 0 ? '−' : '+') + prettySize(Math.abs(x.growth))
    );
    tile('Открыто обратных портов', x.tunnels);
    tile('Онлайн / всего', x.online + ' / ' + x.devices);
    tile('Назначено портов', x.devices + ' / ' + x.ports, x.devices >= x.ports);
    tile('Сессии', x.sessions);
    tile('Обновления', x.updates);
    tile('Задачи', x.pending);
    tile('Ошибки задач за сутки', x.failures, x.failures > 0);
    tile('Ошибки журнала за сутки', x.errors, x.errors > 0);
    tile('API работает, мин', Math.floor(x.uptime / 60));
    tile('Ответ со сбором метрик', latency + ' мс');
    tile(
      'Проверенная копия',
      x.backup ? readableTime(x.backup) : 'Нет отметки',
      !x.backup || sec() - x.backup > 129600
    );
    services.replaceChildren(node('h3', 'Службы · ' + new Date().toLocaleTimeString()), tls);
    for (const [unit, status] of Object.entries(x.services || {}))
      services.append(node('p', unit + ' · ' + status, status === 'failed' ? 'stale' : ''));
  }
  bar.append(action('Обновить', () => serverPage()));
  refreshPage = load;
  await load();
  try {
    const cert = await api('/api/certificate');
    tls.textContent = 'TLS · ' + cert.days + ' дн. · ' + cert.domain;
  } catch (e) {
    tls.textContent = e.message;
  }
}
const customerPriority = { '': 'Обычный', normal: 'Обычный', high: 'Высокий', urgent: 'Срочно' };
function customerUtilities(panel, clients) {
  const controls = node('details');
  controls.append(node('summary', 'Сроки, дубликаты и CSV'));
  const reminders = node('div');
  const now = new Date(),
    limit = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const seen = new Map(),
    duplicates = new Set();
  for (const c of clients) {
    for (const k of [c.name?.trim().toLowerCase(), c.contact?.trim().toLowerCase()].filter(Boolean)) {
      if (seen.has(k) && seen.get(k) !== c) {
        duplicates.add(c);
        duplicates.add(seen.get(k));
      }
      seen.set(k, c);
    }
    const date = [c.reminder, c.until_date].filter(Boolean).sort()[0];
    if (date && date <= limit) reminders.append(action(date + ' · ' + c.name, () => customerPage(c)));
  }
  if (reminders.childElementCount)
    panel.prepend(
      node('strong', 'Обслуживание и напоминания · ' + reminders.childElementCount),
      reminders
    );
  for (const c of duplicates)
    controls.append(action('Возможный дубль · ' + c.name, () => customerPage(c)));
  const keys = [
    'name',
    'contact',
    'address',
    'provider',
    'installed',
    'until_date',
    'tags',
    'notes',
    'contacts',
    'sites',
    'priority',
    'reminder',
    'instructions',
  ];
  const input = field(controls, 'Импорт CSV · UTF-8, до 500 клиентов', '', 'file');
  input.accept = '.csv';
  controls.append(
    action('Проверить и импортировать', async () => {
      if (!input.files.length) return;
      const content = await input.files[0].text();
      const result = await api('/api/client-import', 'POST', { content });
      if (!result.added) {
        alert('Новых клиентов нет');
        return;
      }
      if (
        !confirm(
          'Добавить ' + result.added + ' клиентов? Совпадений по имени пропущено · ' + result.skipped
        )
      )
        return;
      await api('/api/client-import', 'POST', { content, confirm: true });
      await loadRouters();
      await clientsPage();
    }),
    action('Экспорт CSV', () => {
      const cell = (v) =>
        '"' +
        String(v ?? '')
          .replace(/^(?=\s*[=+@-])/, "'")
          .replaceAll('"', '""') +
        '"';
      const csv = [keys.join(';'), ...clients.map((c) => keys.map((k) => cell(c[k])).join(';'))].join(
        '\r\n'
      );
      const link = node('a');
      link.href = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
      link.download = 'clients-' + now.toISOString().slice(0, 10) + '.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    })
  );
  panel.prepend(controls);
}
async function customerPage(c) {
  const root = page(c.name, 'Клиенты');
  const devices = state.routers.filter((r) => r.client_id === c.id);
  const bar = block(root);
  bar.append(
    action('← Клиенты', clientsPage),
    action('Изменить', () => clientEditor(c, customerPage)),
    action('Обращения', () => clientCases(c, devices))
  );
  if (c.instructions) bar.append(node('pre', 'Инструкция для инженера\n' + c.instructions));
  const summary = block(root, 'Обслуживание · ' + customerPriority[c.priority || '']);
  const tiles = node('div', '', 'op-tiles');
  for (const [k, v] of [
    ['Контакты', [c.contact, c.contacts].filter(Boolean).join('\n')],
    ['Объекты', [c.address, c.sites].filter(Boolean).join('\n')],
    ['Провайдер', c.provider],
    ['Обслуживание до', c.until_date],
    ['Напомнить', c.reminder],
    ['Группы', c.tags],
  ]) {
    const el = node('div');
    el.append(node('small', k), node('strong', v || '—'));
    tiles.append(el);
  }
  summary.append(tiles, node('p', c.notes || ''));
  const routers = block(root, 'Роутеры · ' + devices.length);
  for (const r of devices)
    routers.append(
      action(r.name + ' · ' + labels[r.status], () => devicePage(r.uuid)),
      action('Хронология · ' + r.name, () => timelinePage(r))
    );
  const history = block(root, 'Последние обращения');
  const files = block(root, 'Документы и фотографии');
  const input = field(files, 'PDF, JPEG, PNG · до 5 МиБ, до 10 файлов', '', 'file');
  input.accept = '.jpg,.jpeg,.pdf,.png';
  const list = node('div');
  async function loadFiles() {
    const rows = await api(`/api/clients/${c.id}/files`);
    list.replaceChildren();
    for (const f of rows) {
      const row = node('div');
      const link = node('a', f.name);
      link.href = `/api/clients/${c.id}/files/${f.id}`;
      link.download = f.name;
      row.append(
        node('small', readableTime(f.stamp) + ' · '),
        link,
        action('Удалить', async () => {
          if (!confirm('Удалить ' + f.name + '?')) return;
          await api(`/api/clients/${c.id}/files/${f.id}/remove`, 'POST');
          await loadFiles();
        })
      );
      list.append(row);
    }
  }
  files.append(
    action('Загрузить', async () => {
      const file = input.files[0];
      if (!file) return;
      if (file.size > 5 * 1048576) throw Error('Максимум 5 МиБ');
      const resp = await fetch(`/api/clients/${c.id}/files?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        body: file,
      });
      if (!resp.ok) throw Error((await resp.json()).detail || 'Ошибка загрузки');
      input.value = '';
      await loadFiles();
    }),
    list
  );
  await loadFiles();
  const cases = await api(`/api/clients/${c.id}/cases?page=1`);
  for (const item of cases.items || []) history.append(caseRow(item, () => customerPage(c)));
  if (!cases.total) history.append(node('p', 'Обращений пока нет'));
}
