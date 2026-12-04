# dsh-gost — плагин проверки решений по ГОСТ/СТО

**Плагин — основная цель проекта.** `dsh-gost` превращает DeepSeek Harness в
ассистента соответствия стандартам: агент проверяет документ (отчёт, решение)
по ГОСТ/СТО и возвращает вердикты «статус / цитата / комментарий», индексирует
нормативную базу и следит за контрактом собственного кода. Под капотом — ядро
RAG-графа на [LangGraph](https://langchain-ai.github.io/langgraph/) (папка
`rag/` этого репозитория): 25 нод, три канала поиска (векторный / дословный /
графовый по фактам), стражи на событиях графа.

**Работает офлайн, из коробки, без API-ключей** — все внешние службы
(эмбеддер, LM-агенты, реранкер) подключаются через коннекторы и по умолчанию
заменены детерминированными заглушками. Модель проверки настраивается потом
панелью «ГОСТ» на любом OpenAI-совместимом API.

## Установка

```bash
dsh plugin --profile web add 'github:simadude/rag-gost-prototype#path:/dsh-gost'
```

- **через GUI** (без терминала): правая панель → **Плагины** → установить по
  спецификации `github:simadude/rag-gost-prototype#path:/dsh-gost`;
- **фиксированная версия** (по тегу):
  `dsh plugin --profile web add 'github:simadude/rag-gost-prototype#v0.4.0&path:/dsh-gost'`.

CLI DSH пересылает команду pnpm в каталог профиля и сам добавляет бандл в
`dsh.profile.bundles`. Пути воркспейса с ядром (`workspaceRoot`, `pythonPath`)
задаются в пользовательском слое профиля — см. конфиг
[`dsh-gost/cordis.patch.yml`](dsh-gost/cordis.patch.yml).

Первые шаги после установки — всё из вкладки **«ГОСТ»** правой панели:

1. **Нормативы в базе** → «Добавить норматив» (ГОСТ/СТО в `.txt .md .pdf .docx .djvu`) → переиндексация;
2. **Модель проверки** → «Настроить» (`base_url`, `model`, `api_key` — любой OpenAI-совместимый API, например Ollama `http://127.0.0.1:11434`);
3. в чате: *«Проверь файл `…` по ГОСТ 2.105»* — агент запустит `gost_check` и вернёт вердикты с цитатами и отчёт.

## Что даёт плагин

| Инструмент | Назначение |
|---|---|
| `gost_check` | сквозная проверка решения через граф; честный маркер `execution: stub\|live`; вердикты с цитатами, Markdown-отчёт |
| `gost_contract_check` | read-only проверка контракта: нода = папка = класс, порты, запрет БД/таймеров в нодах |
| `gost_run` / `gost_runs` / `gost_resume` | прогон маршрута/умения/ноды, журнал прогонов (переживает перезапуск), продолжить прошлую проверку |
| `gost_capabilities` | «умеет ли система X» — самознание проекта по реестру нод и умений |
| `gost_providers` | честный статус внешнего контура: LM, эмбеддер, векторная БД, база знаний |
| `gost_guard_report` | вердикты стражей графа (сборка, маршруты) |
| умения DSH | `gost-index-corpus`, `gost-refresh-freshness`, `gost-add-node` |
| страж мутаций | `deny` только на необратимое удаление/перемещение/затирание кода проекта |
| `/gost-check` | та же проверка контракта из чата |
| вкладка «ГОСТ» | статус, провайдеры, находки контракта, журнал; загрузка файлов и настройка модели мышью |

Подробности и требования — в [`dsh-gost/README.md`](dsh-gost/README.md).

## Скриншоты

<p align="center">
  <img src="docs/screenshots/panel-gost.png" width="55%" alt="Вкладка «ГОСТ»: модель проверки, нормативная база, загрузка решения">
</p>
<p align="center"><sub>Вкладка «ГОСТ»: модель проверки, нормативная база, «Проверить решение»</sub></p>

<p align="center">
  <img src="docs/screenshots/panel-status.png" width="55%" alt="Служебная секция: ноды графа, внешний контур">
</p>
<p align="center"><sub>Служебная секция: ноды графа, умения, статус внешнего контура</sub></p>

<p align="center">
  <img src="docs/screenshots/report-verdicts.png" width="85%" alt="Отчёт проверки: вердикты статус / цитата / комментарий">
</p>
<p align="center"><sub>Отчёт проверки: сводный статус и вердикты «статус / цитата / комментарий»</sub></p>

## Структура репозитория

```
dsh-gost/  — DSH-плагин (основной продукт): host, client, мост, умения,
             панель «ГОСТ», тесты (см. dsh-gost/README.md)
rag/       — ядро: граф LangGraph, который исполняет плагин
docs/      — конституция, карта нод, регламент тестирования, схема графа
```

## Ядро отдельно (без DSH)

