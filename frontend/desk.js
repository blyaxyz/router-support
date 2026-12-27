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
  if (profile.name)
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
  monitorPrefs = { page: 1, size: 25, sort: 'name', mode: 'cards', ...pref('monitor', {}), query: '' };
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
    overview();
    byId('filter').value = '';
    resetPage();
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
  elements.search.value = '';
  resetPage();
  byId('summary-count').scrollIntoView({ block: 'center' });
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
function decorateCard(card, r) {
  const c = customerFor(r);
  const line = node('div', '', 'client-line');
  const favorite = favorites.has(r.uuid);
  const star = action(favorite ? '★' : '☆', () => {
    favorite ? favorites.delete(r.uuid) : favorites.add(r.uuid);
    storePref('favorites', [...favorites]);
    render();
  });
  star.title = favorite ? 'Убрать из избранного' : 'В избранное';
  line.append(star);
  if (r.health) line.append(node('small', healthText(r)));
  if (c) line.append(action(c.name, () => customerPage(c)));
  if (operator()) line.append(action('Действия', () => actionsPage(r)));
  if (r.consent) line.append(node('small', consentText(r)));
  if (stale(r) && r.sample_at) line.append(node('small', 'Метрики устарели', 'stale'));
  if (pinned.has(r.uuid) && r.notes) line.append(node('small', r.notes.slice(0, 160)));
  card.querySelector('.card-heading').after(line);
}
function renderDesk() {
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
    duty.append(
      action('Сессия №' + session.id + ' · ' + r.name, () => devicePage(r.uuid)),
      node('span', '', 'remaining')
    );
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
    refreshTimers();
    break;
  }
  const box = byId('priorities');
  box.replaceChildren();
  box.hidden = false;
  incidentList(box);
  if (desk.completed?.length) {
    const t = desk.completed[0];
    box.append(action('Задача #' + t.id + ' · ' + t.name + ' · ' + taskStates[t.status], tasksPage));
  }
  const issues = state.routers
    .filter(problem)
    .sort(
      (a, b) =>
        ['offline', 'degraded', 'online'].indexOf(a.status) -
        ['offline', 'degraded', 'online'].indexOf(b.status)
    );
  const row = node('div', '', 'desk-row');
  row.append(
    action('Требуют внимания · ' + issues.length, () => filterOverview('issues')),
    action('★ Избранные · ' + favorites.size, () => filterOverview('favorites'))
  );
  if (desk.failed) row.append(node('small', 'Некоторые данные не загрузились', 'stale'));
  box.append(row);
  for (const r of issues.slice(0, 3)) {
    const issue = desk.alerts?.find((a) => a.uuid === r.uuid && !a.ended);
    row.append(
      action(
        r.name +
          ' · ' +
          (issue?.label ||
            (r.status !== 'online' ? labels[r.status] : stale(r) ? 'Нет свежих метрик' : 'Нагрузка')),
        () => (r.status === 'online' ? devicePage(r.uuid) : showHistory(r))
      )
    );
  }
  const last = recent.map((id) => state.routers.find((r) => r.uuid === id)).filter(Boolean);
  if (last.length) {
    const line = node('div', '', 'desk-row');
    line.append(node('small', 'Недавние'));
    for (const r of last) line.append(action('↗ ' + r.name, () => devicePage(r.uuid)));
    box.append(line);
  }
  if (desk.latest?.length) {
    const line = node('div', '', 'desk-row');
    line.append(node('small', 'Последние обращения'));
    for (const t of desk.latest)
      line.append(action('#' + t.id + ' · ' + t.client, () => ticketForm(t)));
    box.append(line);
  }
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
function clientDevices(c) {
  const { dialog, body } = customerDialog(c.name, 'Обращения', async () => {
    await clientCases(c, assigned);
    return true;
  });
  const assigned = state.routers.filter((r) => r.client_id === c.id);
  for (const v of [
    c.contact,
    c.address,
    c.provider,
    c.until_date && 'Обслуживание до ' + c.until_date,
    c.notes,
  ])
    if (v) {
      const line = node('div', v, 'desk-row');
      line.append(copyText(v));
      body.append(line);
    }
  for (const r of assigned)
    body.append(
      action(r.name + ' · ' + labels[r.status], () => {
        dialog.close();
        devicePage(r.uuid);
      })
    );
  dialog.showModal();
}
function deviceDesk(box, r) {
  const line = node('div', '', 'desk-row');
  box.append(line);
  const c = customerFor(r);
  if (c) {
    line.append(
      action(c.name, () => clientDevices(c)),
      node(
        'span',
        [c.contact, c.address, c.until_date && 'До ' + c.until_date].filter(Boolean).join(' · ')
      ),
      action('Обращения', () =>
        clientCases(
          c,
          state.routers.filter((d) => d.client_id === c.id)
        )
      )
    );
  }
  if (admin()) line.append(action('События', () => openJournal(r.uuid)));
  if (r.notes)
    line.append(
      node('span', r.notes),
      action(pinned.has(r.uuid) ? 'Открепить' : 'Закрепить заметку', () => {
        pinned.has(r.uuid) ? pinned.delete(r.uuid) : pinned.add(r.uuid);
        storePref('pins', [...pinned]);
        devicePage(r.uuid);
      })
    );
  for (const [label, value] of [
    ['IP', r.public_ip],
    ['MAC', r.mac_address],
    ['UUID', r.uuid],
    ['Телефон', c?.contact],
  ])
    if (value) line.append(action('Копировать ' + label, () => navigator.clipboard.writeText(value)));

  if (admin()) {
    const muted = desk.muted?.[r.uuid] > sec();
    line.append(
      action(muted ? 'Завершить техработы' : 'Техработы · 1 ч', async () => {
        await api(`/api/routers/${r.uuid}/maintenance?minutes=` + (muted ? 0 : 60), 'POST');
        await loadRouters();
        await devicePage(r.uuid);
      })
    );
  }
  const stats = node('div', '', 'desk-row');
  box.append(stats);
  api(`/api/routers/${r.uuid}/reliability`)
    .then((data) => {
      if (!data.periods) return;
      stats.append(node('small', 'Онлайн с SSH за наблюдаемый период'));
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
function setupMonitor(controls, search, list, refresh) {
  const m = monitorPrefs;
  search.value = m.query;
  search.placeholder = 'Клиент, телефон, роутер или IP';
  const mode = choice(
    [
      ['cards', 'Карточки'],
      ['table', 'Таблица'],
    ],
    m.mode
  );
  const size = choice(
    [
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
  controls.append(mode, sort, size);
  const issues = check(controls, 'Только проблемные', m.issues);
  const nav = node('div', '', 'session-nav');
  list.after(nav);
  function update() {
    Object.assign(m, {
      page: 1,
      mode: mode.value,
      sort: sort.value,
      issues: issues.checked,
      size: Number(size.value),
      query: search.value,
    });
    storePref('monitor', { ...m, query: '' });
    refresh();
  }
  for (const el of [mode, size, sort, issues]) el.onchange = update;
  search.addEventListener('input', update);
  return (query) => {
    const rows = state.routers.filter((r) => (!m.issues || problem(r)) && matchesRouter(r, query));
    const val = (r) =>
      stale(r)
        ? -1
        : m.sort === 'ram' && r.ram_mb
          ? (r.metrics?.ram ?? -1) / r.ram_mb
          : (r.metrics?.[m.sort] ?? -1);
    rows.sort((a, b) => (m.sort === 'name' ? collator.compare(a.name, b.name) : val(b) - val(a)));
    m.total = rows.length;
    const pages = Math.max(1, Math.ceil(rows.length / m.size));
    m.page = Math.min(pages, m.page);
    pageLinks(nav, m.page, pages, (n) => {
      m.page = n;
      refresh();
      controls.scrollIntoView();
    });
    return rows.slice((m.page - 1) * m.size, m.page * m.size);
  };
}
function compactMonitor(list, rows) {
  list.replaceChildren();
  const keys = ['cpu', 'ram', 'temp', 'ping', 'loss', 'wifi'];
  grid(
    list,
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
function caseRow(t, refresh) {
  const article = node('article', '', 'ticket');
  const durationText = t.started_at
    ? ' · ' + duration(t.started_at, Math.min(Date.now(), Date.parse(t.ended_at || t.expires_at)))
    : '';
  article.append(
    node(
      'strong',
      '#' +
        t.id +
        ' · ' +
        [
          t.client,
          t.router_name,
          Object.fromEntries(caseStates)[t.state],
          Object.fromEntries(priorities)[t.priority],
        ]
          .filter(Boolean)
          .join(' · ')
    ),
    node(
      'small',
      readableTime(t.stamp) + ' · ' + t.actor + ' → ' + (t.assignee || 'Не назначена') + durationText
    ),
    node('p', t.note)
  );
  if (t.result) article.append(node('p', 'Результат · ' + t.result));
  if (t.session_id)
    article.append(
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
  article.append(action('Изменить заявку', () => ticketForm(t, refresh)));
  if (t.router_uuid)
    article.append(
      action('Перейти к роутеру', () => {
        article.closest('dialog')?.close();
        devicePage(t.router_uuid);
      })
    );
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
  const url = '/api/clients/' + client.id + '/cases';
  const { dialog, body } = customerDialog('Обращения · ' + client.name, 'Записать', async () => {
    const r = assigned.find((r) => r.uuid === device.value);
    await api(url, 'POST', {
      note: note.value,
      router_uuid: r?.uuid,
      router_name: r?.name || '',
      state: stage.value,
      priority: priority.value,
      assignee: profile.name,
      session_id: r && ownSession(r) ? state.sessions.get(r.uuid).id : null,
    });
    note.value = '';
    await load(1);
    return false;
  });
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
    const res = await api(url + '?page=' + n);
    if (rev !== id) return;
    const items = Array.isArray(res) ? res : res.items;
    list.replaceChildren(...items.map((t) => caseRow(t, () => load(n))));
    if (!items.length) list.append(node('p', 'Обращений пока нет'));
    pageLinks(pager, n, res.pages || 1, load);
    list.scrollTop = 0;
  }
  dialog.showModal();
  await load(1);
}
async function ticketsPage() {
  const root = page('Заявки', 'Заявки'),
    box = block(root);
  const tools = node('div', '', 'desk-row'),
    search = node('input');
  search.placeholder = '№, клиент, устройство, инженер, текст';
  const stage = choice([['', 'Все статусы'], ...caseStates]);
  tools.append(
    search,
    stage,
    action('Новая заявка', () => {
      const c = [...customerMap.values()];
      if (!c.length) return clientsPage();
      const { dialog, body } = customerDialog('Выберите клиента', 'Далее', async () => {
        const client = customerMap.get(Number(id.value));
        clientCases(
          client,
          state.routers.filter((r) => r.client_id === client.id)
        ).then(() => {});
        return true;
      });
      const id = namedChoice(
        body,
        'Клиент',
        c.map((v) => [v.id, v.name])
      );
      dialog.addEventListener('close', () =>
        document.querySelector('.customer-dialog[open]')?.addEventListener('close', () => load(1))
      );
      dialog.showModal();
    })
  );
  const list = node('div'),
    pager = node('div', '', 'session-nav');
  box.append(tools, list, pager);
  let rev = 0;
  async function load(n) {
    const k = ++rev;
    const data = await api(
      '/api/cases?' + new URLSearchParams({ page: n, q: search.value, state: stage.value })
    );
    if (k !== rev) return;
    list.replaceChildren(...data.items.map((t) => caseRow(t, () => load(n))));
    if (!data.total) list.append(node('p', 'Нет подходящих заявок'));
    pageLinks(pager, data.page, data.pages, load);
  }
  search.oninput = stage.onchange = () => load(1).catch((e) => (list.textContent = e.message));
  await load(1);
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
