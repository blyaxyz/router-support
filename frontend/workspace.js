let profile = {};
let viewRevision = 0;
let refreshPage;
let disposePage;
const workspace = byId('workspace');
const nav = byId('nav');
const readableTime = (stamp) => new Date(stamp * 1000).toLocaleString('ru');
const admin = () => profile.role === 'admin';
const operator = () => profile.role !== 'observer';

function node(tag, text = '', cls = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  if (cls) item.className = cls;
  return item;
}
function block(parent, title) {
  const section = node('section', '', 'work-block glass-panel');
  if (title) section.append(node('h3', title));
  parent.append(section);
  return section;
}
function action(label, handler, cls = 'secondary') {
  const button = node('button', label, cls);
  button.type = 'button';
  button.onclick = async () => {
    button.disabled = true;
    try {
      await handler();
    } catch (error) {
      alert(error.message);
    } finally {
      button.disabled = false;
    }
  };
  return button;
}
function choice(options, selected) {
  const select = node('select');
  for (const [value, label] of options) select.add(new Option(label, value));
  if (selected !== undefined) select.value = String(selected);
  return select;
}
function check(parent, title, checked = false) {
  const label = node('label');
  const box = node('input');
  box.type = 'checkbox';
  box.checked = checked;
  label.append(box, ' ' + title);
  parent.append(label);
  return box;
}
function field(parent, label, value = '', type = 'text') {
  const wrap = node('label', label);
  const input = node(type === 'textarea' ? 'textarea' : 'input');
  if (type !== 'textarea') input.type = type;
  input.value = value || '';
  wrap.append(input);
  parent.append(wrap);
  return input;
}
async function api(url, method = 'GET', data) {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(
      typeof result.detail === 'string'
        ? result.detail
        : 'Ошибка ' + response.status + '. Проверьте данные и права доступа.'
    );
  return result;
}
function clearDeviceURL() {
  if (location.hash.startsWith('#router/'))
    history.replaceState(null, '', location.pathname + location.search);
}
function page(title, key) {
  if (!byId('overview').hidden) inventoryScroll = window.scrollY;
  clearDeviceURL();
  disposePage?.();
  disposePage = null;
  viewRevision++;
  refreshPage = null;
  workspace.hidden = false;
  byId('overview').hidden = true;
  document.querySelector('.hero').hidden = true;
  workspace.replaceChildren(node('h1', title));
  markSection(key);
  window.scrollTo(0, 0);
  const area = node('div', '', 'work-area');
  workspace.append(area);
  return area;
}
function overview(restore = false) {
  clearDeviceURL();
  disposePage?.();
  disposePage = null;
  viewRevision++;
  refreshPage = null;
  workspace.replaceChildren();
  workspace.hidden = true;
  byId('overview').hidden = false;
  document.querySelector('.hero').hidden = false;
  markSection('Обзор');
  if (restore) render();
  else resetPage();
  window.scrollTo(0, restore ? inventoryScroll : 0);
}
// Build the replacement off-screen and swap it in one step, retaining table offsets.
function replaceListing(parent, content) {
  const previous = parent.querySelector('.scroll-table');
  const left = previous?.scrollLeft;
  const top = previous?.scrollTop;
  parent.replaceChildren(content);
  if (left || top) parent.querySelector('.scroll-table')?.scrollTo(left, top);
}
function grid(parent, columns, rows) {
  const wrap = node('div', '', 'scroll-table');
  const table = node('table');
  const head = table.createTHead().insertRow();
  for (const title of columns) head.append(node('th', title));
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const cell of values) row.insertCell().append(cell ?? '—');
  }
  wrap.append(table);
  parent.append(wrap);
}
const inventoryViews = {
  support: ['name', 'status', 'public_ip', 'cpu', 'ram', 'health', 'agent_version'],
  network: ['name', 'status', 'public_ip', 'ip_city', 'mac_address', 'ssh_port', 'last_seen'],
  hardware: ['name', 'status', 'model', 'chip', 'arch', 'firmware', 'agent_version'],
};
const inventoryLabels = {
  name: 'Устройство',
  status: 'Связь',
  public_ip: 'Внешний IP',
  cpu: 'CPU',
  ram: 'RAM',
  health: 'Оценка',
  agent_version: 'Агент',
  ip_city: 'Город',
  mac_address: 'MAC',
  ssh_port: 'Порт SSH',
  last_seen: 'Последний ответ',
  model: 'Модель',
  chip: 'Процессор',
  arch: 'Архитектура',
  firmware: 'OpenWrt',
};
let inventoryView = 'support',
  inventoryDescending = false,
  inventoryScroll = 0;