Граф можно запускать и руками — тем же кодом, что исполняет плагин.

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt

# 1. Индексация демо-корпуса через граф (заглушки: без сети и без GPU)
RAG_EMBEDDER=stub RAG_LM_PROVIDER=stub \
  .venv/bin/python rag/run_index.py --source rag/tests/data/corpus/

# 2. Проверка демо-решения через маршрут check → Markdown-отчёт
RAG_EMBEDDER=stub RAG_LM_PROVIDER=stub \
  .venv/bin/python rag/run_check_demo.py rag/tests/data/solution-demo.txt

# 3. Батарея тестов (31 проверка: модули → умения → маршруты графа)
.venv/bin/python rag/run_tests.py

# Доказательство «ничего вне LangGraph» (5 линий: AST, Pregel, стражи)
.venv/bin/python rag/prove_langgraph.py
```

Отчёт появится в `rag/var/reports/report-<имя_прогона>.md`.

## Ядро на «настоящей» начинке

Все внешние службы переключаются переменными окружения — ноды не меняются
(критерий коннекторов: смена бэкенда «щелчком»).

| Служба | Переменные | По умолчанию |
|---|---|---|
| Векторная БД | `RAG_VECTOR_DB=sqlite`, `RAG_SQLITE_PATH=…` | `sqlite` (WAL) |
| База знаний | `RAG_KNOWLEDGE_DB=sqlite`, `RAG_KNOWLEDGE_PATH=…` | `sqlite` |
| Эмбеддер | `RAG_EMBEDDER=llamacpp`, `RAG_EMBEDDER_URL=http://127.0.0.1:8912` | `stub` |
| LM-провайдер (агенты) | `RAG_LM_PROVIDER=openrouter`, `RAG_LM_MODEL=…`, `RAG_LM_API_KEY=…` | `stub` |
| Реранкер | `RAG_RERANKER=llamacpp`, `RAG_RERANKER_URL=http://127.0.0.1:8915` | `stub` |

Эмбеддер и реранкер — локальные модели через
[llama.cpp](https://github.com/ggml-org/llama.cpp) `llama-server`:

```bash
llama-server -m Qwen3-Embedding-4B-Q8_0.gguf --embedding --port 8912 -c 32768 -ngl 99
llama-server -m Qwen3-Reranker-4B.Q8_0.rerank.gguf --reranking --port 8915 -c 8192 -ngl 99
```

Для Qwen3-Reranker GGUF должен содержать классификационную голову
(`cls.output.weight`), метки классов и rerank-шаблон — см. рецепт
`conversion/qwen.py` в поставке llama.cpp. Разбор PDF требует `pdftotext`
(poppler-utils); DOCX — stdlib.

Пример проверки реального отчёта ядром:

```bash
RAG_VECTOR_DB=sqlite RAG_SQLITE_PATH=rag/var/vectors.db \
RAG_KNOWLEDGE_DB=sqlite RAG_KNOWLEDGE_PATH=rag/var/knowledge.db \
RAG_EMBEDDER=llamacpp RAG_EMBEDDER_URL=http://127.0.0.1:8912 \
RAG_RERANKER=llamacpp RAG_RERANKER_URL=http://127.0.0.1:8915 \
RAG_LM_PROVIDER=openrouter RAG_LM_MODEL=z-ai/glm-5.3-flash RAG_LM_API_KEY=… \
RAG_RETRIEVE_TOP_K=50 RAG_RERANK_TOP_K=3 \
  .venv/bin/python rag/run_check_demo.py <решение.pdf> \
  --target <подстрока имени целевого СТО/ГОСТа> --run-id my-check
```

Фильтр `--target` ограничивает проверку выбранными нормативами; у каждого
чанка решения реранкер отбирает свои ближайшие пункты, агент проверки
возвращает вердикт с дословной цитатой (цитаты, которых нет во фрагменте,
бракуются — анти-галлюцинация).

## Документация

- [`dsh-gost/README.md`](dsh-gost/README.md) — плагин: установка, конфиг, панель, ограничения;
- `docs/constitution.md` — принципы системы (исполнение только в графе, порты, отличимость);
- `docs/node-map.md` — карта 25 нод, маршруты check/index/refresh/status, ходки к провайдерам;
- `docs/testing.md` + `docs/testing-report.md` — регламент и сводные результаты;
- `docs/diagram.png` / `docs/diagram.mmd` — схема графа.

## Статус

Плагин: инструменты агента, страж мутаций, умения, журнал прогонов, панель —
работают. Ядро: индексация с извлечением фактов, три канала поиска, реранкинг,
агентная проверка с вердиктами и цитатами, Markdown-отчёты, полный тестовый
контур. Каркасные заглушки ядра: `measure_quality` (нужна эталонная разметка),
`handle_followup` (нужен интерактив), разрешение конфликтов вердиктов,
PDF-рендер отчёта.
