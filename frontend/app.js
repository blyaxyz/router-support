const state = { routers: [], pending: [], sessions: new Map() };
const elements = {
  routers: document.querySelector('#routers'),
  message: document.querySelector('#message'),
  search: document.querySelector('#search'),
  total: document.querySelector('#total'),
  online: document.querySelector('#online'),
  degraded: document.querySelector('#degraded'),
  offline: document.querySelector('#offline'),
  template: document.querySelector('#router-card'),
  pendingPanel: document.querySelector('#pending-panel'),
  pendingConnections: document.querySelector('#pending-connections'),
  pendingCount: document.querySelector('#pending-count'),
};

function renderPendingConnections() {
  elements.pendingPanel.hidden = state.pending.length === 0;
  elements.pendingCount.textContent = state.pending.length;
  elements.pendingConnections.replaceChildren();
  for (const connection of state.pending) {
    const item = document.createElement('article');
    item.className = 'pending-item';
    const details = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${connection.trusted ? 'Знакомое удалённое устройство' : 'Неизвестное устройство'} · ${connection.name || 'OpenWrt'}`;
    const metadata = document.createElement('small');
    metadata.textContent = `UUID ${connection.uuid} · MAC ${connection.mac_address || '—'} · IP ${connection.public_ip || '—'} · попыток ${connection.attempt_count}`;
    details.append(title, metadata);
    const actions = document.createElement('div');
    actions.className = 'pending-actions';
    const accept = document.createElement('button');
    accept.textContent = 'Принять';
    accept.disabled = !connection.restorable;
    accept.title = connection.restorable ? '' : 'Агент не передал SSH-ключ; его нужно обновить или переустановить';
    accept.addEventListener('click', () => acceptPendingConnection(connection));
    const reject = document.createElement('button');
    reject.textContent = 'Отклонить';
    reject.className = 'danger';
    reject.addEventListener('click', () => rejectPendingConnection(connection));
    actions.append(accept, reject);
    item.append(details, actions);
    elements.pendingConnections.append(item);
  }
}

function requireAccess(response) {
  if (response.status === 403 && profile.role && profile.role !== 'admin') {
    throw new Error('Нет доступа. Проверьте права или войдите заново.');
  }
  if (response.status === 401 || response.status === 403) {
    location.replace('/login');
    throw new Error('Доступ запрещён');
  }
  return response;
}

function relativeTime(value) {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds} сек. назад`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} мин. назад`;
  return new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
}

const drafts = new Map();
const labels = { online: 'Онлайн', degraded: 'Без SSH', offline: 'Офлайн' };
let fleetPage=1;
let revision = 0;
let loading = false;
let changingSession = false;
const collator = new Intl.Collator('ru', { numeric: true });

function duration(start, end = Date.now()) {
  const seconds = Math.max(0, Math.floor((end - Date.parse(start)) / 1000));
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return seconds + ' с';
  if (minutes < 60) return minutes + ' мин';
  return Math.floor(minutes / 60) + ' ч ' + minutes % 60 + ' мин';
}

function groupName(router) {
  const key = byId('group').value;
  if (!key) return '';
  if(key==='arch')return rArch(router)||'Не указано';
  if (key === 'status') return labels[router.status];
  return router[key] || 'Не указано';
}

function selectRouters() {
  const query = elements.search.value.trim().toLowerCase();
  const status = byId('filter').value;
  const sort = byId('sort').value;
  const rows = state.routers.filter(r=>(!status || r.status===status ||
      status==='updates'&&r.agent_update || status==='favorites'&&favorites.has(r.uuid)||
      status==='recent'&&recent.includes(r.uuid)||status==='sessions'&&state.sessions.has(r.uuid)||
      status==='telemetry'&&r.status==='online'&&stale(r)||status==='issues'&&needsAttention(r)) && matchesRouter(r,query));
  rows.sort((a, b) => {
    const group = collator.compare(groupName(a), groupName(b));
    if (group) return group;
    if(status==='recent')return recent.indexOf(a.uuid)-recent.indexOf(b.uuid)
    if(sort==='health')return (a.health?.value??101)-(b.health?.value??101)||collator.compare(a.name,b.name)
    if (sort !== 'name') {
      const delta = Date.parse(a.last_seen) - Date.parse(b.last_seen);
      if (delta) return sort === 'recent' ? -delta : delta;
    }
    return collator.compare(a.name, b.name);
  });
  return fleetSlice(rows);
}

function notifyChanges(routers) {
  const previous = new Map(state.routers.map(r => [r.uuid, r.status]));
  const changes = routers.filter(r => previous.has(r.uuid) && previous.get(r.uuid) !== r.status);
  if (!changes.length) return;
  const alert = byId('alerts');
  alert.hidden = false;
  alert.querySelector('span').textContent = (changes.length>3?'Изменений · '+changes.length+' / ':'')+changes.slice(0,3).map(r => r.name + ' · ' + labels[r.status]).join('  /  ');
}

const sshReasons = {
  forward: 'SSH сообщил об отказе проброса порта. Проверьте, освободился ли порт старого подключения и разрешён ли проброс на сервере.',
  host_key: 'SSH сообщил об ошибке ключа сервера. Сверьте ключ с администратором сервера.',
  auth: 'Ошибка аутентификации. Проверьте регистрацию роутера и соответствие его ключа записи на сервере.',
  dns: 'Не удалось определить адрес SSH-сервера. Проверьте DNS роутера.',
  network: 'Нет маршрута до SSH-сервера. Проверьте WAN и маршрутизацию после восстановления сети.',
  refused: 'Соединение отклонено. Проверьте службу SSH и её порт на сервере.',
  timeout: 'Истекло время ожидания SSH. Проверьте доступность серверного SSH-порта из сети роутера.',
  closed: 'SSH-соединение прервано. Проверьте смену WAN-адреса и журнал службы SSH на сервере.',
  options: 'Клиент SSH не поддерживает параметры запуска. Проверьте версию Dropbear.',
  unconfirmed: 'Запрошено восстановление SSH. Агент запустил переподключение.',
  unknown: 'Процесс SSH завершился без распознанной причины. Проверьте журнал роутера.',
};
const tunnelPhases = {
  registration: 'Ожидается регистрация устройства.',
  no_key: 'Агент не нашёл ключ устройства. Проверьте установку агента.',
  no_hosts: 'Не найден список доверенных SSH-серверов. Проверьте получение настроек через HTTPS.',
  no_client: 'На роутере отсутствует команда dbclient. Проверьте установку Dropbear.',
  stopped: 'Нет свежего отчёта процесса туннеля. Проверьте службу router-support на роутере.',
  running: 'Процесс dbclient запущен.',
  waiting: 'Агент ожидает повторного подключения.',
};

function explainTunnel(report, expectedPort) {
  if (!report) return 'Агент не передал данные о причине. Для диагностики нужен агент 2026.12.26.5 или новее. На роутере доступен журнал logread -e router-support.';
  const lines = [tunnelPhases[report.phase]];
  if (report.port && expectedPort && report.port !== expectedPort)
    lines.push('Агент использует порт ' + report.port + ', сервер ожидает ' + expectedPort + '. Проверьте привязку устройства.');
  if (sshReasons[report.reason]) lines.push(sshReasons[report.reason]);
  else if (report.phase === 'running') lines.push('Причина пока не подтверждена. Если сервер трижды подряд не увидит порт, агент повторит подключение.');
  lines.push('Попыток с запуска службы · ' + report.attempts + '   /   Перезапусков по проверке · ' + report.restarts);
  return lines.join(' ');
}

function renderConnection(router) {
  const box = byId('connection-info');
  box.replaceChildren();
  if (!router) {
    box.append(node('p', 'Устройство больше не доступно.'));
    return;
  }
  const problem = router.status === 'degraded';
  box.classList.toggle('degraded',problem);
  box.append(node('strong',labels[router.status] + (router.status_since ? ' · ' + duration(router.status_since) : '')));
  const seen = new Date(router.last_seen).toLocaleString('ru');
  box.append(node('p','Последний ответ по HTTPS · ' + seen));
  if (router.status === 'offline') {
    box.append(node('p','Нет свежего ответа агента. Текущее состояние SSH на роутере неизвестно.'));
    return;
  }
  if (problem && router.tunnel_status==='connected') {
    box.append(node('p','Порт '+router.ssh_port+' открыт, но SSH не ответил при последней проверке. Проверьте службу Dropbear на роутере.'));
    return;
  }
  box.append(node('p','Обратный порт ' + router.ssh_port + (problem ? ' на сервере не обнаружен.' : ' обнаружен на сервере.')));
  if (problem) box.append(node('p',explainTunnel(router.tunnel_diag,router.ssh_port)));
}

async function showHistory(router,refresh=false) {
  const dialog = byId('history-dialog');
  dialog.querySelector('strong').textContent = 'История связи · ' + router.name;
  const list = byId('history-list');
  dialog.dataset.observed=router.status_since+'|'+router.status;
  renderConnection(router);
  byId('history-journal').hidden = !admin();
  byId('history-journal').onclick = () => openJournal(router.uuid);
  if(!refresh){list.textContent='Загрузка…';dialog.showModal();}
  const serial=++historySerial;
  const requestId = dialog.dataset.uuid = router.uuid;
  try {
    const response = requireAccess(await fetch(`/api/routers/${router.uuid}/availability`));
    if (!response.ok) throw new Error('Не удалось загрузить историю');
    const events = await response.json();
    if (dialog.dataset.uuid !== requestId || serial!==historySerial) return;
    list.textContent = events.length ? 'По проверкам каждые 30 с' : 'Ожидается первая проверка';
    events.forEach((event, index) => {
      const row = document.createElement('div');
      const badge = document.createElement('span');
      badge.className = 'status ' + event.status;
      badge.textContent = labels[event.status];
      const end = index ? Date.parse(events[index - 1].observed_at) : Date.now();
      row.append(new Date(event.observed_at).toLocaleString('ru'), badge,
        duration(event.observed_at, end) + (index ? '' : event.status===router.status?' · сейчас':' · последняя проверка'));
      if (event.status === 'degraded') {
        const detail = node('details');
        detail.append(node('summary','Сведения о сбое'),node('p',event.tunnel_diag
          ? explainTunnel(event.tunnel_diag)
          : 'Не удалось подтвердить SSH. Данные агента о причине не сохранены.'));
        row.append(detail);
      }
      list.append(row);
    });
  } catch (error) {
    if (dialog.dataset.uuid === requestId&&serial===historySerial) list.textContent = error.message;
  }
}

function render() {
  renderPendingConnections();
  renderDesk();
  const filtered = selectRouters();
  const expanded = new Set([...elements.routers.querySelectorAll('.device-extra[open]')]
    .map(item => item.querySelector('.uuid').textContent));
  const cards = document.createDocumentFragment();
  let group = '';
  for (const router of elements.routers.hidden?[]:filtered) {
    if (group !== groupName(router)) {
      group = groupName(router);
      const heading = document.createElement('h2');
      heading.className = 'group-title';
      heading.textContent = group;
      cards.append(heading);
    }
    const card = elements.template.content.cloneNode(true);
    card.querySelector('h2').textContent = router.name;
    decorateCard(card,router);
    card.querySelector('.cpu-details').append(cpuSummary(router));
    const name=card.querySelector('h2')
    name.replaceChildren(action(router.name,()=>devicePage(router.uuid),'device-name'))
    card.querySelector('.model').textContent = router.model || 'Модель не определена';
    card.querySelector('.uuid').textContent = router.uuid;
    card.querySelector('.firmware').textContent = router.firmware || '—';
    renderAgentOffer(card, router);
    const extra = card.querySelector('.device-extra');
    extra.open = expanded.has(router.uuid);
    if (router.notes || drafts.has(router.uuid)) extra.querySelector('summary').textContent += ' •';
    const readings = card.querySelector('.quick-metrics');
    for (const key of ['cpu', 'ram', 'uptime', 'wifi']) {
      const item = node('div');
      item.append(node('dt', metrics[key][0]), node('dd', metric(router, key)));
      readings.append(item);
    }
    readings.title = router.sample_at ? 'Измерено ' + readableTime(router.sample_at) : 'Нет измерений';
    card.querySelector('.mac').textContent = router.mac_address || '—';
    card.querySelector('.public-ip').textContent = router.public_ip || '—';
    card.querySelector('.ip-location').textContent = [
      router.ip_country, router.ip_region, router.ip_city,
    ].filter(Boolean).join(', ') || '—';
    card.querySelector('.ip-isp').textContent = [
      router.ip_isp, router.ip_asn ? `AS${String(router.ip_asn).replace(/^AS/i, '')}` : '',
    ].filter(Boolean).join(' · ') || '—';
    card.querySelector('.port').textContent = `127.0.0.1:${router.ssh_port}`;
    card.querySelector('.tunnel').textContent = router.tunnel_status === 'connected'
      ? (router.status==='degraded'?'Порт открыт · SSH не отвечает':'Туннель подключён')
      : 'Туннель не подключён';
    card.querySelector('.seen').textContent = relativeTime(router.last_seen);
    const badge = card.querySelector('.status');
    badge.textContent = {
      online: 'Онлайн', degraded: 'Нет SSH-туннеля', offline: 'Офлайн',
    }[router.status] || router.status;
    badge.classList.add(router.status);
    badge.title = 'Показать состояние SSH и историю связи';
    badge.onclick = () => showHistory(router);
    card.querySelector('.rename').addEventListener('click', () => renameRouter(router));
    const notes = card.querySelector('.notes');
    const journal = card.querySelector('.router-journal');
    journal.hidden = !admin();
    journal.onclick = () => openJournal(router.uuid);
    card.querySelector('.history').onclick = () => showHistory(router);
    if (router.status_since) {
      card.querySelector('.availability span').textContent =
        labels[router.status] + ' · ' + duration(router.status_since);
    }
    notes.value = drafts.get(router.uuid) ?? router.notes ?? '';
    const caption = card.querySelector('.notes-label span');
    function updateDraft() {
      if (notes.value === router.notes) drafts.delete(router.uuid);
      else drafts.set(router.uuid, notes.value);
      caption.textContent = drafts.has(router.uuid) ? 'Заметки · черновик' : 'Заметки';
    }
    notes.addEventListener('input', updateDraft);
    updateDraft();
    card.querySelector('.save-notes').addEventListener('click', (event) =>
      saveNotes(router, notes, event.currentTarget));
    card.querySelector('.delete-router').addEventListener('click', () => deleteRouter(router));
    const button = card.querySelector('.support-button');
    const session = state.sessions.get(router.uuid);
    const anotherSessionActive = !session && hasMine();
    button.disabled = !session && (router.status !== 'online' || anotherSessionActive);
    if(!session&&router.consent&&router.approved<=sec()){
      button.disabled=true;button.title='Ожидается согласие владельца';
    }
    if (anotherSessionActive) {
      button.title = 'Сначала завершите текущую сессию поддержки';
    }
    button.textContent = session
      ? (session.external ? 'Завершить занятую сессию' : 'Завершить поддержку')
      : 'Начать поддержку →';
    if(session?.external){
      button.textContent='Занято · '+(session.actor||'другой инженер');
      button.disabled=!admin();
      if(admin())button.textContent+=' · Завершить';
    }
    button.addEventListener('click', () => finishOrStart(router, button));
    if (session) {
      if (session.external) {
        const notice = card.querySelector('.session-notice');
        notice.classList.add('visible');
        notice.textContent = `Инженер ${session.actor||'неизвестен'} · ${relativeTime(session.started_at)}`;
      }
      const links = card.querySelector('.support-links');
      for (const [label, url] of [
        ['Web', session.web_url],
        ['V2RayA', session.v2raya_url],
        ['NFQWS2', session.nfqws2_url],
      ].filter(([, url]) => url)) {
        const link = document.createElement('a');
        link.textContent = label;
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener';
        links.append(link);
      }
      if (router.status === 'online' && !session.external) {
        const ssh = document.createElement('button');
        ssh.textContent = 'SSH';
        ssh.className = 'terminal-link';
        ssh.addEventListener('click', () => openTerminal(router));
        const scp = document.createElement('button');
        scp.className = 'terminal-link';
        scp.textContent = 'SCP';
        scp.onclick = () => openTransfer(router);
        links.append(ssh, scp);
      }
    }
    card.querySelector('.details').onclick = () => devicePage(router.uuid);
    if (profile.role === 'observer') notes.readOnly = true;
    cards.append(card);
  }
  elements.routers.replaceChildren(cards);
  renderTable(filtered);
  elements.total.textContent = state.routers.length;
  elements.online.textContent = state.routers.filter((router) => router.status === 'online').length;
  elements.degraded.textContent = state.routers.filter((router) => router.status === 'degraded').length;
  elements.offline.textContent = state.routers.filter((router) => router.status === 'offline').length;
  elements.message.textContent = filtered.length ? '' : 'Устройства не найдены';
}

async function saveNotes(router, textarea, button) {
  button.disabled = true;
  const submitted = textarea.value;
  try {
    const response = await fetch(`/api/routers/${router.uuid}/notes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: textarea.value }),
    });
    requireAccess(response);
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || `Ошибка сохранения: ${response.status}`);
    const current = state.routers.find(item => item.uuid === router.uuid);
    router.notes = result.notes;
    if (current) current.notes = result.notes;
    if (drafts.get(router.uuid) === submitted || !drafts.has(router.uuid)) {
      drafts.delete(router.uuid);
      textarea.value = result.notes;
      textarea.dispatchEvent(new Event('input'));
    }
    button.textContent = 'Сохранено';
  } catch (error) {
    elements.message.textContent = error.message;
  } finally {
    button.disabled = false;
    setTimeout(() => { button.textContent = 'Сохранить заметки'; }, 1500);
  }
}

