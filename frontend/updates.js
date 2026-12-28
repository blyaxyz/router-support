let releaseStatus;
let updateTarget;
let serverTimer;
function serverBusy(info) {
  return ['checking', 'installing'].includes(info?.server_job?.status);
}
function serverControls(info, queue) {
  const box = node('div', '', 'server-controls');
  box.setAttribute('role', 'status');
  const job = info.server_job;
  if (job) box.append(node('p', job.tag + ' · ' + job.detail, job.status));
  if (!admin() || !info.server_update || info.error || serverBusy(info)) return box;
  if (!info.server_enabled) {
    box.append(
      node('p', 'Служба обновлений недоступна. Проверьте router-support-update.socket на VPS.')
    );
    return box;
  }
  if (state.sessions.size) {
    box.append(
      node('small', 'Сначала завершите поддержку'),
      action('Сессии · ' + state.sessions.size, sessionsPage)
    );
    return box;
  }
  if (queue.some((j) => ['installing', 'verifying'].includes(j.status))) {
    box.append(node('small', 'Дождитесь установки на роутерах'));
    return box;
  }
  const release = info.server;
  box.append(
    action(
      'Обновить сервер до ' + release.version,
      async () => {
        if (
          !confirm(
            'Установить ' +
              release.version +
              '? Сначала будет создана резервная копия. Во время перезапуска панель ненадолго отключится.'
          )
        )
          return;
        const job = await api('/api/updates/server', 'POST', { tag: release.tag });
        releaseStatus.server_job = job;
        renderReleaseSummary();
      },
      ''
    )
  );
  return box;
}

function renderReleaseSummary() {
  const info = releaseStatus;
  if (!info) return;
  const count = state.routers.filter((r) => r.agent_update && !r.agent_job).length;
  railCount('updates', count + Number(Boolean(info.server_update)), 'Доступно обновлений');
  const summary = [];
  clearTimeout(serverTimer);
  if (serverBusy(info)) {
    summary.push(info.server_job.detail);
    serverTimer = setTimeout(() => loadReleases(), 3000);
  } else if (info.server_job?.status === 'failed') summary.push('Ошибка обновления сервера');
  byId('update-center')?.paint();
  if (info.server_update && !serverBusy(info)) summary.push('Сервер → ' + info.server.version);
  if (count) summary.push('Агенты к обновлению · ' + count);
  if (info.error || releaseError) summary.push('Сбой проверки релизов');
  byId('release-summary').textContent = summary.join('   /   ') || 'Сервер ' + info.installed;
  byId('release-bar').classList.toggle('available', summary.length > 0);
}

function releaseBlock(name, description, release, offer) {
  const section = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = name;
  const text = document.createElement('p');
  text.textContent = description;
  section.append(heading, text);
  if (release) {
    const link = document.createElement('a');
    link.href = release.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Описание релиза ' + release.version + ' ↗';
    section.append(link);
    if (offer && release.command && admin()) {
      const command = document.createElement('code');
      command.textContent = release.command;
      const copy = document.createElement('button');
      copy.textContent = 'Скопировать команду обновления';
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(release.command);
          copy.textContent = 'Команда скопирована';
        } catch {
          copy.textContent = 'Выделите команду и скопируйте вручную';
        }
      };
      section.append(command, copy);
    }
  }
  return section;
}

function checkText(info) {
  const checked = info.checked_at
    ? 'Проверено ' +
      new Date(info.checked_at).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })
    : 'Нет успешных проверок';
  return [
    info.channel,
    checked,
    info.interval_hours ? 'Каждые ' + info.interval_hours + ' ч' : 'Автопроверка отключена',
  ]
    .filter(Boolean)
    .join(' · ');
}

