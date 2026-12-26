// Release metadata comes from the authenticated panel API. No installer is run here.
let releaseStatus;
let updateTarget;

function renderReleaseSummary() {
  const info = releaseStatus;
  if (!info) return;
  const count = state.routers.filter((r) => r.agent_update).length;
  const summary = [];
  if (info.server_update) summary.push('Сервер → ' + info.server.version);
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
      ? 'Доступно обновление. Выполните команду на VPS после завершения поддержки.'
      : !ready
        ? 'Не удалось уточнить версию.'
        : info.server
          ? 'Более новой версии нет.'
          : 'Нет сведений о релизе сервера.',
    info.server,
    info.server_update && ready
  );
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
    offer && ready
  );
  if (offer && ready && admin() && target && !target.updates_configured) {
    agent.append(
      node(
        'p',
        'Для установки одной кнопкой задайте публичный ключ ROUTER_SUPPORT_RELEASE_KEY в /etc/router-support/backend.env и перезапустите router-support.service.'
      )
    );
  }
  if (offer && ready && admin() && target && !target.managed_updates) {
    agent.append(node('p', 'Сначала обновите агент и службу procd вручную до 2026.12.26.2 или новее.'));
  } else if (
    offer &&
    ready &&
    admin() &&
    !info.agent.command &&
    (!target || target.updates_configured)
  ) {
    agent.append(
      action(
        target ? 'Обновить агент' : 'Выбрать устройства',
        async () => {
          if (target) {
            if (!confirm('Обновить агент на ' + target.name + ' после завершения активной поддержки?'))
              return;
            await api('/api/updates/jobs', 'POST', { routers: [target.uuid], tag: info.agent.tag });
          }
          byId('updates-dialog').close();
          await updatePage();
        },
        ''
      )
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