async function deleteRouter(router) {
  const confirmed = window.confirm(
    `Удалить подключение «${router.name}»?\n\n` +
    'Активная поддержка будет завершена. Если роутер онлайн, сервер отправит команду полного удаления агента и его идентичности. ' +
    'Если команда не дойдёт, повторное обращение появится в карантине для восстановления.'
  );
  if (!confirmed) return;
  try {
    const response = await fetch(`/api/routers/${router.uuid}`, { method: 'DELETE' });
    requireAccess(response);
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.detail || `Ошибка удаления: ${response.status}`);
    }
    drafts.delete(router.uuid);
    state.sessions.delete(router.uuid);
    state.routers = state.routers.filter((item) => item.uuid !== router.uuid);
    render();
    // The two outcomes must stay distinguishable: only the first one means the
    // agent itself was told to wipe its identity.
    elements.message.textContent = result.agent_removal === 'requested'
      ? `Подключение «${router.name}» удалено; команда полного удаления отправлена агенту.`
      : `Подключение «${router.name}» удалено с сервера. Роутер был офлайн; его следующее обращение появится в карантине.`;
  } catch (error) {
    elements.message.textContent = error.message;
  }
}

async function acceptPendingConnection(connection) {
  if (!connection.trusted && !window.confirm(
    'Идентичность этого устройства ранее не была сохранена сервером. Принять неизвестное подключение?'
  )) return;
  try {
    const response = await fetch(`/api/routers/pending-connections/${connection.id}/accept`, { method: 'POST' });
    requireAccess(response);
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || `Ошибка восстановления: ${response.status}`);
    elements.message.textContent = `Устройство принято, reverse-порт ${result.reverse_port}. Ожидается переподключение туннеля.`;
    await loadRouters();
  } catch (error) {
    elements.message.textContent = error.message;
  }
}

