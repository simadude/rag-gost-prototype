# Автостенд `dsh-gost` (P17) — `dsh-gost/tests/`

> Владелец: **test-stand**. Зона записи — только `dsh-gost/tests/**`
> (`package.json`, `lib/**`, `python/**`, `project/**` — владельцы других задач).
> Запуск: `node dsh-gost/tests/run.mjs` (без `npm test`: строку в
> `package.json` добавляет lead). Отдельные половины запускаются сами.

---

## 1. Что проверяется

Стенд разбит на три независимые половины; агрегатор `run.mjs` собирает их в
один прогон и один SUMMARY.

| Половина | Файл | Что | Кейсов |
|---|---|---|---|
| страж мутаций | `unit-guard.mjs` | 16 кейсов `docs/audit/gap-analysis.md` Прил. A.2 (ожидания — **после ремонта 0.2.0**) + расширения конституции (bash -c, cd, флаги, /tmp, heredoc) + 8 write/edit + 4 поведения (другие инструменты, журнал, выключенный флаг) | 36 |
| node-стенд плагина | `stand-nodes.mjs` + `lib/real-cordis.mjs` | фейковый `ctx` (Cordis-подобный) и настоящий `@deepseek-ai/cordis`: регистрации, `resolveConfig` через поведение, команда `/gost-check`, инструменты на временном воркспейсе, P2 (compact/detail, AST-классы, маршрут), P3 (`gost_guard_report`, `gost_run`, `project-graph`), манифест, разгрузка без утечек (+2 кейса cordis: load/dispose) | 45 + 2 |
| python-инъекции и мост | `lib/injections.py` | `project/` копируется в `/tmp` (`rsync`-эквивалент без `var/__pycache__`), каждая инъекция — в своей свежей копии; мост `python/rag_bridge.py` запускается с `RAG_GOST_WORKSPACE=<копия>`, `PYTHONDONTWRITEBYTECODE=1` | 29 |
| (чужой, подключается) | `unit-tools.mjs` (lead) | инструменты/маршруты на настоящем cordis — агрегатор берёт его экспорт `results_forStand` | 21 |

**Итого в агрегаторе — 154 кейса** (последний прогон 02.12: passed=125
failed=0 skipped=11; ~15 с).

## 2. Как запускать

```bash
node dsh-gost/tests/run.mjs                 # всё, итог + FAIL + SKIP
node dsh-gost/tests/run.mjs 2>/dev/null     # только stdout (кейсы + SUMMARY)

# отдельные половины
node dsh-gost/tests/unit-guard.mjs          # 36 кейсов стража
node dsh-gost/tests/stand-nodes.mjs         # node-стенд плагина
node dsh-gost/tests/unit-tools.mjs          # 21 кейс (lead)
.venv/bin/python3 dsh-gost/tests/lib/injections.py <воркспейс> <бандл> <python> /tmp/gost-stand-inj
```

Переменные окружения:

| Переменная | Смысл |
|---|---|
| `GOST_STAND_PYTHON` | python моста (по умолчанию `.venv/bin/python3` воркспейса, иначе `python3`) |
| `GOST_STAND_SKIP_PYTHON=1` | только node-половина |
| `GOST_STAND_QUIET=1` | не печатать PASS-кейсы (FAIL/SKIP и SUMMARY остаются) |
| `GOST_STAND_SCAN=1` | записать `docs/audit/stand-report.md` (вне зоны — только по просьбе lead) |
| `GOST_STAND_DEBUG=1` | при SKIP-кейсе печатать все находки моста (stderr) |
| `GOST_STAND_CORDIS` | путь к `cordis/lib/index.js`, если DSH установлен нестандартно |

Код возврата `run.mjs`: `0` — FAIL нет; `1` — есть FAIL. **SKIP — не провал**:
это правило, чья задача плана ещё не закрыта (в деталях `SKIP-until(Pn)`), а
не подгонка под баг.

Вывод: строка на кейс (`PASS|FAIL|SKIP <id> <название> — деталь`), затем

```
SUMMARY: passed=N failed=N skipped=M
  node:   passed=… failed=… skipped=… (… кейсов)
  python: passed=… failed=… skipped=… (… кейсов)
```

и списки FAIL/SKIP. Агрегатор предупреждает в stderr, если число кейсов в
половине не совпало с ожидаемым (`EXPECTED_*` в `run.mjs`) — это признак
«кейс добавили/убрали, а ожидание не поправили».