function initInventory() {
  const toggle = byId('inventory-toggle');
  toggle.onclick = () =>
    toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
  const saved = pref('inventory', {});
  const size = byId('inventory-size');
  if ([10, 25, 50, 100].includes(saved?.size)) size.value = String(saved.size);
  const save = () => storePref('inventory', { view: inventoryView, size: Number(size.value) });
  function switchView(view) {
    inventoryView = view;
    for (const button of byId('inventory-views').children)
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    const sort = byId('inventory-sort');
    const key = sort.value;
    sort.replaceChildren();
    for (const field of new Set([...inventoryViews[view], 'last_seen'])) {
      sort.append(new Option(inventoryLabels[field], field));
    }
    if ([...sort.options].some((o) => o.value === key)) sort.value = key;
    else inventoryDescending = false;
  }
  switchView(Object.hasOwn(inventoryViews, saved?.view) ? saved.view : 'support');
  for (const button of byId('inventory-views').children)
    button.onclick = () => {
      switchView(button.dataset.view);
      save();
      render();
    };
  size.onchange = () => {
    save();
    resetPage();
  };
  byId('inventory-sort').onchange = (e) => sortInventory(e.target.value, false);
  byId('inventory-direction').onclick = () => sortInventory(byId('inventory-sort').value, true);
}
function sortInventory(key, toggle) {
  const select = byId('inventory-sort');
  inventoryDescending =
    toggle && select.value === key ? !inventoryDescending : ['cpu', 'ram', 'last_seen'].includes(key);
  select.value = key;
  resetPage();
}
function inventoryValue(r, key) {
  if (key === 'cpu' || key === 'ram') {
    if (stale(r) || r.metrics?.[key] == null) return null;
    if (key === 'ram') return r.ram_mb ? (100 * r.metrics.ram) / r.ram_mb : null;
    return r.metrics.cpu;
  }
  if (key === 'status') return { offline: 0, degraded: 1, online: 2 }[r.status];
  if (key === 'health') return r.health?.value;
  if (key === 'chip') return hardwareName(r);
  if (key === 'arch') return rArch(r);
  if (key === 'last_seen') return Date.parse(r.last_seen);
  return r[key];
}
function compareInventory(a, b) {
  const key = byId('inventory-sort').value;
  const left = inventoryValue(a, key),
    right = inventoryValue(b, key);
  const missing = (x) => x == null || x === '' || Number.isNaN(x);
  if (missing(left) !== missing(right)) return missing(left) ? 1 : -1;
  if (missing(left)) return collator.compare(a.name, b.name);
  const diff = typeof left === 'number' ? left - right : collator.compare(left, right);
  return (inventoryDescending ? -diff : diff) || collator.compare(a.name, b.name);
}
function inventoryCell(td, key, r) {
  const v = inventoryValue(r, key);
  function pair(main, sub) {
    td.append(main instanceof Node ? main : node('span', main || '—'));
    if (sub) td.append(node('small', sub));
  }
  if (key === 'name') {
    const star = favoriteButton(r);
    const identity = node('div');
    const title = action(r.name, () => devicePage(r.uuid), 'row-name');
    identity.append(title);
    const client = customerFor(r);
    const sub = client?.name || (inventoryView === 'hardware' ? '' : r.model);
    if (sub) identity.append(node('small', sub));
    const wrapper = node('div', '', 'row-identity');
    wrapper.append(star, identity);
    td.append(wrapper);
  } else if (key === 'status') {
    const badge = action(labels[r.status], () => showHistory(r), 'status ' + r.status);
    badge.title = 'История связи и диагностика SSH';
    pair(badge, r.status_since ? duration(r.status_since) : 'Ответ · ' + relativeTime(r.last_seen));
  } else if (key === 'public_ip') {
    const ip = node('button', '', 'public-ip');
    bindPublicIp(ip, r);
    pair(ip, r.ip_isp);
  } else if (key === 'cpu' || key === 'ram') {
    if (v == null) {
      td.textContent = '—';
      td.title = stale(r) ? 'Нет свежих метрик' : 'Нет данных';
      return;
    }
    const b = action(Math.round(v) + ' %', () => devicePage(r.uuid, 'charts', key), 'row-load');
    b.title = metric(r, key) + ' · Открыть график';
    const progress = node('progress');
    progress.max = 100;
    progress.value = v;
    progress.setAttribute('aria-hidden', 'true');
    b.append(progress);
    if (readingClass(r, key) === 'stale') b.classList.add('hot');
    td.append(b);
  } else if (key === 'health') {
    td.textContent = v == null ? '—' : v + '/100' + (r.health.missing.length ? '*' : '');
    td.title = healthText(r);
  } else if (key === 'agent_version') {
    pair(
      v,
      r.agent_job
        ? { queued: 'В очереди', installing: 'Установка', verifying: 'Проверка' }[r.agent_job] ||
            'Обновление'
        : r.agent_update
          ? 'Доступна ' + r.agent_update
          : ''
    );
    if (r.agent_update || r.agent_job) td.classList.add('new-agent');
  } else if (key === 'last_seen') {
    td.textContent = relativeTime(r.last_seen);
    td.title = new Date(r.last_seen).toLocaleString('ru');
  } else if (key === 'chip') {
    pair(
      r.hardware?.soc || r.hardware?.cpu,
      [
        r.hardware?.soc && r.hardware?.cpu !== r.hardware.soc && r.hardware?.cpu,
        r.hardware?.logical && r.hardware.logical + ' лог. CPU',
      ]
        .filter(Boolean)
        .join(' · ')
    );
  } else if (key === 'arch') pair(v, r.hardware?.packages);
  else td.textContent = v || '—';
}
function renderTable(rows) {
  const box = byId('table');
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
  if (box.hidden || !rows.length) box.replaceChildren();
  if (box.hidden) return;
  const filters = [
    byId('filter').value,
    byId('group').value,
    byId('inventory-sort').value !== 'name' || inventoryDescending,
  ].filter(Boolean).length;
  byId('inventory-toggle').textContent = filters ? 'Фильтры · ' + filters : 'Фильтры';
  const direction = byId('inventory-direction');
  direction.textContent = inventoryDescending ? '↓' : '↑';
  direction.title = inventoryDescending ? 'По убыванию' : 'По возрастанию';
  direction.setAttribute('aria-label', direction.title + ' · Изменить порядок');
  if (!rows.length) return;
  const keys = inventoryViews[inventoryView];
  const table = node('table', '', 'inventory ' + inventoryView);
  table.setAttribute('aria-label', 'Устройства');
  const head = table.createTHead().insertRow();
  for (const key of keys) {
    const th = node('th', '', 'col-' + key);
    th.scope = 'col';
    const selected = byId('inventory-sort').value === key;
    const button = action(inventoryLabels[key], () => sortInventory(key, true), 'row-sort');
    button.dataset.focus = key;
    if (selected) {
      th.setAttribute('aria-sort', inventoryDescending ? 'descending' : 'ascending');
      button.append(node('span', direction.textContent));
    }
    th.append(button);
    head.append(th);
  }
  head.append(node('th', 'Управление', 'col-tools'));
  const body = table.createTBody();
  let previous = '';
  for (const r of rows) {
    const group = groupName(r);
    if (previous !== group) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = keys.length + 1;
      cell.className = 'inventory-group';
      cell.textContent = group;
      previous = group;
    }
    const row = body.insertRow();
    row.className = 'inventory-row';
    for (const key of keys) {
      const td = row.insertCell();
      td.className = 'col-' + key;
      td.dataset.label = inventoryLabels[key];
      inventoryCell(td, key, r);
    }
    const td = row.insertCell();
    td.className = 'col-tools';
    const tools = node('div', '', 'row-tools');
    const info = node('button', 'Сведения', 'device-extra secondary');
    info.setAttribute('aria-haspopup', 'dialog');
    info.title = 'Сведения и заметки';
    info.dataset.uuid = r.uuid;
    info.onclick = () => openDeviceSheet(r);
    info.append(node('span', '', 'note-flag'));
    noteFlag(info, r);
    tools.append(info);
    if (operator()) tools.append(action('Действия', () => actionsPage(r)));
    td.append(tools);
    row.querySelectorAll('button').forEach((b, i) => (b.dataset.focus = r.uuid + '-' + i));
  }
  box.replaceChildren(table);
  if (focused)
    Array.from(box.querySelectorAll('button'))
      .find((b) => b.dataset.focus === focused)
      ?.focus({ preventScroll: true });
}
const metrics = {
  cpu: ['CPU', '%'],
  ram: ['RAM', 'МиБ'],
  flash: ['Свободно Flash', 'КиБ'],
  uptime: ['Uptime', 'с'],
  temp: ['Температура', '°C'],
  rx: ['WAN ↓', 'Б/с'],
  tx: ['WAN ↑', 'Б/с'],
  ping: ['Задержка', 'мс'],
  loss: ['Потери', '%'],
  jitter: ['Jitter', 'мс'],
  dns_ms: ['Время DNS', 'мс'],
  second: ['9.9.9.9', ''],
  wifi: ['Клиенты Wi-Fi', ''],
  v2raya: ['V2RayA', ''],
  nfqws2: ['NFQWS2', ''],
  load1: ['Load Average · 1 мин', ''],
  connections: ['Соединения', ''],
  conntrack_pct: ['Заполнение Conntrack', '%'],
  wan_changes: ['Смены маршрута WAN', ''],
  wan_errors: ['Ошибки WAN · RX + TX', ''],
  wan_drops: ['Отброшено WAN · RX + TX', ''],
  link_mbps: ['Скорость линка', 'Мбит/с'],
  weak_wifi: ['Сигнал ниже −75 дБм', ''],
  wifi_retries: ['Повторы Wi-Fi · TX', ''],
  busy_2g: ['Эфир 2,4 ГГц', '%'],
  busy_5g: ['Эфир 5 ГГц', '%'],
  noise_2g: ['Шум 2,4 ГГц', 'дБм'],
  noise_5g: ['Шум 5 ГГц', 'дБм'],
  dns_ok: ['Проверка DNS', ''],
  ssh_process_s: ['Процесс SSH', 'с'],
  ssh_attempts: ['Попытки SSH', ''],
  ssh_restarts: ['Перезапуски SSH', ''],
};
const telemetryGroups = {
  Система: [
    'cpu',
    'ram',
    'flash',
    'temp',
    'uptime',
    'load1',
    'connections',
    'conntrack_pct',
    'v2raya',
    'nfqws2',
  ],
  WAN: ['rx', 'tx', 'link_mbps', 'wan_changes', 'wan_errors', 'wan_drops'],
  Интернет: ['ping', 'loss', 'second', 'jitter', 'dns_ms', 'dns_ok'],
  'Wi-Fi': ['wifi', 'weak_wifi', 'wifi_retries', 'busy_2g', 'busy_5g', 'noise_2g', 'noise_5g'],
  SSH: ['ssh_process_s', 'ssh_attempts', 'ssh_restarts'],
};
function probeInfo(r) {
  const m = r.metrics || {};
  if (m.probe == null || m.uptime == null || !r.sample_at) return 'Время сетевой пробы неизвестно';
  const stamp = Math.floor(r.sample_at - Math.max(0, m.uptime - m.probe));
  return 'Сетевая проба · ' + readableTime(stamp) + (sec() - stamp > 600 ? ' · устарела' : '');
}
function metric(router, key) {
  const value = router.metrics?.[key];
  if (value == null) return '—';
  if ((key === 'rx' || key === 'tx') && value >= 1024) {
    const scale = value >= 1048576 ? 1048576 : 1024;
    return (
      (value / scale).toLocaleString('ru', { maximumFractionDigits: 1 }) +
      (scale === 1024 ? ' КиБ/с' : ' МиБ/с')
    );
  }
  if (key === 'flash' && value >= 1024)
    return (value / 1024).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' МиБ';
  if (key === 'uptime' && value >= 86400)
    return Math.floor(value / 86400) + ' д ' + Math.floor((value % 86400) / 3600) + ' ч';
  if (key === 'uptime') return duration(new Date(Date.now() - value * 1000).toISOString());
  if (['v2raya', 'nfqws2'].includes(key)) return value ? 'Работает' : 'Остановлен';
  if (key === 'dns_ok' || key === 'second') return value ? 'Успешно' : 'Нет ответа';
  if (key === 'ram' && router.ram_mb) return value + ' / ' + router.ram_mb + ' МиБ';
  return value.toLocaleString('ru') + ' ' + metrics[key][1];
}
function renderMonitor(rows) {
  const list = byId('monitor');
  if (list.hidden || !rows.length) return list.replaceChildren();
  if (monitorPrefs.mode === 'compact') return monitorRows(list, rows);
  if (monitorPrefs.mode === 'table') return compactMonitor(list, rows);
  const cards = document.createDocumentFragment();
  let group = '';
  for (const r of rows) {
    if (group !== groupName(r)) {
      group = groupName(r);
      cards.append(node('h3', group));
    }
    const section = block(cards);
    section.classList.add('monitor-device');
    const heading = node('div', '', 'monitor-heading');
    const name = action(r.name, () => devicePage(r.uuid), 'monitor-name');
    name.title = 'Открыть графики и обслуживание';
    heading.append(
      name,
      node('span', labels[r.status], 'status ' + r.status),
      node('small', r.sample_at ? 'Измерено ' + readableTime(r.sample_at) : 'Нет измерений')
    );
    section.append(heading);
    if (r.metrics?.probe != null) heading.append(node('small', probeInfo(r)));
    if (stale(r)) heading.append(node('small', 'Устарело', 'stale'));
    if (!r.sample_at) continue;
    const groups = node('div', '', 'monitor-groups');
    for (const [title, keys] of [
      ['Система', ['cpu', 'ram', 'flash', 'temp']],
      ['Сеть', ['rx', 'tx', 'ping', 'loss']],
      ['Устройство и службы', ['uptime', 'wifi', 'v2raya', 'nfqws2']],
    ]) {
      const group = node('div');
      const readings = node('dl');
      for (const key of keys) {
        const line = node('div');
        line.append(node('dt', metrics[key][0]), node('dd', metric(r, key), readingClass(r, key)));
        readings.append(line);
      }
      group.append(node('h4', title), readings);
      groups.append(group);
    }
    section.append(groups);
  }
  list.replaceChildren(cards);
}
function drawGraph(panel, data, key, hours) {
  panel.replaceChildren();
  const values = data.filter((row) => row[key] != null);
  if (!values.length) {
    panel.textContent = 'Нет измерений за период';
    return;
  }
  const max = Math.max(...values.map((r) => r[key]));
  const bottom = Math.min(0, ...values.map((r) => r[key]));
  const scale = Math.max(1, Math.max(0, max) - bottom);
  const start = Date.now() / 1000 - hours * 3600;
  const canvas = node('canvas');
  canvas.width = 1000;
  canvas.height = 210;
  const ctx = canvas.getContext('2d');
  ctx.strokeStyle = '#73958e55';
  for (let i = 0; i < 5; i++) ctx.strokeRect(0, 10 + i * 47, 1000, 1);
  ctx.strokeStyle = '#21bd94';
  ctx.fillStyle = '#21bd94';
  ctx.lineWidth = 3;
  ctx.beginPath();
  let prev;
  for (const row of values) {
    const x = 4 + ((row.stamp - start) / (3600 * hours)) * 992,
      y = 198 - ((row[key] - bottom) / scale) * 188;
    if (!prev || row.stamp - prev > Math.max(420, hours * 30)) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    ctx.fillRect(x - 2, y - 2, 4, 4);
    prev = row.stamp;
  }
  ctx.stroke();
  const readout = node('p', 'Максимум · ' + metric({ metrics: { [key]: max } }, key));
  canvas.onpointermove = (event) => {
    const time = start + (event.offsetX / canvas.clientWidth) * hours * 3600;
    const r = values.reduce((a, b) => (Math.abs(a.stamp - time) < Math.abs(b.stamp - time) ? a : b));
    readout.textContent = readableTime(r.stamp) + ' · ' + metric({ metrics: r }, key);
  };
  panel.append(readout, canvas, node('small', readableTime(start) + '  —  сейчас'));
}
async function devicePage(uuid, tab = 'overview', initialMetric = 'cpu') {
  if (!['charts', 'diagnostics', 'overview', ...(admin() ? ['settings'] : [])].includes(tab))
    tab = 'overview';
  let r = state.routers.find((row) => row.uuid === uuid);
  if (!r) return overview();
  const root = page(r.name, 'Обзор');
  deviceNavigation(root, r, tab);
  const diagnosticActions = node('div', '', 'diagnostic-controls');
  function syncDiagnostic() {
    diagnosticActions.replaceChildren();
    if (!operator()) return;
    if (!ownSession(r) || r.status !== 'online') {
      if (tab === 'diagnostics')
        diagnosticActions.append(
          node('p', 'Для новой проверки нужна активная поддержка и связь по SSH.')
        );
      return;
    }
    diagnosticActions.append(
      action('Запустить диагностику', async () => {
        await api(`/api/routers/${uuid}/diagnostics`, 'POST');
        if (root.isConnected) await devicePage(uuid, 'diagnostics');
      })
    );
  }
  if (tab === 'diagnostics') {
    const diag = block(root, 'Диагностика');
    diag.append(diagnosticActions);
    refreshPage = () => {
      r = state.routers.find((x) => x.uuid === uuid);
      if (r) syncDiagnostic();
    };
    syncDiagnostic();
    const history = await api(`/api/routers/${uuid}/diagnostics`);
    if (!history.length) diag.append(node('p', 'Отчётов пока нет'));
    diagnosticSummary(diag, history);
    for (const row of history) {
      const entry = node('details');
      entry.append(
        node('summary', readableTime(row.stamp) + ' · ' + row.actor),
        node('pre', row.report),
        action('Скачать отчёт', () => {
          const link = node('a');
          link.href = URL.createObjectURL(new Blob([row.report], { type: 'text/plain' }));
          link.download = 'diagnostics-' + row.stamp + '.txt';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        })
      );
      diag.append(entry);
    }
    return;
  }
  if (tab === 'settings') {
    const controls = block(root, 'Политика устройства');
    const lite = check(controls, 'Облегчённый мониторинг', r.lite);
    const consent = check(controls, 'Запрашивать согласие владельца', r.consent);
    controls.append(
      node(
        'p',
        'Владелец выполняет router-support approve на роутере. После heartbeat доступ можно открыть в течение 10 минут.'
      ),
      action(
        'Сохранить',
        async () => {
          await api(`/api/routers/${uuid}/policy`, 'PUT', {
            lite: lite.checked,
            consent: consent.checked,
          });
          await loadRouters();
          if (root.isConnected) await devicePage(uuid, 'settings');
        },
        ''
      )
    );
    return;
  }
  const summary = tab === 'overview';
  const columns = node('div', '', summary ? 'device-summary' : 'device-charts');
  root.append(columns);
  const main = node('div', '', 'device-main');
  columns.append(main);
  const stats = node('div', '', 'device-metrics');
  const stamp = node('small', '', 'sample-stamp');
  const panel = block(main);
  const fields = node('div', '', 'graph-controls');
  const fieldKey = node('select');
  for (const [name, keys] of Object.entries(telemetryGroups)) {
    const group = node('optgroup');
    group.label = name;
    for (const key of keys) group.append(new Option(metrics[key][0], key));
    fieldKey.append(group);
  }
  fieldKey.value = initialMetric;
  const period = choice([
    [1, 'Час'],
    [24, 'Сутки'],
    [168, 'Неделя'],
    [720, '30 дней'],
  ]);
  fieldKey.setAttribute('aria-label', 'Показатель');
  period.setAttribute('aria-label', 'Период графика');
  fields.append(node('h3', 'Динамика'), fieldKey, period);
  const chart = node('div', '', 'chart');
  const explanation = node('small', '', 'metric-explanation');
  panel.append(fields, chart, explanation);
  if (summary) main.prepend(stamp, stats);
  else main.append(stamp, stats);
  const rail = node('div', '', 'device-rail');
  const health = block(rail, 'Состояние');
  const score = node('div', '', 'device-score');
  health.append(score, diagnosticActions);
  if (summary) {
    columns.append(rail);
    deviceDesk(rail, r);
  }
  const groups = node('div', '', 'telemetry-groups');
  if (!summary) {
    stats.before(groups);
    for (const [name, fields] of Object.entries(telemetryGroups)) {
      const b = action(name, () => {
        fieldKey.value = fields[0];
        return plot();
      });
      groups.append(b);
    }
  }
  const keys = summary ? ['cpu', 'ram', 'uptime', 'wifi', 'ping', 'loss'] : Object.keys(metrics);
  const tiles = keys.map((key) => {
    const button = action(
      '',
      () => {
        fieldKey.value = key;
        return plot();
      },
      'device-tile'
    );
    button.append(node('small', key === 'uptime' ? 'Время работы' : metrics[key][0]), node('strong'));
    stats.append(button);
    return button;
  });
  let sampleRequest = 0;
  async function plot() {
    const id = ++sampleRequest;
    const key = fieldKey.value;
    const group = Object.keys(telemetryGroups).find((name) => telemetryGroups[name].includes(key));
    for (const button of groups.children)
      button.setAttribute('aria-pressed', String(button.textContent === group));
    tiles.forEach((b, i) => {
      b.hidden = !summary && !telemetryGroups[group].includes(keys[i]);
      b.setAttribute('aria-pressed', String(keys[i] === key));
    });
    explanation.textContent = {
      Интернет: probeInfo(r) + ' · Повторные отчёты одной пробы исключены при наличии её номера.',
      WAN: 'Ошибки и потери пакетов считаются с запуска интерфейса. Смена WAN или шлюза отслеживается с запуска агента.',
      'Wi-Fi':
        'Эфир измеряется между опросами. Повторы суммируются по текущим станциям. Прочерк означает отсутствие данных.',
      SSH: 'Возраст процесса не подтверждает доступность порта. Счётчики попыток и принудительных перезапусков ведутся с запуска службы.',
      Система: 'Дополнительные показатели зависят от прошивки, версии агента и режима мониторинга.',
    }[group];
    try {
      const data = await api(
        `/api/routers/${uuid}/metrics?hours=${period.value}&metric=${fieldKey.value}`
      );
      if (id === sampleRequest && root.isConnected)
        drawGraph(chart, data, fieldKey.value, Number(period.value));
    } catch (error) {
      if (id === sampleRequest) chart.textContent = error.message;
    }
  }
  period.onchange = fieldKey.onchange = plot;
  refreshPage = () => {
    r = state.routers.find((item) => item.uuid === uuid);
    if (!r) return overview(true);
    if (summary) {
      healthBox(score, r);
      syncDiagnostic();
    }
    stamp.textContent = r.sample_at
      ? (stale(r) ? 'Архив · ' : 'Измерено · ') + readableTime(r.sample_at)
      : 'Ожидаем данные от агента';
    if (r.metrics?.probe != null) stamp.textContent += ' · ' + probeInfo(r);
    stamp.classList.toggle('stale', stale(r));
    tiles.forEach((b, i) => {
      b.lastChild.textContent = metric(r, keys[i]);
      b.lastChild.className = readingClass(r, keys[i]);
    });
    return plot();
  };
  await refreshPage();
}

