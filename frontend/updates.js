let releaseStatus;
let updateTarget;
let serverTimer;
function serverBusy(info) {
  return ['checking', 'installing'].includes(info?.server_job?.status);
}
function serverControls(info) {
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
        if (byId('updates-dialog').open) renderReleaseDialog();
      },
      ''
    )
  );
  return box;
}

function renderReleaseSummary() {
  const info = releaseStatus;
  if (!info) return;
  const count = state.routers.filter((r) => r.agent_update).length;
  railCount('updates', count + Number(Boolean(info.server_update)), 'Доступно обновлений');
  const summary = [];
  clearTimeout(serverTimer);
  if (serverBusy(info)) {
    summary.push(info.server_job.detail);
    serverTimer = setTimeout(() => loadReleases(), 3000);
  } else if (info.server_job?.status === 'failed') summary.push('Ошибка обновления сервера');
  const mount = document.getElementById('server-controls');
  if (mount)
    mount.replaceChildren(
      node(
        'p',
        info.channel + ' · Сервер ' + info.installed + ' · Агент ' + (info.agent?.version || '—')
      ),
      serverControls(info)
    );
  if (info.server_update && !serverBusy(info)) summary.push('Сервер → ' + info.server.version);
  if (count) summary.push('Агенты к обновлению · ' + count);
  if (info.error) summary.push('Сбой проверки релизов');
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

function renderReleaseDialog() {
  const info = releaseStatus;
  if (!info) return;
  const target = state.routers.find((r) => r.uuid === updateTarget);
  const items = state.routers.filter((r) => r.agent_update);
  const unknown = state.routers.filter((r) => !r.agent_version).length;
  const checked = info.checked_at
    ? 'Последняя проверка ' + new Date(info.checked_at).toLocaleString('ru')
    : 'Успешных проверок пока нет';
  const interval = info.interval_hours
    ? 'Интервал в часах · ' + info.interval_hours
    : 'Автопроверка отключена';
  byId('release-time').textContent = [checked, interval, info.error].filter(Boolean).join(' · ');
  const ready = !info.error;
  const server = releaseBlock(
    'Сервер · ' + info.installed,
    info.server_update && ready
      ? 'Доступна версия ' + info.server.version + '. Перед установкой завершите активные сессии.'
      : !ready
        ? 'Не удалось уточнить версию.'
        : info.server
          ? 'Более новой версии нет.'
          : 'Нет сведений о релизе сервера.',
    info.server,
    false
  );
  server.append(serverControls(info));
  const description = target
    ? 'Установлено · ' + (target.agent_version || 'версия неизвестна')
    : 'Можно обновить · ' + items.length + ' / Версия неизвестна · ' + unknown;
  const offer = Boolean(
    info.agent &&
    (target
      ? target.agent_update === info.agent.version
      : items.some((r) => r.agent_update === info.agent.version))
  );
  const agent = releaseBlock(
    target ? 'Агент · ' + target.name : 'Агенты OpenWrt',
    description + (offer && ready ? '. При перезапуске агента SSH временно отключится.' : ''),
    info.agent,
    offer && ready && target && !target.managed_updates
  );
  if (offer && ready && admin() && target && !target.updates_configured) {
    agent.append(
      node(
        'p',
        'Проверьте публичный ключ ROUTER_SUPPORT_RELEASE_KEY в /etc/router-support/backend.env и перезапустите router-support.service.'
      )
    );
  }
  if (offer && ready && admin() && target && !target.managed_updates) {
    agent.append(node('p', 'Сначала обновите агент и службу procd вручную до 2026.12.26.2 или новее.'));
  } else if (offer && ready && admin()) {
    const eligible = (target ? [target] : items).filter(
      (r) => r.managed_updates && r.updates_configured && !r.agent_job && r.agent_tag === info.agent.tag
    );
    if (eligible.length && eligible.length <= 1000) {
      const label =
        eligible.length === 1
          ? 'Обновить агент · ' + eligible[0].name
          : 'Обновить агентов · ' + eligible.length;
      agent.append(
        action(
          label,
          async () => {
            if (
              !confirm(
                'Установить агент ' +
                  info.agent.version +
                  ' на устройствах (' +
                  eligible.length +
                  ')? SSH временно отключится. Офлайн-роутеры будут ждать до 7 дней.'
              )
            )
              return;
            await api('/api/updates/jobs', 'POST', {
              routers: eligible.map((r) => r.uuid),
              tag: info.agent.tag,
            });
            byId('updates-dialog').close();
            await loadRouters();
            await updatePage();
          },
          ''
        )
      );
    } else if (eligible.length > 1000)
      agent.append(node('p', 'Выбирайте до 1000 устройств за один запуск.'));
    else if (target?.agent_job) agent.append(node('p', 'Задание уже в очереди или выполняется.'));
    if (!target)
      agent.append(
        action('Выбрать устройства', async () => {
          byId('updates-dialog').close();
          await updatePage();
        })
      );
  }
  if (items.length && !target) {
    const filter = document.createElement('button');
    filter.className = 'secondary';
    filter.textContent = 'Показать устройства · ' + items.length;
    filter.onclick = () => {
      byId('updates-dialog').close();
      overview();
      byId('search').value = '';
      byId('filter').value = 'updates';
      resetPage();
    };
    agent.append(filter);
  }
  byId('release-list').replaceChildren(...(target ? [agent, server] : [server, agent]));
}

async function loadReleases(manual = false) {
  const button = byId('check-releases');
  if (button.disabled) return;
  button.disabled = true;
  if (manual) byId('release-time').textContent = 'Проверяем релизы…';
  try {
    const response = requireAccess(
      manual ? await fetch('/api/updates/check', { method: 'POST' }) : await fetch('/api/updates')
    );
    if (!response.ok) throw new Error('Сведения об обновлениях недоступны');
    releaseStatus = await response.json();
    if (manual) await loadRouters();
    renderReleaseSummary();
    if (byId('updates-dialog').open) renderReleaseDialog();
  } catch (error) {
    if (serverBusy(releaseStatus)) {
      clearTimeout(serverTimer);
      serverTimer = setTimeout(() => loadReleases(), 4000);
      byId('release-summary').textContent = byId('release-time').textContent =
        'Ожидаем ответа сервера после перезапуска…';
      return;
    }
    byId('release-summary').textContent = error.message;
    byId('release-time').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function showUpdates(uuid) {
  updateTarget = uuid;
  renderReleaseDialog();
  byId('updates-dialog').showModal();
  loadReleases();
}

byId('open-updates').onclick = () => showUpdates();
byId('check-releases').onclick = () => loadReleases(true);

const submittingUpdates = new Set();

function renderAgentOffer(card, router) {
  const panel = card.querySelector('.agent-panel');
  const label = panel.querySelector('.agent-state');
  const button = panel.querySelector('.agent-update');
  panel.querySelector('.agent-version').textContent = router.agent_version || 'Версия неизвестна';
  const jobs = { queued: 'В очереди', installing: 'Установка', verifying: 'Проверка' };
  if (router.agent_job || submittingUpdates.has(router.uuid)) {
    panel.classList.add('pending');
    label.textContent = router.agent_job
      ? jobs[router.agent_job] + ' · ' + router.job_version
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