function renderReleaseDialog() {
  const info = releaseStatus;
  const target = state.routers.find((r) => r.uuid === updateTarget);
  const list = byId('release-list');
  list.replaceChildren();
  byId('release-time').textContent =
    releaseError || info?.error || (info ? checkText(info) : 'Загрузка…');
  if (!info) return;
  if (!target) {
    list.append(node('p', 'Роутер недоступен'));
    return;
  }
  const offer =
    info.agent && target.agent_update === info.agent.version && !info.error && !releaseError;
  const agent = releaseBlock(
    target.name,
    'Агент · ' + (target.agent_version || 'Версия неизвестна'),
    info.agent,
    offer && !target.managed_updates
  );
  if (offer && admin()) {
    if (!target.managed_updates)
      agent.append(
        node(
          'p',
          'Обновите агент и службу procd вручную до 2026.12.26.2 или новее. Туннель SSH временно отключится.'
        )
      );
    if (target.managed_updates && target.updates_configured && target.agent_tag !== info.agent.tag)
      agent.append(node('p', 'Версия в списке устройств устарела. Нажмите «Проверить сейчас».'));
    if (!target.updates_configured)
      agent.append(
        node(
          'p',
          'Проверьте публичный ключ ROUTER_SUPPORT_RELEASE_KEY в /etc/router-support/backend.env и перезапустите router-support.service.'
        )
      );
  }
  if (info.agent && target.agent_update !== info.agent.version && !info.error)
    agent.append(node('p', 'Обновите список устройств кнопкой «Проверить сейчас».'));
  list.append(agent);
}

let releaseError = '';
async function loadReleases(manual = false) {
  const button = byId('check-releases');
  if (button.disabled) return;
  button.disabled = true;
  const check = byId('update-check');
  if (check) check.disabled = true;
  if (manual) byId('release-time').textContent = 'Проверяем релизы…';
  try {
    const response = requireAccess(
      manual ? await fetch('/api/updates/check', { method: 'POST' }) : await fetch('/api/updates')
    );
    if (!response.ok) throw new Error('Сведения об обновлениях недоступны');
    releaseStatus = await response.json();
    releaseError = '';
    if (manual) await loadRouters();
    renderReleaseSummary();
  } catch (error) {
    releaseError = error.message;
    if (serverBusy(releaseStatus)) {
      clearTimeout(serverTimer);
      serverTimer = setTimeout(() => loadReleases(), 4000);
      releaseError = 'Ожидаем ответа сервера после перезапуска…';
    }
    byId('release-summary').textContent = releaseError;
    byId('update-center')?.paint();
  } finally {
    button.disabled = false;
    const current = byId('update-check');
    if (current) current.disabled = false;
    if (byId('updates-dialog').open) renderReleaseDialog();
  }
}

function showUpdates(uuid) {
  updateTarget = uuid;
  renderReleaseDialog();
  byId('updates-dialog').showModal();
  loadReleases();
}
byId('open-updates').onclick = () => updatePage();
byId('check-releases').onclick = () => loadReleases(true);

const jobLabels = {
  queued: 'В очереди',
  installing: 'Установка',
  verifying: 'Проверка',
  done: 'Обновлено',
  cancelled: 'Отменено',
  expired: 'Истекло',
  failed: 'Ошибка',
  rollback: 'Откат',
};
const activeJob = (j) => ['queued', 'installing', 'verifying'].includes(j.status);
function versionLink(release) {
  if (!release) return node('span', 'Нет данных');
  const a = node('a', release.version + ' ↗');
  a.href = release.url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.title = 'Описание релиза ' + release.version;
  return a;
}