const maintenanceTitle = () => (operator() ? 'Обслуживание' : 'Обновления');

function systemPage(title, current) {
  const server = current === 'server' || current === 'access';
  const group = server ? 'Сервер' : maintenanceTitle();
  const root = page(title, group);
  const items = server
    ? [
        ['server', 'Состояние', serverPage],
        ['access', 'Доступ', accessPage],
        ['journal', 'Журнал', () => openJournal()],
      ]
    : [['updates', 'Обновления', updatePage]];
  if (!server && operator()) items.push(['backups', 'Копии', () => backupPage()]);
  if (!server && admin()) items.push(['move', 'Переезд', migrationPage]);
  if (items.length > 1) {
    const bar = node('nav', '', 'system-nav');
    bar.setAttribute('aria-label', group);
    for (const [id, label, open] of items) {
      const button = action('', open, 'secondary');
      button.append(railIcon(id), node('span', label));
      if (current === id) {
        button.setAttribute('aria-current', 'page');
        button.disabled = true;
      }
      if (id === 'journal') button.setAttribute('aria-haspopup', 'dialog');
      bar.append(button);
    }
    workspace.prepend(bar);
    if (!server && current !== 'updates') {
      byId('quick-nav').querySelector('[aria-current]')?.removeAttribute('aria-current');
      byId('rail-open').classList.add('selected');
    }
  }
  return root;
}

