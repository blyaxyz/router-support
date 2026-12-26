# Эксплуатация и диагностика

## Обновление

Распакуйте новый release на VPS и выполните:

```sh
sudo ./deploy/update-server.sh
```

Скрипт останавливает только backend, обновляет код и зависимости, затем проверяет
`/healthz`. База, ключи, токены, Apache и sshd не перезаписываются.

Однострочный bootstrap также можно запустить повторно: он обнаружит установленный
сервер и предложит этот режим обновления автоматически.

## Удаление сервера

Повторно запустите bootstrap и выберите `Remove` либо выполните из локальной копии:

```sh
sudo ./deploy/uninstall-server.sh
```

Для защиты от случайного удаления скрипт требует ввести `REMOVE`. Перед изменениями он
архивирует `/etc/router-support` и каталог данных в `/var/backups/router-support`, затем
удаляет сервисы, Apache/SSH-конфигурацию и файлы проекта. При интеграции с Telemt
восстанавливаются исходные конфигурации. Установленные Debian-пакеты и архивы
сертификатов Let’s Encrypt сохраняются.

После изменения OpenWrt-агента повторно выполните workstation-скрипт установки. UUID и
индивидуальный ключ сохраняются.

При установке агента через однострочный OpenWrt-bootstrap достаточно повторить ту же
команду и выбрать `Update`. Обновление не требует серверного bootstrap-токена.

Для переноса роутера на другой сервер выберите `Configure a new server connection` и
введите новый HTTPS-адрес и токен подключения. UUID и индивидуальный SSH-ключ не
меняются. Если новый сервер недоступен или отклоняет токен, агент откатывается к
предыдущему подключению.

## Резервная копия

```sh
sudo /opt/router-support/deploy/backup-server.sh
```

Архив создаётся в `/var/backups/router-support` с правами `0600`. Он содержит секреты,
SQLite и SSH-ключи, поэтому храните его зашифрованным и отдельно от VPS.

## Безостановочный перенос на другой VPS

1. На исходном VPS обновите сервер и доступные агенты:

   ```sh
   sudo /opt/router-support/deploy/update-router-agents.sh
   sudo /opt/router-support/deploy/export-migration.sh
   ```

   Сервер фиксирует подтверждённый агентом migration-протокол. Переключение не
   включится, пока в базе есть старые агенты. Дождитесь их появления online и повторите
   обновление. `--allow-legacy` существует для аварийного переноса, но требует
   сохранить старый API до ручного обновления таких устройств.

2. Установите проект на новый VPS, перенесите архив через `scp`/SFTP и импортируйте:

   ```sh
   sudo /opt/router-support/deploy/import-migration.sh /secure/path/archive.tar.gz
   ```

   Импорт проверяет пути и SHA-256, создаёт rollback-копию, переносит базу, device
   secrets, `authorized_keys` и support key. Домен, публичный SSH endpoint, Apache,
   Telemt и TLS остаются настройками нового VPS.

3. Проверьте с внешней сети `/healthz`, сертификат, firewall и SSH нового VPS. Затем
   на старом сервере включите управляемое переключение:

   ```sh
   sudo /opt/router-support/deploy/start-migration.sh \
     --server-url https://new-support.example.com \
     --ssh-host 203.0.113.20 --ssh-port 2222
   ```

4. На новом VPS запускайте `migration-status.sh`. `MOVED` означает, что клиент уже
   использует новый API. После перехода доступных устройств выполните на старом VPS
   `finalize-migration.sh`: старые tunnel-логины блокируются, существующие соединения
   закрываются и агенты переподключаются к новому VPS.

5. Не выключайте старый HTTPS endpoint сразу. Оставьте его на срок, превышающий
   возможный период простоя роутеров. Включившийся позже роутер отправит heartbeat
   старому API, получит новый URL/SSH endpoint и перейдёт самостоятельно.

До финализации перенос отменяется `cancel-migration.sh`. После финализации команда
также восстановит старый `authorized_keys`, но уже переключившиеся клиенты назад
автоматически не переводятся.

## Удаление агента с роутера

Удаление устройства из панели сначала пытается выполнить на доступном роутере
`router-support-uninstall --purge`. Если роутер был выключен или команда оборвалась,
его следующий heartbeat попадёт в карантин панели. Сервер сверяет HMAC device-токена
и сохранённый ключ, поэтому знакомое удалённое устройство отличается от неизвестного
обращения. Принятие возвращает прежний reverse-порт и заметки.

Безопасное удаление сохраняет UUID, device-token и индивидуальный ключ для возможной
повторной установки:

```sh
./scripts/remove-router-agent.sh root@192.168.1.1
```

Полное удаление идентичности:

```sh
./scripts/remove-router-agent.sh root@192.168.1.1 --purge
```

На самом роутере доступны те же режимы:

```sh
/usr/sbin/router-support-uninstall
/usr/sbin/router-support-uninstall --purge
```

Оба режима останавливают туннель, отключают `procd`, удаляют support-key из Dropbear и
только соответствующую запись VPS из `known_hosts`. `--purge` дополнительно удаляет
UUID, device-token и приватный ключ. Запись в центральной базе не удаляется
автоматически: устройство перейдёт в offline.

## Логи

VPS:

```sh
journalctl -u router-support -f
journalctl -u ssh --since today
tail -f /var/log/apache2/router-support-error.log
```

OpenWrt:

```sh
logread -e router-support
/etc/init.d/router-support status
```

## Роутер online, но support не запускается

Проверьте:

