const state = { routers: [], pending: [], sessions: new Map() };
let terminalSocket = null;
let logsTimer = null;
let terminalBuffer = '';
let terminalCursor = 0;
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

function render() {
  renderPendingConnections();
  const query = elements.search.value.trim().toLowerCase();
  const filtered = state.routers.filter((router) =>
    [router.uuid, router.name, router.model, router.mac_address, router.public_ip,
      router.ip_isp, router.ip_city, router.notes]
      .some((value) => (value || '').toLowerCase().includes(query))
  );
  elements.routers.replaceChildren();
  for (const router of filtered) {
    const card = elements.template.content.cloneNode(true);
    card.querySelector('h2').textContent = router.name;
    card.querySelector('.model').textContent = router.model || 'Модель не определена';
    card.querySelector('.uuid').textContent = router.uuid;
    card.querySelector('.firmware').textContent = router.firmware || '—';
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
      ? 'Туннель подключён'
      : 'Туннель не подключён';
    card.querySelector('.seen').textContent = relativeTime(router.last_seen);
    const badge = card.querySelector('.status');
    badge.textContent = {
      online: 'Онлайн', degraded: 'Нет SSH-туннеля', offline: 'Офлайн',
    }[router.status] || router.status;
    badge.classList.add(router.status);
    card.querySelector('.rename').addEventListener('click', () => renameRouter(router));
    const notes = card.querySelector('.notes');
    notes.value = router.notes || '';
    card.querySelector('.save-notes').addEventListener('click', (event) =>
      saveNotes(router, notes, event.currentTarget));
    card.querySelector('.delete-router').addEventListener('click', () => deleteRouter(router));
    const button = card.querySelector('.support-button');
    const session = state.sessions.get(router.uuid);
    const anotherSessionActive = !session && state.sessions.size > 0;
    button.disabled = !session && (router.status !== 'online' || anotherSessionActive);
    if (anotherSessionActive) {
      button.title = 'Сначала завершите текущую сессию поддержки';
    }
    button.textContent = session
      ? (session.external ? 'Завершить занятую сессию' : 'Завершить поддержку')
      : 'Начать поддержку →';
    button.addEventListener('click', () => toggleSupport(router.uuid, button));
    if (session) {
      if (session.external) {
        const notice = card.querySelector('.session-notice');
        notice.classList.add('visible');
        notice.textContent = `Сессия открыта в другом браузере или до перезагрузки страницы · ${relativeTime(session.started_at)}`;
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
      if (router.status === 'online') {
        const ssh = document.createElement('button');
        ssh.textContent = 'SSH';
        ssh.className = 'terminal-link';
        ssh.addEventListener('click', () => openTerminal(router));
        links.append(ssh);
      }
    }
    elements.routers.append(card);
  }
  elements.total.textContent = state.routers.length;
  elements.online.textContent = state.routers.filter((router) => router.status === 'online').length;
  elements.degraded.textContent = state.routers.filter((router) => router.status === 'degraded').length;
  elements.offline.textContent = state.routers.filter((router) => router.status === 'offline').length;
  elements.message.textContent = filtered.length ? '' : 'Устройства не найдены';
}

async function saveNotes(router, textarea, button) {
  button.disabled = true;
  try {
    const response = await fetch(`/api/routers/${router.uuid}/notes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: textarea.value }),
    });
    requireAccess(response);
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || `Ошибка сохранения: ${response.status}`);
    router.notes = result.notes;
    textarea.value = result.notes;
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

function appendTerminalText(output, value) {
  const data = value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r\n/g, '\n');
  for (let index = 0; index < data.length; index += 1) {
    const character = data[index];
    if (character === '\x1b' && data[index + 1] === '[') {
      const match = data.slice(index).match(/^\x1b\[([0-9;?]*)([@-~])/);
      if (match) {
        const amount = Number.parseInt(match[1], 10) || 1;
        const lineStart = terminalBuffer.lastIndexOf('\n', terminalCursor - 1) + 1;
        const nextBreak = terminalBuffer.indexOf('\n', terminalCursor);
        const lineEnd = nextBreak === -1 ? terminalBuffer.length : nextBreak;
        if (match[2] === 'D') terminalCursor = Math.max(lineStart, terminalCursor - amount);
        if (match[2] === 'C') terminalCursor = Math.min(lineEnd, terminalCursor + amount);
        if (match[2] === 'G') terminalCursor = Math.min(lineEnd, lineStart + amount - 1);
        if (match[2] === 'K') {
          if (match[1] === '2') {
            terminalBuffer = terminalBuffer.slice(0, lineStart) + terminalBuffer.slice(lineEnd);
            terminalCursor = lineStart;
          } else {
            terminalBuffer = terminalBuffer.slice(0, terminalCursor) + terminalBuffer.slice(lineEnd);
          }
        }
        if (match[2] === 'J' && match[1] === '2') {
          terminalBuffer = '';
          terminalCursor = 0;
        }
        index += match[0].length - 1;
        continue;
      }
    }
    const lineStart = terminalBuffer.lastIndexOf('\n', terminalCursor - 1) + 1;
    if (character === '\b' || character === '\x7f') {
      terminalCursor = Math.max(lineStart, terminalCursor - 1);
    } else if (character === '\r') {
      terminalCursor = lineStart;
    } else if (character === '\n') {
      const nextBreak = terminalBuffer.indexOf('\n', terminalCursor);
      if (nextBreak === -1) {
        terminalBuffer += '\n';
        terminalCursor = terminalBuffer.length;
      } else {
        terminalCursor = nextBreak + 1;
      }
    } else if (character >= ' ') {
      if (terminalCursor < terminalBuffer.length && terminalBuffer[terminalCursor] !== '\n') {
        terminalBuffer = terminalBuffer.slice(0, terminalCursor)
          + character + terminalBuffer.slice(terminalCursor + 1);
      } else {
        terminalBuffer = terminalBuffer.slice(0, terminalCursor)
          + character + terminalBuffer.slice(terminalCursor);
      }
      terminalCursor += character.length;
    }
  }
  if (terminalBuffer.length > 250000) {
    const removed = terminalBuffer.length - 250000;
    terminalBuffer = terminalBuffer.slice(removed);
    terminalCursor = Math.max(0, terminalCursor - removed);
  }
  output.textContent = terminalBuffer;
  output.scrollTop = output.scrollHeight;
}

function closeTerminal() {
  if (!terminalSocket) return;
  // Detach the handlers first: the dialog is going away, so its output must not
  // receive a closing message, and an abandoned socket must not keep feeding
  // the buffer of the next terminal.
  terminalSocket.onmessage = null;
  terminalSocket.onclose = null;
  terminalSocket.close();
  terminalSocket = null;
}

async function openTerminal(router) {
  const dialog = document.querySelector('#terminal-dialog');
  const output = document.querySelector('#terminal-output');
  closeTerminal();
  terminalBuffer = 'Подключение…\n';
  terminalCursor = terminalBuffer.length;
  output.textContent = terminalBuffer;
  document.querySelector('#terminal-name').textContent = router.name;
  dialog.showModal();
  try {
    const response = await fetch(`/api/routers/${router.uuid}/terminal/ticket`, {
      method: 'POST',
    });
    requireAccess(response);
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || `Ошибка SSH: ${response.status}`);
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    terminalSocket = new WebSocket(`${scheme}://${location.host}/api/terminal/${result.ticket}`);
    terminalSocket.onopen = () => {
      terminalBuffer = '';
      terminalCursor = 0;
      output.textContent = '';
      output.focus();
    };
    terminalSocket.onmessage = (event) => {
      appendTerminalText(output, event.data);
    };
    terminalSocket.onclose = () => appendTerminalText(output, '\n[SSH-сессия закрыта]\n');
  } catch (error) {
    terminalBuffer = `${error.message}\n`;
    terminalCursor = terminalBuffer.length;
    output.textContent = terminalBuffer;
  }
}

async function loadLogs() {
  const output = document.querySelector('#logs-output');
  try {
    const response = await fetch('/api/logs?limit=300');
    requireAccess(response);
    if (!response.ok) throw new Error(`Ошибка журнала: ${response.status}`);
    const events = await response.json();
    output.textContent = events.length ? events.map((event) => {
      const time = new Intl.DateTimeFormat('ru', {
        dateStyle: 'short', timeStyle: 'medium',
      }).format(new Date(event.created_at));
      const router = event.router_uuid ? ` · ${event.router_uuid}` : '';
      return `${time} · ${event.level} · ${event.category}${router}\n${event.message}`;
    }).join('\n\n') : 'Событий пока нет';
    output.scrollTop = output.scrollHeight;
  } catch (error) {
    output.textContent = error.message;
  }
}

document.querySelector('#open-logs').addEventListener('click', () => {
  document.querySelector('#logs-dialog').showModal();
  loadLogs();
  clearInterval(logsTimer);
  logsTimer = setInterval(loadLogs, 5000);
});
document.querySelector('#refresh-logs').addEventListener('click', loadLogs);
document.querySelector('#logs-close').addEventListener('click', () => {
  clearInterval(logsTimer);
  logsTimer = null;
  document.querySelector('#logs-dialog').close();
});

async function toggleSupport(uuid, button) {
  button.disabled = true;
  const session = state.sessions.get(uuid);
  if (session?.external && !window.confirm(
    'Завершить support-сессию, открытую в другом браузере? Активные ссылки и SSH-терминалы этой сессии будут отключены.'
  )) {
    button.disabled = false;
    return;
  }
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
      state.sessions.set(uuid, result);
    }
    render();
  } catch (error) {
    elements.message.textContent = error.message;
    button.disabled = false;
  }
}