function listStatus(panel) {
  const status = node('small', '', 'list-sync');
  status.setAttribute('role', 'status');
  panel.append(status);
  let last = '';
  return async (url, current) => {
    try {
      const result = await api(url);
      if (!current()) return;
      last = new Date().toLocaleTimeString('ru');
      status.classList.remove('stale');
      status.textContent = 'Список обновлён в ' + last;
      return result;
    } catch (error) {
      if (!current()) return;
      status.classList.add('stale');
      status.textContent = (last ? 'Список устарел · ' + last : 'Нет данных') + ' · ' + error.message;
    }
  };
}

async function backupPage(uuid, fromDevice = Boolean(uuid)) {
  uuid ??= state.routers[0]?.uuid;
  const root = fromDevice ? page('Резервные копии', 'Обзор') : systemPage('Резервные копии', 'backups');
  const panel = block(root, 'Конфигурации OpenWrt');
  const item = state.routers.find((x) => x.uuid === uuid);
  if (item && fromDevice) deviceNavigation(root, item, 'backups');
  if (!uuid) {
    panel.append('Добавьте устройство');
    refreshPage = () => (state.routers.length ? backupPage() : undefined);
    return;
  }
  const select = choice(
    state.routers.map((r) => [r.uuid, r.name]),
    uuid
  );
  select.setAttribute('aria-label', 'Роутер для резервных копий');
  select.onchange = () => backupPage(select.value, fromDevice);
  const tools = node('div', '', 'system-tools');
  panel.append(tools);
  tools.append(select);
  if (!fromDevice) tools.append(action('Открыть устройство', () => devicePage(uuid)));
  const isActive = () =>
    state.sessions.has(uuid) &&
    state.routers.some((router) => router.uuid === uuid && router.status === 'online');
  const hint = node('small');
  panel.append(hint);
  const create = action(
    'Создать копию',
    async () => {
      await api(`/api/routers/${uuid}/backups`, 'POST');
      await loadCopies();
    },
    ''
  );
  const readList = listStatus(panel);
  const listing = node('div', '', 'backup-list');
  tools.append(create);
  panel.append(listing);
  let active = isActive();
  function showState() {
    create.disabled = !active;
    hint.textContent =
      'До 10 копий · network, wireless, dhcp, firewall, system. ' +
      (active ? 'Сессия активна.' : 'Для изменений откройте сессию на онлайн-роутере.');
  }
  showState();
  let request = 0;
  let lastCopies;
  refreshPage = () => {
    if (!state.routers.some((router) => router.uuid === uuid)) return backupPage();

    if (
      select.options.length !== state.routers.length ||
      state.routers.some(
        (router, i) => select.options[i].value !== router.uuid || select.options[i].text !== router.name
      )
    ) {
      select.replaceChildren(...state.routers.map((router) => new Option(router.name, router.uuid)));
      select.value = uuid;
    }
    active = isActive();
    showState();
    for (const button of listing.querySelectorAll('.danger')) button.disabled = !active;
    return loadCopies();
  };
  await loadCopies();
  async function loadCopies() {
    const id = ++request;
    const copies = await readList(
      `/api/routers/${uuid}/backups`,
      () => root.isConnected && request === id
    );
    if (!copies) return;
    const snapshot = JSON.stringify(copies);
    if (lastCopies === snapshot) return;
    lastCopies = snapshot;
    if (!copies.length) return listing.replaceChildren(node('p', 'Копий пока нет'));
    const next = document.createDocumentFragment();
    grid(
      next,
      ['№', 'Дата', 'Автор', 'Причина', ''],
      copies.map((c) => [
        c.id,
        readableTime(c.stamp),
        c.actor,
        c.reason,
        admin()
          ? action(
              'Восстановить',
              async () => {
                if (
                  !confirm(
                    'Заменить конфигурацию из копии №' + c.id + '? Текущие файлы будут сохранены.'
                  )
                )
                  return;
                await api(`/api/routers/${uuid}/restore/${c.id}`, 'POST', { confirm: uuid });
                alert('Файлы восстановлены. Проверьте конфигурацию перед перезапуском служб.');
                await loadCopies();
              },
              'danger'
            )
          : '',
      ])
    );
    for (const button of next.querySelectorAll('.danger')) button.disabled = !active;
    if (copies.length < 2) return replaceListing(listing, next);
    const opts = copies.map((c) => [c.id, '№ ' + c.id + ' · ' + readableTime(c.stamp)]);
    const a = choice(opts, copies[1].id),
      b = choice(opts),
      diff = node('pre');
    const previous = listing.querySelectorAll('select');
    for (const [i, field] of [a, b].entries()) {
      if (previous[i] && opts.some(([id]) => String(id) === previous[i].value))
        field.value = previous[i].value;
    }
    let comparison = 0;
    a.onchange = b.onchange = () => {
      comparison++;
      diff.textContent = '';
    };
    a.setAttribute('aria-label', 'Исходная копия');
    b.setAttribute('aria-label', 'Копия для сравнения');
    const compare = node('div', '', 'system-tools');
    next.prepend(compare, diff);
    compare.append(
      a,
      b,
      action('Сравнить', async () => {
        if (a.value === b.value) return void (diff.textContent = 'Выберите две разные копии');
        const pair = ++comparison;
        const title = [
          select.selectedOptions[0].text,
          a.selectedOptions[0].text,
          b.selectedOptions[0].text,
        ].join(' · ');
        diff.textContent = 'Сравнение…';
        try {
          const result = await api(`/api/routers/${uuid}/compare?first=${a.value}&second=${b.value}`);
          if (pair === comparison)
            diff.textContent = title + '\n' + (result.diff || 'В видимых полях различий нет');
        } catch (error) {
          if (pair === comparison) diff.textContent = error.message;
        }
      })
    );
    replaceListing(listing, next);
  }
}

function pageLinks(nav, pageNumber, pages, navigate) {
  nav.replaceChildren();
  function link(label, n, title) {
    const button = action(label, () => navigate(n));
    button.disabled = n < 1 || n > pages || n === pageNumber;
    if (title) button.setAttribute('aria-label', title);
    else if (n === pageNumber) button.setAttribute('aria-current', 'page');
    nav.append(button);
  }
  if (pages > 1) {
    link('‹', pageNumber - 1, 'Предыдущая страница');
    const visible = [1, pageNumber - 1, pageNumber, pageNumber + 1, pages];
    let last = 0;
    for (const n of visible) {
      if (n <= last || n > pages) continue;
      if (n > last + 1) nav.append(node('span', '…'));
      link(String(n), n);
      last = n;
    }
    link('›', pageNumber + 1, 'Следующая страница');
  }
}

function matchesClient(client, query) {
  const digits = query.replace(/\D/g, '');
  return (
    Object.values(client).join(' ').toLowerCase().includes(query) ||
    (digits.length >= 4 &&
      /^[+()\d .-]+$/.test(query) &&
      [client.contact, client.contacts].some((value) => value?.replace(/\D/g, '').includes(digits)))
  );
}
function routerCaption(r) {
  return [r.model, r.public_ip, r.mac_address || r.uuid.slice(-8)].filter(Boolean).join(' · ');
}
function linkCustomer(router, clients, saved) {
  const dialog = node('dialog', '', 'detail customer-dialog');
  dialog.setAttribute('aria-label', 'Выбор клиента');
  const body = node('div', '', 'customer-body');
  function open(client) {
    dialog.close();
    clientEditor(client, saved, router);
  }
  const search = field(body, 'Найти клиента', '', 'search');
  search.placeholder = 'Имя, телефон или адрес';
  const results = node('div', '', 'customer-options client-results');
  const footer = node('div', '', 'customer-footer');
  footer.append(
    action('Закрыть', () => dialog.close()),
    action('Новый клиент', () => open({}), '')
  );
  body.append(results);
  dialog.append(node('h2', 'Привязать · ' + router.name), body, footer);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  function show(limit = 30) {
    const query = search.value.trim().toLowerCase();
    const matches = clients.filter((c) => matchesClient(c, query));
    results.replaceChildren();
    for (const c of matches.slice(0, limit)) {
      const button = action(c.name, () => open(c));
      button.append(node('small', [c.contact, c.address].filter(Boolean).join(' · ')));
      results.append(button);
    }
    if (!matches.length) results.append(node('small', 'Совпадений нет. Можно создать клиента.'));
    if (matches.length > limit) results.append(action('Показать ещё', () => show(limit + 30)));
  }
  search.oninput = () => {
    show();
    results.scrollTop = 0;
  };
  show();
  dialog.showModal();
}
function clientsPage() {
  return supportPage('customers');
}
function ticketsPage() {
  return supportPage('tickets');
}
function sessionsPage() {
  return supportPage('sessions');
}
function tasksPage() {
  return supportPage('tasks');
}
function customerPage(client) {
  return supportPage('customers', client);
}