## 3. Почему так, а не иначе

### 3.1 Принципы

1. **Ожидания — по конституции и плану, не по текущему коду.** Если код не
   соответствует (найдено расхождение) — кейс FAIL с `file:line` в отчёте, а не
   «подогнанный» PASS. Где правило в разработке у другого владельца — SKIP с
   маркером задачи (`SKIP-until(P4)`), чтобы при её закрытии кейс стал PASS сам.
2. **Ничего не пишем в настоящее `project/`.** Каждая инъекция — в своей
   свежей копии под `/tmp/gost-stand-<pid>/python/<case>/`; настоящий проект
   читается только read-only (мост `contract-check`) или через граф с записью
   в `project/var` (P3-прогоны «check»/«skill» создают `var/`-артефакты — это
   штатное поведение прогона, как у `run_tests.py`).
3. **Чужой прогон не мешает.** В копии дерево может содержать ноды-фикстуры
   другого стенда (`dup_*`, `db_user`…): мост вызывается с
   `exclude_stand_fixtures`, и такие ноды исключаются из находок/счётчиков.
   Исключаются только одноразовые имена (`_STAND_FIXTURES`), короткие
   бытовые (`foo`, `shorty`, `utils`) — нет: если нода появилась в дереве,
   кейс обязан это увидеть.
4. **Уборка только своего.** Временные каталоги — `/tmp/gost-stand-*`
   (уникальные на прогон); удаляются по выходу. Брошенные песочницы прежних
   прогонов (`/tmp/gost-stand-<pid>`, `-nodes-<pid>`) убираются только если
   процесса с таким PID уже нет. Каждый путь проверяется явно (родитель —
   `/tmp`, имя по шаблону).
5. **Плагин и проект — разные ответственные.** «Плагин сломан» (FAIL) и
   «проект не собирается из-за правимого сейчас ядра/доков» (SKIP-until(P13e))
   различаются: тест `project-graph` и хелперы `gr()/grRun()` дают SKIP, а не
   винят плагин.

### 3.2 Страж: почему часть кейсов A.2 «allow», а не «deny»

Приложение A.2 gap-analysis фиксирует факт **старой** версии (0.1.0), где
контрактные нарушения приводили к deny по тексту команды. После ремонта
0.2.0 решение пользователя: **deny — только необратимое** (удаление/
перемещение/затирание кода проекта). Поэтому ожидания стенда:

| Кейс A.2 | В аудите | В стенде | Почему |
|---|---|---|---|
| `write core/data_object.py`, `core/guards.py`, `providers/*` | fail (ложное) | PASS = allow | ремонт 0.2.0: правка ядра легальна |
| `write project/foo/foo.py` с `description="short"`, `from sqlite3 import` | ALLOW (пропуск) | PASS = allow guard'ом; контракт ловится `tools/post-execute` (кейс `post-context`) | deny не про контракт |
| `bash rm -rf /tmp/gap-ws/project/foo` | fail (ложное, path-blind) | PASS = deny | это реальная нода проекта (путь внутри `project/`) |
| `bash rm -rf /tmp/project-old` | fail (ложное) | PASS = allow | вне проекта |
| `cat > … <<EOF import sqlite3` | ALLOW (обход) | PASS = allow, но после правки — автопроверка включает файл | heredoc — это код; ловится постфактум |
| `write project/foo/__init__.py`, `sub/bar.py` с `sqlite3` | ALLOW (обход) | PASS = allow + `post-execute` видит файл (в папке ноды `nodeNameForPath` → null, но bash/edit проверка идёт по всему дереву) | как выше |

Кейс `rm --recursive --force` (длинные флаги) — **найденный реальный баг**
`lib/index.js:256` («только короткие флаги»): эквивалент `rm -rf` проходил.
Воспроизведение: `unit-guard.mjs`, кейс `guard-A2-08`.

### 3.3 Node-стенд

- **Фейковый ctx** (`lib/fake-ctx.mjs`) повторяет метод `ctx.effect/on/inject/
  get` по контракту Cordis 4.1.0 (`effect`-генератор: первый yield — регистрация,
  второй — вход в шину; `on(..., {prepend})` — первым; `inject` срабатывает,
  когда сервис появляется). `emitWaterfall` эмулирует `tools/pre|post-execute`.
