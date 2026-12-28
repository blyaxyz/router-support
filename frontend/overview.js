function hardwareFields(r) {
  const h = r.hardware || {};
  return [h.cpu, h.soc, h.arch, h.packages];
}
function hardwareName(r) {
  const { cpu, soc } = r.hardware || {};
  return cpu?.includes(soc)
    ? cpu
    : soc && cpu && !soc.includes(cpu)
      ? soc + ' · ' + cpu
      : soc || cpu || '';
}
const rArch = (r) => r.hardware?.arch || '';
function renderCardFacts(card, r) {
  const h = r.hardware || {};
  const cpu = card.querySelector('.cpu-details');
  cpu.textContent = [h.soc || h.cpu, h.arch, h.logical && h.logical + ' лог. CPU']
    .filter(Boolean)
    .join(' · ');
  cpu.title = hardwareName(r);
  bindPublicIp(card.querySelector('.public-ip'), r);
  const provider = card.querySelector('.provider');
  provider.title = provider.textContent = r.ip_isp || r.ip_city || '';
  const score = card.querySelector('.score');
  if (r.health?.value != null) {
    score.hidden = false;
    score.title = healthText(r);
    score.setAttribute('aria-label', score.title);
    score.textContent = r.health.value + '/100' + (r.health.missing.length ? '*' : '');
    score.onclick = () => devicePage(r.uuid);
  }
  const readings = card.querySelector('.quick-metrics');
  const outdated = stale(r);
  const measured = r.sample_at ? readableTime(r.sample_at) : '';
  readings.title = measured ? 'Измерено ' + measured : 'Нет измерений';
  if (outdated) {
    readings.classList.add('past');
    readings.append(node('div', measured ? 'Архив · ' + measured : 'Нет измерений', 'sample-label'));
    if (!measured) return;
  }
  for (const [key, label] of [
    ['cpu', 'CPU'],
    ['ram', 'RAM'],
    ['wifi', 'Клиенты Wi-Fi'],
    ['uptime', 'В работе'],
  ]) {
    const item = node('div');
    const raw = r.metrics?.[key];
    const percent =
      raw == null
        ? null
        : key === 'cpu'
          ? raw
          : key === 'ram' && r.ram_mb
            ? (raw * 100) / r.ram_mb
            : null;
    const value = percent == null ? metric(r, key) : Math.round(percent) + ' %';
    item.title = metrics[key][0] + ' · ' + metric(r, key);
    item.append(node('dt', key === 'wifi' ? 'Wi-Fi' : label), node('dd', value));
    if (percent != null) {
      const bar = node('progress');
      bar.max = 100;
      bar.value = percent;
      bar.setAttribute('aria-label', label);
      if (readingClass(r, key) === 'stale') item.classList.add('card-warning');
      item.append(bar);
    }
    readings.append(item);
  }
}
let fleetMode = 'cards';
function setFleetMode(mode) {
  fleetMode = ['cards', 'table', 'monitor'].includes(mode) ? mode : 'cards';
  for (const button of byId('fleet-modes').children)
    button.setAttribute('aria-pressed', String(button.dataset.mode === fleetMode));
  byId('routers').hidden = fleetMode !== 'cards';
  byId('table').hidden = fleetMode !== 'table';
  byId('monitor').hidden = byId('monitor-tools').hidden = fleetMode !== 'monitor';
  byId('overview').classList.toggle('table-mode', fleetMode === 'table');
  byId('overview').classList.toggle('monitor-mode', fleetMode === 'monitor');
}
let returnToFleet;
function temporaryFleetFilter(status) {
  const back = byId('return-fleet');
  if (!returnToFleet) {
    const fields = ['search', 'filter', 'sort', 'group', 'inventory-sort', 'inventory-size'];
    const values = fields.map((id) => byId(id).value);
    const saved = {
      page: fleetPage,
      scroll: inventoryScroll,
      mode: fleetMode,
      descending: inventoryDescending,
      monitor: { ...monitorPrefs },
      view: inventoryView,
      expanded: byId('inventory-toggle').getAttribute('aria-expanded'),
    };
    returnToFleet = () => {
      returnToFleet = null;
      back.hidden = true;
      setFleetMode(saved.mode);
      byId('inventory-views')
        .querySelector('[data-view="' + saved.view + '"]')
        .click();
      fields.forEach((id, i) => (byId(id).value = values[i]));
      inventoryDescending = saved.descending;
      restoreMonitor(saved.monitor);
      byId('inventory-toggle').setAttribute('aria-expanded', saved.expanded);
      storePref('inventory', { view: saved.view, size: Number(byId('inventory-size').value) });
      fleetPage = saved.page;
      inventoryScroll = saved.scroll;
      rememberFilters();
      storePref('fleet-mode', saved.mode);
      overview(true);
    };
  }
  back.onclick = returnToFleet;
  back.hidden = false;
  overview();
  elements.search.value = '';
  restoreMonitor({ ...monitorPrefs, issues: false }, false);
  filterOverview(status);
}
function initOverview() {
  initInventory();
  const resetMonitor = setupMonitor();
  setFleetMode(pref('fleet-mode', 'cards'));
  for (const button of byId('fleet-modes').children) {
    button.prepend(
      railIcon({ cards: 'overview', table: 'routers', monitor: 'monitor' }[button.dataset.mode])
    );
    button.onclick = () => {
      if (button.dataset.mode === fleetMode) return;
      setFleetMode(button.dataset.mode);
      storePref('fleet-mode', fleetMode);
      resetPage();
    };
  }
  const menu = document.querySelector('.connection-token');
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target)) menu.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menu.open) {
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });
  byId('clear-filters').onclick = () => {
    elements.search.value = '';
    byId('inventory-sort').value = 'name';
    inventoryDescending = false;
    byId('sort').value = 'name';
    byId('group').value = '';
    if (fleetMode === 'monitor') {
      byId('filter').value = '';
      resetMonitor();
      byId('fleet-head').scrollIntoView();
    } else filterOverview('');
  };
}
function fleetSlice(rows) {
  const table = !byId('table').hidden;
  const size = table
    ? Number(byId('inventory-size').value)
    : fleetMode === 'monitor'
      ? monitorPrefs.size
      : 6;
  const pages = Math.max(1, Math.ceil(rows.length / size));
  fleetPage = Math.min(fleetPage, pages);
  const start = (fleetPage - 1) * size;
  const filterCount = [
    byId('filter').value,
    byId('group').value,
    fleetMode === 'monitor' && monitorPrefs.issues,
    fleetMode === 'monitor' && monitorPrefs.sort !== 'name',
  ].filter(Boolean).length;
  byId('inventory-toggle').textContent = 'Фильтры' + (filterCount ? ' · ' + filterCount : '');
  byId('summary-count').textContent = rows.length
    ? start + 1 + '–' + Math.min(start + size, rows.length) + ' из ' + rows.length
    : 'Нет устройств по выбранным условиям';
  byId('clear-filters').hidden =
    !elements.search.value &&
    !byId('filter').value &&
    !byId('group').value &&
    (table
      ? byId('inventory-sort').value === 'name' && !inventoryDescending
      : fleetMode === 'monitor'
        ? !monitorPrefs.issues && monitorPrefs.sort === 'name'
        : byId('sort').value === 'name');
  for (const id of ['pages-top', 'pages-bottom']) {
    const nav = byId(id);
    pageLinks(nav, fleetPage, pages, (n) => {
      fleetPage = n;
      render();
      byId('fleet-head').scrollIntoView();
    });
    for (const b of nav.querySelectorAll('[aria-label]'))
      b.setAttribute('aria-label', b.getAttribute('aria-label') + ' роутеров');
  }
  return rows.slice(start, start + size);
}
function trend(key, value, total) {
  const metric = byId(key).closest('article');
  metric.setAttribute('aria-pressed', String(byId('filter').value === (key === 'total' ? '' : key)));
  const history = desk.fleet_history || [];
  const values = history.map((p) => (p.total ? p[key] : null)).concat(value);
  const known = values.filter((v) => v != null);
  const side = node('div', '', 'trend');
  metric.querySelector('.trend')?.remove();
  metric.append(side);
  if (known.length > 1) {
    const low = Math.min(...known),
      high = Math.max(...known);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 80 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    const d = values
      .map((v, i) =>
        v == null
          ? ''
          : (values[i - 1] == null ? 'M' : 'L') +
            (80 * i) / history.length +
            ' ' +
            (high === low ? 12 : 22 - (20 * (v - low)) / (high - low))
      )
      .join(' ');
    path.setAttribute('d', d);
    svg.append(path);
    side.append(svg);
    metric.title =
      'За сутки по известным состояниям · от ' + low + ' до ' + high + ' · точек ' + known.length;
  } else metric.title = '';
  side.append(
    node(
      'small',
      key === 'total'
        ? known.length > 1
          ? '24 ч'
          : ''
        : total
          ? ((100 * value) / total).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' %'
          : ''
    )
  );
}
function issueReason(r) {
  if (r.status !== 'online') return labels[r.status];
  const alert = desk.alerts?.find((a) => a.uuid === r.uuid && !a.ended);
  if (alert) return alert.label;
  if (stale(r)) return 'Нет свежих метрик';
  return Object.entries({
    cpu: 'Загрузка CPU',
    ram: 'Мало памяти',
    temp: 'Температура',
    loss: 'Потери пакетов',
  })
    .filter(([k]) => readingClass(r, k) === 'stale')
    .map(([, v]) => v)
    .join(', ');
}
function renderTriage() {
  const box = byId('triage');
  const order = { offline: 0, degraded: 1, online: 2 };
  const issues = state.routers
    .filter(needsAttention)
    .sort(
      (a, b) => order[a.status] - order[b.status] || Date.parse(a.last_seen) - Date.parse(b.last_seen)
    );
  const head = node('div', '', 'overview-heading');
  head.append(node('h2', 'Требуют внимания'), node('b', issues.length));
  if (issues.length) head.append(action('Все →', () => filterOverview('issues'), 'text-link'));
  box.replaceChildren(head);
  if (desk.failed) box.append(node('small', 'Часть данных недоступна', 'stale'));
  if (!issues.length)
    box.append(
      node(
        'p',
        !state.routers.length
          ? 'Добавьте устройство, чтобы видеть его состояние.'
          : desk.failed
            ? 'Проверьте связь с сервером.'
            : 'Нет проблем вне режима обслуживания.',
        'quiet'
      )
    );
  for (const r of issues.slice(0, 3)) {
    const row = node('div', '', 'issue-row ' + r.status);
    const label = action('', () => devicePage(r.uuid), 'issue-label');
    label.append(
      node('strong', r.name),
      node('small', [customerFor(r)?.name, r.public_ip].filter(Boolean).join(' · ') || r.model)
    );
    const reason = node('div', '', 'issue-reason');
    reason.append(node('strong', issueReason(r)));
    const alert = desk.alerts?.find((a) => a.uuid === r.uuid && !a.ended && a.kind === r.status);
    if (r.status !== 'online' && r.status_since) reason.append(node('small', duration(r.status_since)));
    else if (alert?.started) reason.append(node('small', 'С ' + readableTime(alert.started)));
    else if (r.status === 'offline' && r.last_seen)
      reason.append(node('small', relativeTime(r.last_seen)));
    row.append(
      label,
      reason,
      r.status === 'online'
        ? action('Метрики', () => devicePage(r.uuid, 'charts'))
        : action('История', () => showHistory(r))
    );
    box.append(row);
  }
}
function renderShift() {
  const box = byId('shift');
  box.replaceChildren(node('h2', 'В работе'));
  function link(name, detail, fn) {
    const b = action('', fn, 'work-link');
    b.append(node('span', name), node('strong', detail));
    b.title = detail;
    box.append(b);
  }
  if (operator()) {
    const t = desk.work?.[0] || desk.completed?.[0];
    link(
      'Мои задачи',
      t
        ? '#' + t.id + ' · ' + t.name + ' · ' + (taskStates[t.status] || t.status)
        : desk.failed
          ? 'Проверить'
          : 'Нет активных',
      tasksPage
    );
    if (canCustomers()) {
      const ticket = desk.latest?.[0];
      link(
        'Заявки' + (desk.open_count != null ? ' · ' + desk.open_count : ''),
        ticket
          ? (ticket.priority === 'urgent' ? 'Срочно · ' : '') + '#' + ticket.id + ' · ' + ticket.client
          : desk.failed
            ? 'Проверить'
            : 'Нет открытых',
        ticket ? () => ticketForm(ticket, loadRouters) : ticketsPage
      );
    }
  }
  link(
    'Сессии',
    state.sessions.size ? 'Активных · ' + state.sessions.size : 'Нет активных',
    sessionsPage
  );
}
const needsAttention = (r) => !(desk.muted?.[r.uuid] > sec()) && problem(r);
function renderOverview() {
  const table = !byId('table').hidden;
  const routers = state.routers;
  for (const key of ['total', 'online', 'degraded', 'offline'])
    trend(
      key,
      key === 'total' ? routers.length : routers.filter((r) => r.status === key).length,
      routers.length
    );
  const clusters = byId('cluster-list');
  clusters.replaceChildren();
  if (fleetMode === 'cards') {
    incidentList(clusters);
    renderTriage();
    renderShift();
  }
  const shortcuts = byId('shortcuts');
  shortcuts.replaceChildren();
  for (const [key, text] of [
    ['', 'Все'],
    ['favorites', '★ Избранные'],
    table ? ['issues', 'Проблемы'] : ['recent', 'Недавние'],
    ['updates', 'Есть обновление'],
  ]) {
    const b = action(text, () => filterOverview(key), 'secondary');
    b.setAttribute('aria-pressed', String(byId('filter').value === key));
    shortcuts.append(b);
  }
}