function supportCounts() {
  const cases = canCustomers() ? desk.open_count : null;
  railCount(
    'support',
    cases ?? state.sessions.size,
    cases == null ? 'Активных сессий' : 'Открытых заявок'
  );
  for (const [id, value, hint] of [
    ['tickets', cases, 'Открытые заявки'],
    ['customers', customerMap.size, 'Всего клиентов'],
    ['sessions', state.sessions.size, 'Активные сессии'],
  ]) {
    const target = byId('support-count-' + id);
    if (!target) continue;
    target.hidden = value == null;
    target.textContent = value > 999 ? '999+' : (value ?? '');
    target.title = hint;
  }
}
function supportPage(id, client) {
  let hub = workspace.querySelector('.support-hub');
  if (!hub) {
    hub = page('Поддержка', 'Поддержка');
    hub.classList.add('support-hub');
    const tabs = node('nav', '', 'support-tabs');
    tabs.setAttribute('aria-label', 'Разделы поддержки');
    hub.append(tabs);
    const views = [];
    if (canCustomers())
      views.push(['tickets', 'Заявки', renderTickets], ['customers', 'Клиенты', renderClientsPanel]);
    views.push(['sessions', 'Сессии', renderSessions]);
    if (operator()) views.push(['tasks', 'Задачи', renderTasks]);
    const panels = new Map();
    for (const [key, title, renderView] of views) {
      const button = action('', () => hub.selectView(key), 'secondary');
      const badge = node('span', '', 'support-count');
      badge.id = 'support-count-' + key;
      badge.hidden = true;
      button.setAttribute('aria-label', title);
      button.append(railIcon(key), node('span', title), badge);
      tabs.append(button);
      const panel = node('section', '', 'support-panel');
      panel.id = 'support-' + key;
      panel.setAttribute('aria-label', title);
      panel.hidden = true;
      button.setAttribute('aria-controls', panel.id);
      hub.append(panel);
      panels.set(key, { button, panel, renderView });
    }
    const detail = node('section', '', 'support-panel customer-profile');
    detail.hidden = true;
    hub.append(detail);
    hub.selectView = async (key, customer) => {
      if (!hub.isConnected) return;
      if (!panels.has(key)) key = views[0][0];
      if (key !== 'customers') customer = null;
      storePref('support-view', key);
      for (const [name, { button, panel }] of panels) {
        panel.hidden = name !== key || !!customer;
        button.setAttribute('aria-pressed', String(name === key));
      }
      detail.hidden = !customer;
      detail.replaceChildren();
      const { panel, renderView } = panels.get(key);
      refreshPage = customer ? null : () => panel.refresh?.();
      supportCounts();
      if (hub.getBoundingClientRect().top < 0) hub.scrollIntoView();
      if (customer) {
        const card = node('div', '', 'client-profile-body');
        detail.append(card);
        return renderCustomer(card, customer);
      }
      if (panel.initialized) return panel.refresh?.();
      panel.initialized = true;
      try {
        await renderView(panel);
      } catch (error) {
        panel.initialized = false;
        panel.refresh = null;
        panel.replaceChildren(
          node('p', error.message),
          action('Повторить', () => hub.selectView(key))
        );
      }
    };
  }
  return hub.selectView(id || pref('support-view', 'tickets'), client);
}

async function renderClientsPanel(root) {
  root.replaceChildren();
  const panel = block(root);
  panel.classList.add('customers');
  const tools = node('div', '', 'customer-tools');
  const search = node('input');
  search.type = 'search';
  search.placeholder = 'Имя, телефон, адрес или роутер';
  search.setAttribute('aria-label', 'Поиск клиентов');
  const add = action('Добавить клиента', () => clientEditor({}, saved), '');
  add.disabled = true;
  tools.append(search, add);
  const list = node('div', '', 'customer-list');
  const footer = node('div', '', 'session-pager');
  const info = node('span', '', 'session-info');
  const nav = node('div', '', 'session-nav');
  footer.append(info, nav);
  const modes = node('div', '', 'customer-modes');
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'Списки клиентов и роутеров');
  let mode = 'all';
  const utilities = node('div', '', 'customer-utilities');
  panel.append(tools, modes, list, footer, utilities);
  const clients = await api('/api/clients');
  if (!root.isConnected) return;
  customerMap = new Map(clients.map((c) => [c.id, c]));
  supportCounts();
  function refreshUtilities() {
    utilities.replaceChildren();
    customerUtilities(utilities, clients);
  }
  refreshUtilities();
  for (const [id, label] of [
    ['all', 'Все клиенты'],
    ['empty', 'Без роутера'],
    ['free', 'Роутеры без клиента'],
  ]) {
    const b = action(label, () => {
      if (mode === id) return;
      mode = id;
      search.value = '';
      number = 1;
      renderClients();
      list.scrollTop = 0;
    });
    b.dataset.mode = id;
    b.dataset.label = label;
    modes.append(b);
  }
  add.disabled = false;
  let number = 1;
  const size = matchMedia('(max-width:600px)').matches ? 5 : 10;
  function saved(client) {
    const index = clients.findIndex((c) => c.id === client.id);
    if (index < 0) clients.push(client);
    else clients[index] = client;
    if (mode === 'free' || (mode === 'empty' && state.routers.some((r) => r.client_id === client.id))) {
      mode = 'all';
      search.value = '';
    }
    refreshUtilities();
    renderClients(client.id);
  }
  function renderClients(focus) {
    const devices = new Map();
    for (const router of state.routers) {
      if (!router.client_id) continue;
      if (!devices.has(router.client_id)) devices.set(router.client_id, []);
      devices.get(router.client_id).push(router);
    }
    const query = search.value.trim().toLowerCase();
    clients.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
    const free = state.routers.filter((r) => !r.client_id);
    const counts = {
      all: clients.length,
      empty: clients.filter((c) => !devices.has(c.id)).length,
      free: free.length,
    };
    for (const b of modes.children) {
      b.setAttribute('aria-pressed', String(mode === b.dataset.mode));
      b.textContent = b.dataset.label + ' · ' + counts[b.dataset.mode];
    }
    const unassigned = mode === 'free';
    search.placeholder = unassigned
      ? 'Имя роутера, модель, IP, MAC или UUID'
      : 'Имя, телефон, адрес или роутер';
    search.setAttribute('aria-label', unassigned ? 'Поиск свободных роутеров' : 'Поиск клиентов');
    const matches = unassigned
      ? free.filter((r) => matchesRouter(r, query)).sort((a, b) => collator.compare(a.name, b.name))
      : clients.filter(
          (c) =>
            (mode !== 'empty' || !devices.has(c.id)) &&
            (matchesClient(c, query) || devices.get(c.id)?.some((r) => matchesRouter(r, query)))
        );
    if (focus) {
      const index = matches.findIndex((c) => c.id === focus);
      if (index < 0) {
        search.value = '';
        return renderClients(focus);
      }
      number = Math.floor(index / size) + 1;
    }
    const pages = Math.max(1, Math.ceil(matches.length / size));
    number = Math.min(pages, number);
    const start = (number - 1) * size;
    const visible = matches.slice(start, start + size);
    list.replaceChildren();
    for (const client of visible) {
      const row = node('div', '', 'customer-row');
      if (unassigned) {
        const router = client;
        const identity = node('div', '', 'free-router');
        identity.append(
          action(router.name, () => devicePage(router.uuid), 'quiet-action'),
          node('small', routerCaption(router))
        );
        row.append(
          identity,
          node('span', labels[router.status], 'status ' + router.status),
          action('Привязать', () => linkCustomer(router, clients, saved))
        );
        list.append(row);
        continue;
      }
      row.classList.toggle('saved', client.id === focus);
      const edit = action('', () => clientEditor(client, saved), 'customer-edit');
      const identity = node('span');
      identity.append(node('strong', client.name));
      if (client.contact) identity.append(node('small', client.contact));
      const address = node('span', client.address || 'Адрес не указан', 'customer-address');
      const assigned = devices.get(client.id) || [];
      const routers = node(
        'span',
        assigned.length
          ? assigned[0].name + (assigned.length > 1 ? ' +' + (assigned.length - 1) : '')
          : 'Без роутера',
        'customer-routers'
      );
      if (client.tags) address.append(node('small', client.tags));
      if (client.until_date)
        routers.append(node('small', 'До ' + client.until_date.split('-').reverse().join('.')));
      routers.title = assigned.map((r) => r.name).join(', ');
      edit.title = 'Изменить данные клиента';
      edit.append(identity, address, routers, node('span', '✎', 'customer-pencil'));
      const cases = action('Обращения', () => clientCases(client, assigned));
      const tools = node('div', '', 'client-actions');
      tools.append(
        action('Карточка', () => customerPage(client)),
        cases
      );
      if (!assigned.length)
        tools.append(
          action('Привязать', () => clientEditor(client, saved, null, true), 'secondary link-router')
        );
      row.append(edit, tools);
      list.append(row);
    }
    if (!matches.length)
      list.append(
        node(
          'p',
          query
            ? 'Нет совпадений'
            : unassigned
              ? 'Нет свободных роутеров'
              : mode === 'empty'
                ? 'Нет клиентов без роутера'
                : 'Добавьте первого клиента. Достаточно указать имя.'
        )
      );
    info.textContent = matches.length
      ? start + 1 + '–' + (start + visible.length) + ' из ' + matches.length
      : unassigned
        ? 'Роутеров · 0'
        : 'Клиентов · 0';
    pageLinks(nav, number, pages, (n) => {
      number = n;
      renderClients();
      list.scrollTop = 0;
    });
    if (focus) list.querySelector('.saved')?.scrollIntoView({ block: 'nearest' });
  }
  search.oninput = () => {
    number = 1;
    renderClients();
    list.scrollTop = 0;
  };
  root.refresh = () => {
    if (desk.failed) return;
    clients.splice(0, clients.length, ...customerMap.values());
    refreshUtilities();
    renderClients();
  };
  renderClients();
}

function customerDialog(title, submitLabel, onSave) {
  const dialog = node('dialog', '', 'detail customer-dialog');
  dialog.setAttribute('aria-label', title);
  const form = node('form');
  const body = node('div', '', 'customer-body');
  const error = node('div', '', 'customer-error');
  error.setAttribute('role', 'alert');
  const footer = node('div', '', 'customer-footer');
  const cancel = action('Закрыть', () => dialog.close());
  const save = node('button', submitLabel);
  save.type = 'submit';
  footer.append(error, cancel, save);
  form.append(node('h2', title), body, footer);
  dialog.append(form);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.oncancel = (e) => {
    if (save.disabled) e.preventDefault();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    cancel.disabled = save.disabled = true;
    body.inert = true;
    error.textContent = '';
    try {
      if (await onSave()) dialog.close();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      cancel.disabled = save.disabled = false;
      body.inert = false;
    }
  };
  return { dialog, body };
}

