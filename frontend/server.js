// The server dashboard has its own refresh interval, independent of the router list.
function serverPage() {
  const root = systemPage('Состояние сервера', 'server');
  root.id = 'server-view';
  const header = node('div', '', 'infra-head');
  const stamp = node('small', 'Получаем показатели…');
  stamp.setAttribute('role', 'status');
  const interval = choice(
    [
      ['0', 'Пауза'],
      ['15', '15 с'],
      ['30', '30 с'],
      ['60', '1 мин'],
    ],
    pref('server-refresh', 30)
  );
  const automatic = node('label', 'Автообновление');
  automatic.append(interval);
  const refresh = action('Обновить', () => load(true));
  header.append(workspace.querySelector('h1'), stamp, automatic, refresh);
  const warning = node('div', '', 'infra-warning');
  warning.setAttribute('role', 'alert');
  const cards = node('div', '', 'infra-grid');
  const workload = node('div', '', 'infra-work');
  const detail = block(root);
  detail.classList.add('infra-detail');
  detail.id = 'server-detail';
  const chart = node('div', '', 'infra-chart');
  const chartHeader = node('div', '', 'infra-chart-head');
  const chartTitle = node('h3');
  const periods = node('div', '', 'infra-periods');
  periods.setAttribute('role', 'group');
  periods.setAttribute('aria-label', 'Период графика сервера');
  const plot = node('div', '', 'infra-plot');
  const stats = node('div', '', 'infra-stats');
  chartHeader.append(chartTitle, periods);
  chart.append(chartHeader, plot, stats);
  const facts = node('div', '', 'infra-facts');
  detail.append(chart, facts);
  root.prepend(header, warning, cards, workload);
  const checks = block(root);
  checks.classList.add('infra-checks');
  const status = node('div', '', 'infra-status');
  const explanation = node('div', '', 'infra-explanation');
  checks.append(status, explanation);

  const percent = (v) => (v == null ? '—' : Number(v.toFixed(1)).toLocaleString('ru') + '%');
  const number = (v) => (v == null ? '—' : Number(v.toFixed(1)).toLocaleString('ru'));
  const bytes = (v) =>
    v == null ? '—' : v >= 1073741824 ? number(v / 1073741824) + ' ГиБ' : prettySize(Math.round(v));
  const uptime = (s) =>
    s == null
      ? '—'
      : Math.floor(s / 86400) +
        ' д ' +
        Math.floor((s % 86400) / 3600) +
        ' ч ' +
        Math.floor((s % 3600) / 60) +
        ' мин';
  const time = (s) =>
    new Date(s * 1000).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
  const metrics = [
    ['cpu', 'CPU', percent],
    ['ram', 'ОЗУ', percent],
    ['disk', 'Диск', percent],
    ['db', 'SQLite', bytes],
    ['online', 'Онлайн / всего', number],
    ['sessions', 'Сессии', number],
    ['pending', 'Задачи', number],
    ['updates', 'Обновления', number],
    ['errors', 'Ошибки · 24 ч', number],
  ];
  let x,
    latency,
    cert,
    certificateError = '',
    lastCert = 0,
    history = [],
    lastHistory = 0;
  let selectedStamp;
  let key = 'cpu',
    hours = 1,
    selectedCheck = '',
    timer,
    busy = false,
    checking = false;
  const controls = new Map();
  for (const [id, title, format] of metrics) {
    const button = node('button', '', 'secondary infra-tile');
    button.dataset.metric = id;
    button.setAttribute('aria-controls', detail.id);
    const value = node('strong', '—');
    const caption = node('small');
    const meter = node('span', '', 'infra-meter');
    meter.append(node('span'));
    button.append(node('span', title), value, caption);
    if (format === percent) button.append(meter);
    button.onclick = () => {
      selectedStamp = null;
      key = id;
      showDetail();
      if (matchMedia('(max-width:760px)').matches) detail.scrollIntoView({ block: 'nearest' });
    };
    (['cpu', 'ram', 'disk', 'db'].includes(id) ? cards : workload).append(button);
    controls.set(id, { button, value, caption });
  }
  for (const h of [1, 6, 24]) {
    const b = node('button', h + ' ч', 'secondary');
    b.dataset.hours = h;
    b.onclick = () => {
      hours = h;
      showDetail();
    };
    periods.append(b);
  }
  const statusButtons = new Map();
  for (const [id, title] of [
    ['api', 'API'],
    ['services', 'Службы'],
    ['tls', 'Сертификат TLS'],
    ['backup', 'Резервная копия'],
  ]) {
    const b = node('button', '', 'secondary');
    const value = node('strong', '—');
    b.append(node('span', title), value);
    b.dataset.check = id;
    b.onclick = () => {
      selectedCheck = selectedCheck === id ? '' : id;
      showChecks();
    };
    statusButtons.set(id, { b, value });
    status.append(b);
  }
  function showChecks() {
    if (!x) return;
    const services = Object.entries(x.services || {});
    // Debian may expose the same active daemon as both ssh and sshd.
    const ssh = services.filter(([name]) => name === 'ssh' || name === 'sshd');
    const activeSSH = ssh.find(([, state]) => state === 'active');
    const alias = ssh.find((entry) => entry !== activeSSH && entry[1] !== 'failed');
    if (activeSSH && alias) services.splice(services.indexOf(alias), 1);
    const states = {
      active: 'Работает',
      failed: 'Ошибка',
      inactive: 'Неактивна',
      activating: 'Запускается',
      deactivating: 'Останавливается',
      unknown: 'Неизвестно',
    };
    const active = services.filter(([, state]) => state === 'active').length;
    const backupAge = x.backup ? x.stamp - x.backup : null;
    const readings = {
      api: [
        latency + ' мс',
        false,
        [
          ['Версия', x.version],
          ['API работает', uptime(x.uptime)],
          ['Сервер работает', uptime(x.host_uptime)],
          ['Ответ API со сбором метрик', latency + ' мс'],
        ],
      ],
      services: [
        services.length ? active + ' / ' + services.length : 'Нет данных',
        services.some(([, s]) => s === 'failed'),
        services.map(([unit, s]) => [unit, states[s] || s]),
      ],
      tls: [
        certificateError ? 'Ошибка' : cert ? cert.days + ' дн.' : 'Проверка…',
        !!certificateError || cert?.days <= 14,
        [
          ['Домен', cert?.domain],
          ['Действует до', cert?.expires ? readableTime(cert.expires) : null],
          ['Проверка', certificateError || (lastCert ? readableTime(lastCert / 1000) : 'В процессе')],
        ],
      ],
      backup: [
        backupAge == null
          ? 'Нет отметки'
          : backupAge < 3600
            ? Math.floor(backupAge / 60) + ' мин назад'
            : Math.floor(backupAge / 3600) + ' ч назад',
        backupAge == null || backupAge > 129600,
        [
          ['Последняя проверенная копия', x.backup ? readableTime(x.backup) : 'Нет отметки'],
          ['Порог предупреждения', '36 ч'],
          ['Таймер копирования', states[x.services?.['router-support-backup.timer']] || 'Нет данных'],
        ],
      ],
    };
    for (const [id, { b, value }] of statusButtons) {
      value.textContent = readings[id][0];
      b.classList.toggle('attention', readings[id][1]);
      b.setAttribute('aria-expanded', String(id === selectedCheck));
    }
    explanation.hidden = !selectedCheck;
    if (selectedCheck) {
      const lines = readings[selectedCheck][2];
      explanation.replaceChildren(
        lines.length ? dataList(lines) : node('p', 'Сведения systemd недоступны')
      );
    }
  }
  function dataList(rows) {
    const dl = node('dl');
    for (const [label, value] of rows) {
      const line = node('div');
      line.append(node('dt', label), node('dd', value ?? '—'));
      dl.append(line);
    }
    return dl;
  }
  function growth() {
    if (x.growth == null) return 'Нет замера за сутки';
    return (x.growth < 0 ? '−' : '+') + bytes(Math.abs(x.growth));
  }
  function paint() {
    const full = x.ports > 0 && x.devices >= x.ports;
    const hints = {
      cpu: x.cores ? 'Логических ядер · ' + x.cores : 'Загрузка процессора',
      ram: x.ram_available == null ? 'Память' : 'Доступно ' + bytes(x.ram_available),
      disk: 'Свободно ' + bytes(x.free),
      db: growth(),
      online: full ? 'Нет свободных портов' : 'Без SSH · ' + (x.degraded ?? '—'),
      sessions: 'Активные',
      pending: 'Ошибок за сутки · ' + (x.failures ?? '—'),
      updates: 'В очереди и работе',
      errors: 'В журнале',
    };
    for (const [id, , format] of metrics) {
      const { button, value, caption } = controls.get(id);
      value.textContent =
        id === 'online' ? number(x.online) + ' / ' + number(x.devices) : format(x[id]);
      caption.textContent = hints[id];
      button.classList.toggle(
        'attention',
        (format === percent && x[id] >= 90) ||
          (id === 'errors' && x.errors > 0) ||
          (id === 'pending' && x.failures > 0) ||
          (id === 'online' && (full || x.degraded > 0))
      );
      if (format === percent)
        button.querySelector('.infra-meter span').style.width = (x[id] || 0) + '%';
    }
    showDetail();
    showChecks();
  }
  function showDetail() {
    for (const [id, { button }] of controls) button.setAttribute('aria-pressed', String(key === id));
    for (const b of periods.children)
      b.setAttribute('aria-pressed', String(Number(b.dataset.hours) === hours));
    if (!x) return;
    const [, title, format] = metrics.find(([id]) => id === key);
    chartTitle.textContent = key === 'online' ? 'Роутеры онлайн' : title;
    const start = x.stamp - hours * 3600;
    const points = history.filter(
      (p) => p.stamp >= start && p.stamp <= x.stamp && Number.isFinite(p[key])
    );
    const focused = plot.contains(document.activeElement);
    plot.replaceChildren();
    stats.replaceChildren();
    if (points.length < 2) plot.append(node('p', 'График появится после двух минутных замеров.'));
    else {
      const values = points.map((p) => p[key]);
      const low = Math.min(...values),
        high = Math.max(...values);
      const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
      for (const [name, v] of [
        ['Мин', low],
        ['Среднее', avg],
        ['Пик', high],
      ])
        stats.append(node('span', name + ' · ' + format(v)));
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 640 100');
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('aria-label', 'Минутные замеры · ' + points.length);
      const path = document.createElementNS(svg.namespaceURI, 'path');
      const bottom = format === percent ? 0 : low;
      const top = format === percent ? 100 : high;
      path.setAttribute(
        'd',
        points
          .map((p, i) => {
            const gap = i === 0 || p.stamp - points[i - 1].stamp > 90;
            const height = top === bottom ? 50 : 96 - (92 * (p[key] - bottom)) / (top - bottom);
            return (
              (gap ? 'M' : 'L') +
              (640 * (p.stamp - start)) / (hours * 3600) +
              ' ' +
              height +
              (gap ? 'h0.1' : '')
            );
          })
          .join(' ')
      );
      svg.append(path);
      const marker = node('div', '', 'infra-marker');
      const legend = node('div', '', 'infra-legend');
      const point = node('strong');
      legend.append(node('span', time(start)), point, node('span', time(x.stamp)));
      plot.append(svg, marker, legend);
      let cursor;
      svg.setAttribute('tabindex', '0');
      svg.setAttribute('role', 'slider');
      svg.setAttribute('aria-valuemin', '0');
      svg.setAttribute('aria-valuemax', String(points.length - 1));
      svg.onkeydown = (e) => {
        const targets = {
          ArrowLeft: cursor - 1,
          ArrowRight: cursor + 1,
          Home: 0,
          End: points.length - 1,
        };
        if (!Object.hasOwn(targets, e.key)) return;
        e.preventDefault();
        inspect(Math.max(0, Math.min(points.length - 1, targets[e.key])));
      };
      function inspect(i, manual = true) {
        if (manual) selectedStamp = points[i].stamp;
        cursor = i;
        const p = points[i];
        marker.style.left = (100 * (p.stamp - start)) / (hours * 3600) + '%';
        point.textContent = time(p.stamp) + ' · ' + format(p[key]);
        svg.setAttribute('aria-valuenow', String(i));
        svg.setAttribute('aria-valuetext', point.textContent);
      }
      const nearest =
        selectedStamp == null
          ? points.length - 1
          : points.reduce(
              (best, p, i) =>
                Math.abs(p.stamp - selectedStamp) < Math.abs(points[best].stamp - selectedStamp)
                  ? i
                  : best,
              0
            );
      inspect(nearest, false);
      if (focused) svg.focus({ preventScroll: true });
      svg.onpointermove = svg.onpointerdown = (e) => {
        const rect = svg.getBoundingClientRect();
        const t = start + (hours * 3600 * (e.clientX - rect.left)) / rect.width;
        let i = points.findIndex((p) => p.stamp >= t);
        if (i < 0) i = points.length - 1;
        if (i > 0 && t - points[i - 1].stamp < points[i].stamp - t) i--;
        inspect(i);
      };
    }
    const rows = {
      cpu: [
        ['Логические ядра', x.cores],
        ['Нагрузка за 1 / 5 / 15 мин', x.load?.join(' / ')],
        ['Сервер работает', uptime(x.host_uptime)],
      ],
      ram: [
        ['Всего', bytes(x.ram_total)],
        ['Доступно', bytes(x.ram_available)],
        [
          'Свободно в swap',
          x.swap_total
            ? bytes(x.swap_free) + ' / ' + bytes(x.swap_total)
            : x.swap_total === 0
              ? 'Отключён'
              : '—',
        ],
      ],
      disk: [
        ['Объём раздела', bytes(x.disk_total)],
        ['Занято', bytes(x.disk_used)],
        ['Доступно', bytes(x.free)],
      ],
      db: [
        ['Файл SQLite', bytes(x.db)],
        ['Изменение', growth()],
        ['Базовый замер', x.baseline ? readableTime(x.baseline) : 'Ещё нет данных'],
      ],
      online: [
        ['Без SSH / офлайн', (x.degraded ?? '—') + ' / ' + (x.offline ?? '—')],
        ['Без наблюдений', x.unknown],
        ['Открытых обратных портов', x.tunnels],
        ['Назначено портов', x.devices + ' / ' + (x.ports ?? '—')],
      ],
      sessions: [
        ['Активные сессии', x.sessions],
        ['Роутеры онлайн', x.online],
        ['Обратные туннели', x.tunnels],
      ],
      pending: [
        ...Object.entries(x.task_states || {}).map(([k, v]) => [taskStates[k] || k, v]),
        ['Ошибки задач за сутки', x.failures],
      ],
      updates: [
        ['Очередь и установка', x.updates],
        ['Версия сервера', x.version],
      ],
      errors: [['Ошибки за сутки', x.errors], ...Object.entries(x.errors_by_category || {})],
    };
    const links = {
      sessions: ['Открыть сессии', sessionsPage],
      pending: ['Открыть задачи', tasksPage],
      updates: ['К обновлениям', updatePage],
      errors: ['Ошибки в журнале', () => openJournal('', '', { level: 'ERROR', period: '24' })],
      online: ['Роутеры без SSH', () => temporaryFleetFilter('degraded')],
    };
    facts.replaceChildren(dataList(rows[key]));
    if (links[key]) facts.append(action(...links[key]));
  }
  function schedule() {
    clearTimeout(timer);
    if (!root.isConnected || document.hidden || !Number(interval.value)) return;
    timer = setTimeout(() => load(), Number(interval.value) * 1000);
  }
  async function checkCertificate() {
    if (checking) return;
    checking = true;
    try {
      cert = await api('/api/certificate');
      certificateError = '';
    } catch (error) {
      certificateError = error.message;
      cert = null;
    } finally {
      checking = false;
      lastCert = Date.now();
      if (root.isConnected) showChecks();
    }
  }
  async function load(manual = false) {
    if (busy || !root.isConnected) return;
    busy = true;
    refresh.disabled = true;
    clearTimeout(timer);
    if (manual || !lastCert || Date.now() - lastCert >= 300000) checkCertificate();
    const begin = performance.now();
    try {
      const historyDue = manual || !lastHistory || Date.now() - lastHistory >= 60000;
      const value = await api('/api/infrastructure?history=' + (historyDue ? 'true' : 'false'));
      if (!root.isConnected) return;
      latency = Math.round(performance.now() - begin);
      x = value;
      x.stamp ??= sec();
      if (x.history) {
        history = x.history;
        lastHistory = Date.now();
      }
      stamp.textContent = 'Данные на ' + new Date(x.stamp * 1000).toLocaleTimeString('ru');
      warning.textContent = '';
      paint();
    } catch (error) {
      warning.textContent = (x ? 'Показан последний успешный замер. ' : '') + error.message;
      if (!x) stamp.textContent = 'Данные недоступны';
    } finally {
      busy = false;
      refresh.disabled = false;
      schedule();
    }
  }
  interval.onchange = () => {
    storePref('server-refresh', interval.value);
    if (Number(interval.value)) load();
    else schedule();
  };
  function visibility() {
    if (document.hidden) clearTimeout(timer);
    else if (Number(interval.value)) load();
  }
  document.addEventListener('visibilitychange', visibility);
  disposePage = () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', visibility);
  };
  refreshPage = () => load(true);
  return load();
}