async function updatePage() {
  const root = systemPage('Обновления', 'updates');
  root.id = 'update-center';
  const header = node('div', '', 'update-head');
  const time = node('small', 'Загрузка…');
  header.append(workspace.querySelector('h1'), time);
  if (admin()) {
    const check = action('Проверить сейчас', async () => {
      check.textContent = 'Проверяем…';
      try {
        await loadReleases(true);
      } finally {
        check.textContent = 'Проверить сейчас';
      }
    });
    check.id = 'update-check';
    check.disabled = byId('check-releases').disabled;
    check.title = 'В течение пяти минут используется последняя проверка';
    header.append(check);
  }
  const versions = block(root);
  versions.classList.add('update-versions');
  const notice = node('div', '', 'update-note');
  notice.setAttribute('role', 'status');
  root.prepend(header);
  root.append(notice);
  const panel = block(root);
  const tabs = node('nav', '', 'update-tabs');
  tabs.setAttribute('aria-label', 'Разделы обновлений');
  const filters = node('div', '', 'update-filters');
  const search = node('input');
  search.type = 'search';
  search.setAttribute('aria-label', 'Поиск в обновлениях');
  const filter = choice([]);
  filter.setAttribute('aria-label', 'Фильтр обновлений');
  const bulk = node('div', '', 'update-bulk');
  const all = check(bulk, 'Выбрать все');
  const clear = action('Снять выбор', () => {
    selected.clear();
    draw();
  });
  const send = node('button');

  bulk.append(clear, send);
  const list = node('div', '', 'update-rows');
  const footer = node('div', '', 'session-pager');
  const count = node('span', '', 'session-info');
  const nav = node('div', '', 'session-nav');
  footer.append(count, nav);
  filters.append(search, filter);
  panel.append(tabs, filters, bulk, list, footer);

  let mode = 'routers',
    current = 1,
    queue = [],
    configured = false,
    pending = false,
    tag,
    sequence = 0,
    timer;
  let queueError = '',
    feedback = '';
  const selected = new Set();
  const views = new Map();
  const size = matchMedia('(max-width:600px)').matches ? 6 : 12;
  const devices = [
    ['available', 'К обновлению'],
    ['ready', 'Готовы к установке'],
    ['online', 'Готовы · онлайн'],
    ['manual', 'Вручную'],
    ['unknown', 'Без версии'],
    ['current', 'Актуальная версия'],
    ['', 'Все устройства'],
  ];
  const menus = {
    routers: devices,
    active: [
      ['', 'Все этапы'],
      ...Object.entries(jobLabels).filter(([status]) => activeJob({ status })),
    ],
    history: [
      ['', 'Все результаты'],
      ...Object.entries(jobLabels).filter(([status]) => !activeJob({ status })),
    ],
  };
  for (const [key, title] of [
    ['routers', 'Устройства'],
    ['active', 'Очередь'],
    ['history', 'История'],
  ]) {
    if (key !== 'routers' && !admin()) continue;
    const b = action(title, () => switchMode(key));
    b.setAttribute('aria-label', title);
    b.dataset.mode = key;
    const badge = node('span');
    badge.title = {
      routers: 'Доступно обновлений агентов',
      active: 'Ожидают или выполняются',
      history: 'Последние 300 завершённых заданий',
    }[key];
    b.append(badge);
    tabs.append(b);
  }
  function switchMode(next) {
    if (mode === next && filter.options.length) return;
    if (filter.options.length) views.set(mode, { q: search.value, value: filter.value, current });
    mode = next;
    const saved = views.get(mode);
    filter.replaceChildren(...menus[mode].map(([value, label]) => new Option(label, value)));
    if (saved) filter.value = saved.value;
    search.value = saved?.q || '';
    search.placeholder =
      mode === 'routers' ? 'Роутер, клиент, IP, версия' : 'Роутер, версия, инженер или текст';
    current = saved?.current || 1;
    list.scrollTop = 0;
    draw();
  }
  function classify(r, running) {
    if (running.has(r.uuid) || r.agent_job) return 'active';
    if (!r.agent_version) return 'unknown';
    if (!r.agent_update) return r.agent_tag ? 'current' : 'unchecked';
    if (!r.managed_updates) return 'manual';
    if (
      (admin() && !configured) ||
      !r.updates_configured ||
      !tag ||
      r.agent_tag !== tag ||
      r.agent_update !== releaseStatus?.agent?.version
    )
      return 'blocked';
    return 'ready';
  }
  function draw() {
    if (!root.isConnected) return;
    const info = releaseStatus;
    const nextTag = info?.error || releaseError ? null : info?.agent?.tag;
    if (nextTag !== tag) {
      selected.clear();
      tag = nextTag;
    }
    const running = new Map(queue.filter(activeJob).map((j) => [j.uuid, j]));
    const rows = state.routers.map((r) => ({ r, kind: classify(r, running) }));
    const eligible = new Set(rows.filter((x) => x.kind === 'ready').map((x) => x.r.uuid));
    for (const id of selected) if (!eligible.has(id)) selected.delete(id);
    const available = rows.filter((x) => ['ready', 'blocked', 'manual'].includes(x.kind));
    const totals = {
      routers: available.length,
      active: queue.filter(activeJob).length,
      history: queue.filter((j) => !activeJob(j)).length,
    };
    for (const b of tabs.children) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
      b.lastChild.textContent = totals[b.dataset.mode];
    }
    const query = search.value.trim().toLowerCase();
    const matches =
      mode === 'routers'
        ? (filter.value === 'available' ? available : rows).filter(
            ({ r, kind }) =>
              (!filter.value ||
                filter.value === 'available' ||
                kind === filter.value ||
                (filter.value === 'online' && kind === 'ready' && r.status === 'online')) &&
              (matchesRouter(r, query) || r.agent_version?.includes(query))
          )
        : queue.filter(
            (j) =>
              activeJob(j) === (mode === 'active') &&
              (!filter.value || j.status === filter.value) &&
              [j.name, j.actor, j.version, j.detail, '#' + j.id].join(' ').toLowerCase().includes(query)
          );
    const selectable =
      mode === 'routers' ? matches.filter((x) => x.kind === 'ready').map((x) => x.r.uuid) : [];
    const chosen = selectable.filter((id) => selected.has(id)).length;
    bulk.hidden = !admin() || mode !== 'routers' || (!selectable.length && !selected.size);
    all.checked = !!chosen && chosen === selectable.length;
    all.indeterminate = chosen > 0 && chosen < selectable.length;
    all.disabled = pending || !selectable.length;
    all.parentElement.lastChild.textContent = ' Выбрать все · ' + selectable.length;
    all.onchange = () => {
      for (const id of selectable)
        if (all.checked) selected.add(id);
        else selected.delete(id);
      draw();
    };
    clear.hidden = !selected.size;
    const targets = selected.size ? [...selected] : selectable;
    send.textContent = selected.size
      ? 'Обновить выбранные · ' + selected.size
      : 'Обновить все · ' + selectable.length;
    send.disabled = pending || !targets.length || targets.length > 1000;
    send.onclick = () => enqueue(targets).catch((error) => alert(error.message));
    const hidden = selected.size - chosen;
    notice.textContent = [
      releaseError || info?.error,
      queueError,
      feedback,
      mode === 'routers' && targets.length > 1000
        ? 'Выберите не более 1000 устройств за один запуск.'
        : '',
      mode === 'routers' && hidden ? 'Вне фильтра выбрано · ' + hidden : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const pages = Math.max(1, Math.ceil(matches.length / size));
    current = Math.min(pages, current);
    const offset = (current - 1) * size;
    const expanded = new Set([...list.querySelectorAll('details[open]')].map((e) => e.dataset.job));
    const content = document.createDocumentFragment();
    for (const item of matches.slice(offset, offset + size)) {
      if (mode === 'routers') content.append(routerRow(item, running));
      else content.append(jobRow(item, expanded));
    }
    if (!matches.length)
      content.append(
        node(
          'p',
          query
            ? 'Нет совпадений'
            : mode === 'active'
              ? 'Очередь пуста'
              : mode === 'history'
                ? 'Нет записей'
                : filter.value === 'available'
                  ? 'Нет доступных обновлений агентов'
                  : 'Нет подходящих устройств'
        )
      );
    const top = list.scrollTop;
    list.replaceChildren(content);
    list.scrollTop = top;
    count.textContent = matches.length
      ? offset + 1 + '–' + Math.min(offset + size, matches.length) + ' из ' + matches.length
      : '';
    pageLinks(nav, current, pages, (n) => {
      current = n;
      list.scrollTop = 0;
      draw();
    });
  }
  function routerRow({ r, kind }, running) {
    const row = node('div', '', 'update-router');
    const box = node('input');
    box.type = 'checkbox';
    box.setAttribute('aria-label', 'Выбрать ' + r.name);
    box.disabled = pending || kind !== 'ready';
    box.checked = selected.has(r.uuid);
    box.onchange = () => {
      if (box.checked) selected.add(r.uuid);
      else selected.delete(r.uuid);
      draw();
      Array.from(list.querySelectorAll('input'))
        .find((el) => el.value === r.uuid)
        ?.focus({ preventScroll: true });
    };
    box.value = r.uuid;
    const identity = node('div', '', 'update-name');
    identity.append(
      action(r.name, () => devicePage(r.uuid), 'quiet-action'),
      node('small', [customerFor(r)?.name, r.public_ip].filter(Boolean).join(' · '))
    );
    const version = node('span', r.agent_version || 'Неизвестна', 'update-version');
    const stateLabel = node('span', labels[r.status], 'status ' + r.status);
    const help = {
      manual: 'Вручную',
      blocked: 'Недоступно',
      ready: 'Готов',
      unknown: 'Нет версии',
      current: 'Актуально',
      unchecked: 'Не проверено',
      active: jobLabels[running.get(r.uuid)?.status || r.agent_job],
    };
    let control = node('span', help[kind], 'update-state');
    if (admin() && kind === 'ready') {
      control = action('Обновить', () => enqueue([r.uuid]));
      control.disabled = pending;
    } else if (
      admin() &&
      (kind === 'manual' || (kind === 'blocked' && (!r.updates_configured || r.agent_tag !== tag)))
    )
      control = action(kind === 'manual' ? 'Вручную' : 'Подробнее', () => showUpdates(r.uuid));
    if (admin()) row.append(box);
    row.append(identity, stateLabel, version, control);
    return row;
  }
  function jobRow(j, expanded) {
    const row = node('div', '', 'update-job');
    const details = node('details');
    details.dataset.job = j.id;
    details.open = expanded.has(String(j.id));
    const title = node('summary');
    title.append(
      node('strong', j.name),
      node('span', j.version),
      node('time', readableTime(j.changed))
    );
    details.append(title, node('p', ['#' + j.id, j.actor, j.detail].filter(Boolean).join(' · ')));
    const status = node('span', jobLabels[j.status] || j.status, 'update-state ' + j.status);
    row.append(details, status);
    if (j.status === 'queued')
      row.append(
        action('Отменить', async () => {
          if (!confirm('Снять с очереди обновление ' + j.name + '?')) return;
          feedback = '';
          await api(`/api/updates/jobs/${j.id}`, 'DELETE');
          await loadRouters();
        })
      );
    return row;
  }
  async function enqueue(ids) {
    const release = releaseStatus?.agent;
    if (pending || !ids.length || ids.length > 1000 || !tag || tag !== release?.tag || !configured)
      return;
    const target =
      ids.length === 1 ? state.routers.find((r) => r.uuid === ids[0])?.name : ids.length + ' устройств';
    if (
      !confirm(
        'Обновить ' +
          target +
          ' до ' +
          release.version +
          '? SSH временно отключится. Офлайн-роутеры ждут до 7 дней.'
      )
    )
      return;
    pending = true;
    draw();
    try {
      const result = await api('/api/updates/jobs', 'POST', { routers: ids, tag });
      for (const id of ids) selected.delete(id);
      feedback = 'Добавлено в очередь · ' + result.count;
      if (!root.isConnected) return;
      views.delete('active');
      switchMode('active');
      await loadRouters();
    } finally {
      pending = false;
      draw();
    }
  }
  function paint() {
    if (!root.isConnected) return;
    const info = releaseStatus;
    time.textContent = info ? checkText(info) : releaseError || 'Загрузка…';
    if (info) {
      const server = node('div', '', 'update-product');
      const serverTitle = node('div');
      serverTitle.append(node('strong', 'Сервер'), node('span', info.installed));
      if (info.server_update) serverTitle.append(node('span', '→'));
      if (info.server)
        serverTitle.append(
          info.server_update
            ? versionLink(info.server)
            : Object.assign(versionLink(info.server), { textContent: 'Релиз ↗' })
        );
      server.append(serverTitle);
      const controls = node('div');
      controls.id = 'server-controls';
      if (!releaseError) controls.append(serverControls(info, queue));
      if (!info.server_update && !info.error && !releaseError && !info.server_job)
        controls.append(node('small', info.server ? 'Обновлений нет' : 'Нет сведений о релизе'));
      server.append(controls);
      const agent = node('div', '', 'update-product');
      const label = node('div');
      label.append(node('strong', 'Агент OpenWrt'), versionLink(info.agent));
      const unknown = state.routers.filter((r) => !r.agent_version).length;
      const stats = node(
        'small',
        'Устройств · ' + state.routers.length + (unknown ? '   /   Без версии · ' + unknown : '')
      );
      agent.append(label, stats);
      versions.replaceChildren(server, agent);
    }
    draw();
  }
  async function jobs(poll = false) {
    if (!admin() || !root.isConnected) return;
    const revision = ++sequence;
    clearTimeout(timer);
    try {
      const data = await api('/api/updates/jobs');
      if (!root.isConnected || revision !== sequence) return;
      const before = queue.filter(activeJob);
      queue = data.items;
      configured = data.configured;
      queueError = configured
        ? ''
        : 'Для запуска обновлений настройте ROUTER_SUPPORT_RELEASE_KEY на сервере.';
      const activeIds = new Set(queue.filter(activeJob).map((j) => j.id));
      if (poll && before.some((j) => !activeIds.has(j.id))) {
        await loadRouters();
        if (revision !== sequence) return;
      }
    } catch (error) {
      if (!root.isConnected || revision !== sequence) return;
      queueError = error.message;
      configured = false;
    }
    paint();
    if (queue.some(activeJob)) {
      timer = setTimeout(() => {
        if (root.isConnected) jobs(true);
      }, 6000);
    }
  }
  root.paint = paint;
  refreshPage = () => {
    paint();
    return jobs();
  };
  search.oninput = filter.onchange = () => {
    current = 1;
    list.scrollTop = 0;
    feedback = '';
    draw();
  };
  switchMode('routers');
  paint();
  await Promise.all([loadReleases(), loadRouters()]);
  if (!sequence) await jobs();
}

