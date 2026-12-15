# Конфигурация

Основной файл: `/etc/router-support/backend.env`. Права должны быть `0600`, владелец
`root`. После изменения выполните `systemctl restart router-support`.

| Переменная | Назначение | Типовое значение |
|---|---|---|
| `ROUTER_SUPPORT_BOOTSTRAP_TOKEN` | Первичная регистрация устройств | случайная строка |
| `ROUTER_SUPPORT_ENGINEER_TOKEN` | Доступ инженера к панели/API | случайная строка |
| `ROUTER_SUPPORT_TOKEN_PEPPER` | HMAC-защита device/session токенов | случайная строка |
| `ROUTER_SUPPORT_SSH_HOST` | Публичный адрес VPS для роутеров | `203.0.113.10` |
| `ROUTER_SUPPORT_SSH_HOST_KEY` | Публичный host key OpenSSH VPS | `ssh-ed25519 ...` |
| `ROUTER_SUPPORT_SSH_USER` | Ограниченный tunnel-пользователь | `router-tunnel` |
| `ROUTER_SUPPORT_SSH_PORT` | Публичный SSH-порт VPS | `22` |
| `ROUTER_SUPPORT_PORT_START/END` | Пул reverse-портов | `22001/22999` |
| `ROUTER_SUPPORT_DB` | SQLite-файл | `/opt/router-support/data/router-support.db` |
| `ROUTER_SUPPORT_AUTHORIZED_KEYS` | Ключи исходящих туннелей | `/opt/router-support/data/authorized_keys` |
| `ROUTER_SUPPORT_SUPPORT_KEY` | Приватный ключ поддержки | `/opt/router-support/data/support_key` |
| `ROUTER_SUPPORT_SUPPORT_PUBLIC_KEY` | Публичная часть ключа | путь с `.pub` |
| `ROUTER_SUPPORT_PUBLIC_DOMAIN` | Основной HTTPS-домен | `support.example.com` |
| `ROUTER_SUPPORT_TLS_IP` | IPv4 в short-lived сертификате, если включён IP-режим | `203.0.113.10` |
| `ROUTER_SUPPORT_TELEMT_INTEGRATION` | Маршрутизация публичного HTTPS через Telemt | `1` |
| `ROUTER_SUPPORT_TELEMT_CONFIG` | TOML-конфигурация Telemt | `/etc/telemt/telemt.toml` |
| `ROUTER_SUPPORT_INTERNAL_HTTPS_PORT` | Локальный HTTPS-порт Apache за Telemt | `8443` |
| `ROUTER_SUPPORT_SESSION_SECONDS` | Таймаут поддержки | `3600` |
| `ROUTER_SUPPORT_HEARTBEAT_TIMEOUT` | Порог offline | `90` |
| `ROUTER_SUPPORT_PANEL_ALLOWED_NETWORK` | Разрешённая внешняя IPv4-сеть панели | `0.0.0.0/0` |
| `ROUTER_SUPPORT_IP_LOOKUP_URL` | HTTPS-шаблон определения страны/города/ISP; пустое значение отключает запросы | `https://ipwho.is/{ip}` |
| `ROUTER_SUPPORT_MIGRATION_SERVER_URL` | Новый HTTPS URL во время переноса | пусто |
| `ROUTER_SUPPORT_MIGRATION_SSH_HOST` | Новый публичный SSH host | пусто |
| `ROUTER_SUPPORT_MIGRATION_SSH_PORT` | Новый публичный SSH port | `0` |
| `ROUTER_SUPPORT_MIGRATION_SSH_HOST_KEY` | Проверенный host key нового VPS | пусто |

Migration-переменные задаются вместе через `start-migration.sh`. Скрипт сначала
проверяет `/healthz` нового сервера и получает его SSH host key. Неполная migration-
конфигурация намеренно блокирует запуск backend.

## Ограничение панели по IP

`ROUTER_SUPPORT_PANEL_ALLOWED_NETWORK` управляет доступом к странице входа, панели,
инженерному API, WebSocket-терминалу и временным support-ссылкам. Регистрация и
heartbeat OpenWrt остаются публичными.

Поддерживаемые режимы установщика:

- `127.0.0.1/32` — панель доступна только с самого сервера;
- `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16` — панель доступна с любого частного
  адреса локальной сети;
- `0.0.0.0/0` — панель доступна с любого IPv4-адреса.

