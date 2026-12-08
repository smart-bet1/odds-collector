# Сбор футбольных коэффициентов

Сборщик запрашивает матчи, результаты и прематч-коэффициенты за выбранную дату UTC через [API-Football v3](https://www.api-football.com/documentation-v3). Данные сохраняются локально в SQLite. Нужен Node.js 24 и ключ API-Football.

Скопируйте `.env.example` в `.env` и заполните `API_FOOTBALL_KEY`. Укажите дату матчей при запуске.

```sh
npm run collect -- --date YYYY-MM-DD
npm run collect -- --date YYYY-MM-DD --fixtures-only
node src/cli.js export --kind fixtures > fixtures.jsonl
node src/cli.js export --kind odds > odds.jsonl
node src/cli.js export --kind raw > raw.jsonl
npm test
```

Повторяйте сбор до начала матчей, чтобы накопить снимки. Вызов с `--fixtures-only` после игр обновляет результаты. Оба режима по умолчанию используют `data/football.sqlite`. Для другой базы передайте `--db PATH`.

- `fixtures` содержит последнее состояние матча и счёт за основное время при наличии.
- `odds` содержит прематч-снимки 1X2, азиатской форы 0, тотала 2.5 и BTTS с полным набором исходов по каждому букмекеру. `observedAt` отмечает момент получения ответа, `receivedAt` отмечает локальную запись, `providerUpdatedAt` хранит время из фида.
- `raw` содержит ответы источника целиком, включая остальные рынки и пропущенные при нормализации записи. Повтор последней неизменной страницы пропускается. Сбор печатает число записанных снимков и строк, из которых не удалось получить ни одного полного рынка.

Прематч-фид API-Football хранит данные за семь дней. Собственный архив наблюдений начинается с первого запуска. Условия хранения и коммерческого использования определяются договором на данные.

## Dev-пилот

Пилот запускает отдельные контейнеры через Docker Compose и таймеры `systemd`. Том `odds-collector_data` сохраняет SQLite после остановки контейнера и обновления образа.

- `line` в 00:15, 03:15 и далее по UTC собирает матчи и коэффициенты на текущий и следующий день.
- `results` в 00:45, 03:45 и далее по UTC обновляет матчи и результаты за предыдущий и текущий день.
- `health` каждый час проверяет время последнего успешного запуска обеих джоб. После ошибки, при отсутствии успеха или спустя `COLLECTOR_MAX_AGE_MINUTES` он пишет сообщение об ошибке и завершает работу с ненулевым кодом.

Частоту перед включением сверяем с квотой ключа и числом страниц `/odds`. После полного запуска `line` пишет JSON-событие `line_updated` в журнал. Импорт в Smart Bet, доставка уведомлений и подписка на событие требуют отдельной интеграции.

### Установка на dev

1. Собрать образ вне сервера под архитектуру dev-хоста (`uname -m`) и доставить его на сервер. Для amd64 команда сборки — `docker buildx build --platform linux/amd64 --load -t odds-collector:local .`. Если образ приходит из реестра, указать в `.env` его имя и тег через `ODDS_COLLECTOR_IMAGE`.
2. В `/opt/odds-collector` разместить `deploy/compose.yaml`, каталог `deploy/systemd` и файл `.env` с ключом API. Для `.env` выставить права `0600`.
3. До включения расписания прогнать обе джобы вручную. Установка юнитов и запуск таймеров выполняются на dev после проверки доступа и квоты.

```sh
cd /opt/odds-collector
docker compose --env-file .env -f deploy/compose.yaml run --rm -T --pull never collector line
docker compose --env-file .env -f deploy/compose.yaml run --rm -T --pull never collector results
sudo install -m 0644 deploy/systemd/* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now odds-collector-{line,results,health}.timer
systemctl list-timers 'odds-collector-*'
journalctl -u 'odds-collector@*'
```

Для резервной копии работающей базы использовать SQLite Backup API или команду `.backup` из `sqlite3`. Проверка восстановления читает матчи и коэффициенты в новом файле базы. Тест в `test/jobs.test.js` воспроизводит эту проверку.