const submittingUpdates = new Set();

function renderAgentOffer(card, router) {
  const panel = card.querySelector('.agent-panel');
  const label = panel.querySelector('.agent-state');
  const button = panel.querySelector('.agent-update');
  panel.querySelector('.agent-version').textContent = router.agent_version || 'Версия неизвестна';
  if (router.agent_job || submittingUpdates.has(router.uuid)) {
    panel.classList.add('pending');
    label.textContent = router.agent_job
      ? jobLabels[router.agent_job] + ' · ' + router.job_version
      : 'Отправляем…';
    return;
  }
  if (!router.agent_tag || !router.agent_version) {
    label.textContent = router.agent_version ? 'Релиз не проверен' : 'Нужна проверка версии';
    return;
  }
  if (!router.agent_update) {
    label.textContent = 'Обновлений нет';
    panel.classList.add('current');
    return;
  }
  panel.classList.add('available');
  label.textContent = 'Доступна ' + router.agent_update;
  if (!admin()) return;
  button.hidden = false;
  if (!router.managed_updates || !router.updates_configured) {
    button.textContent = router.managed_updates ? 'Настроить обновления' : 'Как обновить';
    button.onclick = () => showUpdates(router.uuid);
    button.classList.add('secondary');
    return;
  }
  button.textContent = 'Обновить агент';
  button.title =
    'Добавить в очередь. Установка начнётся после завершения поддержки и получения необходимых разрешений.';
  button.onclick = async () => {
    if (submittingUpdates.has(router.uuid)) return;
    submittingUpdates.add(router.uuid);
    button.disabled = true;
    label.textContent = 'Отправляем…';
    try {
      const result = await api('/api/updates/jobs', 'POST', {
        routers: [router.uuid],
        tag: router.agent_tag,
      });
      button.hidden = true;
      label.textContent = result.count ? 'В очереди' : 'Проверяем состояние…';
    } catch (error) {
      alert(error.message);
      label.textContent = 'Проверьте обновления';
      button.disabled = false;
    } finally {
      submittingUpdates.delete(router.uuid);
      await loadRouters();
    }
  };
}