async function loadRouters() {
  elements.message.textContent = 'Загрузка…';
  try {
    const [routersResponse, sessionsResponse, pendingResponse] = await Promise.all([
      fetch('/api/routers'),
      fetch('/api/sessions/active'),
      fetch('/api/routers/pending-connections'),
    ]);
    requireAccess(routersResponse);
    requireAccess(sessionsResponse);
    requireAccess(pendingResponse);
    if (!routersResponse.ok) throw new Error(`Ошибка API: ${routersResponse.status}`);
    if (!sessionsResponse.ok) throw new Error(`Ошибка сессий: ${sessionsResponse.status}`);
    if (!pendingResponse.ok) throw new Error(`Ошибка карантина: ${pendingResponse.status}`);
    state.routers = await routersResponse.json();
    state.pending = await pendingResponse.json();
    const activeSessions = await sessionsResponse.json();
    state.sessions.clear();
    for (const session of activeSessions) {
      state.sessions.set(session.uuid, { ...session, external: true });
    }
    render();
  } catch (error) {
    elements.message.textContent = error.message;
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

document.querySelector('#refresh').addEventListener('click', loadRouters);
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
document.querySelector('#terminal-close').addEventListener('click', () => {
  document.querySelector('#terminal-dialog').close();
});
// The dialog also closes on Escape and on a backdrop click, which never reach
// the button handler; listening for the dialog event covers every path.
document.querySelector('#terminal-dialog').addEventListener('close', closeTerminal);
document.querySelector('#terminal-output').addEventListener('keydown', (event) => {
  if (!terminalSocket || terminalSocket.readyState !== WebSocket.OPEN) return;
  const special = {
    Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b',
    ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  };
  let data = special[event.key];
  if (event.ctrlKey && event.key.length === 1) {
    data = String.fromCharCode(event.key.toUpperCase().charCodeAt(0) - 64);
  } else if (!data && event.key.length === 1 && !event.metaKey && !event.altKey) {
    data = event.key;
  }
  if (data) { event.preventDefault(); terminalSocket.send(data); }
});
document.querySelector('#terminal-output').addEventListener('paste', (event) => {
  if (!terminalSocket || terminalSocket.readyState !== WebSocket.OPEN) return;
  event.preventDefault();
  terminalSocket.send(event.clipboardData.getData('text'));
});
elements.search.addEventListener('input', render);
loadConnectionToken();
loadRouters();
