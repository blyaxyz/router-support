const taskNames = {
  repair: 'Восстановление SSH',
  dns: 'DNS WAN',
  channel: 'Канал Wi-Fi',
  reboot: 'Перезагрузка',
};
const taskStates = {
  queued: 'В очереди',
  owner: 'Нужно разрешение',
  running: 'Выполняется',
  failed: 'Ошибка',
  expired: 'Просрочено',
  sent: 'Отправлено',
  cancelled: 'Отменено',
};
function toolPage(r, title, tab) {
  const root = page(title + ' · ' + r.name, 'Устройства');
  deviceNavigation(
    root,
    r,
    tab ||
      { 'Быстрые действия': 'actions', Хронология: 'history', Интернет: 'internet' }[title] ||
      'history'
  );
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
      result.textContent =
        x.login === true
          ? 'Вход в SSH проверен'
          : x.login === false
            ? 'SSH отвечает, вход не удался'
            : !x.port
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
    if (!Array.isArray(rows) || !root.isConnected) return;
    taskTable(
      body,
      rows.map((t) => ({ ...t, uuid })),
      load
    );
  }
  const signature = () =>
    [
      state.sessions.get(uuid)?.id,
      state.sessions.get(uuid)?.external,
      state.routers.find((x) => x.uuid === uuid)?.status,
    ].join('/');
  const current = signature();
  refreshPage = async () => {
    const item = state.routers.find((x) => x.uuid === uuid);
    if (!item) return overview();
    if (current !== signature()) return actionsPage(item);
    if (body.querySelector('input:focus')) return;
    summary.textContent =
      'HTTPS · ' + new Date(item.last_seen).toLocaleString('ru') + ' · порт ' + item.ssh_port;
    return load();
  };
  liveTasks(root, load);
  if (session && !session.external && r.status === 'online') {
    form.append(
      node(
        'p',
        'Перед изменением настроек создаётся копия. Связь может прерваться. По умолчанию закрытие сессии отменяет ожидающие задачи.'
      )
    );
    const fields = node('div', '', 'op-fields');
    const delay = field(fields, 'Через сколько минут (0 — сейчас)', '0', 'number');
    delay.min = 0;
    delay.max = 1440;
    form.append(
      fields,
      node(
        'p',
        'Изменения настроек откатятся через 3 минуты без подтверждения. Для проверки нужен новый ответ HTTPS, SSH, ping и DNS.'
      )
    );
    const at = field(fields, 'Или дата и время (местные)', '', 'datetime-local');
    const period = field(fields, 'Повтор проверок через, мин', '5', 'number');
    const remaining = field(fields, 'Дополнительных проверок', '0', 'number');
    period.min = 1;
    remaining.min = 0;
    remaining.max = 60;
    const owner = check(
      form,
      'Перезагрузка после закрытия сессии · с разрешением владельца на роутере, через 1–58 мин',
      false
    );
    advancedActions(form, uuid, enqueue);
    async function enqueue(kind, value = '', password = '') {
      if (!delay.reportValidity() || delay.value === '') return;
      if (
        !confirm(
          r.name +
            ' · ' +
            taskNames[kind] +
            ' ' +
            value +
            ' · ' +
            (at.value || (Number(delay.value) ? 'через ' + delay.value + ' мин' : 'сейчас')) +
            (checks.includes(kind) && Number(remaining.value) ? ' · повторов ' + remaining.value : '') +
            '? Подключение может прерваться.'
        )
      )
        return;
      const queued = await api(`/api/routers/${uuid}/actions`, 'POST', {
        after_session: kind === 'reboot' && owner.checked,
        kind,
        value,
        password,
        at: at.value ? Math.floor(new Date(at.value).getTime() / 1000) : 0,
        remaining: checks.includes(kind) ? Number(remaining.value) : 0,
        period: checks.includes(kind) ? Number(period.value) : 0,
        delay: Number(delay.value),
        confirm: true,
      });
      if (kind === 'reboot' && owner.checked)
        alert(
          'Владелец должен выполнить на роутере router-support approve-reboot ' +
            queued.id +
            '. Закройте сессию до запуска.'
        );
      await load();
    }
    const dns = field(fields, 'DNS WAN · IPv4 через пробел или auto', 'auto');
    dnsPresets(fields, dns);
    fields.append(action('Применить DNS', () => enqueue('dns', dns.value.trim())));
    const wifi = node('div', '', 'op-fields');
    wifi.append(node('strong', 'Радиомодули, SSID и пароль'));
    form.append(
      wifi,
      action('Перезагрузить роутер', () => enqueue('reboot'))
    );
    wifi.append(
      action('Выбрать канал Wi-Fi', async () => {
        const data = await api(`/api/routers/${uuid}/network`, 'POST');
        wifi.replaceChildren(node('p', 'Текущий DNS WAN · ' + (data.dns || 'автоматически')));
        for (const [radio, info] of Object.entries(data.radios)) {
          const width = choice(
            (info.band === '5g' ? [20, 40, 80] : [20, 40]).map((v) => [v, v + ' МГц'])
          );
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
            width,
            action('Изменить ширину', () => enqueue('width', radio + ' ' + width.value)),
            action(info.disabled === '1' ? 'Включить диапазон' : 'Выключить диапазон', () =>
              enqueue('radio', radio + (info.disabled === '1' ? ' on' : ' off'))
            ),
            action('Сменить канал', () => enqueue('channel', radio + ' ' + select.value))
          );
        }
        accessPoints(wifi, data, enqueue);
        if (!Object.keys(data.radios).length) wifi.append(node('p', 'Радиомодули radioN не найдены'));
      })
    );
  } else form.append(action('Для изменений откройте свою сессию →', () => devicePage(uuid)));
  await load();
}
async function networkPage(r, tab = 'lan') {
  if (!operator() || !ownSession(r)) {
    const root = toolPage(r, 'Локальная сеть и Wi-Fi', tab);
    block(root).append(
      node('p', 'Для чтения данных нужна своя активная сессия.'),
      action('К управлению сессией', () => devicePage(r.uuid))
    );
    return;
  }
  const uuid = r.uuid,
    root = toolPage(r, 'Локальная сеть и Wi-Fi', tab),
    bar = block(root),
    radios = block(root),
    clients = block(root);
  if (tab === 'wifi') root.insertBefore(radios, bar);
  else root.insertBefore(clients, radios);
  refreshPage = () => {
    if (!ownSession(r)) return networkPage(r, tab);
  };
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
          'Добавить ' +
            result.added +
            ' клиентов? Совпадений по имени, контакту и адресу пропущено · ' +
            result.skipped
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

Object.assign(taskNames, {
  wan: 'Переподключить WAN',
  renew: 'Обновить аренду WAN',
  internet: 'Интернет и DNS',
  ipv6: 'Проверить IPv6',
  speed: 'Тест скорости до сервера',
  ssh: 'Проверка SSH',
  ssid: 'Имя сети',
  key: 'Пароль Wi-Fi',
  width: 'Ширина канала',
  radio: 'Диапазон',
  guest: 'Гостевая сеть',
  dns_restart: 'Перезапуск DNS и DHCPv4',
  dhcp_restart: 'Перезапуск odhcpd',
  wifi_restart: 'Перезапуск Wi-Fi',
  web_restart: 'Перезапуск Web',
  agent_restart: 'Перезапуск агента',
  ntp: 'Синхронизация времени',
});
Object.assign(taskStates, {
  waiting: 'Ждёт подтверждения',
  confirmed: 'Подтверждено',
  done: 'Выполнено',
  rolledback: 'Откат выполнен',
  unknown: 'Требует проверки',
});
const checks = ['internet', 'ipv6', 'speed', 'ssh'];

function taskTable(box, rows, load) {
  box.replaceChildren();
  if (!rows.length) {
    box.append(node('p', 'Задач пока нет'));
    return;
  }
  grid(
    box,
    ['Задача', 'Запуск', 'Автор', 'Результат', 'Управление'],
    rows.map((t) => {
      const buttons = node('div', '', 'task-buttons');
      const uuid = t.uuid;
      const mine = t.actor === profile.name;
      const result = node('div');
      const heading = node('div');
      heading.append(
        node('strong', '#' + t.id + ' · ' + (taskNames[t.kind] || t.kind)),
        node('p', (t.previous ? t.previous + ' → ' : '') + t.value)
      );
      if (t.name)
        heading.append(action(t.name, () => actionsPage(state.routers.find((x) => x.uuid === uuid))));
      result.append(node('strong', taskStates[t.status] || t.status), node('p', t.detail));
      if (t.status === 'running' || t.status === 'waiting') {
        const progress = node('progress');
        progress.max = 100;
        progress.value = t.progress || 10;
        result.append(progress);
      }
      if (t.remaining)
        result.append(node('small', 'Ещё ' + t.remaining + ' · каждые ' + t.period + ' мин'));
      const change = async (decision, at = 0) => {
        await api(`/api/routers/${uuid}/actions/${t.id}/decision`, 'POST', { decision, at });
        if (decision === 'check') alert('HTTPS, SSH, ping и DNS отвечают');
        await load();
      };
      if (t.status === 'waiting') {
        const timer = node('strong', '', 'guard-clock');
        timer.dataset.end = t.deadline;
        result.append(timer);
        if (mine)
          buttons.append(
            action('Проверить', () => change('check')),
            action(
              'Оставить',
              () => confirm('Сохранить настройки после проверки связи?') && change('confirm'),
              ''
            ),
            action('Откатить', () => confirm('Вернуть предыдущую конфигурацию?') && change('rollback'))
          );
      }
      if (t.status === 'owner') result.append(node('code', 'router-support approve-reboot ' + t.id));
      if (['owner', 'queued'].includes(t.status) && (mine || admin())) {
        buttons.append(
          action('Отменить', async () => {
            await api(`/api/routers/${uuid}/actions/${t.id}/cancel`, 'POST');
            await load();
          })
        );
        if (t.status === 'queued' && mine && t.kind !== 'repair') {
          const move = node('details');
          move.append(node('summary', 'Перенести'));
          const date = field(move, 'Новое время', '', 'datetime-local');
          move.append(
            action('Перенести', () => change('move', Math.floor(new Date(date.value).getTime() / 1000)))
          );
          buttons.append(move);
        }
      }
      if (
        mine &&
        ['expired', 'failed', 'cancelled', 'rolledback'].includes(t.status) &&
        !['key', 'repair'].includes(t.kind)
      )
        buttons.append(
          action('Повторить', async () => {
            if (
              !confirm(
                'Снова выполнить ' + taskNames[t.kind] + ' ' + t.value + ' на ' + (t.name || uuid) + '?'
              )
            )
              return;
            await api(`/api/routers/${uuid}/actions`, 'POST', {
              kind: t.kind,
              value: t.value,
              confirm: true,
            });
            await load();
          })
        );
      return [heading, readableTime(t.due), t.actor, result, buttons];
    })
  );
  updateClocks();
}
function updateClocks() {
  for (const el of document.querySelectorAll('.guard-clock')) {
    const seconds = Number(el.dataset.end) - sec();
    el.textContent = seconds > 0 ? 'Откат через ' + seconds + ' с' : 'Ждём отчёт агента';
  }
}
setInterval(updateClocks, 1000);
function liveTasks(root, load) {
  let busy = false;
  const timer = setInterval(async () => {
    if (!root.isConnected) {
      clearInterval(timer);
      return;
    }
    if (busy || document.hidden || root.querySelector('details[open] input[type=datetime-local]'))
      return;
    busy = true;
    try {
      await load();
    } catch (e) {
      byId('sync').textContent = e.message;
    } finally {
      busy = false;
    }
  }, 5000);
}
async function tasksPage() {
  const root = page('Диспетчер задач', 'Задачи'),
    bar = block(root),
    list = block(root),
    nav = block(root);
  bar.classList.add('op-fields');
  const q = field(bar, 'Клиент или роутер', '', 'search');
  const actor = field(bar, 'Инженер', '', 'search');
  const status = choice([['', 'Все состояния'], ...Object.entries(taskStates)]);
  const selector = choice(state.routers.map((r) => [r.uuid, r.name]));
  let n = 1,
    request = 0;
  const seen = new Map();
  async function load() {
    const seq = ++request;
    const params = new URLSearchParams({
      q: q.value,
      actor: actor.value,
      status: status.value,
      page: n,
    });
    const data = await api(`/api/tasks?${params}`);
    if (seq !== request || !root.isConnected) return;
    for (const t of data.items) {
      if (seen.has(t.id) && seen.get(t.id) !== t.status)
        notice.textContent = '#' + t.id + ' · ' + t.name + ' · ' + taskStates[t.status];
      seen.set(t.id, t.status);
    }
    taskTable(list, data.items, load);
    nav.replaceChildren(node('span', 'Всего · ' + data.total));
    pageLinks(nav, n, Math.max(1, Math.ceil(data.total / 25)), (v) => {
      n = v;
      load();
    });
  }
  const notice = node('strong');
  bar.append(
    status,
    action('Найти', () => {
      n = 1;
      return load();
    }),
    selector,
    action(
      'Создать задачу',
      () => {
        const r = state.routers.find((x) => x.uuid === selector.value);
        if (r) return actionsPage(r);
      },
      ''
    ),
    notice
  );
  refreshPage = load;
  await load();
  liveTasks(root, load);
}
function advancedActions(form, uuid, enqueue) {
  const tools = node('details');
  tools.append(
    node('summary', 'Интернет, службы и диагностика'),
    node(
      'p',
      'Тест скорости передаёт 4 МиБ от роутера до сервера по SSH. DNS и DHCPv4 обычно используют одну службу dnsmasq.'
    )
  );
  for (const kind of [
    ...checks,
    'wan',
    'renew',
    'dns_restart',
    'dhcp_restart',
    'wifi_restart',
    'web_restart',
    'agent_restart',
    'ntp',
  ])
    tools.append(action(taskNames[kind], () => enqueue(kind)));
  form.append(tools);
  const card = node('details');
  card.append(node('summary', 'QR-код Wi-Fi для владельца'));
  const ssid = field(card, 'SSID'),
    pass = field(card, 'Пароль', '', 'password'),
    consent = check(card, 'Владелец разрешил создать QR-код', false);
  const target = node('div');
  card.append(
    action('Создать QR-код', async () => {
      if (!consent.checked) throw Error('Необходимо разрешение владельца');
      const { pixels } = await api(`/api/routers/${uuid}/wifi-card`, 'POST', {
        ssid: ssid.value,
        password: pass.value,
        consent: true,
      });
      pass.value = '';
      const canvas = node('canvas');
      canvas.width = canvas.height = pixels.length * 6;
      const ctx = canvas.getContext('2d');
      pixels.forEach((row, y) =>
        row.forEach((dot, x) => {
          ctx.fillStyle = dot ? 'black' : 'white';
          ctx.fillRect(x * 6, y * 6, 6, 6);
        })
      );
      target.replaceChildren(
        canvas,
        action('Скрыть', () => target.replaceChildren())
      );
      setTimeout(() => canvas.remove(), 60000);
    }),
    target
  );
  card.ontoggle = () => {
    if (!card.open) {
      pass.value = '';
      target.replaceChildren();
    }
  };
  form.append(card);
}
function dnsPresets(fields, dns) {
  const profiles = pref('dnsProfiles', {});
  const select = choice([
    ['auto', 'От провайдера'],
    ['1.1.1.1 1.0.0.1', 'Cloudflare'],
    ['9.9.9.9 149.112.112.112', 'Quad9'],
    ['8.8.8.8 8.8.4.4', 'Google'],
    ...Object.entries(profiles).map(([k, v]) => [v, k]),
  ]);
  select.onchange = () => (dns.value = select.value);
  fields.append(
    select,
    action('Сохранить профиль', () => {
      const name = prompt('Имя профиля в этом браузере')?.trim();
      if (!name || !dns.value.trim()) return;
      profiles[name] = dns.value.trim();
      storePref('dnsProfiles', profiles);
      select.add(new Option(name, dns.value, true, true));
    })
  );
}
function accessPoints(wifi, data, enqueue) {
  for (const [id, ap] of Object.entries(data.aps || {})) {
    if (ap.mode !== 'ap') continue;
    const group = node('details');
    group.append(node('summary', id + ' · ' + (ap.ssid || 'Wi-Fi')));
    const name = field(group, 'SSID', ap.ssid),
      password = field(group, 'Новый пароль', '', 'password');
    group.append(
      action('Изменить имя', () => enqueue('ssid', id + ' ' + name.value)),
      action('Сменить пароль', async () => {
        await enqueue('key', id, password.value);
        password.value = '';
      })
    );
    if (ap.network === 'guest')
      for (const [v, title] of [
        ['on', 'Включить гостевую сеть'],
        ['off', 'Отключить гостевую сеть'],
      ])
        group.append(action(title, () => enqueue('guest', id + ' ' + v)));
    wifi.append(group);
  }
}
function deviceNavigation(root, r, tab) {
  const uuid = r.uuid;
  if (!byId('table').hidden) root.append(action('← К списку устройств', () => overview(true, true)));
  const bar = node('div', '', 'router-tabs glass-panel');
  const tabs = [
    ['overview', 'Обзор', () => devicePage(uuid, 'overview')],
    ['internet', 'Интернет', () => internetPage(r)],
    ['wifi', 'Wi-Fi', () => networkPage(r, 'wifi')],
    ['lan', 'LAN', () => networkPage(r, 'lan')],
    ['charts', 'Графики', () => devicePage(uuid, 'charts')],
    ['diagnostics', 'Диагностика', () => devicePage(uuid, 'diagnostics')],
    ['actions', 'Задачи', () => actionsPage(r)],
    ['history', 'История', () => timelinePage(r)],
  ];
  if (operator()) tabs.push(['backups', 'Копии', () => backupPage(uuid)]);
  if (admin()) tabs.push(['settings', 'Настройки', () => devicePage(uuid, 'settings')]);
  for (const [key, text, handler] of tabs) {
    const b = action(text, handler);
    if (tab === key) b.setAttribute('aria-current', 'page');
    bar.append(b);
  }
  const related = r.client_id && state.routers.filter((x) => x.client_id === r.client_id);
  if (operator()) bar.append(action('Действия', () => actionsPage(r)));
  if (related?.length > 1)
    bar.append(
      action('Следующий роутер →', () =>
        devicePage(related[(related.findIndex((x) => x.uuid === r.uuid) + 1) % related.length].uuid)
      )
    );
  root.prepend(bar);
  history.replaceState(null, '', '#router/' + uuid + '/' + tab);
  return tabs;
}
function healthText(r) {
  const h = r.health;
  if (!h) return '';
  return (
    'Состояние · ' +
    (h.value == null ? 'нет оценки' : h.value + '/100') +
    (h.missing.length ? ' · частичные данные' : '')
  );
}
function healthBox(container, r) {
  container.replaceChildren();
  const h = r.health;
  if (!h) return;
  container.append(node('strong', healthText(r)));
  for (const x of h.reasons) container.append(node('p', '−' + x.cost + ' · ' + x.reason));
  if (h.missing.length)
    container.append(
      node('small', 'Нет свежих данных · ' + h.missing.map((k) => metrics[k]?.[0] || k).join(', '))
    );
  container.append(
    node(
      'p',
      'Последняя копия · ' +
        (r.last_backup ? readableTime(r.last_backup) : 'нет') +
        ' · Агент ' +
        (r.agent_version || '—')
    )
  );
}
async function internetPage(r) {
  const root = toolPage(r, 'Интернет');
  const report = block(root, 'WAN · ' + (r.public_ip || '—') + ' · ' + (r.ip_isp || '—'));
  report.append(
    action('График задержки', () => devicePage(r.uuid, 'charts', 'ping')),
    action('Проверки и тест скорости', () => actionsPage(r))
  );
  const box = node('div');
  report.append(box);
  async function load() {
    const x = await api(`/api/routers/${r.uuid}/connectivity`);
    box.replaceChildren();
    if (!x.traffic) return;
    const last = x.last;
    if (last)
      box.append(
        node(
          'p',
          'Проверка · ' +
            readableTime(last.stamp) +
            ' · 1.1.1.1 · потери ' +
            last.loss +
            '% · 9.9.9.9 · ' +
            (last.second ? 'отвечает' : 'нет ответа') +
            ' · DNS ' +
            (last.dns_ms ?? '—') +
            ' мс · jitter ' +
            (last.jitter ?? '—') +
            ' мс'
        )
      );
    else box.append(node('p', 'Нет парных измерений. Проверьте версию агента и облегчённый режим.'));
    grid(
      box,
      ['Период', 'WAN ↓ + ↑, оценка', 'Покрытие'],
      [1, 30].map((days, i) => [
        days + ' сут.',
        x.coverage[i] ? prettySize(x.traffic[i]) : '—',
        Math.round((x.coverage[i] * 100) / (86400 * days)) + '%',
      ])
    );
    box.append(
      node('h3', 'Оба адреса не отвечали'),
      node(
        'small',
        'Пропуски HTTPS не считаются результатом ping. Недоступность ICMP не всегда означает потерю интернета.'
      )
    );
    if (x.gaps.length)
      grid(
        box,
        ['Начало', 'Конец наблюдения'],
        x.gaps.map(([a, b]) => [
          readableTime(a),
          b ? readableTime(b) : 'Нет подтверждения восстановления',
        ])
      );
    else box.append(node('p', 'Совместных отказов не зарегистрировано'));
    box.append(node('h3', 'Изменения внешнего IP'));
    for (const change of x.addresses)
      box.append(node('p', readableTime(change.stamp) + ' · ' + change.detail));
  }
  refreshPage = load;
  await load();
}
function incidentList(target) {
  for (const x of desk.incidents || []) {
    const item = node('details', '', 'incident');
    item.append(
      node(
        'summary',
        'Возможная массовая авария · ' +
          labels[x.kind] +
          ' · ' +
          x.devices.length +
          ' устройств · ' +
          readableTime(x.started)
      )
    );
    item.append(
      node('p', 'Начало в пределах 5 мин · ' + (x.hints.join(' · ') || 'общая причина не установлена'))
    );
    const ids = new Set(x.devices);
    for (const r of state.routers.filter((r) => ids.has(r.uuid)))
      item.append(action(r.name, () => timelinePage(r)));
    target.append(item);
  }
}
function restoreDevice() {
  const [, uuid, tab] = location.hash.split('/');
  const r = state.routers.find((x) => x.uuid === uuid);
  if (!r || !location.hash.startsWith('#router/')) return overview();
  if (tab === 'actions') return actionsPage(r);
  if (tab === 'history') return timelinePage(r);
  if (tab === 'internet') return internetPage(r);
  if (tab === 'wifi' || tab === 'lan') return networkPage(r, tab);
  if (tab === 'backups' && operator()) return backupPage(uuid);
  return devicePage(uuid, tab);
}
