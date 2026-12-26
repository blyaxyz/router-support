const byId = (id) => document.getElementById(id);

function openTransfer(router) {
  const dialog = byId('scp-dialog');
  dialog.querySelector('strong').textContent = 'SCP · ' + router.name;
  dialog.dataset.uuid = router.uuid;
  dialog.dataset.session = String(state.sessions.get(router.uuid)?.id);
  byId('scp-form').reset();
  byId('scp-result').textContent = '';
  dialog.showModal();
  listFiles(router.uuid);
  byId('upload-progress').value = 0;
  dialog.onclose = () => {
    if (byId('terminal-dialog').open) selectedTab?.terminal.focus();
  };
}

byId('scp-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const file = byId('scp-file').files[0];
  const dialog = byId('scp-dialog');
  const output = byId('scp-result');
  if (!file || !file.size || file.size > 16 * 1024 * 1024) {
    output.textContent = 'Выберите непустой файл до 16 МиБ.';
    return;
  }
  const filename = file.name
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(-128)
    .replace(/^[.-]/, '_');
  const params = new URLSearchParams({ filename, mode: byId('scp-mode').value });
  const preventClose = (e) => e.preventDefault();
  dialog.addEventListener('cancel', preventClose);
  for (const control of dialog.querySelectorAll('input,button,select')) control.disabled = true;
  output.textContent = 'Передача файла…';
  try {
    const result = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/routers/${dialog.dataset.uuid}/scp?${params}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.responseType = 'json';
      xhr.timeout = 300000;
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) byId('upload-progress').value = (100 * e.loaded) / e.total;
      };
      xhr.upload.onload = () => {
        output.textContent = 'Сервер передаёт файл на роутер…';
      };
      xhr.onload = () =>
        xhr.status === 200
          ? resolve(xhr.response)
          : reject(new Error(xhr.response?.detail || 'Ошибка передачи'));
      xhr.onerror = xhr.ontimeout = () => reject(new Error('Ошибка сети или таймаут SCP'));
      xhr.send(file);
    });
    listFiles(dialog.dataset.uuid);
    output.textContent = result.method + ' · ' + result.bytes + ' байт · ' + result.path;
  } catch (error) {
    output.textContent = error.message;
  } finally {
    dialog.removeEventListener('cancel', preventClose);
    for (const control of dialog.querySelectorAll('input,button,select')) control.disabled = false;
  }
});

async function listFiles(uuid) {
  const box = byId('tmp-files');
  box.textContent = 'Чтение /tmp…';
  try {
    const response = await fetch(`/api/routers/${uuid}/files`);
    const data = await response.json();
    if (uuid !== byId('scp-dialog').dataset.uuid) return;
    if (!response.ok) throw new Error(data.detail);
    box.textContent = '/tmp · свободно ' + (data.free / 1048576).toFixed(1) + ' МиБ';
    for (const file of data.files) {
      const link = document.createElement('a');
      link.textContent = file.name + ' · ' + file.bytes + ' Б';
      link.href = `/api/routers/${uuid}/download?name=${encodeURIComponent(file.name)}`;
      link.download = file.name;
      box.append(link);
    }
  } catch (error) {
    box.textContent = error.message;
  }
}
const drop = document.querySelector('.drop');
drop.ondragover = (event) => event.preventDefault();
drop.ondrop = (event) => {
  event.preventDefault();
  if (!byId('scp-file').disabled) byId('scp-file').files = event.dataTransfer.files;
};