В конфигурации можно перечислить несколько IPv4 CIDR через запятую. Значения `local`
и `private` являются сокращениями для всех трёх RFC1918-диапазонов.

Backend доверяет `X-Forwarded-For` только от локального Apache и использует последний
адрес, добавленный reverse proxy. После ручного изменения переменной перезапустите
`router-support.service`. TCP/SNI-проксирование Telemt не сохраняет адрес клиента,
поэтому ограниченные режимы с текущей Telemt-интеграцией недоступны.

После пяти неверных инженерных токенов с одного IP вход блокируется на пять минут.
Успешный вход сбрасывает счётчик, а остальные IP продолжают работать. Тот же лимит
действует и на `/_router_support/auth` на поддоменах сервисов: ответ `429` с заголовком
`Retry-After`, так что публичные поддомены не становятся вторым неограниченным входом.
Счётчики панели и сервисных ссылок независимы: успешный вход в Web не сбрасывает
ошибки инженерного токена и наоборот.
Адрес берётся из `X-Forwarded-For` только когда запрос пришёл от локального reverse
proxy; при прямом доступе все запросы считаются пришедшими с `127.0.0.1`.

## Сервисы роутера

Сервисы проверяются через SSH при запуске каждой support-сессии. Ссылка отображается
только тогда, когда соответствующий TCP-порт действительно слушает на роутере:

| Сервис | Порт | Состояние |
|---|---:|---|
| Web (LuCI или другой интерфейс) | 80 | определяется автоматически |
| V2RayA | 2017 | определяется автоматически |
| NFQWS2 | 8090 | определяется автоматически |

Результат последней проверки хранится в таблице `services`. Даже если ни один web-порт
не найден, SSH-сессия поддержки остаётся доступной.

Ссылки проксируются через API потоково, поэтому загрузка крупных файлов не упирается в
память backend, а WebSocket-соединения сервисов пробрасываются напрямую (нужен пакет
`websockets` из `requirements.txt`). Заголовки `Host` и `Origin` браузера до роутера
не передаются. Из `Cookie` удаляется только внутренний `rs_access`; cookies самого
Web/LuCI/V2RayA/NFQWS2 сохраняются, включая несколько заголовков `Set-Cookie`.

Постоянные TLS-имена сервисов используют общий cookie-домен, поэтому одновременно
может быть активна только одна support-сессия. Перед началом работы с другим роутером
завершите текущую сессию; это исключает перенаправление уже открытой вкладки на другое
устройство.

Одно сообщение WebSocket ограничено 16 МиБ (`WEBSOCKET_MAX_MESSAGE_BYTES` в
`backend/proxy.py`): трафик сервисов — это управляющие сообщения и клавиши терминала,
а неограниченный приём позволил бы одному соединению исчерпать память API. Порт
сервиса из БД проверяется на диапазон `1024–65535` до первого соединения.

## UUID и MAC

UUID генерируется агентом один раз из `/proc/sys/kernel/random/uuid` и сохраняется в
`/etc/router-support/uuid`. Обычная переустановка и перезагрузка его не меняют. Новый
UUID создаётся только при отсутствии файла или после удаления с `--purge`.

MAC берётся из `br-lan`; fallback — `lan`, `eth0`, затем первый не-loopback интерфейс.
Сервер проверяет формат, приводит значение к верхнему регистру и обновляет его при
каждом heartbeat.

Внешний IPv4 определяется сервером по соединению heartbeat, а не сообщается самим
роутером. При смене адреса VPS один раз запрашивает приблизительные страну, регион,
город, ASN и ISP и сохраняет результат в SQLite. Роутер дополнительных запросов не
выполняет. Для полного отключения внешнего lookup задайте пустое значение:

```sh
ROUTER_SUPPORT_IP_LOOKUP_URL=
```

## Ротация инженерного токена

```sh
NEW_TOKEN="$(openssl rand -hex 32)"
sed -i "s/^ROUTER_SUPPORT_ENGINEER_TOKEN=.*/ROUTER_SUPPORT_ENGINEER_TOKEN=$NEW_TOKEN/" \
  /etc/router-support/backend.env
systemctl restart router-support
```

Сохраните новый токен в менеджере секретов. Старые браузерные сеансы потеряют доступ.

## Смена домена

Измените `ROUTER_SUPPORT_PUBLIC_DOMAIN`, обновите Apache `ServerName/ServerAlias`, DNS и
сертификат. Затем перезапустите backend и Apache. Простая смена только переменной
недостаточна.