- **Настоящий cordis** (`lib/real-cordis.mjs`): если `@deepseek-ai/cordis` есть
  в установке DSH — плагин грузится через `Context.plugin()`, сервисы —
  наследники `Service` (как в пакетах DSH), затем разгрузка обязана снять
  каждый зарегистрированный инструмент/секцию/команду. Нет cordis — SKIP с
  причиной.
- **Набор инструментов — в одном месте**: `EXPECTED_TOOLS` в
  `stand-nodes.mjs`. Проверяется «все ожидаемые есть, лишних нет» — добавляя
  инструмент (P6/P9), допишите его туда, а не ломайте `deepEqual`.
- **P3-кейсы работают на настоящем дереве** (аналог `run_tests.py --level 3`):
  `guard-report` сверяется по форме и смысловым инвариантам
  (`counts.build` не меняется от прогона, `route=none` не прогоняет, `compact`
  ≤ `full`, прогон маршрута `check` — 19 нод), а не по «точным числам» аудита.

### 3.4 Python-стенд

- Инъекции работают **на AST-подобной логике моста**: для кейсов A/B/J/owner
  создаются одноразовые папки; фикстуры наследуют **текущий базовый класс
  модулей** (сейчас `BaseDbAccessModule` — наследник `BaseModule`).
- Кейс `K` (scope=docs) проверяется по `checked.scope`: мост должен честно
  сказать, какой набор проверок выполнен. Другое поведение scope — SKIP-until(P4).
- `R3` (дубль с двойным пробелом) и `D` (дословный) — обе ловятся
  `rule=distinctness`; `R3-live` следит, что живое дерево **без** дублей.

## 4. Что должно стать PASS после закрытия задач плана

| Задача | Кейсы, которые сейчас SKIP | Файл |
|---|---|---|
| **P4** (полнота contract-check) | `A` (нода в чужой папке), `B` (имя ≠ папке), `L` (SKILLS.chain), `M` (observe/pace), `K` (scope=docs) | `lib/injections.py` |
| **P13** (core-dev: правила ядра) | `I` (запрещённое имя), `J` (два класса), `3` (тип порта), `P13c-owner` (владение полем) | `lib/injections.py` |
| **P13e** (сверка доков) | `project-graph` (граф собирается), и P3-кейсы при сборке графа | `stand-nodes.mjs` |
| **P5** (`gost_check.domain`) | `tools-present` (общий агрегат) | `stand-nodes.mjs` |
| **P6** (`gost_runs`/`gost_resume`) | `tools-present`, `EXPECTED_TOOLS` | `stand-nodes.mjs` |
| **P11** (авторизация маршрутов) | `pkg-route-auth` | `stand-nodes.mjs` |
| **P9** | `tools-present` (после добавления `gost_providers` в `EXPECTED_TOOLS`) | `stand-nodes.mjs` |

## 5. Найденные стендом реальные расхождения (на 02.12)

| # | Где | Что | Кейс |
|---|---|---|---|
| 1 | `dsh-gost/lib/index.js:256` (до фикса) | страж не видел `rm --recursive/--force` — эквивалент `rm -rf` проходил; **исправлено владельцем** | `guard-A2-08` |
| 2 | `dsh-gost/python/rag_bridge.py` (`str.title()` у `_expected_class_name`) | папка `x2y_test` → ожидался класс `X2YTest`, а `node_loader` требует `X2yTest` — ложный fail; **исправлено владельцем** | `H` |
| 3 | `lib/index.js` (старый страж) | `D`/`R3` (дубли описаний) не ловились нормализацией `\s+`; **исправлено** | `D`, `R3` |
| 4 | `project/core/*` (P13d, промежуточное) | граф не собирался: «владелец поля ≠ node-map.md» — весь `gost_run`/`gost_guard_report` недоступен; исправлено core-dev | `project-graph` |

Остальные FAIL-кейсы на момент последнего прогона: **нет**.

## 6. Ограничения стенда (честно)

- Настоящий DSH-GUI не запускается: host-проверки — на фейковом ctx и
  настоящем cordis; живые маршруты/панель — P16 (приёмка).
- `timeoutMs` проверяется только у `gost_check` (у остальных не объявлен —
  это допустимо: они быстрые, а `runTimeoutMs` моста действует сверху).
- P3-кейсы делают реальный прогон графа и пишут в `project/var/`
  (отчёты прогонов) — это поведение продукта, не стенда.