let selectedTab;
let tabSequence = 0;
const tabs = new Set();
const termDialog = byId('terminal-dialog');
function terminalState(tab, status) {
  tab.status = status;
  if (tab !== selectedTab) return;
  const line = byId('term-status');
  line.dataset.state = status;
  line.textContent = {
    connecting: 'Подключение…',
    ready: 'Подключено',
    retry: 'Переподключение…',
    closed: 'Сеанс закрыт',
  }[status];
}
function resizeTerminal() {
  if (!selectedTab || !termDialog.open) return;
  selectedTab.fit.fit();
  const { socket, terminal } = selectedTab;
  byId('term-size').textContent =
    terminal.cols + ' × ' + terminal.rows + '  ·  ' + terminal.options.fontSize + ' px';
  if (socket?.readyState === WebSocket.OPEN) {
    const data = new DataView(new ArrayBuffer(8));
    data.setUint32(0, 0x53495a45);
    data.setUint16(4, terminal.cols);
    data.setUint16(6, terminal.rows);
    socket.send(data.buffer);
  }
}
new ResizeObserver(resizeTerminal).observe(byId('terminal-output'));
function selectTab(tab) {
  selectedTab = tab;
  for (const item of tabs) {
    item.pane.hidden = item !== tab;
    item.button.classList.toggle('secondary', item !== tab);
    item.button.setAttribute('aria-pressed', String(item === tab));
  }
  terminalState(tab, tab.status || 'connecting');
  tab.button.parentNode.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  resizeTerminal();
  tab.terminal.focus();
}
function disposeTab(tab) {
  tabs.delete(tab);
  clearTimeout(tab.retry);
  clearTimeout(tab.stable);
  tab.socket?.close();
  tab.terminal.dispose();
  tab.pane.remove();
  tab.button.parentNode.remove();
  if (selectedTab === tab) selectedTab = null;
}
async function connectTab(tab, router) {
  try {
    const response = await fetch(`/api/routers/${router.uuid}/terminal/ticket`, { method: 'POST' });
    const result = await response.json();
    if (!tabs.has(tab)) return;
    if (!response.ok) {
      if (tab.attempt && (response.status === 409 || response.status >= 500))
        return retryTab(tab, router);
      terminalState(tab, 'closed');
      tab.terminal.writeln(String(result.detail));
      return;
    }
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${location.host}/api/terminal/${result.ticket}`);
    tab.socket = socket;
    socket.onopen = () => {
      if (!tabs.has(tab)) return;
      terminalState(tab, 'ready');
      tab.stable = setTimeout(() => {
        tab.attempt = 0;
      }, 15000);
      if (tab === selectedTab) resizeTerminal();
    };
    socket.onmessage = (event) => tab.terminal.write(event.data);
    socket.onclose = (event) => {
      if (!tabs.has(tab)) return;
      clearTimeout(tab.stable);
      terminalState(tab, 'closed');
      if (event.code === 1006 || event.code === 1011) retryTab(tab, router);
      else tab.terminal.writeln('\r\n[Сеанс закрыт]');
    };
  } catch {
    retryTab(tab, router);
  }
}
function retryTab(tab, router) {
  if (!tabs.has(tab)) return;
  if (++tab.attempt > 3) {
    tab.terminal.writeln('\r\n[Нет связи]');
    return;
  }
  terminalState(tab, 'retry');
  tab.terminal.writeln('\r\n[Обрыв связи. Открываем новую оболочку…]');
  tab.retry = setTimeout(() => connectTab(tab, router), 2000 * tab.attempt);
}
function openTerminal(router) {
  if (!termDialog.open) {
    termDialog.dataset.uuid = router.uuid;
    termDialog.dataset.session = String(state.sessions.get(router.uuid)?.id);
    termDialog.showModal();
  }
  byId('terminal-name').textContent = router.name;
  byId('terminal-scp').onclick = () => openTransfer(router);
  byId('term-add').onclick = () => openTerminal(router);
  const terminal = new Terminal({
    fontSize: matchMedia('(max-width: 600px)').matches ? 12 : 14,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    lineHeight: 1.18,
    convertEol: true,
    cursorStyle: 'bar',
    cursorBlink: true,
    scrollback: 3000,
    theme: { background: '#060c10', foreground: '#d9efe9', cursor: '#87f5cf' },
  });
  // Some shells still emit bare LF. Keep cursor control native in full-screen apps.
  terminal.buffer.onBufferChange((buffer) => {
    terminal.options.convertEol = buffer.type === 'normal';
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  const pane = document.createElement('div');
  byId('terminal-output').append(pane);
  terminal.open(pane);
  const button = document.createElement('button');
  button.textContent = 'SSH ' + ++tabSequence;
  const tab = { terminal, fit, pane, button, attempt: 0 };
  tabs.add(tab);
  const close = document.createElement('button');
  close.className = 'secondary';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Закрыть ' + button.textContent);
  const group = document.createElement('span');
  group.append(button, close);
  byId('tabs').append(group);
  button.onclick = () => selectTab(tab);
  close.onclick = () => {
    disposeTab(tab);
    if (!tabs.size) termDialog.close();
    else selectTab(selectedTab || tabs.values().next().value);
  };
  terminal.onData((data) => {
    if (tab.socket?.readyState === WebSocket.OPEN) tab.socket.send(data);
  });
  selectTab(tab);
  connectTab(tab, router);
}
for (const [label, key] of Object.entries({
  Esc: '\x1b',
  Tab: '\t',
  'Ctrl+C': '\x03',
  '↑': '\x1b[A',
  '↓': '\x1b[B',
  '←': '\x1b[D',
  '→': '\x1b[C',
})) {
  const button = document.createElement('button');
  button.textContent = label;
  button.className = 'secondary';
  button.onclick = () => {
    if (selectedTab?.socket?.readyState === WebSocket.OPEN) selectedTab.socket.send(key);
    selectedTab?.terminal.focus();
  };
  byId('keys').append(button);
}
byId('terminal-close').onclick = () => termDialog.close();
termDialog.oncancel = (event) => event.preventDefault();
termDialog.onclose = () => {
  for (const tab of tabs) disposeTab(tab);
};
byId('term-max').onclick = () => {
  const full = termDialog.classList.toggle('maximized');
  byId('term-max').setAttribute('aria-pressed', String(full));
  selectedTab?.terminal.focus();
};
for (const [id, delta] of [
  ['term-more', 1],
  ['term-less', -1],
]) {
  byId(id).onclick = () => {
    if (!selectedTab) return;
    const opt = selectedTab.terminal.options;
    opt.fontSize = Math.max(10, Math.min(26, opt.fontSize + delta));
    resizeTerminal();
    selectedTab.terminal.focus();
  };
}
