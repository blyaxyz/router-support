// The snapshot ID freezes navigation while new events arrive.
const openJournal = (() => {
  const dialog = byId('logs-dialog');
  const el = (name) => byId('journal-' + name);
  const fields = ['query', 'device', 'category', 'period', 'start', 'end', 'session', 'cause', 'order'];
  const categories = {
    registration: 'Регистрация',
    pending_connection: 'Заявки',
    heartbeat: 'Адрес и связь',
    router_connection: 'Состояние роутера',
    ssh_tunnel: 'Туннель SSH',
    support_session: 'Поддержка',
    web_terminal: 'Терминал SSH',
    scp: 'Файлы SCP',
    backup: 'Резервные копии',
    agent_update: 'Обновление агента',
  };
  const levels = {
    '': 'Все',
    issues: 'Проблемы',
    ERROR: 'Ошибки',
    WARNING: 'Предупреждения',
    INFO: 'Информация',
  };
  const severity = { ERROR: 'Ошибка', WARNING: 'Предупреждение', INFO: 'Информация' };
  const pageSize = 50;
  let level = '',
    current,
    previous,
    timer,
    debounce,
    revision = 0,
    exporting = false;
  const time = (stamp) => new Date(stamp).toLocaleString('ru');
  const sessionId = (row) => row.message.match(/\bsession_id=(\d+)\b/)?.[1];
  function dates() {
    el('dates').hidden = el('period').value !== 'custom';
  }
  function options(select, choices, selected) {
    if (selected && !choices.some(([key]) => key === selected)) choices.push([selected, selected]);
    select.replaceChildren(...choices.map(([value, label]) => new Option(label, value)));
    select.value = selected;
  }
  function setFields(values = {}) {
    for (const key of fields) {
      const field = el(key);
      const value = values[key] || (key === 'order' ? 'desc' : '');
      if (field.tagName === 'SELECT' && ![...field.options].some((o) => o.value === value))
        field.add(new Option(value, value));
      field.value = value;
    }
    el('extra').open = Boolean(values.session || values.cause || values.order === 'asc');
    dates();
  }
  function parameters() {
    const params = new URLSearchParams({ order: el('order').value });
    for (const key of ['device', 'category', 'session', 'cause', 'query']) {
      const value = el(key).value.trim();
      if (value) params.set(key === 'query' ? 'q' : key, value);
    }
    if (level) params.set('level', level);
    const period = el('period').value;
    if (period === 'custom') {
      for (const key of ['start', 'end']) {
        const value = el(key).value;
        if (value)
          params.set(key, Math.floor(new Date(value).getTime() / 1000) + (key === 'end' ? 59 : 0));
      }
    } else if (period) params.set('start', Math.floor(Date.now() / 1000) - Number(period) * 3600);
    return params;
  }
  function describe(row) {
    if (row.category === 'ssh_tunnel') {
      const fields = Object.fromEntries(row.message.split(', ').map((pair) => pair.split('=')));
      return explainTunnel({ ...fields, port: Number(fields.port) }, Number(fields.expected));
    }
    if (row.category === 'router_connection') {
      const change = row.message.match(
        /(unknown|online|offline|degraded) -> (online|offline|degraded), last_seen=/
      );
      if (change) return (labels[change[1]] || 'Первый статус') + ' → ' + labels[change[2]];
    }
    const names = [
      ['support start requested', 'Запрошено начало поддержки'],
      ['support SSH established', 'SSH для поддержки подключён'],
      ['support session stopped', 'Сессия поддержки завершена'],
      ['browser SSH terminal opened', 'Открыт терминал SSH'],
      ['browser SSH terminal closed', 'Закрыт терминал SSH'],
      ['external IP changed to', 'Изменился внешний IP'],
      ['device registered;', 'Роутер зарегистрирован'],
      ['device re-registered;', 'Роутер зарегистрирован повторно'],
    ];
    return names.find(([prefix]) => row.message.startsWith(prefix))?.[1] || row.message;
  }
  function context(row, kind) {
    if (!current) return;
    if (!previous)
      previous = {
        current,
        level,
        scroll: el('scroll').scrollTop,
        id: row.id,
        values: Object.fromEntries(fields.map((k) => [k, el(k).value])),
      };
    const values = { device: row.router_uuid || 'system', order: 'asc' };
    let description = 'События устройства';
    if (kind === 'session') {
      values.session = sessionId(row);
      description = 'Сессия №' + values.session;
    } else if (kind === 'time') {
      const local = new Date(row.created_at);
      const bound = (delta) => {
        const date = new Date(local.getTime() + delta * 60000);
        return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      };
      Object.assign(values, { period: 'custom', start: bound(-15), end: bound(15) });
      description = 'События за 15 минут до и после №' + row.id;
    }
    el('context').querySelector('span').textContent = description;
    el('context').hidden = false;
    setFields(values);
    level = '';
    load(parameters(), 0, row.id);
  }
  function entry(row) {
    const item = node('details', '', 'journal-event');
    item.dataset.id = row.id;
    item.dataset.level = row.level;
    const summary = node('summary');
    const info = node('div', '', 'journal-line');
    const date = node('time', time(row.created_at));
    date.dateTime = row.created_at;
    info.append(
      date,
      node('span', severity[row.level] || row.level, 'event-level'),
      node('span', categories[row.category] || row.category),
      node('strong', row.router_name || row.router_uuid || 'Сервер')
    );
    summary.append(info, node('div', describe(row), 'event-message'));
    const raw = node('pre', row.message);
    const text =
      '№' +
      row.id +
      ' · ' +
      row.created_at +
      ' · ' +
      row.category +
      ' · ' +
      row.level +
      '\n' +
      (row.router_uuid || 'Сервер') +
      '\n' +
      row.message;
    const tools = node('div', '', 'journal-actions');
    const copy = action('Скопировать', async () => {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Скопировано';
    });
    tools.append(action('События ±15 мин', () => context(row, 'time')));
    if (row.router_uuid) tools.append(action('По устройству', () => context(row, 'device')));
    if (sessionId(row))
      tools.append(action('Сессия №' + sessionId(row), () => context(row, 'session')));
    tools.append(copy);
    item.append(
      summary,
      node('small', '№' + row.id + ' · ' + (row.router_uuid || 'Сервер') + ' · ' + row.category),
      raw,
      tools
    );
    return item;
  }
  function render(data, focus) {
    const { offset, total } = data;
    options(
      el('device'),
      [
        ['', 'Все устройства'],
        ['system', 'Только сервер'],
        ...data.devices.map((d) => [d.uuid, d.name ? d.name + ' · ' + d.uuid.slice(-8) : d.uuid]),
      ],
      el('device').value
    );
    options(
      el('category'),
      [['', 'Все категории'], ...data.categories.map((c) => [c, categories[c] || c])],
      el('category').value
    );
    const counts = data.counts;
    counts[''] = Object.values(counts).reduce((a, b) => a + b, 0);
    counts.issues = (counts.WARNING || 0) + (counts.ERROR || 0);
    el('levels').replaceChildren(
      ...Object.entries(levels).map(([key, title]) => {
        const button = node('button', title + ' · ' + (counts[key] || 0), 'secondary');
        button.setAttribute('aria-pressed', String(level === key));
        button.onclick = () => {
          level = key;
          load();
        };
        return button;
      })
    );
    el('results').replaceChildren(...data.items.map(entry));
    if (!total)
      el('results').append(
        node('p', 'Событий по этим условиям нет. Измените период или сбросьте фильтры.')
      );
    el('count').textContent = total
      ? offset + 1 + '–' + (offset + data.items.length) + ' из ' + total
      : 'Нет событий';
    el('prev').disabled = !offset;
    el('next').disabled = offset + data.items.length >= total;
    el('export').disabled = !total || exporting;
    el('scroll').scrollTop = 0;
    if (focus) {
      const target = el('results').querySelector('[data-id="' + focus + '"]');
      if (target) {
        target.open = true;
        target.classList.add('event-focus');
        target.scrollIntoView({ block: 'center' });
      }
    }
  }
  async function request(params) {
    return api('/api/logs/search?' + params);
  }
  async function load(params = parameters(), offset = 0, focus = null, restore = null) {
    clearTimeout(debounce);
    el('results').inert = true;
    const id = ++revision;
    current = null;
    el('new').hidden = true;
    for (const name of ['prev', 'next', 'export']) el(name).disabled = true;
    el('count').textContent = 'Загрузка…';
    const query = new URLSearchParams(params);
    query.set('limit', pageSize);
    query.set('offset', offset);
    if (focus && restore === null) query.set('focus', focus);
    try {
      const data = await request(query);
      if (revision !== id || !dialog.open) return;
      params = new URLSearchParams(params);
      params.set('snapshot', data.snapshot);
      current = { params, offset: data.offset, total: data.total };
      render(data, focus);
      if (restore !== null) el('scroll').scrollTop = restore;
    } catch (error) {
      if (revision !== id) return;
      el('count').textContent = 'Ошибка загрузки';
      el('results').replaceChildren(node('p', error.message));
    } finally {
      if (revision === id) el('results').inert = false;
    }
  }
  async function checkNew() {
    if (!current || document.hidden || !dialog.open) return;
    const id = revision;
    const params = new URLSearchParams(current.params);
    params.set('after', params.get('snapshot'));
    params.delete('snapshot');
    try {
      const data = await request(params);
      if (id !== revision) return;
      el('new').hidden = !data.new;
      el('new').textContent = 'Новых · ' + data.new;
    } catch {
      if (id === revision) {
        el('new').hidden = false;
        el('new').textContent = 'Повторить проверку';
      }
    }
  }
  el('export').onclick = async () => {
    if (!current || exporting) return;
    const { params, total } = current;
    const query = new URLSearchParams(params);
    query.set('limit', 200);
    const rows = [];
    exporting = true;
    el('export').disabled = true;
    const id = revision;
    try {
      while (rows.length < total) {
        query.set('offset', rows.length);
        const data = await request(query);
        if (id !== revision) return;
        if (!data.items.length || total !== data.total)
          throw new Error('Журнал изменился. Обновите результаты и повторите выгрузку.');
        rows.push(...data.items);
      }
      const link = node('a');
      link.href = URL.createObjectURL(
        new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' })
      );
      link.download = 'router-events-' + params.get('snapshot') + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (error) {
      if (id === revision) alert(error.message);
    } finally {
      exporting = false;
      el('export').disabled = !current?.total;
    }
  };
  el('scroll').onscroll = () => {
    el('top').hidden = el('scroll').scrollTop < 220;
  };
  el('top').onclick = () => {
    el('scroll').scrollTop = 0;
    el('query').focus({ preventScroll: true });
  };
  el('back').onclick = () => {
    const saved = previous;
    previous = null;
    el('context').hidden = true;
    setFields(saved.values);
    level = saved.level;
    load(saved.current.params, saved.current.offset, saved.id, saved.scroll);
  };
  el('prev').onclick = () => load(current.params, Math.max(0, current.offset - pageSize));
  el('next').onclick = () => load(current.params, current.offset + pageSize);
  el('form').onsubmit = (e) => {
    e.preventDefault();
    load();
  };
  el('form').oninput = (e) => {
    if (e.target === el('cause') && e.target.value)
      options(el('category'), [['ssh_tunnel', 'Туннель SSH']], 'ssh_tunnel');
    if (e.target === el('category') && e.target.value !== 'ssh_tunnel') el('cause').value = '';
    dates();
    clearTimeout(debounce);
    if (['search', 'number'].includes(e.target.type)) {
      revision++;
      current = null;
      el('results').inert = true;
      for (const key of ['prev', 'next', 'export']) el(key).disabled = true;
      debounce = setTimeout(() => load(), 250);
    } else load();
  };
  el('new').onclick = byId('refresh-logs').onclick = () => load();
  byId('logs-close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    clearInterval(timer);
    clearTimeout(debounce);
    revision++;
  });
  function reset(uuid = '', session = '', filters = {}) {
    level = filters.level || '';
    previous = null;
    el('context').hidden = true;
    setFields({ device: uuid, session, period: filters.period });
    load();
  }
  el('reset').onclick = () => reset();
  byId('open-logs').onclick = () => openJournal();
  return (uuid = '', session = '', filters = {}) => {
    if (!admin()) return;
    dialog.showModal();
    reset(uuid, session, filters);
    clearInterval(timer);
    timer = setInterval(checkNew, 5000);
  };
})();
