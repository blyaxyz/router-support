// Shared state is scoped to the signed-in operator. No access links are persisted.
let customerMap = new Map(),
  desk = {},
  historySerial = 0,
  previousAlerts,
  monitorPrefs = {},
  favorites = new Set(),
  recent = [],
  pinned = new Set();
const canCustomers = () => operator() && !profile.scope;
const customerFor = (r) => customerMap.get(r.client_id);
const hasMine = () => [...state.sessions.values()].some((s) => !s.external);
const ownSession = (r) => state.sessions.get(r.uuid) && !state.sessions.get(r.uuid).external;
const stale = (r) => !r.sample_at || Date.now() / 1000 - r.sample_at > 300 || r.status === 'offline';
const sec = () => Math.floor(Date.now() / 1000);
const storageKey = (k) => 'rs.' + profile.name + '.' + k;
function pref(k, fallback) {
  try {
    return JSON.parse(localStorage.getItem(storageKey(k))) ?? fallback;
  } catch {
    return fallback;
  }
}
function storePref(k, v) {
  try {
    localStorage.setItem(storageKey(k), JSON.stringify(v));
  } catch {}
}
function rememberFilters() {
  if (profile.name && !returnToFleet)
    storePref(
      'filters',
      ['filter', 'sort', 'group'].map((id) => byId(id).value)
    );
}
function rememberDevice(uuid) {
  recent = [uuid, ...recent.filter((id) => id !== uuid)].slice(0, 6);
  storePref('recent', recent);
}
function matchesRouter(r, q) {
  const c = customerFor(r);
  if (!q) return true;
  const phone = q.replace(/\D/g, '');
  return (
    [
      r.uuid,
      r.name,
      r.model,
      r.firmware,
      r.agent_version,
      r.ip_region,
      r.ip_country,
      String(r.ssh_port || ''),
      ...hardwareFields(r),
      r.mac_address,
      r.public_ip,
      r.ip_isp,
      r.ip_city,
      r.notes,
      drafts.get(r.uuid),
      c?.name,
      c?.address,
      c?.contact,
      c?.contacts,
      c?.sites,
      c?.tags,
      c?.provider,
    ].some((v) => v?.toLowerCase().includes(q)) ||
    (phone.length >= 4 && c?.contact?.replace(/\D/g, '').includes(phone))
  );
}
function initDesk() {
  favorites = new Set(pref('favorites', []));
  recent = pref('recent', []);
  pinned = new Set(pref('pins', []));
  const narrow = matchMedia('(max-width:760px)').matches;
  monitorPrefs = {
    size: narrow ? 5 : 25,
    sort: 'name',
    mode: narrow ? 'compact' : 'cards',
    ...pref('monitor', {}),
  };
  initOverview();
  ['filter', 'sort', 'group'].forEach(
    (id, i) => (byId(id).value = pref('filters', [])[i] ?? byId(id).value)
  );
  for (const id of ['total', 'online', 'degraded', 'offline']) {
    const item = byId(id).closest('.metric');
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.onclick = () => filterOverview(id === 'total' ? '' : id);
    item.onkeydown = (e) => {
      if (['Enter', ' '].includes(e.key)) {
        e.preventDefault();
        item.click();
      }
    };
  }
  byId('desk-search').onclick = () => {
    if (byId('overview').hidden) overview();
    elements.search.focus();
    elements.search.select();
  };
  byId('inbox').onclick = alertsPage;
  document.addEventListener('keydown', (e) => {
    if (
      (e.ctrlKey || e.metaKey) &&
      e.key.toLowerCase() === 'k' &&
      !document.querySelector('dialog[open]')
    ) {
      e.preventDefault();
      byId('desk-search').click();
    }
  });
  setInterval(refreshTimers, 1000);
}
function filterOverview(status) {
  byId('filter').value = status;
  resetPage();
  byId('fleet-head').scrollIntoView({ block: 'start' });
}
async function loadDesk() {
  const [info, clients] = await Promise.all([
    api('/api/desk').catch(() => null),
    canCustomers() ? api('/api/clients').catch(() => null) : [],
  ]);
  return { info, clients };
}
function applyDesk({ info, clients }) {
  customerMap = new Map((clients || []).map((c) => [c.id, c]));
  desk = { alerts: [], muted: {}, rules: {}, ...info };
  desk.failed = !info || !clients;
  desk.current = new Set(desk.alerts.filter((a) => !a.ended).map((a) => a.uuid));
  const fresh = new Set();
  for (const t of desk.completed || []) {
    const key = 'task' + t.id + t.status;
    fresh.add(key);
    if (
      previousAlerts &&
      !previousAlerts.has(key) &&
      pref('notify', false) &&
      window.Notification?.permission === 'granted'
    ) {
      try {
        new Notification('Задача #' + t.id + ' · ' + t.name, {
          body: taskStates[t.status],
          tag: 'task-' + t.id,
        });
      } catch {}
    }
  }
  const grouped = new Set();
  for (const a of desk.alerts) {
    const key = a.id + '-' + a.ended;
    fresh.add(key);
    if (
      previousAlerts &&
      !previousAlerts.has(key) &&
      pref('notify', false) &&
      window.Notification?.permission === 'granted'
    ) {
      try {
        const cluster =
          !a.ended && desk.incidents?.find((x) => x.kind === a.kind && x.devices.includes(a.uuid));
        if (cluster) {
          if (!grouped.has(cluster))
            new Notification('Возможная массовая авария', {
              body: a.label + ' · устройств ' + cluster.devices.length,
              tag: 'incident-' + cluster.started,
            });
          grouped.add(cluster);
          continue;
        }
        new Notification(a.ended ? 'Проблема снята' : 'Router Support', {
          body: a.name + ' · ' + a.label,
          tag: 'router-' + a.id,
        });
      } catch {}
    }
  }
  if (info) previousAlerts = fresh;
}
function readingClass(r, k) {
  if (stale(r)) return 'muted';
  const val = r.metrics?.[k];
  const limit = desk.rules?.[k] ?? { ram: 90, temp: 80, cpu: 90, loss: 10 }[k];
  return (k === 'ram' ? (val * 100) / r.ram_mb : val) >= limit ? 'stale' : '';
}
function problem(r) {
  return (
    r.status !== 'online' ||
    stale(r) ||
    desk.current?.has(r.uuid) ||
    ['cpu', 'ram', 'temp', 'loss'].some((k) => readingClass(r, k) === 'stale')
  );
}
function consentText(r) {
  return !r.consent
    ? ''
    : r.approved > sec()
      ? 'Согласие до ' + new Date(r.approved * 1000).toLocaleTimeString('ru')
      : 'Нужно согласие · router-support approve';
}
function favoriteButton(r) {
  const favorite = favorites.has(r.uuid);
  const star = action(favorite ? '★' : '☆', () => {
    favorite ? favorites.delete(r.uuid) : favorites.add(r.uuid);
    storePref('favorites', [...favorites]);
    render();
  });
  star.title = favorite ? 'Убрать из избранного' : 'В избранное';
  star.setAttribute('aria-label', star.title);
  star.setAttribute('aria-pressed', String(favorite));
  return star;
}
function decorateCard(card, r) {
  const c = customerFor(r);
  const line = card.querySelector('.card-alerts');
  card.querySelector('.title-line').prepend(favoriteButton(r));
  if (c) card.querySelector('.identity').prepend(action(c.name, () => customerPage(c), 'client-name'));
  if (operator()) card.querySelector('.details').before(action('Действия', () => actionsPage(r)));
  if (desk.muted?.[r.uuid] > sec())
    line.append(node('small', 'Обслуживание до ' + readableTime(desk.muted[r.uuid])));
  if (r.status === 'degraded') {
    const report = r.tunnel_diag;
    const reason =
      r.tunnel_status === 'connected'
        ? 'Порт открыт, SSH не отвечает'
        : report?.port && report.port !== r.ssh_port
          ? 'Порт агента отличается от назначенного'
          : sshReasons[report?.reason]?.split('. ')[0] ||
            tunnelPhases[report?.phase] ||
            'Агент на связи, туннель недоступен';
    line.append(node('small', reason, 'card-warning'));
  }
  if (r.status === 'offline')
    line.append(node('small', 'Последний ответ · ' + relativeTime(r.last_seen), 'card-warning'));
  if (r.status === 'online' && problem(r) && !stale(r))
    line.append(node('small', issueReason(r), 'card-warning'));
  if (r.consent) line.append(node('small', consentText(r)));
  if (pinned.has(r.uuid) && r.notes) line.append(node('small', r.notes.slice(0, 160)));
  renderCardFacts(card, r);
}
function renderDesk() {
  supportCounts();
  if (termDialog.open) terminalMetrics();
  const inbox = byId('inbox');
  inbox.textContent = 'Уведомления · ' + (desk.alerts || []).filter((a) => !a.ended).length;
  const duty = byId('on-duty');
  duty.replaceChildren();
  duty.hidden = true;
  for (const r of state.routers) {
    if (!ownSession(r) || !operator()) continue;
    const session = state.sessions.get(r.uuid);
    duty.hidden = false;
    const current = action('', () => devicePage(r.uuid));
    current.title = 'Сессия №' + session.id + ' · ' + r.name;
    current.setAttribute('aria-label', current.title);
    current.append(node('span', 'Сессия ', 'session-prefix'), '№' + session.id + ' · ' + r.name);
    duty.append(current, node('span', '', 'remaining'));
    if (r.status === 'online')
      duty.append(
        action('Терминал', () => openTerminal(r)),
        action('SCP · /tmp', () => openTransfer(r))
      );
    if (session.web_url)
      duty.append(action('Web', () => window.open(session.web_url, '_blank', 'noopener')));
    if (session.actor)
      duty.append(
        action('Продлить', async () => {
          await api(`/api/sessions/${session.id}/extend`, 'POST');
          await loadRouters();
        })
      );
    duty.append(action('Завершить', () => finishOrStart(r, duty.querySelector('button'))));
    if (duty.dataset.session !== String(session.id)) duty.classList.remove('expanded');
    duty.dataset.session = String(session.id);
    const more = action(
      'Действия',
      () => {
        more.setAttribute('aria-expanded', String(duty.classList.toggle('expanded')));
      },
      'secondary duty-more'
    );
    more.setAttribute('aria-label', 'Действия сессии');
    more.setAttribute('aria-expanded', String(duty.classList.contains('expanded')));
    duty.children[1].after(more);
    refreshTimers();
    break;
  }
  renderOverview();
}
let warnedSession;
function refreshTimers() {
  const session = [...state.sessions.values()].find((s) => !s.external);
  if (!session?.expires_at) {
    byId('expiring').hidden = true;
    return;
  }
  const left = Math.max(0, Math.ceil((Date.parse(session.expires_at) - Date.now()) / 1000));
  if (left > 0 && left <= 300 && warnedSession !== session.id) {
    warnedSession = session.id;
    byId('expiring').hidden = false;
  }
  if (left > 300) byId('expiring').hidden = true;
  for (const el of document.querySelectorAll('.remaining')) {
    el.textContent = left
      ? 'Осталось ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0')
      : 'Срок истёк';
    el.classList.toggle('stale', left <= 300);
  }
}
function copyText(value) {
  return action('Копировать', async () => {
    await navigator.clipboard.writeText(value);
  });
}
function deviceDesk(rail, r) {
  const box = block(rail, 'Доступность SSH');
  const stats = node('div', '', 'uptime-list');
  box.append(stats);
  const c = customerFor(r);
  if (c) {
    const customer = block(rail, 'Клиент');
    customer.append(action(c.name, () => customerPage(c), 'quiet-action'));
    if (c.contact)
      customer.append(
        action(c.contact, () => navigator.clipboard.writeText(c.contact), 'quiet-action')
      );
    customer.append(
      node('p', [c.address, c.until_date && 'До ' + c.until_date].filter(Boolean).join(' · ')),
      action('Обращения', () =>
        clientCases(
          c,
          state.routers.filter((x) => x.client_id === c.id)
        )
      )
    );
  }
  const note = block(rail, 'Заметки');
  note.classList.add('device-note');
  const text = node('p');
  const pin = action('', () => {
    pinned.has(r.uuid) ? pinned.delete(r.uuid) : pinned.add(r.uuid);
    storePref('pins', [...pinned]);
    updateNote();
  });
  function updateNote() {
    const current = state.routers.find((x) => x.uuid === r.uuid);
    note.hidden = !current?.notes;
    text.textContent = current?.notes || '';
    pin.textContent = pinned.has(r.uuid) ? 'Открепить' : 'Закрепить заметку';
  }
  note.append(text, pin);
  note.update = updateNote;
  updateNote();
  if (admin()) {
    const muted = desk.muted?.[r.uuid] > sec();
    rail.append(
      action(
        muted ? 'Завершить техработы' : 'Техработы · 1 ч',
        async () => {
          await api(`/api/routers/${r.uuid}/maintenance?minutes=` + (muted ? 0 : 60), 'POST');
          await loadRouters();
          if (rail.isConnected) await devicePage(r.uuid);
        },
        'quiet-action'
      )
    );
  }
  api(`/api/routers/${r.uuid}/reliability`)
    .then((data) => {
      if (!data.periods?.length) {
        stats.append(node('small', 'Нет наблюдений'));
        return;
      }
      for (const p of data.periods) {
        const span = node(
          'strong',
          p.days + ' д · ' + (p.percent ?? '—') + (p.percent == null ? '' : '%')
        );
        span.title = 'Наблюдений за ' + Math.round(p.covered / 60) + ' мин';
        stats.append(span);
      }
      stats.append(node('span', 'Потери связи за сутки · ' + data.outages));
      if (data.last_session)
        stats.append(
          node('small', 'Обслуживание · ' + new Date(data.last_session).toLocaleString('ru'))
        );
      if (data.changes.length) {
        const log = node('details');
        log.append(node('summary', 'Смена IP и перезагрузки'));
        for (const x of data.changes) log.append(node('p', readableTime(x.stamp) + ' · ' + x.detail));
        box.append(log);
      }
    })
    .catch((e) => (stats.textContent = e.message));
}
let restoreMonitor;
function setupMonitor() {
  const controls = byId('monitor-tools');
  const m = monitorPrefs;
  const mode = choice(
    [
      ['compact', 'Компактно'],
      ['cards', 'Подробно'],
      ['table', 'Сводная таблица'],
    ],
    m.mode
  );
  const size = choice(
    [
      [5, '5 на странице'],
      [10, '10 на странице'],
      [25, '25 на странице'],
      [50, '50 на странице'],
      [100, '100 на странице'],
    ],
    m.size
  );
  const sort = choice(
    [
      ['name', 'По имени'],
      ['cpu', 'CPU ↓'],
      ['ram', 'RAM ↓'],
      ['temp', 'Температура ↓'],
      ['ping', 'Задержка ↓'],
      ['loss', 'Потери ↓'],
    ],
    m.sort
  );
  mode.setAttribute('aria-label', 'Вид мониторинга');
  sort.setAttribute('aria-label', 'Сортировка мониторинга');
  size.setAttribute('aria-label', 'Роутеров на странице мониторинга');
  controls.append(mode, sort, size);
  const issues = check(controls, 'Только проблемные', m.issues);
  restoreMonitor = (prefs, save = true) => {
    mode.value = prefs.mode;
    sort.value = prefs.sort;
    size.value = String(prefs.size);
    issues.checked = !!prefs.issues;
    monitorPrefs = prefs;
    if (save) storePref('monitor', prefs);
  };
  function update() {
    monitorPrefs = {
      mode: mode.value,
      sort: sort.value,
      issues: issues.checked,
      size: Number(size.value),
    };
    storePref('monitor', monitorPrefs);
    resetPage();
  }
  for (const el of [mode, size, sort, issues]) el.onchange = update;
  return () => {
    sort.value = 'name';
    issues.checked = false;
    update();
  };
}
function compareReadings(a, b) {
  const { sort } = monitorPrefs;
  const val = (r) =>
    stale(r)
      ? -1
      : sort === 'ram' && r.ram_mb
        ? (r.metrics?.ram ?? -1) / r.ram_mb
        : (r.metrics?.[sort] ?? -1);
  return (sort === 'name' ? 0 : val(b) - val(a)) || collator.compare(a.name, b.name);
}
function monitorRows(list, rows) {
  const opened = new Set([...list.querySelectorAll('details[open]')].map((e) => e.dataset.id));
  const focus = document.activeElement?.closest('.monitor-fold')?.dataset.id;
  const fragment = document.createDocumentFragment();
  let group = '';
  for (const r of rows) {
    if (group !== groupName(r)) {
      group = groupName(r);
      fragment.append(node('h3', group));
    }
    const fold = node('details', '', 'monitor-fold glass-panel');
    fold.dataset.id = r.uuid;
    fold.open = opened.has(r.uuid);
    const summary = node('summary');
    summary.append(node('strong', r.name), node('span', labels[r.status], 'status ' + r.status));
    const keyValues = ['cpu', 'ram', 'ping'].map((k) => metrics[k][0] + ' ' + metric(r, k));
    summary.append(
      node(
        'small',
        stale(r)
          ? r.sample_at
            ? 'Архив · ' + readableTime(r.sample_at)
            : 'Нет измерений'
          : keyValues.join(' · ')
      )
    );
    const values = node('dl');
    for (const key of ['temp', 'flash', 'rx', 'tx', 'wifi', 'loss', 'uptime', 'jitter']) {
      const row = node('div');
      row.append(node('dt', metrics[key][0]), node('dd', metric(r, key), readingClass(r, key)));
      values.append(row);
    }
    fold.append(
      summary,
      values,
      node('small', probeInfo(r)),
      action('Открыть устройство', () => devicePage(r.uuid))
    );
    fragment.append(fold);
  }
  list.replaceChildren(fragment);
  if (focus)
    [...list.querySelectorAll('details')]
      .find((el) => el.dataset.id === focus)
      ?.querySelector('summary')
      .focus({ preventScroll: true });
}