function clientEditor(client, saved, router = null, focusRouters = false) {
  const inputs = {};
  const available = state.routers.filter((r) => !r.client_id || r.client_id === client.id);
  const selected = new Set(
    available.filter((r) => client.id && r.client_id === client.id).map((r) => r.uuid)
  );
  const original = [...selected];
  if (router) {
    const index = available.findIndex((r) => r.uuid === router.uuid);
    if (index < 0) throw new Error('Роутер уже занят или удалён. Обновите список.');
    available.unshift(...available.splice(index, 1));
    selected.add(router.uuid);
  }
  const { dialog, body } = customerDialog(
    client.id ? 'Изменить · ' + client.name : 'Новый клиент',
    client.id ? 'Сохранить' : 'Добавить',
    async () => {
      const values = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value.trim()]));
      if (!values.name) throw new Error('Укажите имя клиента.');
      const data = { ...values, id: client.id };
      if (client.id) {
        for (const key of Object.keys(inputs)) {
          if (key !== 'name' && values[key] === (client[key] || '')) delete data[key];
        }
      }
      const changed = selected.size !== original.length || original.some((id) => !selected.has(id));
      if (changed) {
        data.routers = [...selected];
        if (client.id) data.expected_routers = original;
      }
      const { id } = await api('/api/clients', 'POST', data);
      customerMap.set(id, { ...values, id });
      if (changed) await loadRouters();
      else refreshWorkspace();
      saved(customerMap.get(id) || { ...values, id });
      return true;
    }
  );
  dialog.classList.add('client-editor');
  dialog.classList.toggle('assigning', focusRouters || Boolean(router));
  const primary = node('div', '', 'customer-fields');
  const details = node('div', '', 'client-main');
  details.append(primary);
  body.append(details);
  function input(parent, key, label, max, type = 'text') {
    const control = field(parent, label, client[key] || '', type);
    control.name = key;
    control.maxLength = max;
    inputs[key] = control;
    return control;
  }
  const name = input(primary, 'name', 'Имя или организация *', 128);
  name.required = true;
  name.autofocus = !focusRouters && !router;
  name.placeholder = 'Фамилия или название';
  input(primary, 'contact', 'Контакт', 256).placeholder = 'Телефон, почта или мессенджер';
  input(details, 'address', 'Адрес', 512).placeholder = 'Город, улица, дом';
  input(details, 'notes', 'Заметки', 2000, 'textarea').rows = 2;
  inputs.notes.placeholder = 'Особенности подключения, пожелания клиента';
  const warning = node('small', '', 'client-warning');
  warning.setAttribute('role', 'status');
  details.append(warning);
  function duplicate() {
    const match = [...customerMap.values()].find(
      (c) =>
        c.id !== client.id &&
        ((name.value.trim() && c.name.toLowerCase() === name.value.trim().toLowerCase()) ||
          (inputs.contact.value.trim() &&
            c.contact?.toLowerCase() === inputs.contact.value.trim().toLowerCase()))
    );
    warning.textContent = match
      ? 'Проверьте совпадение · ' +
        [match.name, match.contact, match.address].filter(Boolean).join(' · ')
      : '';
  }
  name.oninput = inputs.contact.oninput = duplicate;
  const picker = node('div', '', 'customer-picker');
  const chips = node('div', '', 'customer-chips');
  const count = node('strong');
  count.setAttribute('role', 'status');
  picker.append(count, chips);
  const search = field(picker, 'Добавить роутер', '', 'search');
  search.autofocus = focusRouters;
  search.autocomplete = 'off';
  search.placeholder = available.length ? 'Найти по имени, IP, MAC или UUID' : 'Нет свободных роутеров';
  search.disabled = !available.length;
  const options = node('div', '', 'customer-options');
  picker.append(options);
  body.append(picker);
  function choose(limit = 30) {
    count.textContent = 'Выбрано роутеров · ' + selected.size;
    const term = search.value.trim().toLowerCase();
    options.replaceChildren();
    chips.replaceChildren();
    for (const router of available) {
      const assigned = selected.has(router.uuid);
      const description = [router.name, router.public_ip, router.mac_address, router.uuid].join(' ');
      if (!assigned && !matchesRouter(router, term)) continue;
      if (!assigned && options.childElementCount >= limit) {
        if (options.childElementCount === limit)
          options.append(action('Показать ещё', () => choose(limit + 30)));
        continue;
      }
      const button = action(
        assigned ? router.name + ' ×' : router.name,
        () => {
          if (assigned) selected.delete(router.uuid);
          else selected.add(router.uuid);
          search.value = '';
          choose(limit);
          search.focus();
        },
        'secondary'
      );
      button.title = description;
      button.onmousedown = (e) => e.preventDefault();
      if (assigned) {
        button.setAttribute('aria-label', 'Отвязать ' + router.name);
        chips.append(button);
      } else {
        button.append(node('small', [labels[router.status], routerCaption(router)].join(' · ')));
        options.append(button);
      }
    }
    if (!options.childElementCount)
      options.append(node('small', term ? 'Ничего не найдено' : 'Все доступные роутеры выбраны'));
  }
  search.oninput = () => {
    choose();
    options.scrollTop = 0;
  };
  search.onkeydown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      choose();
      options.querySelector('button')?.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (options.querySelectorAll('button').length === 1) options.querySelector('button').click();
    }
  };
  choose();
  const extra = node('details', '', 'customer-extra');
  const secondary = node('div', '', 'customer-fields');
  extra.append(node('summary', 'Обслуживание, теги и дополнительные контакты'), secondary);
  input(secondary, 'provider', 'Провайдер', 128);
  input(secondary, 'tags', 'Группы и теги', 256);
  input(secondary, 'installed', 'Дата установки', 10, 'date');
  input(secondary, 'until_date', 'Обслуживание до', 10, 'date');
  input(extra, 'contacts', 'Дополнительные контакты · по одному в строке', 1500, 'textarea');
  input(extra, 'sites', 'Объекты и адреса · по одному в строке', 2000, 'textarea');
  input(extra, 'instructions', 'Закреплённая инструкция', 3000, 'textarea');
  input(secondary, 'reminder', 'Дата напоминания', 10, 'date');
  inputs.priority = choice(
    [
      ['', 'Обычный'],
      ['high', 'Высокий'],
      ['urgent', 'Срочно'],
    ],
    client.priority === 'normal' ? '' : client.priority || ''
  );
  const urgency = node('label', 'Приоритет');
  urgency.append(inputs.priority);
  secondary.append(urgency);

  body.append(extra);
  dialog.showModal();
  if (router) body.scrollTop = 0;
}