async function rejectPendingConnection(connection) {
  try {
    const response = await fetch(`/api/routers/pending-connections/${connection.id}`, { method: 'DELETE' });
    requireAccess(response);
    if (!response.ok) throw new Error(`Ошибка отклонения: ${response.status}`);
    state.pending = state.pending.filter((item) => item.id !== connection.id);
    render();
  } catch (error) {
    elements.message.textContent = error.message;
  }
}

async function renameRouter(router) {
  const hostname = window.prompt('Новый hostname (латиница, цифры и дефис)', router.name);
  if (!hostname || hostname === router.name) return;
  try {
    const response = await fetch(`/api/routers/${router.uuid}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname }),
    });
    requireAccess(response);
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || `Ошибка переименования: ${response.status}`);
    router.name = result.hostname;
    render();
  } catch (error) {
    elements.message.textContent = error.message;
  }
}

async function toggleSupport(uuid, button) {
  button.disabled = true;
  const session = state.sessions.get(uuid);
  if (session?.external && !window.confirm(
    'Завершить support-сессию, открытую в другом браузере? Активные ссылки и SSH-терминалы этой сессии будут отключены.'
  )) {
    button.disabled = false;
    return;
  }
  changingSession = true;
  revision++;
  if (loading) byId('sync').textContent = '';
  loading = false;
  try {
    if (session) {
      const response = await fetch(`/api/sessions/${session.id}/stop`, {
        method: 'POST',
      });
      requireAccess(response);
      if (!response.ok) throw new Error(`Не удалось завершить сессию: ${response.status}`);
      state.sessions.delete(uuid);
    } else {
      const response = await fetch(`/api/routers/${uuid}/support/start`, {
        method: 'POST',
      });
      requireAccess(response);
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || `Ошибка запуска: ${response.status}`);
      state.sessions.set(uuid, {...result,uuid,actor:profile.name});
      if (result.backup_warning) alert(result.backup_warning);
    }
    render();
    refreshWorkspace();
    return true;
  } catch (error) {
    elements.message.textContent = error.message;
    if (!workspace.hidden) alert(error.message);
    button.disabled = false;
  } finally {
    changingSession = false;
  }
}

function refreshWorkspace() {
  if (!refreshPage) return;
  const pos = window.scrollY;
  Promise.resolve(refreshPage()).catch(error => { byId('sync').textContent=error.message;byId('sync').classList.add('stale'); });
  window.scrollTo(0, pos);
}

let inventoryVersion='initial';
async function loadRouters() {
  if (changingSession) return;
  const current = ++revision;
  loading = true;
  byId('sync').textContent = 'Обновление…';
  try {
    const [context, responses]=await Promise.all([loadDesk(),Promise.all([
      fetch(`/api/routers?delta=${inventoryVersion}`),
      fetch('/api/sessions/active'),
      fetch('/api/routers/pending-connections'),
    ])]);
    for (const response of responses) {
      requireAccess(response);
      if (!response.ok) throw new Error('Ошибка API ' + response.status);
    }
    const [packet, active, pending] = await Promise.all(responses.map(r => r.json()));
    if (current !== revision) return;
    let routers=packet;
    if(!Array.isArray(packet)){
      const map=new Map(state.routers.map(r=>[r.uuid,r]));
      packet.items.forEach(r=>map.set(r.uuid,r));
      routers=packet.order.map(id=>map.get(id));
      if(routers.some(x=>!x)){inventoryVersion='initial';throw Error('Повторная синхронизация')}
      inventoryVersion=packet.revision;
    }
    applyDesk(context);
    notifyChanges(routers);
    state.routers = routers;
    const historyDialog = byId('history-dialog');
    if(historyDialog.open){
      const r=routers.find(r=>r.uuid===historyDialog.dataset.uuid);
      if(!r)historyDialog.close(); else if(historyDialog.dataset.observed!==r.status_since+'|'+r.status)showHistory(r,true);else renderConnection(r);
    }
    renderReleaseSummary();
    state.pending = pending;
    const known = new Set(routers.map(r => r.uuid));
    for (const uuid of drafts.keys()) if (!known.has(uuid)) drafts.delete(uuid);
    state.sessions = new Map(active.map(session => {
      const local = state.sessions.get(session.uuid);
      return [session.uuid, {...(local?.id===session.id?local:{}),...session, external:Boolean(session.actor && session.actor!==profile.name)}];
    }));
    for (const id of ['scp-dialog','terminal-dialog']) {
      const dialog = byId(id);
      if (dialog.open && dialog.dataset.uuid && String(state.sessions.get(dialog.dataset.uuid)?.id) !== dialog.dataset.session) dialog.close();
    }
    const focused = document.activeElement;
    const editing = focused.matches('.notes') ? focused.closest('.router-card') : null;
    const uuid = editing?.querySelector('.uuid').textContent;
    render();
    if (uuid) {
      const card = [...elements.routers.children].find(node => node.querySelector('.uuid')?.textContent === uuid);
      const notes = card?.querySelector('.notes');
      notes?.focus({ preventScroll: true });
      notes?.setSelectionRange(focused.selectionStart, focused.selectionEnd);
    }
    refreshWorkspace();
    byId('sync').classList.remove('stale');
    byId('sync').textContent = (desk.failed?'Часть данных недоступна · ':'Обновлено в ') + new Date().toLocaleTimeString('ru');
    byId('sync').classList.toggle('stale',desk.failed);
  } catch (error) {
    if(current===revision){byId('sync').classList.add('stale');byId('sync').textContent='Данные устарели · '+error.message;}
  } finally {
    if (current === revision) loading = false;
  }
}

async function loadConnectionToken() {
  const tokenElement = document.querySelector('#connection-token');
  const serverElement = document.querySelector('#server-address');
  const copyButton = document.querySelector('#copy-connection-token');
  const installButton = document.querySelector('#copy-install-command');
  try {
    const response = await fetch('/api/auth/connection-token');
    requireAccess(response);
    if (!response.ok) throw new Error(`Ошибка API: ${response.status}`);
    const result = await response.json();
    tokenElement.textContent = result.token;
    serverElement.textContent = `${result.ssh_host}:${result.ssh_port}`;
    serverElement.dataset.host = result.ssh_host;
    installButton.dataset.command = result.install_command;
    copyButton.disabled = false;
    installButton.disabled = false;
  } catch (error) {
    tokenElement.textContent = 'Недоступен';
    serverElement.textContent = 'Недоступен';
  }
}

document.querySelector('#refresh').addEventListener('click', () => { loadRouters(); loadReleases(); });
// The engineer cookie stays valid for twelve hours. Without this handler the
// panel cannot be handed back on a shared machine: the server exposes
// /api/auth/logout, but nothing in the interface ever called it.
document.querySelector('#logout').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch('/api/auth/logout', { method: 'POST' });
    if (!response.ok) throw new Error(`Ошибка выхода: ${response.status}`);
    location.replace('/login');
  } catch (error) {
    elements.message.textContent = error.message;
    button.disabled = false;
  }
});
document.querySelector('#copy-connection-token').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(document.querySelector('#connection-token').textContent);
    button.textContent = '✓';
  } catch (error) {
    button.textContent = '×';
  }
  setTimeout(() => { button.textContent = '⧉'; }, 1500);
});
document.querySelector('#copy-server-address').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const server = document.querySelector('#server-address');
  try {
    await navigator.clipboard.writeText(server.dataset.host || server.textContent.trim());
    button.textContent = '✓';
  } catch (error) {
    button.textContent = '×';
  }
  setTimeout(() => { button.textContent = '⧉'; }, 1500);
});
document.querySelector('#copy-install-command').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(button.dataset.command);
    button.textContent = 'Команда скопирована';
  } catch (error) {
    button.textContent = 'Не удалось скопировать';
  }
  setTimeout(() => { button.textContent = 'Установить OpenWrt'; }, 1500);
});
function resetPage() {
  rememberFilters();
  fleetPage=1;
  render();
}
elements.search.addEventListener('input', resetPage);
for (const id of ['filter', 'sort', 'group']) byId(id).onchange = resetPage;

byId('alerts').querySelector('button').onclick = () => { byId('alerts').hidden = true; };
setInterval(() => {
  if (byId('auto').checked && !document.hidden && !loading && !changingSession &&
      !document.querySelector('.save-notes:disabled')) {
    loadRouters();
    loadReleases();
  }
}, 30000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && byId('auto').checked && !loading && !changingSession && profile.role) loadRouters();
});
startWorkspace();