function compactMonitor(list, rows) {
  const next = document.createDocumentFragment();
  const keys = ['cpu', 'ram', 'temp', 'ping', 'loss', 'wifi'];
  grid(
    next,
    ['Устройство', 'Статус', ...keys.map((k) => metrics[k][0]), 'CPU · тренд'],
    rows.map((r) => [
      action(r.name, () => devicePage(r.uuid)),
      labels[r.status] + (stale(r) ? ' · устарело' : ''),
      ...keys.map((k) => node('span', stale(r) ? '—' : metric(r, k), readingClass(r, k))),
      node(
        'span',
        (desk.trends?.[r.uuid] || [])
          .map((x) => '▁▂▃▄▅▆▇█'[Math.min(7, Math.max(0, Math.floor(x / 13)))])
          .join('') || '—',
        'spark'
      ),
    ])
  );
  if (byId('group').value) {
    const body = next.querySelector('tbody');
    let group = '';
    Array.from(body.rows).forEach((row, i) => {
      if (group === groupName(rows[i])) return;
      group = groupName(rows[i]);
      const cell = body.insertRow(row.sectionRowIndex).insertCell();
      cell.colSpan = row.cells.length;
      cell.className = 'inventory-group';
      cell.textContent = group;
    });
  }
  replaceListing(list, next);
}
const caseStates = [
  ['new', 'Новая'],
  ['work', 'В работе'],
  ['waiting', 'Ожидает клиента'],
  ['later', 'Отложена'],
  ['resolved', 'Решена'],
  ['closed', 'Закрыта'],
];
const priorities = [
  ['low', 'Низкий'],
  ['normal', 'Обычный'],
  ['high', 'Высокий'],
  ['urgent', 'Срочно'],
];
function namedChoice(box, title, options, value) {
  const label = node('label', title);
  const select = choice(options, value);
  label.append(select);
  box.append(label);
  return select;
}
function caseRow(t, refresh, opened = false) {
  const article = node('article', '', 'ticket');
  const fold = node('details');
  fold.dataset.ticket = t.id;
  fold.open = opened;
  const summary = node('summary');
  const title = node('span', '', 'ticket-topic');
  title.append(
    node('strong', [t.client, t.router_name].filter(Boolean).join(' · ') || t.actor),
    node('span', t.note, 'ticket-preview')
  );
  const stateLabel = node('span', Object.fromEntries(caseStates)[t.state] || t.state, 'ticket-state');
  stateLabel.dataset.state = t.state;
  const priority = node(
    'span',
    Object.fromEntries(priorities)[t.priority] || t.priority,
    'ticket-priority'
  );
  priority.dataset.priority = t.priority;
  const meta = node('span', '', 'ticket-meta');
  meta.append(
    node('span', t.assignee || 'Не назначена'),
    node(
      'time',
      new Date(t.stamp * 1000).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })
    )
  );
  summary.append(node('span', '#' + t.id, 'ticket-number'), title, priority, stateLabel, meta);
  const info = node('div', '', 'ticket-info');
  const durationText = t.started_at
    ? ' · ' + duration(t.started_at, Math.min(Date.now(), Date.parse(t.ended_at || t.expires_at)))
    : '';
  info.append(
    node(
      'small',
      readableTime(t.stamp) + ' · ' + t.actor + ' → ' + (t.assignee || 'Не назначена') + durationText
    ),
    node('p', t.note)
  );
  if (t.result) info.append(node('p', 'Результат · ' + t.result));
  if (t.session_id)
    info.append(
      node(
        'small',
        [
          'Сессия №' + t.session_id,
          t.backups && 'Копии №' + t.backups,
          t.reports && 'Отчёты №' + t.reports,
        ]
          .filter(Boolean)
          .join(' · ')
      )
    );
  info.append(action('Изменить заявку', () => ticketForm(t, refresh)));
  if (t.router_uuid)
    info.append(
      action('Перейти к роутеру', () => {
        article.closest('dialog')?.close();
        devicePage(t.router_uuid);
      })
    );
  const c = customerMap.get(t.client_id);
  if (c && t.client)
    info.append(
      action('Карточка клиента', () => {
        article.closest('dialog')?.close();
        return customerPage(c);
      })
    );
  fold.append(summary, info);
  article.append(fold);
  return article;
}
async function ticketForm(t, refresh, closeSession) {
  const url = '/api/clients/' + t.client_id + '/cases';
  let saved = false,
    existing;
  const candidates = closeSession
    ? (await api(url).catch(() => [])).filter(
        (x) =>
          x.router_uuid === t.router_uuid &&
          (!x.session_id || x.session_id === t.session_id) &&
          !['closed', 'resolved'].includes(x.state)
      )
    : [];
  const { dialog, body } = customerDialog(
    t.id ? 'Заявка №' + t.id : 'Итоги поддержки · ' + t.client,
    closeSession ? 'Сохранить и завершить' : 'Сохранить',
    async () => {
      const ident = t.id || existing?.value;
      if (!saved)
        await api(ident ? url + '/' + ident : url, ident ? 'PUT' : 'POST', {
          note: note.value,
          result: result.value,
          state: stage.value,
          assignee: assignee.value,
          priority: priority.value,
          router_uuid: t.router_uuid,
          router_name: t.router_name || '',
          session_id: t.session_id,
        });
      saved = true;
      if (closeSession && !(await closeSession())) throw Error('Запись сохранена. Проверьте сессию.');
      if (refresh) await refresh();
      return true;
    }
  );
  if (candidates.length)
    existing = namedChoice(body, 'К какой заявке относится работа', [
      ['', 'Создать новую'],
      ...candidates.map((x) => [x.id, '#' + x.id + ' · ' + x.note.slice(0, 55)]),
    ]);
  const note = field(body, 'Причина обращения', t.note, 'textarea');
  note.required = true;
  const result = field(body, 'Выполненные работы и результат', t.result, 'textarea');
  const fields = node('div', '', 'customer-fields');
  body.append(fields);
  const stage = namedChoice(fields, 'Статус', caseStates, t.state || 'resolved');
  const priority = namedChoice(fields, 'Приоритет', priorities, t.priority || 'normal');
  const assignee = field(fields, 'Ответственный', t.assignee ?? profile.name);
  if (existing)
    existing.onchange = () => {
      const item = candidates.find((x) => x.id === Number(existing.value));
      note.value = item?.note || '';
      result.value = item?.result || '';
      priority.value = item?.priority || 'normal';
      assignee.value = item?.assignee || profile.name;
    };
  if (closeSession)
    body.append(
      action('Завершить без записи', async () => {
        if (await closeSession()) dialog.close();
      })
    );
  dialog.showModal();
}
async function finishOrStart(r, button) {
  const s = state.sessions.get(r.uuid);
  if (!s || s.external) return toggleSupport(r.uuid, button);
  const c = customerFor(r);
  if (!c) {
    if (confirm('Завершить поддержку и отключить терминалы?')) await toggleSupport(r.uuid, button);
    return;
  }
  const stop = async () => {
    if (state.sessions.get(r.uuid)?.id !== s.id) throw Error('Сессия уже завершилась');
    return toggleSupport(r.uuid, button);
  };
  ticketForm(
    { client_id: c.id, client: c.name, router_uuid: r.uuid, router_name: r.name, session_id: s.id },
    null,
    stop
  );
}
async function clientCases(client, assigned) {
  const creating = !client;
  const url = () => '/api/clients/' + client.id + '/cases';
  const { dialog, body } = customerDialog(
    creating ? 'Новая заявка' : 'Обращения · ' + client.name,
    'Записать',
    async () => {
      if (!client) throw Error('Выберите клиента');
      const r = assigned.find((r) => r.uuid === device.value);
      await api(url(), 'POST', {
        note: note.value,
        router_uuid: r?.uuid,
        router_name: r?.name || '',
        state: stage.value,
        priority: priority.value,
        assignee: profile.name,
        session_id: r && ownSession(r) ? state.sessions.get(r.uuid).id : null,
      });
      note.value = '';
      await loadRouters();
      if (creating) return true;
      await load(1);
      return false;
    }
  );
  if (creating) {
    assigned = [];
    const clientSearch = customerMap.size > 10 ? field(body, 'Найти клиента', '', 'search') : null;
    if (clientSearch) clientSearch.placeholder = 'Имя, телефон или адрес';
    const pick = namedChoice(body, 'Клиент', [
      ['', 'Выберите клиента'],
      ...[...customerMap.values()].map((c) => [c.id, [c.name, c.contact].filter(Boolean).join(' · ')]),
    ]);
    pick.setAttribute('aria-label', 'Клиент');
    pick.required = true;
    if (clientSearch) {
      clientSearch.oninput = () => {
        const query = clientSearch.value.trim().toLowerCase();
        const matches = [...customerMap.values()].filter((c) => matchesClient(c, query));
        pick.replaceChildren(
          new Option(matches.length ? 'Выберите клиента' : 'Нет совпадений', ''),
          ...matches.map((c) => new Option([c.name, c.contact].filter(Boolean).join(' · '), c.id))
        );
        if (matches.length === 1) pick.value = String(matches[0].id);
        pick.onchange();
      };
      clientSearch.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          pick.focus();
        }
      };
    }
    pick.onchange = () => {
      client = customerMap.get(Number(pick.value));
      assigned = client ? state.routers.filter((r) => r.client_id === client.id) : [];
      device.replaceChildren(
        new Option('Все устройства', ''),
        ...assigned.map((r) => new Option(r.name, r.uuid))
      );
      device.value = assigned.length === 1 ? assigned[0].uuid : '';
    };
  }
  const fields = node('div', '', 'customer-fields');
  body.append(fields);
  const device = namedChoice(
    fields,
    'Устройство',
    [['', 'Все устройства'], ...assigned.map((r) => [r.uuid, r.name])],
    assigned.length === 1 ? assigned[0].uuid : ''
  );
  const priority = namedChoice(fields, 'Приоритет', priorities, 'normal');
  const stage = namedChoice(fields, 'Статус', caseStates, 'new');
  const note = field(body, 'Описание обращения', '', 'textarea');
  note.required = true;
  note.maxLength = 4000;
  const list = node('div', '', 'customer-cases'),
    pager = node('div', '', 'session-nav');
  body.append(list, pager);
  let rev = 0;
  async function load(n) {
    const id = ++rev;
    const res = await api(url() + '?page=' + n);
    if (rev !== id) return;
    const items = Array.isArray(res) ? res : res.items;
    list.replaceChildren(
      ...items.map((t) =>
        caseRow(t, async () => {
          await loadRouters();
          await load(n);
        })
      )
    );
    if (!items.length) list.append(node('p', 'Обращений пока нет'));
    pageLinks(pager, n, res.pages || 1, load);
    list.scrollTop = 0;
  }
  dialog.showModal();
  if (!creating) await load(1);
}
async function renderTickets(root) {
  root.replaceChildren();
  const box = block(root);
  const tools = node('div', '', 'support-tools');
  const search = node('input');
  search.type = 'search';
  search.maxLength = 160;
  search.placeholder = '№, клиент, роутер, инженер или текст';
  search.setAttribute('aria-label', 'Поиск заявок');
  const stage = choice([['open', 'Открытые'], ['', 'Все статусы'], ...caseStates]);
  stage.setAttribute('aria-label', 'Статус заявки');
  const mine = action('Мои', () => {
    mine.setAttribute('aria-pressed', String(mine.getAttribute('aria-pressed') !== 'true'));
    return load(1);
  });
  mine.setAttribute('aria-pressed', 'false');
  tools.append(
    search,
    stage,
    mine,
    action(
      'Новая заявка',
      () => {
        if (!customerMap.size)
          return clientEditor({}, (c) =>
            clientCases(
              c,
              state.routers.filter((r) => r.client_id === c.id)
            )
          );
        return clientCases();
      },
      ''
    )
  );
  const list = node('div', '', 'support-list ticket-list');
  const pager = node('div', '', 'session-pager');
  const count = node('span', '', 'session-info');
  const nav = node('div', '', 'session-nav');
  pager.append(count, nav);
  box.append(tools, list, pager);
  let current = 1,
    revision = 0,
    timer;
  async function load(n = current) {
    clearTimeout(timer);
    if (!root.isConnected) return;
    const seq = ++revision;
    const params = new URLSearchParams({
      page: n,
      q: search.value.trim(),
      state: stage.value,
      mine: mine.getAttribute('aria-pressed'),
    });
    try {
      const data = await api('/api/cases?' + params);
      if (seq !== revision || !root.isConnected) return;
      const expanded = new Set(
        [...list.querySelectorAll('details[open]')].map((d) => d.dataset.ticket)
      );
      const offset = current === data.page ? list.scrollTop : 0;
      current = data.page;
      list.replaceChildren(
        ...data.items.map((t) => caseRow(t, loadRouters, expanded.has(String(t.id))))
      );
      if (!data.total)
        list.append(
          node(
            'p',
            search.value || params.get('mine') === 'true' || stage.value !== 'open'
              ? 'Нет заявок по этим условиям'
              : 'Открытых заявок нет'
          )
        );
      list.scrollTop = offset;
      count.textContent = 'Заявок · ' + data.total;
      pageLinks(nav, current, data.pages, load);
    } catch (error) {
      if (seq === revision) {
        count.textContent = error.message;
        nav.replaceChildren(action('Повторить', () => load(n)));
      }
    }
  }
  search.oninput = () => {
    revision++;
    clearTimeout(timer);
    timer = setTimeout(() => load(1), 250);
  };
  stage.onchange = () => load(1);
  root.refresh = () => load();
  await load();
}
function alertsPage() {
  const root = page('Уведомления', 'Уведомления'),
    bar = block(root);
  const filter = choice([
    ['current', 'Активные'],
    ['open', 'Не приняты'],
    ['closed', 'Снятые'],
  ]);
  bar.append(filter, action('Обновить', loadRouters));
  if ('Notification' in window)
    bar.append(
      action('Уведомления браузера', async () => {
        const enabled =
          !pref('notify', false) && (await Notification.requestPermission()) === 'granted';
        storePref('notify', enabled);
        alert(enabled ? 'Включены при открытой панели' : 'Выключены');
      })
    );
  if (admin())
    bar.append(
      action('Настроить пороги', () => {
        const inputs = {};
        const { dialog, body } = customerDialog('Пороги уведомлений', 'Сохранить', async () => {
          await api(
            '/api/desk/rules',
            'PUT',
            Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, Number(v.value)]))
          );
          await loadRouters();
          return true;
        });
        for (const [k, title] of Object.entries({
          offline: 'Офлайн, мин',
          degraded: 'Без SSH, мин',
          cpu: 'CPU за 10 мин, %',
          ram: 'Память, %',
          temp: 'Температура, °C',
          loss: 'Потери, %',
          flaps: 'Сбои за час',
          contract: 'До окончания обслуживания, дней',
        }))
          inputs[k] = field(body, title, desk.rules[k], 'number');
        dialog.showModal();
      })
    );
  const list = block(root);
  let pageNo = 1;
  function show() {
    list.replaceChildren();
    if (filter.value !== 'closed') incidentList(list);
    const rows = desk.alerts.filter((a) =>
      filter.value === 'closed' ? a.ended : !a.ended && (filter.value !== 'open' || !a.actor)
    );
    if (!rows.length) list.append(node('p', 'Нет уведомлений по этому фильтру'));
    const pages = Math.max(1, Math.ceil(rows.length / 20));
    pageNo = Math.min(pageNo, pages);
    for (const a of rows.slice((pageNo - 1) * 20, pageNo * 20)) {
      const line = node('div', '', 'alert-row');
      line.append(
        action(a.name, () => devicePage(a.uuid)),
        node('strong', a.label),
        node('small', readableTime(a.started) + (a.ended ? ' → ' + readableTime(a.ended) : ''))
      );
      if (a.actor) line.append(node('span', 'Принял · ' + a.actor));
      else if (!a.ended && canCustomers())
        line.append(
          action('Принять', async () => {
            await api(`/api/desk/alerts/${a.id}/accept`, 'POST');
            await loadRouters();
          })
        );
      list.append(line);
    }
    const pager = node('div', '', 'session-nav');
    list.append(pager);
    pageLinks(pager, pageNo, pages, (n) => {
      pageNo = n;
      show();
    });
  }
  refreshPage = show;
  filter.onchange = () => {
    pageNo = 1;
    show();
  };
  show();
}
function diagnosticSummary(box, history) {
  if (!history.length) return;
  const parse = (text) => {
    const parts = {};
    let group;
    for (const line of text.split('\n')) {
      if (line.startsWith('--- ')) group = line;
      else if (group) parts[group] = (parts[group] || '') + line + '\n';
    }
    const ping = parts['--- Internet ---']?.match(/([\d.]+)% packet loss/);
    const dns = parts['--- DNS ---'];
    const checks = [
      ['Маршрут WAN', parts['--- WAN ---']?.includes('default'), 'Проверьте состояние подключения WAN'],
      [
        'Связь с интернетом',
        ping ? Number(ping[1]) === 0 : undefined,
        'Проверьте канал и потери пакетов',
      ],
      ['DNS', dns ? /Name\s*:/i.test(dns) : undefined, 'Проверьте DNS провайдера'],
    ];
    const dhcp = parts['--- DHCP ---']?.trim(),
      wifi = parts['--- WiFi ---']?.trim();
    if (dhcp)
      checks.push([
        'DHCP LAN',
        !['1', 'stopped'].includes(dhcp),
        'Проверьте настройки DHCP LAN и службу dnsmasq',
      ]);
    if (wifi)
      checks.push([
        'Точки доступа Wi-Fi',
        parseInt(wifi) > 0,
        'Проверьте включение радио, если нужна беспроводная сеть',
      ]);
    for (const name of ['dnsmasq', 'dropbear', 'uhttpd'])
      if (parts['--- Services ---']?.includes(name))
        checks.push([
          name,
          parts['--- Services ---'].includes(name + ' running'),
          'Проверьте состояние службы',
        ]);
    return checks;
  };
  const before = history[1] ? parse(history[1].report) : [];
  const summary = parse(history[0].report).map(([title, value, tip]) => {
    const prev = before.find((x) => x[0] === title);
    const change =
      prev && prev[1] !== undefined && value !== undefined && prev[1] !== value
        ? value
          ? ' · восстановлено'
          : ' · ухудшение'
        : '';
    return (
      title +
      ' — ' +
      (value === undefined ? 'нет данных' : value ? 'в порядке' : 'требует внимания · ' + tip) +
      change
    );
  });
  if (history[0].summary) summary.push(...history[0].summary);
  const text = ['Результат проверки · ' + readableTime(history[0].stamp), ...summary].join('\n');
  box.append(
    node('p', text, 'diagnostic-summary'),
    action('Отчёт для клиента', () => {
      const link = node('a');
      link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      link.download = 'report-' + history[0].stamp + '.txt';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    })
  );
}
