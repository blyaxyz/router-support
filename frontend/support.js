const byId = (id) => document.getElementById(id);
let transfer = null;
function openTransfer(router) {
  const dialog = byId('scp-dialog');
  dialog.querySelector('strong').textContent = 'SCP · ' + router.name;
  dialog.dataset.uuid = router.uuid;
  dialog.dataset.session = String(state.sessions.get(router.uuid)?.id);
  byId('scp-form').reset();
  byId('scp-result').replaceChildren();
  dialog.showModal();
  listFiles(router.uuid);
  byId('upload-progress').value = 0;
  dialog.onclose = () => {
    transfer?.cancel();
    if (termDialog.open) selectedTab?.terminal.focus();
  };
  dialog.oncancel = (e) => {
    if (transfer) e.preventDefault();
  };
}
const prettySize = (n) =>
  n < 1024
    ? n + ' Б'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' КиБ'
      : (n / 1048576).toFixed(2) + ' МиБ';
function cancelUpload() {
  const job = transfer;
  if (!job) return;
  job.cancelled = true;
  if (job.path) api(job.path + '?cancel=true', 'POST').catch(() => {});
  job.xhr?.abort();
}
byId('cancel-transfer').onclick = cancelUpload;
byId('file-sort').onchange = () => listFiles(byId('scp-dialog').dataset.uuid);
byId('scp-form').onsubmit = (e) => {
  e.preventDefault();
  sendFiles([...byId('scp-file').files]);
};
async function sendFiles(files) {
  if (transfer || !files.length) return;
  const dialog = byId('scp-dialog'),
    out = byId('scp-result'),
    uuid = dialog.dataset.uuid;
  out.replaceChildren();
  if (files.some((f) => !f.size || f.size > 64 * 1048576)) {
    out.textContent = 'Каждый файл должен быть непустым и не больше 64 МиБ.';
    return;
  }
  const job = (transfer = { cancel: cancelUpload, cancelled: false });
  const controls = dialog.querySelectorAll('input,button:not(#cancel-transfer),select');
  controls.forEach((b) => (b.disabled = true));
  byId('cancel-transfer').hidden = false;
  const total = files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  const summary = node('p', 'Проверяем место…');
  out.append(summary);
  const progress = byId('upload-progress');
  progress.value = 0;
  try {
    const info = await api(`/api/routers/${uuid}/files`);
    if (info.free < total + 1048576)
      throw Error('Для очереди и резерва нужно ' + prettySize(total + 1048576) + ' в /tmp');
    for (const [index, file] of files.entries()) {
      if (job.cancelled) break;
      const line = node('div', '', 'file-result'),
        status = node('span', 'Подготовка…');
      line.append(node('strong', file.name), status);
      out.append(line);
      const filename = file.name
        .replace(/[^A-Za-z0-9_.-]/g, '_')
        .slice(-128)
        .replace(/^[.-]/, '_');
      const transfer_id = crypto.randomUUID();
      const params = new URLSearchParams({ filename, transfer_id, mode: byId('scp-mode').value });
      job.path = `/api/routers/${uuid}/transfers/${transfer_id}`;
      let started = Date.now(),
        timer,
        waiting = false;
      function show(bytes, second, checking = false) {
        const speed = bytes / Math.max(0.1, (Date.now() - started) / 1000);
        const moved = ((second ? file.size : 0) + bytes) / 2;
        progress.value = (100 * (done + moved)) / total;
        summary.textContent =
          'Файл ' +
          (index + 1) +
          ' из ' +
          files.length +
          ' · общая готовность ' +
          Math.floor(progress.value) +
          '%';
        status.textContent = checking
          ? 'Проверка SHA-256…'
          : (second ? 'VPS → роутер' : 'Браузер → VPS') +
            ' · ' +
            Math.floor((bytes / file.size) * 100) +
            '%' +
            (speed
              ? ' · ' + prettySize(speed) + '/с · ~' + Math.ceil((file.size - bytes) / speed) + ' с'
              : '');
      }
      try {
        const result = await new Promise((resolve, reject) => {
          const xhr = (job.xhr = new XMLHttpRequest());
          xhr.open('POST', `/api/routers/${uuid}/scp?${params}`);
          xhr.setRequestHeader('Content-Type', 'application/octet-stream');
          xhr.responseType = 'json';
          xhr.timeout = 360000;
          xhr.upload.onprogress = (e) => show(e.loaded, false);
          xhr.upload.onload = () => {
            started = Date.now();
            show(0, true);
            timer = setInterval(async () => {
              if (waiting) return;
              waiting = true;
              try {
                const data = await api(job.path, 'POST', {});
                if (job.xhr === xhr) show(data.bytes || 0, true, data.stage === 'checking');
              } catch {
              } finally {
                waiting = false;
              }
            }, 2500);
          };
          xhr.onload = () =>
            xhr.status === 200
              ? resolve(xhr.response)
              : reject(Error(xhr.response?.detail || 'Сбой передачи'));
          xhr.onerror = xhr.ontimeout = () => reject(Error('Ошибка сети или таймаут'));
          xhr.onabort = () => reject(Error('Передача отменена'));
          xhr.send(file);
        });
        status.textContent =
          result.method +
          ' · ' +
          prettySize(result.bytes) +
          ' · ' +
          (result.verified ? 'SHA-256 совпадает' : 'SHA-256 недоступна') +
          ' · ' +
          result.path;
        line.append(action('Скопировать путь', () => navigator.clipboard.writeText(result.path)));
        done += file.size;
        progress.value = (100 * done) / total;
      } catch (error) {
        status.textContent = error.message;
        line.append(action('Повторить с этого файла', () => sendFiles(files.slice(index))));
        break;
      } finally {
        clearInterval(timer);
        job.xhr = null;
        job.path = null;
      }
    }
    summary.textContent =
      (job.cancelled ? 'Отмена запрошена' : done === total ? 'Готово' : 'Очередь остановлена') +
      ' · ' +
      prettySize(done) +
      ' из ' +
      prettySize(total);
  } catch (e) {
    summary.textContent = e.message;
  } finally {
    transfer = null;
    controls.forEach((b) => (b.disabled = false));
    byId('cancel-transfer').hidden = true;
    if (dialog.open) listFiles(uuid);
  }
}
async function listFiles(uuid) {
  const box = byId('tmp-files');
  box.textContent = 'Чтение /tmp…';
  try {
    const data = await api(`/api/routers/${uuid}/files`);
    if (uuid !== byId('scp-dialog').dataset.uuid) return;
    box.textContent = '/tmp · свободно ' + prettySize(data.free);
    const sort = byId('file-sort').value;
    data.files.sort((a, b) =>
      sort === 'name' ? a.name.localeCompare(b.name) : (b[sort] || 0) - (a[sort] || 0)
    );
    for (const f of data.files) {
      const line = node('div', '', 'desk-row'),
        link = node('a', f.name + ' · ' + prettySize(f.bytes));
      link.href = `/api/routers/${uuid}/download?name=${encodeURIComponent(f.name)}`;
      link.download = f.name;
      line.append(link);
      if (f.stamp) line.append(node('small', readableTime(f.stamp)));
      line.append(action('Путь', () => navigator.clipboard.writeText('/tmp/' + f.name)));
      if (f.owned)
        line.append(
          action('Удалить', async () => {
            if (confirm('Удалить /tmp/' + f.name + '?')) {
              await api(`/api/routers/${uuid}/files/${encodeURIComponent(f.name)}`, 'DELETE');
              await listFiles(uuid);
            }
          })
        );
      box.append(line);
    }
  } catch (e) {
    box.textContent = e.message;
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
  byId('terminal-name').textContent = [customerFor(router)?.name, router.name]
    .filter(Boolean)
    .join(' · ');
  byId('terminal-scp').onclick = () => openTransfer(router);
  byId('term-add').onclick = () => openTerminal(router);
  const terminal = new Terminal({
    fontSize: pref('font', matchMedia('(max-width: 600px)').matches ? 12 : 14),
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
  button.ondblclick = () => renameTab(tab);
  close.onclick = () => {
    disposeTab(tab);
    if (!tabs.size) termDialog.close();
    else selectTab(selectedTab || tabs.values().next().value);
  };
  pane.addEventListener(
    'paste',
    (event) => {
      const text = event.clipboardData?.getData('text/plain') || '';
      if (
        /[\r\n]/.test(text) &&
        !confirm('Вставить текст с переносами строк? Команды могут выполниться сразу.')
      ) {
        event.stopImmediatePropagation();
        event.preventDefault();
      }
    },
    true
  );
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
    storePref('font', opt.fontSize);
    resizeTerminal();
    selectedTab.terminal.focus();
  };
}

const kit = byId('terminal-kit');
function renameTab(tab) {
  if (!tab) return;
  const name = prompt('Название вкладки', tab.button.textContent)?.trim();
  if (name) tab.button.textContent = name.slice(0, 32);
}
async function toggleKit(show) {
  kit.hidden = !show;
  if (!show) {
    selectedTab?.terminal.focus();
    return;
  }
  byId('term-query').focus();
  terminalMetrics();
  const start = performance.now();
  try {
    const response = await fetch('/healthz', { cache: 'no-store' });
    byId('ssh-latency').textContent = response.ok
      ? 'До панели · ' + Math.round(performance.now() - start) + ' мс'
      : 'Панель недоступна';
  } catch {
    byId('ssh-latency').textContent = 'Нет связи с панелью';
  }
}
function terminalMetrics() {
  const r = state.routers.find((x) => x.uuid === termDialog.dataset.uuid);
  if (r)
    byId('live-metrics').textContent = stale(r)
      ? 'Нет свежих метрик'
      : ['cpu', 'ram', 'temp', 'ping'].map((k) => metrics[k][0] + ' ' + metric(r, k)).join(' · ');
}
const toolsButton = document.createElement('button');
toolsButton.className = 'secondary';
toolsButton.textContent = 'Инструменты';
toolsButton.onclick = () => toggleKit(kit.hidden);
byId('keys').prepend(toolsButton);
byId('kit-close').onclick = () => toggleKit(false);
byId('term-rename').onclick = () => renameTab(selectedTab);
byId('term-clear').onclick = () => {
  selectedTab?.terminal.clear();
  selectedTab?.terminal.focus();
};
byId('term-copy').onclick = async () => {
  const text = selectedTab?.terminal.getSelection();
  if (!text) return alert('Сначала выделите текст в терминале');
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    alert('Используйте системное копирование');
  }
};
termDialog.addEventListener(
  'keydown',
  (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      toggleKit(true);
    }
  },
  true
);
byId('term-query').onkeydown = (e) => {
  if (e.key === 'Enter') byId('term-next').click();
};
byId('term-next').onclick = () => {
  const t = selectedTab?.terminal,
    q = byId('term-query').value.toLowerCase();
  if (!q || !t) return;
  const buf = t.buffer.active;
  const start = selectedTab.search === q ? (selectedTab.line + 1) % buf.length : 0;
  for (let j = 0; j < buf.length; j++) {
    const i = (j + start) % buf.length;
    const index = buf.getLine(i).translateToString(true).toLowerCase().indexOf(q);
    if (index < 0) continue;
    t.scrollToLine(i);
    t.select(index, i, q.length);
    selectedTab.search = q;
    selectedTab.line = i;
    byId('term-found').textContent = 'Строка ' + (i + 1);
    return;
  }
  byId('term-found').textContent = 'Не найдено';
};
for (const [title, cmd] of [
  ['Загрузка системы', 'uptime'],
  ['Память', 'free'],
  ['Интерфейсы', 'ip -s link'],
  ['Место', 'df -h'],
  ['Системный журнал', 'logread | tail -n 30'],
]) {
  const b = document.createElement('button');
  b.textContent = title;
  b.title = cmd;
  b.className = 'secondary';
  b.onclick = () => {
    if (
      selectedTab?.socket?.readyState === WebSocket.OPEN &&
      confirm('Вставить команду в текущую строку? Для запуска нажмите Enter.\n' + cmd)
    ) {
      selectedTab.terminal.paste(cmd);
      selectedTab.terminal.focus();
    }
  };
  byId('term-library').append(b);
}
