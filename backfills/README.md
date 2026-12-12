# Карта матчей для догрузки форы 0

[handicap-candidates.csv](handicap-candidates.csv) содержит 1 650 сопоставлений с матчами
PrimaTips. Список сверили 12 декабря 2026 года для АПЛ и 2. Bundesliga. В каждой строке
есть ID матча в коллекторе, команды, время начала, итоговый счёт, URL источника и ID матча
в источнике. CSV открывается в Excel. Цены хранятся в отдельном локальном архиве
`football-history.sqlite`.

Запускать из checkout коллектора на Node из `.nvmrc` с `ODDS_DATABASE_URL` роли коллектора.

```sh
node --env-file-if-exists=.env src/web/local-handicap-cli.ts --sqlite /path/to/football-history.sqlite
```

Команда проверяет матч в SQLite и PostgreSQL. Из SQLite берётся последняя полная пара
для точной линии 0, зафиксированная до старта у одного букмекера. `--apply` сохраняет
снимок и обе цены. В ключе снимка остаются URL, ID матча, ID букмекера и исходное время цен.
Закрывающие цены Football Charts сверены с `close_at` и обеими ценами из исходного ZIP.
Смешанный SQLite не хранит фазу, поэтому для Football Charts команда принимает только
закреплённый CSV и проверенную выгрузку с SHA-256
`bac556c56498fb9b51d9fe9180ef9da111c6be646b5cb4e713b2ed58daae61a0`.
Vigarchive содержит предматчевые наблюдения.

После выкладки совместимого чтения Smart Bet примените административное обновление
ограничения источников и включите публикацию на воркере коллектора.

```sh
node src/web/read-contract-cli.ts --owner odds_web --reader smartbet_app --local-handicap-zero
```

Переменная `ODDS_WEB_CANONICAL_LOCAL_HANDICAP_ZERO=true` включает публикацию только
форы 0. При одинаковом времени доступности эти цены уступают PrimaTips, Odds History
и AsianOddsPortal. Между локальными источниками приоритет у закрывающей цены Football Charts.
