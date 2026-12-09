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

## Исторический архив Football Charts

Разовый импорт для [SMA-5](https://linear.app/smart-bet/issue/SMA-5/spike-choose-a-sports-data-and-odds-provider). Команда скачивает [два открытых образца Football Charts](https://www.football-charts.com/data) в `data/history/cache` и импортирует CSV в `data/history/football-history.sqlite`. Для импорта нужны Node.js 24, `curl` и `unzip`. Для теста на искусственном архиве также нужен `zip`.

```sh
npm run import:history
npm run import:history -- --from 2021-12-08 --until 2026-12-08 --offline
sqlite3 data/history/football-history.sqlite 'SELECT market_count, COUNT(*) FROM market_coverage GROUP BY market_count;'
```

`--from` включается, `--until` исключается. Даты считаются в `Europe/Minsk`. В окно по умолчанию попадает образец 2. Bundesliga 2024/25. `--offline` читает ZIP из кеша. `--output-dir DIR` указывает папку базы и кеша, в том числе для повторного импорта в существующую историческую базу.

В `matches` хранятся результаты, в `odds` прематч-котировки открытия и закрытия для 1X2, азиатской форы 0, тотала 2.5 и BTTS. Запись хранит время наблюдения, букмекера, все исходы рынка и URL архива. Совпадающие по времени открытие и закрытие хранятся как один снимок. `market_coverage` показывает число доступных рынков по матчу. Образцы лицензированы для оценки и исследований. ZIP и SQLite хранятся локально.

## Dev-пилот

Пилот запускает отдельные контейнеры через Docker Compose и таймеры `systemd`. Том `odds-collector_data` сохраняет SQLite после остановки контейнера и обновления образа.

- `line` в 00:15, 03:15 и далее по UTC собирает матчи и коэффициенты на текущий и следующий день.
- `results` в 00:45, 03:45 и далее по UTC обновляет матчи и результаты за предыдущий и текущий день.
- `health` каждый час проверяет время последнего успешного запуска обеих джоб. После ошибки, при отсутствии успеха или спустя `COLLECTOR_MAX_AGE_MINUTES` он пишет сообщение об ошибке и завершает работу с ненулевым кодом.

Частоту перед включением сверяем с квотой ключа и числом страниц `/odds`. После полного запуска `line` пишет JSON-событие `line_updated` в журнал. Импорт в Smart Bet, доставка уведомлений и подписка на событие требуют отдельной интеграции.

### Доставка

Каждый PR и пуш в `main` прогоняют тесты (`.github/workflows/image.yml`). После мержа в `main` GitHub Actions публикует образ под amd64 в GHCR и указывает его digest в сводке запуска. На dev используйте файлы из `main` и опубликованные образы. Перед каждым запуском SQLite-джобы сервис скачивает свежий `ghcr.io/smart-bet1/odds-collector:dev`. При недоступности реестра джоба использует образ, который уже есть на сервере. После изменения файлов в `deploy/` повторите шаги установки 2 и 3 с файлами из `main`.

### Установка на dev

Пользователь `deploy` на dev-хосте состоит в группе `docker` и уже вошёл в `ghcr.io` с токеном `read:packages`. Сервис запускает джобы от его имени.

1. Под root создать каталог: `install -d -o deploy -g deploy /opt/odds-collector`.
2. От имени `deploy` положить в `/opt/odds-collector` каталог `deploy` из репозитория и файл `.env` по образцу `.env.example` с правами `0600`.
3. Под root установить юниты: `install -m 0644 /opt/odds-collector/deploy/systemd/* /etc/systemd/system/ && systemctl daemon-reload`.
4. Прогнать джобы вручную по одной и проверить расход квоты ключа. `systemctl start` ждёт окончания джобы. Затем включить таймеры.

```sh
sudo systemctl start odds-collector@line.service
sudo systemctl start odds-collector@results.service
sudo journalctl -u 'odds-collector@*' -n 50
sudo systemctl enable --now odds-collector-{line,results,health}.timer
systemctl list-timers 'odds-collector-*'
```

Для резервной копии работающей базы использовать SQLite Backup API или команду `.backup` из `sqlite3`. Проверка восстановления читает матчи и коэффициенты в новом файле базы. Тест в `test/jobs.test.js` воспроизводит эту проверку.

## Веб-сбор в PostgreSQL

Режим `web` того же образа запускает постоянный воркер pg-boss. По умолчанию PrimaTips собирает предыдущие пять лет АПЛ и 2. Bundesliga и каждый час обновляет вчера, сегодня и завтра по UTC. Для архива воркер ставит задачи только за даты, которых ещё нет среди завершённых в PostgreSQL. Odds History и Sgodds принимают одну завершённую дату через `ODDS_WEB_ARCHIVE_DATE`. Дата Sgodds задаётся по календарю Сингапура.

В режиме PrimaTips флаг `ODDS_WEB_ODDS_HISTORY_AH_ZERO=true` включает догрузку закрывающей азиатской форы 0 Pinnacle из [Odds History](https://oddshistory.io/downloads). Очередь охватывает АПЛ с 19 октября 2026 года. Она проверяет завершённые даты при запуске и ежедневно в 03:05 UTC. Последние семь дней проверяются повторно. Обе цены сохраняются в отдельном снимке, если найден ровно один архивный матч PrimaTips с тем же временем начала, командами и счётом. Источник и букмекер записаны в снимке. В журнале `web_odds_history_ah_zero` показывает число пар, несопоставленные матчи и новые котировки. Для проверки всех четырёх рынков анализируйте букмекерские снимки раздельно.

Для локального запуска установите зависимости через `npm ci`, задайте `ODDS_DATABASE_URL` и выполните `npm run web`. Воркера можно запускать рядом с сервисами API-Football. Его пользователь PostgreSQL владеет схемами `odds_collector` и `odds_collector_jobs`. В тестовой базе он создаёт их при первом запуске, если имеет право `CREATE` на базу.

Для dev создайте обе схемы от имени администратора с владельцем веб-воркера. Добавьте URL подключения в `.env.web` с правами `0600` в `/opt/odds-collector`. Compose подключает воркер к сети `smartbet_default`. Имя сети можно задать переменной `ODDS_POSTGRES_NETWORK`.

Установите каталог `deploy/` из `main` в `/opt/odds-collector`. Для догрузки форы добавьте флаг в `.env.web` до выкладки нового digest. Если образ с этим digest уже запущен, для применения переменной пересоздайте `web-worker` с тем же опубликованным digest через Compose. Пользователь `deploy` должен иметь доступ на запись в этот каталог и доступ на чтение пакета в GHCR. Из каталога установки однократно установите и включите таймер:

```sh
sudo install -m 0644 deploy/systemd/odds-collector-web-deploy.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now odds-collector-web-deploy.timer
sudo journalctl -u odds-collector-web-deploy.service -n 30
```

Таймер раз в минуту проверяет `:dev` в GHCR. При обновлении он скачивает образ по digest и ждёт события `web_worker_started`. При неудачном старте таймер возвращает предыдущий подтверждённый образ, если он доступен, и ждёт новой сборки. Текущий digest он записывает в `state/web-release.env`. Перед ручным откатом остановите таймер и дождитесь завершения активного деплоя. Возьмите нужный digest из сводки `Image` на `main` и передайте его через `ODDS_COLLECTOR_DIGEST` в команду Compose.

Журнал `web_odds_saved` показывает число матчей и записанных котировок за задание. Таблицы `fixture_capture` и `odds` хранят снимки и фактическое время получения. Для статистики на момент ставки это время нужно учитывать отдельно от даты матча.
