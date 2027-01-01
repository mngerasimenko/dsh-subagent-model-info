# dsh-subagent-model-info

Плагин для [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): показывает **провайдера** и **модель** каждого субагента двумя отдельными строками в штатной подсказке **«Субагенты»** панели сессии. Работает для запущенных субагентов и для старых субагентов по их собственной сохранённой истории сессии.

## Возможности

- **Вживую**: последний наблюдавшийся маршрут провайдер/модель запроса модели из дочерней сессии. Появляется после первого завершённого запроса в цикле субагента (`agent/request-finish`); служебные запросы (например, генерация заголовка) игнорируются. Подсказка обновляется на следующем опросе.
- **История**: если в памяти нет живого наблюдения, плагин читает собственный сохранённый журнал дочерней сессии и берёт новейший собственный маршрут — более позднее из полной пары ответа (`assistant/message` → `source.kind = 'model'`) и `model/selection`, но никогда из унаследованных событий родителя. Новейшее `model/selection` берётся как есть: если оно неполное, показывать более старый маршрут плагин не станет. Старые журналы без выбора модели отдают `agentProvider`/`agentModel` дескриптора создания. Если пары нет, штатная подсказка не меняется.
- Имена агентов, кнопки, маршрутизация, результаты инструментов и промпты не затрагиваются. DOM-декораторы из исходного плагина заменены публичным слотом session-panel.
- Данные доступны только авторизованному владельцу. Текст промптов и ответов, а также API-ключи никогда не передаются в подсказку.
- Две подписи в подсказке, а также название и описание плагина в DSH следуют языку интерфейса DSH: zh, en, ja, es, fr, de, ru, pt.

## Требования

- DSH Desktop `0.4.0-alpha.1` (`engines.dsh: ^0.4.0-alpha.1`). Плагин использует публичные контракты DSH: `sessionPersistence`, слот `conversation.session.panel.activity.item.details` и событие `agent/request-finish`.

## Установка

```bash
# из npm
dsh plugin --profile <profile> add dsh-subagent-model-info

# или прямо из этого репозитория
dsh plugin --profile <profile> add github:mngerasimenko/dsh-subagent-model-info
```

Если CLI не установлен глобально:

```bash
npx @deepseek-ai/dsh plugin --profile <profile> add dsh-subagent-model-info
# или:
npx @deepseek-ai/dsh plugin --profile <profile> add github:mngerasimenko/dsh-subagent-model-info
```

Замените `<profile>` именем нужного профиля (например, `desktop` или `web`). Перезапустите процесс Harness, если плагин не был подхвачен горячей загрузкой.

### Из индекса плагинов (Discover)

Включите **Plugins → Experimental plugins → Custom plugin indexes**, откройте **Discover**, выберите **Add index source** и укажите:

```text
https://mngerasimenko.github.io/dsh-subagent-model-info/index.json
```

Выберите **Информация о модели субагента** и установите последнюю версию. Индекс отдаётся с GitHub Pages; в нём плагин указан по имени npm-пакета.

## Настройки

Строка конфигурации `subagent-model-visibility` принимает:

| Опция | По умолчанию | Назначение |
|---|---|---|
| `retentionMs` | `86400000` | Сколько хранить живые наблюдения, мс. |
| `maxEntries` | `1000` | Максимум живых наблюдений. |
| `uiRefreshMs` | `1000` | Интервал опроса открытой подсказки, мс. |

Значения по умолчанию — в `cordis.patch.yml`.

## Источники данных подробно

- Бейдж показывает последний наблюдавшийся маршрут запроса модели из дочерней сессии. Это не значение из настроек и не подтверждение, что провайдер получил запрос или успешно ответил. Для ещё не ответившего субагента бейдж показывает маршрут, с которым настроена его сессия.
- Исторический поиск открывает одну сохранённую сессию (`sessionPersistence.open(id, 'read')`), читает только собственные события дочерней сессии начиная с `inheritedEventCount` и закрывает дескриптор в `finally`. Чтение ограничено таймаутом, лимитами байтов/событий и конкурентности; повторные открытия кешируются на короткий TTL. Текст сообщений не возвращается.
- Маршруты Host: `GET /api/subagent-model-visibility/v1/state` и `GET /api/subagent-model-visibility/v1/history?childId=<id>`. Оба требуют авторизованного владельца; history-маршрут отвечает `{ "ok": true, "current": { "provider": "...", "model": "..." } }` или `current: null`.

## Разработка

```bash
node --check lib/index.js && node --check lib/history.js && node --check lib/client.js
node --test test/client.test.mjs test/desktop-route.test.js test/history-route.test.js
```

## Благодарности и лицензия

MIT — см. [LICENSE](https://github.com/mngerasimenko/dsh-subagent-model-info/blob/main/LICENSE). Форк [`AGSQ11/dsh-subagent-model-visibility`](https://github.com/AGSQ11/dsh-subagent-model-visibility) 0.1.3 (MIT). Наблюдение за запросами модели сохранено; DOM-декораторы заменены публичным слотом session-panel.
