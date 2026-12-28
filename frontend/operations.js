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
  const root = page(title + ' · ' + r.name, 'Обзор');
  deviceNavigation(
    root,
    r,
    tab ||
      { 'Быстрые действия': 'actions', Хронология: 'history', Интернет: 'internet' }[title] ||
      'history'
  );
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
  const repair = action('Восстановить SSH', async () => {
    if (!confirm('Переподключить туннель ' + r.name + ' при следующем ответе агента?')) return;
    await api(`/api/routers/${uuid}/repair`, 'POST');
    await load();
  });
  health.append(repair);
  const form = block(root, 'Изменения на роутере');
  const list = block(root, 'Задачи');
  const body = node('div', '', 'device-tasks');
  let request = 0;
  list.append(action('Обновить список', load), body);
  async function load() {
    const id = ++request;
    const rows = await api(`/api/routers/${uuid}/actions`);
    if (id !== request || !Array.isArray(rows) || !root.isConnected) return;
    taskTable(
      body,
      rows.map((t) => ({ ...t, uuid })),
      load
    );
  }
  // Keep the task list mounted while the connection and permissions change.
  let formSession;
  function syncForm() {
    const session = state.sessions.get(uuid);
    repair.hidden = !!session;
    const editable = session && !session.external && r.status === 'online' ? session.id : null;
    if (formSession === editable) return;
    formSession = editable;
    form.replaceChildren(node('h3', 'Изменения на роутере'));
    populateActions(form, r, session, load);
  }
  refreshPage = () => {
    const item = state.routers.find((x) => x.uuid === uuid);
    if (!item) return overview();
    r = item;
    syncForm();
    summary.textContent =
      'HTTPS · ' + new Date(item.last_seen).toLocaleString('ru') + ' · порт ' + item.ssh_port;
    if (!body.querySelector('input:focus')) return load();
  };
  syncForm();
  liveTasks(root, load);
  await load();
}
function populateActions(form, r, session, load) {
  const uuid = r.uuid;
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
    const restart = node('details');
    restart.append(node('summary', 'Перезагрузка роутера'));
    const owner = check(
      restart,
      'Перезагрузка после закрытия сессии · с разрешением владельца на роутере, через 1–58 мин',
      false
    );
    const schedule = node('details');
    const timing = node('summary', 'Выполнить сейчас · Настроить расписание');
    schedule.append(timing, fields);
    fields.oninput = () => {
      timing.textContent =
        (at.value
          ? 'Запуск · ' + at.value.replace('T', ' ')
          : Number(delay.value)
            ? 'Через ' + delay.value + ' мин'
            : 'Выполнить сейчас') +
        (Number(remaining.value) ? ' · повторов проверок ' + remaining.value : '') +
        ' · Настроить расписание';
    };
    form.append(schedule);
    advancedActions(form, uuid, enqueue);
    async function enqueue(kind, value = '', password = '') {
      if (!delay.checkValidity() || delay.value === '') schedule.open = true;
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
    const dnsPanel = node('details');
    const dnsFields = node('div', '', 'op-fields');
    dnsPanel.append(node('summary', 'DNS на WAN'), dnsFields);
    const dns = field(dnsFields, 'IPv4 через пробел или auto', 'auto');
    dnsPresets(dnsFields, dns);
    dnsFields.append(action('Применить DNS', () => enqueue('dns', dns.value.trim())));
    const wireless = node('details');
    const wifi = node('div', '', 'op-fields');
    wireless.append(node('summary', 'Wi-Fi · каналы, SSID и пароль'), wifi);
    restart.append(action('Перезагрузить роутер', () => enqueue('reboot')));
    form.append(dnsPanel, wireless, restart);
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
  } else
    form.append(
      node(
        'p',
        'Для новых изменений нужна своя сессия и связь по SSH. Если сессия прервалась, выберите действие в ожидающей задаче ниже.'
      )
    );
}
async function networkPage(r, tab = 'lan') {
  const root = toolPage(r, 'Локальная сеть и Wi-Fi', tab);
  const content = node('div', '', 'network-content');
  root.append(content);
  const available = () =>
    operator() && ownSession(r) && state.routers.find((x) => x.uuid === r.uuid)?.status === 'online';
  let shown;
  function syncNetwork() {
    const enabled = Boolean(available());
    if (shown === enabled) return;
    shown = enabled;
    content.replaceChildren();
    if (enabled) return showNetwork(content, r.uuid, tab, (value) => (tab = value));
    block(content).append(
      node('h3', 'Локальная сеть и Wi-Fi'),
      node(
        'p',
        operator()
          ? 'Для просмотра клиентов и радиоканалов нужна собственная сессия поддержки и доступный SSH.'
          : 'Данные локальной сети доступны инженеру в активной сессии.'
      )
    );
  }
  refreshPage = syncNetwork;
  await syncNetwork();
}
async function showNetwork(root, uuid, tab, onMode) {
  const bar = block(root),
    radios = block(root),
    clients = block(root);
  const modes = node('div', '', 'network-modes');
  bar.prepend(modes);
  const all = action('Все устройства', () => switchMode('lan'));
  const wifi = action('Wi-Fi', () => switchMode('wifi'));
  modes.append(all, wifi);
  function switchMode(value) {
    tab = value;
    onMode(tab);
    all.setAttribute('aria-pressed', String(tab === 'lan'));
    wifi.setAttribute('aria-pressed', String(tab === 'wifi'));
    radios.hidden = tab !== 'wifi';
    history.replaceState(null, '', '#router/' + uuid + '/' + tab);
    renderRows();
  }
  const tools = node('div', '', 'station-search');
  bar.append(tools);
  const search = field(tools, 'Поиск по IP, MAC или имени', '', 'search');
  const historyOptions = node('details');
  historyOptions.append(node('summary', 'Хранение истории'));
  const remember = check(historyOptions, 'Запоминать MAC и даты наблюдений при обновлении', false);
  remember.onchange = () =>
    (historyOptions.querySelector('summary').textContent = remember.checked
      ? 'Хранение истории · включено'
      : 'Хранение истории');
  bar.append(historyOptions);
  let data;
  switchMode(tab);
  async function load() {
    data = await api(`/api/routers/${uuid}/network?remember=${remember.checked}`, 'POST');
    radios.replaceChildren(node('h3', 'Радиоинтерфейсы · ' + new Date().toLocaleTimeString('ru')));
    const channels = node('div', '', 'radio-list');
    for (const w of data.wifi) {
      const section = node('section');
      section.append(node('strong', w.name), node('p', w.channel || 'Канал не определён'));
      const facts = node('dl');
      for (const [name, value] of [
        ['Занятость', w.load == null ? '—' : w.load + '%'],
        ['Клиенты', w.clients],
        ['Шум', w.noise == null ? '—' : w.noise + ' дБм'],
      ]) {
        const pair = node('div');
        pair.append(node('dt', name), node('dd', value ?? '—'));
        facts.append(pair);
      }
      section.append(facts);
      if (w.load >= 80) section.append(node('small', 'Проверьте другой канал', 'stale'));
      channels.append(section);
    }
    radios.append(channels);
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
    const query = search.value.trim().toLowerCase();
    const rows = Object.entries(data.stations).filter(
      ([mac, s]) =>
        (tab !== 'wifi' || s.signal || data.wifi.some((w) => w.name && w.name === s.link)) &&
        [mac, s.name, s.ip, s.alias].join(' ').toLowerCase().includes(query)
    );
    clients.replaceChildren(
      node('h3', (tab === 'wifi' ? 'Клиенты Wi-Fi' : 'Устройства') + ' · ' + rows.length)
    );
    if (!rows.length) clients.append(node('p', query ? 'Нет совпадений' : 'Нет данных об устройствах'));
    for (const [mac, s] of rows) {
      const entry = node('details', '', 'station');
      const head = node('summary');
      head.append(
        node('strong', s.alias || s.name || 'Без имени'),
        node('span', s.ip || '—'),
        node('small', mac),
        node('span', s.link || '—'),
        node('span', s.signal || '—', parseInt(s.signal) < -75 ? 'stale' : '')
      );
      entry.append(head);
      const details = node('dl');
      sheetFacts(details, [
        [
          'Аренда до',
          Number(s.expires) ? readableTime(s.expires) : s.expires === '0' ? 'Без срока' : '—',
        ],
        ['Приём / передача', [s['rx bitrate'] || '—', s['tx bitrate'] || '—'].join(' / ')],
        ['Время подключения', s['connected time']],
        ['Ошибки / повторы', [s['tx failed'] || '—', s['tx retries'] || '—'].join(' / ')],
        [
          'Наблюдения',
          s.first_seen ? readableTime(s.first_seen) + ' — ' + readableTime(s.last_seen) : null,
        ],
      ]);
      entry.append(details);
      if (s.first_seen)
        entry.append(
          action('Переименовать', async () => {
            const name = prompt('Имя устройства', s.alias || '');
            if (name === null) return;
            await api(`/api/routers/${uuid}/alias`, 'POST', { mac, name });
            await load();
          })
        );
      clients.append(entry);
    }
  }
  search.oninput = renderRows;
  tools.append(action('Обновить', load));
  historyOptions.append(
    action('Очистить историю', async () => {
      if (!confirm('Удалить имена и историю локальных устройств?')) return;
      remember.checked = false;
      remember.onchange();
      await api(`/api/routers/${uuid}/forget`, 'POST');
      await load();
    })
  );
  await load();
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
async function renderCustomer(root, c) {
  const devices = state.routers.filter((r) => r.client_id === c.id);
  const panel = block(root);
  const bar = node('div', '', 'client-profile-head');
  bar.append(
    action('← Клиенты', clientsPage),
    node('h2', c.name),
    action('Изменить', () => clientEditor(c, customerPage)),
    action('Обращения', () => clientCases(c, devices))
  );
  panel.append(bar);
  const contacts = node('div', '', 'client-contacts');
  for (const value of [c.contact, c.address])
    if (value) contacts.append(node('span', value), copyText(value));
  panel.append(contacts);
  function section(title, open = false) {
    const item = node('details', '', 'client-section');
    item.open = open;
    item.append(node('summary', title));
    panel.append(item);
    return item;
  }
  const summary = section(
    'Обслуживание · ' +
      customerPriority[c.priority || ''] +
      (c.instructions ? ' · Есть инструкция' : '')
  );
  const tiles = node('dl', '', 'client-facts');
  for (const [k, v] of [
    ['Другие контакты', c.contacts],
    ['Объекты', c.sites],
    ['Провайдер', c.provider],
    ['Установка', c.installed],
    ['Обслуживание до', c.until_date],
    ['Напомнить', c.reminder],
    ['Группы', c.tags],
    ['Инструкция', c.instructions],
    ['Заметки', c.notes],
  ])
    if (v) {
      const dd = node('dd', v);
      dd.append(copyText(v));
      tiles.append(node('dt', k), dd);
    }
  summary.append(tiles.childElementCount ? tiles : node('p', 'Дополнительные данные не указаны'));
  const routers = section('Роутеры · ' + devices.length, true);
  const rows = node('div', '', 'support-list linked-devices');
  for (const r of devices) {
    const row = node('div', '', 'linked-device');
    row.append(
      action(r.name, () => devicePage(r.uuid), 'quiet-action'),
      node('span', labels[r.status], 'status ' + r.status),
      action('Хронология', () => timelinePage(r))
    );
    rows.append(row);
  }
  routers.append(
    rows,
    action('Привязать роутер', () => clientEditor(c, customerPage, null, true))
  );
  const files = section('Документы и фотографии');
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

const decidingTasks = new Set();

async function ensureDecisionSession(task) {
  // A network reload can close the SSH forward before the inventory refreshes.
  // Never use the start/stop toggle here. It could close a newly opened session.
  const sessions = await api('/api/sessions/active');
  const current = sessions.find((session) => session.uuid === task.uuid);
  if (current) {
    if (current.actor !== profile.name) throw Error('Устройство занято другим инженером');
    return true;
  }
  if (sessions.some((session) => session.actor === profile.name))
    throw Error('Сначала завершите поддержку другого роутера');
  const name = state.routers.find((r) => r.uuid === task.uuid)?.name || task.name || task.uuid;
  if (
    !confirm(
      'Для задачи №' +
        task.id +
        ' нужна связь с ' +
        name +
        '. Открыть новую сессию поддержки и продолжить? Таймер отката не изменится.'
    )
  )
    return false;
  const session = await api(`/api/routers/${task.uuid}/support/start`, 'POST');
  state.sessions.set(task.uuid, { ...session, uuid: task.uuid, actor: profile.name });
  refreshWorkspace();
  if (session.backup_warning) alert(session.backup_warning);
  return true;
}

function taskTable(box, rows, load) {
  if (!rows.length) {
    box.replaceChildren(node('p', 'Задач пока нет'));
    return;
  }
  const next = document.createDocumentFragment();
  const compact = box.classList.contains('support-list');
  const opened = new Set(
    [...box.querySelectorAll('details[data-task][open]')].map((el) => el.dataset.task)
  );
  const tableRows = [];
  for (const t of rows) {
    const buttons = node('div', '', 'task-buttons');
    const uuid = t.uuid;
    const mine = t.actor === profile.name;
    const result = node('div');
    const taskLabel = '#' + t.id + ' · ' + (taskNames[t.kind] || t.kind);
    const changeText = (t.previous ? t.previous + ' → ' : '') + (t.value || '');
    const device =
      t.name &&
      action(t.name, () => {
        const router = state.routers.find((x) => x.uuid === uuid);
        if (!router) throw Error('Устройство недоступно');
        return actionsPage(router);
      });
    result.append(node('strong', taskStates[t.status] || t.status));
    if (!compact) result.append(node('p', t.detail));
    if (t.status === 'running' || t.status === 'waiting') {
      const progress = node('progress');
      progress.max = 100;
      progress.value = t.progress || 10;
      result.append(progress);
    }
    if (t.remaining)
      result.append(node('small', 'Ещё ' + t.remaining + ' · каждые ' + t.period + ' мин'));
    const change = async (decision, at = 0) => {
      if (decidingTasks.has(t.id)) return;
      decidingTasks.add(t.id);
      for (const button of buttons.querySelectorAll('button')) button.disabled = true;
      try {
        if (t.status === 'waiting' && !(await ensureDecisionSession(t))) return;
        await api(`/api/routers/${uuid}/actions/${t.id}/decision`, 'POST', { decision, at });
        if (decision === 'check')
          alert('HTTPS, SSH, ping и DNS отвечают. Чтобы сохранить изменения, нажмите «Оставить».');
      } finally {
        decidingTasks.delete(t.id);
        for (const button of buttons.querySelectorAll('button')) button.disabled = false;
        if (box.isConnected)
          await load().catch((error) => {
            byId('sync').textContent = error.message;
          });
      }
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
    if (decidingTasks.has(t.id)) {
      for (const button of buttons.querySelectorAll('button')) button.disabled = true;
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
    if (compact) {
      const row = node('article', '', 'support-task');
      const info = node('details');
      info.dataset.task = t.id;
      info.open = opened.has(String(t.id));
      const title = node('summary');
      title.append(
        node('strong', taskLabel + ' · ' + (t.name || uuid)),
        node('small', readableTime(t.due) + ' · ' + t.actor)
      );
      info.append(title);
      if (changeText) info.append(node('p', changeText));
      if (t.detail) info.append(node('p', t.detail));
      if (device) info.append(device);
      result.className = 'task-outcome';
      result.dataset.status = t.status;
      row.append(info, result, buttons);
      next.append(row);
    } else {
      const heading = node('div');
      heading.append(node('strong', taskLabel), node('p', changeText));
      if (device) heading.append(device);
      tableRows.push([heading, readableTime(t.due), t.actor, result, buttons]);
    }
  }
  if (!compact) grid(next, ['Задача', 'Запуск', 'Автор', 'Результат', 'Управление'], tableRows);
  replaceListing(box, next);
  updateClocks();
}
function updateClocks() {
  for (const el of document.querySelectorAll('.guard-clock')) {
    const seconds = Math.ceil(Number(el.dataset.end) - sec());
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
    if (
      busy ||
      root.hidden ||
      document.hidden ||
      root.querySelector('details[open] input[type=datetime-local]')
    )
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
async function renderTasks(root) {
  root.replaceChildren();
  const panel = block(root);
  const bar = node('div', '', 'support-tools');
  const list = node('div', '', 'support-list task-list');
  const footer = node('div', '', 'session-pager');
  const count = node('span', '', 'session-info');
  const nav = node('div', '', 'session-nav');
  footer.append(count, nav);
  const q = node('input'),
    actor = node('input');
  q.type = actor.type = 'search';
  q.placeholder = canCustomers() ? 'Клиент или роутер' : 'Роутер';
  actor.placeholder = 'Инженер';
  q.setAttribute('aria-label', 'Поиск задач');
  actor.setAttribute('aria-label', 'Инженер');
  const status = choice([['', 'Все состояния'], ...Object.entries(taskStates)]);
  status.setAttribute('aria-label', 'Состояние задачи');
  bar.append(q, actor, status);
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
    const pages = Math.max(1, Math.ceil(data.total / 25));
    if (n > pages) {
      n = pages;
      return load();
    }
    taskTable(list, data.items, load);
    count.textContent = 'Задач · ' + data.total;
    pageLinks(nav, n, pages, (v) => {
      n = v;
      list.scrollTop = 0;
      return load();
    });
  }
  const notice = node('small', '', 'task-notice');
  notice.setAttribute('role', 'status');
  bar.append(
    action(
      'Создать задачу',
      () => {
        if (!state.routers.length) throw Error('Нет доступных роутеров');
        const { dialog, body } = customerDialog('Новая задача', 'К действиям', async () => {
          const r = state.routers.find((x) => x.uuid === selector.value);
          if (!r) throw Error('Выберите роутер');
          await actionsPage(r);
          return true;
        });
        const search = field(body, 'Поиск роутера', '', 'search');
        const selector = namedChoice(body, 'Роутер', []);
        search.oninput = () => {
          const matches = state.routers.filter((r) =>
            matchesRouter(r, search.value.trim().toLowerCase())
          );
          selector.replaceChildren(
            ...matches.map((r) => new Option([r.name, r.public_ip].filter(Boolean).join(' · '), r.uuid))
          );
        };
        search.oninput();
        dialog.showModal();
      },
      ''
    )
  );
  panel.append(bar, notice, list, footer);
  let timer;
  function reset() {
    n = 1;
    request++;
    clearTimeout(timer);
    timer = setTimeout(() => load().catch((e) => (notice.textContent = e.message)), 250);
  }
  q.oninput = actor.oninput = status.onchange = reset;
  root.refresh = () => {
    if (!list.querySelector('details[open] input[type=datetime-local]')) return load();
  };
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
  rememberDevice(uuid);
  root.classList.add('device-layout');
  const crumbs = node('div', '', 'device-crumbs');
  const back = { cards: '← К обзору', table: '← К списку устройств', monitor: '← К мониторингу' };
  crumbs.append(action(back[fleetMode], () => overview(true), 'quiet-action'));
  const related = r.client_id && state.routers.filter((x) => x.client_id === r.client_id);
  if (related?.length > 1)
    crumbs.append(
      action(
        'Следующий роутер →',
        () =>
          devicePage(related[(related.findIndex((x) => x.uuid === uuid) + 1) % related.length].uuid),
        'quiet-action'
      )
    );
  const header = node('div', '', 'device-heading');
  const identity = node('div', '', 'device-identity');
  const title = workspace.querySelector('h1');
  const status = action('', () => showHistory(r), 'status');
  status.title = 'История связи и состояние SSH';
  const meta = node('div', '', 'device-caption');
  const info = action('Сведения и заметки', () => openDeviceSheet(r), 'quiet-action');
  info.classList.add('device-extra');
  info.dataset.uuid = uuid;
  info.setAttribute('aria-haspopup', 'dialog');
  info.append(node('span', '', 'note-flag'));
  const controls = node('div', '', 'device-session');
  identity.append(title, status, meta, info);
  header.append(identity, controls);
  const bar = node('nav', '', 'device-nav');
  bar.setAttribute('aria-label', 'Разделы устройства');
  const tabs = [
    ['overview', 'Обзор', () => devicePage(uuid)],
    ['internet', 'Интернет', () => internetPage(r)],
    ['lan', 'LAN и Wi-Fi', () => networkPage(r)],
    ['charts', 'Графики', () => devicePage(uuid, 'charts')],
    ['actions', 'Действия', () => actionsPage(r)],
  ];
  const others = [
    ['diagnostics', 'Диагностика', () => devicePage(uuid, 'diagnostics')],
    ['history', 'Хронология', () => timelinePage(r)],
  ];
  if (operator()) others.push(['backups', 'Резервные копии', () => backupPage(uuid)]);
  if (admin()) others.push(['settings', 'Настройки', () => devicePage(uuid, 'settings')]);
  const active = tab === 'wifi' ? 'lan' : tab;
  for (const [key, text, handler] of tabs) {
    const button = action(text, handler, 'quiet-action');
    if (active === key) button.setAttribute('aria-current', 'page');
    bar.append(button);
  }
  const more = node('details', '', 'device-more');
  const current = others.find(([key]) => key === tab);
  const summary = node('summary', (current?.[1] || 'Ещё') + ' ▾');
  if (current) summary.setAttribute('aria-current', 'page');
  const list = node('div');
  for (const [key, text, handler] of others) {
    const b = action(text, handler, 'quiet-action');
    if (key === tab) b.setAttribute('aria-current', 'page');
    list.append(b);
  }
  if (admin())
    list.append(
      action(
        'Журнал событий',
        () => {
          more.open = false;
          openJournal(uuid);
        },
        'quiet-action'
      )
    );
  list.append(
    action(
      'К карточке',
      () => {
        overview();
        elements.search.value = uuid;
        byId('filter').value = '';
        resetPage();
        elements.routers.scrollIntoView();
      },
      'quiet-action'
    )
  );
  more.append(summary, list);
  more.onkeydown = (e) => {
    if (e.key === 'Escape') {
      more.open = false;
      summary.focus();
    }
  };
  more.onfocusout = (e) => {
    if (e.relatedTarget && !more.contains(e.relatedTarget)) more.open = false;
  };
  bar.append(more);
  root.prepend(crumbs, header, bar);
  let signature;
  root.syncDevice = () => {
    const item = state.routers.find((x) => x.uuid === uuid);
    if (!item) {
      queueMicrotask(() => {
        if (root.isConnected) overview(true);
      });
      return;
    }
    r = item;
    title.textContent = r.name;
    status.className = 'status ' + r.status;
    status.textContent = labels[r.status] + (r.status_since ? ' · ' + duration(r.status_since) : '');
    meta.textContent = [r.model, r.public_ip, r.ip_isp].filter(Boolean).join(' · ');
    noteFlag(info, r);
    root.querySelector('.device-note')?.update();
    const s = state.sessions.get(uuid);
    const online = r.status === 'online';
    const next = JSON.stringify([
      r.status,
      s?.id,
      s?.actor,
      s?.external,
      s?.web_url,
      s?.expires_at,
      hasMine(),
      consentText(r),
    ]);
    if (next === signature) return;
    signature = next;
    controls.replaceChildren();
    root.classList.toggle('own-device-session', !!ownSession(r) && operator());
    if (!operator()) return;
    if (r.consent) controls.append(node('small', consentText(r)));
    if (s?.external) {
      controls.append(node('small', 'Занято · ' + (s.actor || 'другой инженер')));
      return;
    }
    if (!s && r.consent && r.approved <= sec()) return;
    if (!s && (!online || hasMine())) {
      if (!online) controls.append(action('История связи', () => showHistory(r)));
      else controls.append(node('small', 'Завершите поддержку другого роутера'));
      return;
    }
    const toggle = action(
      s ? 'Завершить поддержку' : 'Начать поддержку',
      () => finishOrStart(r, toggle),
      s ? 'secondary session-stop' : ''
    );
    if (s) {
      if (s.expires_at) controls.append(node('small', '', 'remaining'));
      if (online) {
        controls.append(
          action('SSH', () => openTerminal(r), ''),
          action('Файлы', () => openTransfer(r))
        );
        if (s.web_url)
          controls.append(action('Web', () => window.open(s.web_url, '_blank', 'noopener')));
      }
      if (s.actor)
        controls.append(
          action('Продлить', async () => {
            await api(`/api/sessions/${s.id}/extend`, 'POST');
            await loadRouters();
          })
        );
    }
    controls.append(toggle);
    refreshTimers();
  };
  root.syncDevice();
  history.replaceState(null, '', '#router/' + uuid + '/' + tab);
}
document.addEventListener('click', (event) => {
  const more = workspace.querySelector('.device-more[open]');
  if (more && !more.contains(event.target)) more.open = false;
});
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
  container.append(node('strong', h?.value != null ? h.value + ' / 100' : 'Нет оценки'));
  if (!h) return;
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
  const report = block(root, 'Доступность интернета');
  report.append(
    action('График задержки', () => devicePage(r.uuid, 'charts', 'ping')),
    action('Проверки и тест скорости', () => actionsPage(r))
  );
  const box = node('div');
  report.append(box);
  async function load() {
    const x = await api(`/api/routers/${r.uuid}/connectivity`);
    box.replaceChildren();
    if (!x.traffic) {
      box.append(node('p', 'Нет данных о подключении'));
      return;
    }
    const last = x.last;
    if (last) {
      box.append(node('p', 'Последняя проверка · ' + readableTime(last.stamp)));
      const tiles = node('div', '', 'stats');
      for (const [key, value] of [
        ['Потери · 1.1.1.1', last.loss == null ? '—' : last.loss + ' %'],
        ['9.9.9.9', last.second == null ? '—' : last.second ? 'Отвечает' : 'Нет ответа'],
        [
          'DNS',
          last.dns_ok === 0
            ? 'Проверка не прошла'
            : last.dns_ms == null
              ? 'Нет замера'
              : last.dns_ms + ' мс',
        ],
        ['Джиттер', last.jitter == null ? '—' : last.jitter + ' мс'],
      ]) {
        const tile = node('div');
        tile.append(node('small', key), node('strong', value));
        tiles.append(tile);
      }
      box.append(tiles);
      if (x.probes_day != null)
        box.append(
          node(
            'small',
            'Парных проверок за сутки · ' +
              x.probes_day +
              ' · Оба адреса недоступны · ' +
              x.dual_failures_day
          )
        );
    } else box.append(node('p', 'Нет парных измерений. Проверьте версию агента и облегчённый режим.'));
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
    if (!x.addresses.length) box.append(node('p', 'Изменений не зарегистрировано'));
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