async function accessPage() {
  const root = systemPage('Управление доступом', 'access');
  const accounts = block(root);
  accounts.id = 'system-accounts';
  const roles = { observer: 'Наблюдатель', engineer: 'Инженер', admin: 'Администратор' };
  const names = new Map(state.routers.map((r) => [r.uuid, r.name]));
  const tools = node('div', '', 'system-tools');
  const search = node('input');
  search.type = 'search';
  search.placeholder = 'Имя или роутер';
  search.setAttribute('aria-label', 'Поиск по учётным записям');
  const filter = choice([['', 'Все роли'], ...Object.entries(roles)]);
  filter.setAttribute('aria-label', 'Фильтр по роли');
  const validityFilter = choice([
    ['', 'Все сроки'],
    ['active', 'Действующие'],
    ['expired', 'Истёкшие'],
    ['permanent', 'Бессрочные'],
  ]);
  validityFilter.setAttribute('aria-label', 'Срок доступа');
  const summary = node('p');
  const listing = node('div', '', 'account-list');
  const pages = node('div', '', 'session-nav');
  const panel = node('details', '', 'account-form');
  panel.append(node('summary', 'Новая запись с 2FA'));
  tools.append(search, filter, validityFilter, action('Обновить', load));
  const readList = listStatus(accounts);
  accounts.append(tools, summary, panel, listing, pages);
  let rows = [],
    current = 1,
    revision = 0;
  async function load() {
    const id = ++revision;
    const records = await readList('/api/accounts', () => root.isConnected && id === revision);
    if (!records) return;
    const previousScope = scope.value;
    names.clear();
    state.routers.forEach((r) => names.set(r.uuid, r.name));
    if (previousScope && !names.has(previousScope)) {
      names.set(previousScope, 'Устройство недоступно');
    }
    scope.replaceChildren(
      new Option('Все устройства', ''),
      ...[...names].map(([uuid, name]) => new Option(name, uuid))
    );
    scope.value = previousScope;
    rows = records;
    renderAccounts();
  }
  function renderAccounts() {
    const query = search.value.trim().toLowerCase();
    const now = sec();
    const expired = (a) => Boolean(a.expires && a.expires <= now);
    const found = rows.filter(
      (a) =>
        (validityFilter.value !== 'expired' || expired(a)) &&
        (validityFilter.value !== 'active' || !expired(a)) &&
        (validityFilter.value !== 'permanent' || !a.expires) &&
        (!filter.value || a.role === filter.value) &&
        [a.name, a.scope, names.get(a.scope)].some((v) => v?.toLowerCase().includes(query))
    );
    const total = Math.max(1, Math.ceil(found.length / 10));
    current = Math.min(current, total);
    summary.textContent =
      'Найдено ' +
      found.length +
      ' из ' +
      rows.length +
      ' · Срок истёк у ' +
      found.filter(expired).length;
    listing.replaceChildren();
    if (!found.length) listing.append(node('p', 'Нет подходящих записей'));
    for (const a of found.slice((current - 1) * 10, current * 10)) {
      const row = node('div', '', 'account-row');
      const scopeName = node('span', names.get(a.scope) || a.scope || 'Все устройства');
      if (a.scope) scopeName.title = a.scope;
      const validity = node(
        'span',
        a.expires ? (expired(a) ? 'Истёк · ' : 'До ') + readableTime(a.expires) : 'Бессрочно'
      );
      if (expired(a)) validity.className = 'account-expired';
      row.append(
        node('strong', a.name),
        node('span', roles[a.role] || a.role),
        scopeName,
        validity,
        a.name === profile.name
          ? node('small', 'Это вы')
          : action(
              'Отозвать',
              async () => {
                if (!confirm('Отозвать доступ ' + a.name + '? Активные сессии оператора завершатся.'))
                  return;
                await api(`/api/accounts/${encodeURIComponent(a.name)}`, 'DELETE');
                await load();
              },
              'danger'
            )
      );
      listing.append(row);
    }
    pageLinks(pages, current, total, (n) => {
      current = n;
      renderAccounts();
    });
  }
  search.oninput =
    filter.onchange =
    validityFilter.onchange =
      () => {
        current = 1;
        renderAccounts();
      };
  const name = field(panel, 'Имя · латиница, цифры и . _ -');
  const role = choice(Object.entries(roles));
  const scope = choice([['', 'Все устройства'], ...state.routers.map((r) => [r.uuid, r.name])]);
  for (const [title, control] of [
    ['Роль', role],
    ['Устройства', scope],
  ]) {
    const label = node('label', title);
    label.append(control);
    panel.append(label);
  }
  role.onchange = () => {
    scope.disabled = role.value === 'admin';
    if (scope.disabled) scope.value = '';
  };
  const hours = field(panel, 'Срок в часах · 0 для постоянного доступа', '24', 'number');
  hours.min = 0;
  hours.max = 8760;
  const result = node('pre');
  let clearResult;
  panel.append(
    action(
      'Создать запись',
      async () => {
        const info = await api('/api/accounts', 'POST', {
          name: name.value,
          role: role.value,
          scope: scope.value || null,
          hours: Number(hours.value),
        });
        result.textContent =
          'Данные показываются один раз. Передайте их по раздельным защищённым каналам.\nТокен входа\n' +
          info.token +
          '\nКлюч для приложения TOTP\n' +
          info.otp;
        clearTimeout(clearResult);
        clearResult = setTimeout(() => {
          result.textContent = '';
        }, 90000);
        name.value = '';
        await load();
      },
      ''
    ),
    result
  );
  refreshPage = load;
  await load();
}
function sessionRow(s, expanded) {
  const active = s.status === 'active';
  const end = s.ended_at || s.expires_at;
  const row = node('details', '', 'session-row');
  row.dataset.id = s.id;
  row.open = expanded.has(String(s.id));
  const summary = node('summary');
  const label = { active: 'Активна', stopped: 'Завершена', failed: 'Ошибка' }[s.status];
  const start = new Date(s.started_at).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' });
  summary.append(
    node('span', '№' + s.id, 'session-number'),
    node('strong', s.name),
    node('time', start),
    node('span', duration(s.started_at, active ? Date.now() : Date.parse(end)), 'session-duration'),
    node('span', label, 'session-state ' + s.status)
  );
  const detail = node('div', '', 'session-detail');
  detail.append(
    node('span', 'Начало · ' + new Date(s.started_at).toLocaleString('ru')),
    node('span', (active ? 'Истекает · ' : 'Окончание · ') + new Date(end).toLocaleString('ru')),
    action('Открыть роутер', () => devicePage(s.uuid))
  );
  if (admin()) detail.append(action('Журнал сессии', () => openJournal(s.uuid, String(s.id))));
  detail.prepend(node('span', [s.actor, s.end_reason].filter(Boolean).join(' · ')));
  row.append(summary, detail);
  return row;
}

async function renderSessions(root) {
  root.replaceChildren();
  const active = block(root);
  active.classList.add('live-sessions');
  active.hidden = true;
  const panel = block(root);
  panel.classList.add('session-history');
  const tools = node('div', '', 'session-tools');
  const search = node('input');
  search.type = 'search';
  search.maxLength = 128;
  search.placeholder = 'Роутер, UUID или #номер';
  search.setAttribute('aria-label', 'Поиск по истории сессий');
  const status = choice([
    ['', 'Все статусы'],
    ['stopped', 'Завершённые'],
    ['failed', 'С ошибкой'],
  ]);
  status.setAttribute('aria-label', 'Статус сессии');
  const size = choice(
    [5, 10, 20, 50].map((n) => [n, 'По ' + n]),
    matchMedia('(max-width: 600px)').matches ? 5 : 10
  );
  size.setAttribute('aria-label', 'Сессий на странице');
  tools.append(node('h3', 'История'), search, status, size);
  const rows = node('div', '', 'session-rows');
  const pager = node('div', '', 'session-pager');
  const info = node('span', '', 'session-info');
  info.setAttribute('role', 'status');
  const nav = node('div', '', 'session-nav');
  pager.append(info, nav);
  panel.append(tools, rows, pager);
  let pageNumber = 1,
    snapshot,
    revision = 0,
    debounce;
  async function load(target = pageNumber, scroll = false) {
    if (!root.isConnected) return;
    const id = ++revision;
    const params = new URLSearchParams({
      page: target,
      size: size.value,
      q: search.value.trim(),
      status: status.value,
    });
    if (target > 1 && snapshot != null) params.set('snapshot', snapshot);
    panel.setAttribute('aria-busy', 'true');
    try {
      const data = await api('/api/sessions?' + params);
      if (id !== revision || !root.isConnected) return;
      const expanded = new Set(
        [...root.querySelectorAll('.session-row[open]')].map((r) => r.dataset.id)
      );
      active.hidden = !data.active.length;
      const activeRows = node('div', '', 'session-rows');
      activeRows.append(...data.active.map((s) => sessionRow(s, expanded)));
      const activeOffset = active.querySelector('.session-rows')?.scrollTop || 0;
      active.replaceChildren(node('h3', 'Сейчас активны · ' + data.active.length), activeRows);
      activeRows.scrollTop = activeOffset;
      snapshot = data.snapshot;
      pageNumber = data.page;
      const first = (pageNumber - 1) * Number(size.value);
      info.textContent = data.total
        ? first + 1 + '–' + (first + data.items.length) + ' из ' + data.total
        : 'Нет записей';
      const offset = rows.scrollTop;
      rows.replaceChildren(...data.items.map((s) => sessionRow(s, expanded)));
      if (!scroll && offset) rows.scrollTop = offset;
      if (!data.total)
        rows.append(
          node(
            'p',
            params.get('q') || status.value
              ? 'Нет сессий по этим условиям.'
              : 'Завершённых сессий пока нет.'
          )
        );
      pageLinks(nav, pageNumber, data.pages, (n) => load(n, true));
      if (scroll) {
        rows.scrollTop = 0;
        if (panel.getBoundingClientRect().top < 0) panel.scrollIntoView({ block: 'start' });
      }
    } catch (error) {
      if (id === revision && root.isConnected) {
        info.textContent = error.message;
        nav.replaceChildren(action('Повторить', () => load(target)));
      }
    } finally {
      if (id === revision) panel.removeAttribute('aria-busy');
    }
  }
  function reset() {
    clearTimeout(debounce);
    snapshot = null;
    rows.scrollTop = 0;
    pageNumber = 1;
    return load();
  }
  search.oninput = () => {
    revision++;
    clearTimeout(debounce);
    debounce = setTimeout(reset, 250);
  };
  status.onchange = size.onchange = reset;
  root.refresh = () => load();
  await load();
}
const railPaths = {
  support:
    'M3 14v-3a9 9 0 0 1 18 0v5a4 4 0 0 1-4 4h-3 M3 11h4v6H5a2 2 0 0 1-2-2z M21 11h-4v6h4 M10 20h4',
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  routers: 'M5 13h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2 M6 13V5m12 8V5M7 16.5h.1m3 0h.1m4 0h3',
  monitor: 'M2 12h5l3-8 4 16 3-8h5',
  customers:
    'M15 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M3 20v-1a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v1 M18 5a4 4 0 0 1 0 7m2 3q2 1 2 4',
  tickets: 'M3 4h18v13H9l-5 4v-4H3z M7 9h10M7 13h6',
  sessions: 'M3 4h18v16H3z M7 9l3 3-3 3m6 0h4',
  tasks: 'M3 6l2 2 3-4m3 2h10M3 13l2 2 3-4m3 2h10M4 20h3m4 0h10',
  backups: 'M3 5h18v4H3z M5 9v11h14V9 M10 13h4',
  updates: 'M20 9a9 9 0 0 0-15-3L3 9m0-5v5h5m-4 6a9 9 0 0 0 15 3l2-3m0 5v-5h-5',
  server: 'M3 4h18v6H3z M3 14h18v6H3z M7 7h.1M7 17h.1',
  journal: 'M5 3h14v18H5z M9 8h6m-6 4h6m-6 4h4',
  move: 'M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4',
  access: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M9 11l2 2 4-4',
  collapse: 'M3 4h18v16H3z M9 4v16m7-11-3 3 3 3',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M6 6l12 12M6 18 18 6',
  light:
    'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  dark: 'M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11Z',
  exit: 'M10 4H4v16h6 M9 12h12m-5-5 5 5-5 5',
};
function railIcon(key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', railPaths[key]);
  svg.append(path);
  return svg;
}
function markSection(key) {
  for (const b of document.querySelectorAll('[data-section]')) {
    if (b.dataset.section === key) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  byId('rail-open').classList.toggle('selected', !byId('quick-nav').querySelector('[aria-current]'));
}
function railCount(id, count, description) {
  const button = byId('rail-' + id);
  if (!button) return;
  const badge = button.querySelector('.rail-count');
  badge.textContent = count > 99 ? '99+' : count || '';
  badge.hidden = !count;
  button.title = button.dataset.section + (count ? ' · ' + description + ' ' + count : '');
  button.setAttribute('aria-description', count ? description + ' ' + count : '');
}
function setupRail() {
  const rail = byId('rail'),
    drawer = byId('rail-drawer'),
    quick = byId('quick-nav');
  const compact = byId('rail-toggle'),
    open = byId('rail-open'),
    theme = byId('theme');
  const mobile = matchMedia('(max-width:980px)');
  const bars = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      document.documentElement.style.setProperty(
        '--' + target.id + '-height',
        target.offsetHeight + 'px'
      );
    }
  });
  bars.observe(quick);
  bars.observe(byId('on-duty'));
  const role = admin() ? 'Администратор' : operator() ? 'Инженер' : 'Наблюдатель';
  const identity = byId('identity');
  identity.title = profile.name + ' · ' + role;
  identity.append(node('b', profile.name), node('small', role));
  function label(b, text) {
    b.title = text;
    b.setAttribute('aria-label', text);
  }
  let collapsed = pref('compact-menu', false) === true;
  function layout() {
    if (drawer.open) drawer.close();
    if (mobile.matches && !drawer.contains(rail)) drawer.append(rail);
    if (!mobile.matches && drawer.contains(rail)) quick.after(rail);
    const mini = !mobile.matches && collapsed;
    document.body.classList.toggle('compact-menu', mini);
    compact.replaceChildren(railIcon(mobile.matches ? 'close' : 'collapse'));
    label(compact, mobile.matches ? 'Закрыть меню' : mini ? 'Развернуть меню' : 'Свернуть меню');
    if (mobile.matches) compact.removeAttribute('aria-expanded');
    else compact.setAttribute('aria-expanded', String(!mini));
  }
  compact.onclick = () => {
    if (mobile.matches) return drawer.close();
    collapsed = !collapsed;
    storePref('compact-menu', collapsed);
    layout();
  };
  open.append(railIcon('menu'), node('span', 'Меню'));
  open.onclick = () => {
    drawer.showModal();
    open.setAttribute('aria-expanded', 'true');
    nav.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
  };
  drawer.onclose = () => open.setAttribute('aria-expanded', 'false');
  drawer.onclick = (e) => {
    if (e.target === drawer) drawer.close();
  };
  mobile.addEventListener('change', layout);
  function section(group, items) {
    const part = node('div', '', 'rail-group');
    part.setAttribute('role', 'group');
    part.setAttribute('aria-label', group);
    part.append(node('div', group, 'rail-label'));
    for (const [id, title, handler] of items) {
      const go = () => {
        if (drawer.open) drawer.close();
        return handler();
      };
      const b = action('', go, 'rail-item');
      b.id = 'rail-' + id;
      b.dataset.section = title;
      label(b, title);
      const count = node('span', '', 'rail-count');
      count.hidden = true;
      count.setAttribute('aria-hidden', 'true');
      b.append(railIcon(id), node('span', title, 'rail-text'), count);
      part.append(b);
      if (['overview', 'support', 'updates'].includes(id)) {
        const shortcut = action('', go, 'rail-item');
        shortcut.dataset.section = title;
        shortcut.append(railIcon(id), node('span', id === 'updates' ? 'Обновления' : title));
        quick.insertBefore(shortcut, open);
      }
    }
    nav.append(part);
  }
  section('Работа', [
    ['overview', 'Обзор', () => overview()],
    ['support', 'Поддержка', () => supportPage()],
  ]);
  const system = [];
  if (admin()) system.push(['server', 'Сервер', serverPage]);
  system.push(['updates', maintenanceTitle(), updatePage]);
  section('Система', system);
  function appearance(light) {
    document.body.classList.toggle('light', light);
    theme.replaceChildren(railIcon(light ? 'dark' : 'light'));
    label(theme, light ? 'Тёмная тема' : 'Светлая тема');
  }
  theme.onclick = () => {
    const light = !document.body.classList.contains('light');
    appearance(light);
    localStorage.setItem('appearance', light ? 'light' : 'dark');
  };
  appearance(localStorage.getItem('appearance') === 'light');
  byId('signout').append(railIcon('exit'));
  byId('signout').onclick = () => byId('logout').click();
  layout();
}