```sh
ss -lnt | grep 22001
cat /opt/router-support/data/authorized_keys
journalctl -u router-support -n 100 --no-pager
```

На роутере должен работать один `dbclient`. Если reverse-порт не появился, проверьте
доступ к VPS:22, host key и `logread`.

Локальные порты support-сессий (`31000+`) должны освобождаться после остановки сессии.
Если API перезапускали во время активной сессии, форварды `ssh` могли остаться живыми и
занять свой порт. При старте `router-support.service` такие процессы находятся по ключу
поддержки и завершаются; в журнале появляется строка
`terminated an orphan support ssh process`. Вручную их искать не нужно, но для проверки:

```sh
ps -eo pid,args | grep '[s]sh.*data/support_key'
```

Завершаются только процессы, уже переродившиеся от `init`/субрипера: форвард, всё ещё
принадлежащий работающему экземпляру API, не трогается. Поэтому запуск второго экземпляра
рядом с `router-support.service` (отладка) не рвёт живые туннели первого; в журнале при
этом появляется строка `belongs to a running API instance`.

## Web/V2RayA/NFQWS2 возвращает ошибку

Прокси не звонит в порт, записанный в БД, если он вне диапазона `1024–65535`: уходит
`502 Support service is misconfigured`, а в журнал — `service port is unusable`. Так
повреждённая строка сессии не может направить прокси на привилегированный порт.

Убедитесь, что support-сессия активна и локальный сервис слушает ожидаемый порт:

```sh
netstat -lntp | grep -E ':80|:2017|:8090'
```

После обновления установки со старой схемы доменов один раз выполните
`sync-service-domains.sh`.

Тело ответа проксируется потоково: большие файлы (в том числе прошивка в LuCI) не
буферизуются в памяти API, а заголовки `Content-Length`/`Content-Encoding` сервера
роутера сохраняются. WebSocket-сервисы на поддоменах тоже проксируются; для этого
пакет `websockets` должен быть установлен в venv (`requirements.txt`) и Apache должен
уметь пропускать `Upgrade` на бэкенд `127.0.0.1:8000`.

## Веб-SSH не открывается

Проверьте модуль и WebSocket-маршрут:

```sh
apache2ctl -M | grep proxy_wstunnel
grep '/api/terminal/' /etc/apache2/sites-enabled/router-support*
```

SSH доступен только во время активной support-сессии. Ticket действует 30 секунд и
используется один раз.

## Short-lived сертификат на IP

```sh
systemctl status router-support-certbot.timer
journalctl -u router-support-certbot.service --since today
/opt/router-support-certbot/bin/certbot certificates
```

Timer запускается дважды в сутки; Certbot обновляет сертификат в рекомендованное ACME
окно и выполняет reload Apache через deploy-hook. Публичный порт `80` должен оставаться
доступным для `http-01` challenge.

## Telemt на публичном порту 443

Проверка управляемых маршрутов и резервной копии:

```sh
grep -A20 'BEGIN ROUTER SUPPORT' /etc/telemt/telemt.toml
ls -l /etc/telemt/telemt.toml.router-support-backup
```

Повторная синхронизация сертификата и маршрутов выполняется обычной командой:

```sh
/opt/router-support/deploy/sync-service-domains.sh
```

Скрипт перезапускает Telemt, проверяет его systemd-состояние и открывает `/healthz`
через локальный SNI-маршрут. При любой ошибке прежний TOML восстанавливается.

Для полного ручного отката интеграции:

```sh
cp -a /etc/telemt/telemt.toml.router-support-backup /etc/telemt/telemt.toml
systemctl restart telemt
```

## Безопасность

- смените переданные или временные root-пароли;
- отключите password login root после настройки ключевого доступа;
- не открывайте `22001–22999` в публичном firewall;
- храните `backend.env`, backup и support private key как секреты;
- регулярно обновляйте Debian/OpenSSH/OpenWrt;
- завершайте support-сессию сразу после работы.


## Публикация релизов

Источник данных — последние 100 записей GitHub Releases репозитория
`blyaxyz/router-support`. Проверка выполняется при запуске API и затем каждые
6 часов. При ошибке повтор запланирован через 15 минут. Параметр
`ROUTER_SUPPORT_RELEASE_INTERVAL_HOURS` в `/etc/router-support/backend.env`
принимает от 1 до 168 часов. Значение 0 оставляет только ручную проверку.
После изменения перезапустите `router-support.service`. Для проверки серверу
нужен исходящий HTTPS к `api.github.com`. Роутеры получают предложение
в ответе на штатный heartbeat. Для самой установки нужен доступ к GitHub.

Для выпуска задайте номер вида `ГГГГ.ММ.ДД.СБОРКА` в `backend/__init__.py`
для сервера и в `AGENT_VERSION` файла `openwrt-agent/files/router-support`
для агента. Увеличивайте последнюю часть при нескольких выпусках в день.
Прогоните `make test` и `make lint`. Опубликуйте стабильный GitHub Release
для соответствующего коммита с одним из следующих тегов.

| Тег | Назначение |
| --- | --- |
| `v2026.12.26.2` | Обе версии равны 2026.12.26.2 |
| `server-2026.12.26.2` | Только сервер |
| `openwrt-agent-2026.12.26.2` | Только агент |

Номер в теге должен совпадать с номером в исходном коде каждого выпускаемого
компонента. Установщики скачивают файлы по этому тегу. Не переносите опубликованный
тег на другой коммит. Отдельный git-тег без GitHub Release, черновик, предварительный
выпуск и изменения в main сами по себе не создают уведомлений.