const deviceSheet = byId('device-sheet');
const sheetNotes = byId('sheet-notes');
const savingNotes = new Set();
const sheetRouter = () => state.routers.find((r) => r.uuid === deviceSheet.dataset.uuid);
const sheetTrigger = () =>
  Array.from((workspace.hidden ? byId('overview') : workspace).querySelectorAll('.device-extra')).find(
    (b) => b.dataset.uuid === deviceSheet.dataset.uuid
  );
function noteFlag(button, r) {
  const flag = button.querySelector('.note-flag');
  flag.textContent = drafts.has(r.uuid) ? 'Черновик' : r.notes ? '●' : '';
  flag.title = r.notes ? 'Есть заметки' : '';
}
function noteState(r, feedback) {
  const saving = savingNotes.has(r.uuid),
    dirty = drafts.has(r.uuid);
  byId('sheet-count').textContent = sheetNotes.value.length + ' / 2000';
  byId('sheet-feedback').textContent = saving
    ? 'Сохранение…'
    : feedback || (dirty ? 'Черновик в этой вкладке' : operator() ? '' : 'Только чтение');
  deviceSheet.querySelector('.save-notes').disabled = !dirty || saving;
  const trigger = sheetTrigger();
  if (trigger) noteFlag(trigger, r);
}
function sheetFacts(list, rows) {
  list.replaceChildren();
  for (const [key, value, copy] of rows) {
    const row = node('div');
    const cell = node('dd', value || '—');
    if (copy && value) {
      const button = action('⧉', async () => {
        await navigator.clipboard.writeText(value);
        button.textContent = '✓';
        setTimeout(() => (button.textContent = '⧉'), 1400);
      });
      button.setAttribute('aria-label', 'Скопировать ' + key);
      button.title = 'Скопировать ' + key;
      cell.append(button);
    }
    row.append(node('dt', key), cell);
    list.append(row);
  }
}
function syncDeviceSheet() {
  if (!deviceSheet.open) return;
  const r = sheetRouter();
  if (!r) {
    deviceSheet.close();
    return;
  }
  byId('sheet-name').textContent = r.name;
  byId('sheet-subtitle').textContent = [customerFor(r)?.name, r.model].filter(Boolean).join(' · ');
  const customer = byId('sheet-client');
  customer.hidden = !canCustomers();
  if (!customer.hidden) {
    const client = customerFor(r);
    const line = node('div', '', 'sheet-row');
    line.append(node('h3', client?.name || 'Клиент не указан'));
    const saved = () => syncDeviceSheet();
    if (client) line.append(action('Изменить', () => clientEditor(client, saved)));
    else if (!r.client_id)
      line.append(
        action('Привязать клиента', async () => {
          const clients = await api('/api/clients');
          if (deviceSheet.open && sheetRouter()?.uuid === r.uuid) linkCustomer(r, clients, saved);
        })
      );
    else line.append(node('small', 'Данные недоступны'));
    customer.replaceChildren(line);
    if (client)
      customer.append(node('small', [client.contact, client.address].filter(Boolean).join(' · ')));
  }
  const status = deviceSheet.querySelector('.status');
  status.className = 'status ' + r.status;
  status.textContent = labels[r.status];
  const h = r.hardware || {};
  const tunnel =
    r.tunnel_status === 'connected'
      ? r.status === 'degraded'
        ? 'Порт открыт, SSH не отвечает'
        : 'Подключён'
      : 'Не подключён';
  sheetFacts(byId('sheet-network'), [
    ['Внешний IP', r.public_ip, true],
    [
      'Провайдер',
      [r.ip_isp, r.ip_asn ? 'AS' + String(r.ip_asn).replace(/^AS/i, '') : '']
        .filter(Boolean)
        .join(' · '),
    ],
    ['Регион', [r.ip_country, r.ip_region, r.ip_city].filter(Boolean).join(', ')],
    ['Последний ответ', new Date(r.last_seen).toLocaleString('ru')],
    ['Туннель SSH', tunnel],
    ['Обратный порт', '127.0.0.1:' + r.ssh_port, true],
  ]);
  sheetFacts(byId('sheet-hardware'), [
    ['OpenWrt', r.firmware],
    ['Процессор', hardwareName(r)],
    ['Архитектура', [h.arch, h.logical && h.logical + ' лог. CPU'].filter(Boolean).join(' · ')],
    ['Пакеты OpenWrt', h.packages],
    ['Память', metric(r, 'ram')],
    ['MAC', r.mac_address, true],
    ['UUID', r.uuid, true],
  ]);
  if (!drafts.has(r.uuid) && sheetNotes.value !== (r.notes || '')) {
    sheetNotes.value = r.notes || '';
    noteState(r);
  }
}
function openDeviceSheet(r) {
  deviceSheet.dataset.uuid = r.uuid;
  sheetNotes.readOnly = !operator();
  sheetNotes.value = drafts.get(r.uuid) ?? r.notes ?? '';
  noteState(r);
  deviceSheet.showModal();
  syncDeviceSheet();
  deviceSheet.querySelector('.sheet-body').scrollTop = 0;
}
deviceSheet.addEventListener('close', () => {
  if (deviceSheet.open) return;
  sheetTrigger()?.focus({ preventScroll: true });
  delete deviceSheet.dataset.uuid;
});
deviceSheet.addEventListener('click', (event) => {
  if (event.target === deviceSheet && event.clientX < deviceSheet.getBoundingClientRect().left)
    deviceSheet.close();
});
sheetNotes.oninput = () => {
  const r = sheetRouter();
  if (!r) return;
  if (sheetNotes.value === (r.notes || '') && !savingNotes.has(r.uuid)) drafts.delete(r.uuid);
  else drafts.set(r.uuid, sheetNotes.value);
  noteState(r);
};
const saveSheetNotes = () => {
  const r = sheetRouter();
  if (r) saveNotes(r);
};
sheetNotes.onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    saveSheetNotes();
  }
};
deviceSheet.querySelector('.save-notes').onclick = saveSheetNotes;
deviceSheet.querySelector('.rename').onclick = () => renameRouter(sheetRouter());
deviceSheet.querySelector('.delete-router').onclick = () => deleteRouter(sheetRouter());

function bindPublicIp(ip, r) {
  ip.disabled = !r.public_ip;
  ip.textContent = r.public_ip || 'IP неизвестен';
  if (r.public_ip) {
    ip.title = 'Скопировать внешний IP';
    ip.setAttribute('aria-label', ip.title + ' ' + r.public_ip);
    ip.onclick = async () => {
      try {
        await navigator.clipboard.writeText(r.public_ip);
        ip.textContent = 'Скопировано';
      } catch {
        ip.textContent = 'Не удалось скопировать';
      }
      setTimeout(() => (ip.textContent = r.public_ip), 1600);
    };
  }
}