async function startWorkspace() {
  try {
    profile = await api('/api/accounts/me');
    document.body.dataset.role = profile.role;
    setupRail();
    if (admin()) loadConnectionToken();
    byId('check-releases').hidden = !admin();
    initDesk();
    await loadRouters();
    await restoreDevice();
    loadReleases();
  } catch (e) {
    elements.message.textContent = e.message;
  }
}

async function migrationPage() {
  const root = systemPage('Переезд на другой VPS', 'move');
  const progress = block(root, 'Состояние переноса');
  const summary = node('div', '', 'stats');
  const status = node('p', 'Проверяем состояние…');
  const filters = node('div', '', 'session-tools');
  const search = node('input');
  search.type = 'search';
  search.placeholder = 'Имя или UUID роутера';
  search.setAttribute('aria-label', 'Поиск роутера');
  const filter = choice([
    ['', 'Все устройства'],
    ['waiting', 'Ждём ответ'],
    ['missing', 'Ответ без SSH'],
    ['ready', 'Подключены'],
    ['legacy', 'Старые агенты'],
    ['source', 'Готовы к переезду'],
    ['offline', 'Перенесены · офлайн'],
  ]);
  filter.setAttribute('aria-label', 'Состояние переезда');
  const list = node('div');
  const nav = node('div', '', 'session-nav');
  filters.append(search, filter, action('Обновить', loadRouters));
  const steps = node('details', '', 'move-guide');
  steps.append(node('summary', 'Как перенести сервер · 3 шага и команды'));
  progress.append(summary, status, steps, filters, list, nav);
  steps.append(
    node(
      'p',
      'Установите ту же версию панели на чистый VPS с отдельным HTTPS-адресом. Завершите поддержку и обновления. Понадобится административный SSH-доступ со старого VPS на новый.'
    )
  );
  for (const [title, cmd] of [
    ['1. Новый VPS · получить код на один час', 'prepare'],
    ['2. Старый VPS · ввести код, проверить адрес и подтвердить отправку', 'send'],
    ['3. Новый VPS · проверить первые ответы роутеров', 'status'],
  ]) {
    const command = 'sudo routersupport-server migrate ' + cmd;
    const line = node('div', '', 'move-command');
    line.append(
      node('code', command),
      action('Копировать', () => navigator.clipboard.writeText(command))
    );
    steps.append(node('h4', title), line);
  }
  steps.append(
    node(
      'p',
      'На время передачи панель будет недоступна. После переезда войдите на новом VPS с прежней учётной записью. Оставьте старый адрес доступным по HTTPS для выключенных роутеров.'
    )
  );
  steps.append(
    node(
      'p',
      'Отменить неиспользованный код на новом VPS можно командой sudo routersupport-server migrate cancel. После переключения автоматического возврата нет.'
    )
  );
  let devices = [],
    number = 1,
    request = 0;
  function show() {
    const query = search.value.trim().toLowerCase();
    const matches = devices.filter(
      (r) =>
        (!filter.value || r.stage === filter.value) &&
        (r.name + ' ' + r.uuid).toLowerCase().includes(query)
    );
    const pages = Math.max(1, Math.ceil(matches.length / 10));
    number = Math.min(number, pages);
    list.replaceChildren();
    if (matches.length) {
      grid(
        list,
        ['Устройство', 'Агент', 'Состояние', 'Первый ответ'],
        matches.slice((number - 1) * 10, number * 10).map((r) => [
          action(r.name, () => devicePage(r.uuid)),
          r.agent_version || '—',
          {
            ready: 'Подключён',
            waiting: 'Ждём ответ',
            missing: 'Без SSH',
            legacy: 'Обновить агент',
            source: 'Поддерживает переезд',
            offline: 'Перенесён · офлайн',
          }[r.stage],
          r.received_at ? new Date(r.received_at).toLocaleString('ru') : '—',
        ])
      );
    } else list.append(node('p', 'Нет подходящих устройств.'));
    pageLinks(nav, number, pages, (n) => {
      number = n;
      show();
    });
  }
  filter.onchange = search.oninput = () => {
    number = 1;
    show();
  };
  refreshPage = async () => {
    const id = ++request;
    const data = await api('/api/migration');
    if (!root.isConnected || id !== request) return;
    const current = new Map(state.routers.map((r) => [r.uuid, r.status]));
    const moved = data.devices.filter((r) => r.imported);
    devices = data.devices.map((r) => {
      const state = current.get(r.uuid);
      const stage = !r.imported
        ? r.agent_protocol < 2
          ? 'legacy'
          : 'source'
        : !r.received_at
          ? 'waiting'
          : state === 'online'
            ? 'ready'
            : state === 'offline'
              ? 'offline'
              : 'missing';
      return { ...r, stage };
    });
    const legacy = devices.filter((r) => r.stage === 'legacy').length;
    const counts = moved.length
      ? [
          ['Перенесено записей', moved.length],
          ['Ответили', moved.filter((r) => r.received_at).length],
          ['Сейчас с SSH', devices.filter((r) => r.stage === 'ready').length],
          ['Ждём ответ', moved.filter((r) => !r.received_at).length],
        ]
      : [
          ['Роутеров', devices.length],
          ['Старые агенты', legacy],
          ['Сессии', data.sessions],
          ['Задания', data.jobs],
        ];
    summary.replaceChildren(
      ...counts.map(([name, value]) => {
        const item = node('div', name);
        item.append(node('strong', value));
        return item;
      })
    );
    status.textContent = moved.length
      ? 'Учитываются только ответы на этом VPS после импорта.'
      : legacy || data.sessions || data.jobs
        ? 'Обновите старые агенты и завершите активные сессии и задания.'
        : 'Проверка адресов, версии и резервное копирование выполняются мастером на VPS.';
    show();
  };
  await refreshPage();
}
