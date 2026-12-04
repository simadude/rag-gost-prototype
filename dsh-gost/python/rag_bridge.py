"""Мост dsh-gost → ядро проекта: единый JSON-контракт поверх графа.

Контракт: `rag_bridge.py <command> '<json>'` — **только JSON в stdout**;
ошибки — JSON в stderr; коды возврата: 0 успех, 1 сбой, 2 злоупотребление
(нет команды / битый payload). Запускается Host-плагином (lib/index.js)
интерпретатором `.venv` проекта; cwd — корень воркспейса.

Всё исполнение — поверх графа (конституция п.11): команды `check` /
`capabilities` идут через `core.graph_runtime.invoke_main` (те же точки
входа, что и CLI), контрактные проверки — read-only (импорт `DataObject` /
`PORT_TYPES` и AST-разбор без исполнения нод). Бизнес-логика не
дублируется — плагин это обёртка, не вторая реализация.

Версия 0.2.0: `contract-check` понимает scope (all|nodes), находки несут
`file`/`line`; статус провайдеров берёт дефолты фабрик `providers/*`, а не
«memory»; `check` отдаёт `execution: "stub"|"live"`, чтобы заглушки не
принимали за проверку.
"""
from __future__ import annotations

import ast
import contextlib
import io
import json
import os
import sys
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent
BUNDLE_ROOT = BRIDGE_DIR.parent
WORKSPACE = Path(os.environ.get("RAG_GOST_WORKSPACE") or BUNDLE_ROOT.parent)
PROJECT_DIR = WORKSPACE / "project"
DOCS_NODE_MAP = WORKSPACE / "docs" / "node-map.md"

if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

_SKIP_DIRS = {"core", "providers", "tests", "var", "__pycache__", ".venv"}
# Ноды-фикстуры тестового стенда (dsh-gost/tests): их дубли — часть
# инъекции, проверка живого дерева должна их пропускать (exclude_stand_fixtures).
_STAND_FIXTURES = {
    "shorty", "widget", "other-thing", "db_user", "db_from", "sleepy_node",
    "x2y_test", "badthing", "goodnode", "nodename_mismatch", "widget2",
    "dup_spaced",
}
_DB_MODULES = ("sqlite3", "psycopg2")


# ------------------------------------------------------------------ providers
_PROVIDERS_ENV_FILE = PROJECT_DIR / "var" / "providers.env"


def _provider_env() -> dict[str, str]:
    """Конфиг провайдеров проекта: process-env DSH + project/var/providers.env.

    Файл (KEY=VALUE построчно, `#` — комментарий) перекрывает только `RAG_*`;
    так переключение контура не требует перезапуска DSH и не трогает его env.
    """
    values = dict(os.environ)
    if _PROVIDERS_ENV_FILE.is_file():
        for raw in _PROVIDERS_ENV_FILE.read_text(encoding="utf-8").splitlines():
            line = raw.split("#", 1)[0].strip()
            if not line or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            if key.startswith("RAG_"):
                values[key] = value.strip().strip('"').strip("'")
    return values


def _apply_provider_env() -> dict[str, str]:
    """Применить `project/var/providers.env` к окружению перед прогоном графа.

    Здесь был разрыв в честности: файл читался только для отчёта, а прогон шёл
    по env процесса. Панель показывала «провайдер = X», переключатель писал
    файл — и ничего не менялось до перезапуска DSH. Теперь значения из файла
    реально попадают в `os.environ` (перекрывают env процесса, как и обещает
    `gost_providers`), поэтому смена контура действует со следующего прогона.

    Возвращает только применённые пары `RAG_*` (для журнала и ответа).
    """
    applied: dict[str, str] = {}
    if not _PROVIDERS_ENV_FILE.is_file():
        return applied
    for raw in _PROVIDERS_ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key.startswith("RAG_"):
            continue
        applied[key] = value.strip().strip('"').strip("'")
    os.environ.update(applied)
    return applied


def _providers() -> dict:
    """Честный статус внешнего контура: env процесса + дефолты фабрик проекта.

    Раньше здесь стояли «memory/memory», хотя `providers/stores.py` по умолчанию
    открывает SQLite — панель врала. Теперь дефолты совпадают с фабриками,
    а поле `source` говорит, откуда значения.
    """
    env = _provider_env()
    var_dir = PROJECT_DIR / "var"
    return {
        "lm": {
            "provider": env.get("RAG_LM_PROVIDER", "stub"),
            "model": env.get("RAG_LM_MODEL") or None,
            # OpenAI-совместимый коннектор: адрес API (base_url); legacy
            # RAG_LM_URL читается как он же — это тот же протокол.
            "url": env.get("RAG_LM_BASE_URL") or env.get("RAG_LM_URL") or None,
        },
        "embedder": {
            "provider": env.get("RAG_EMBEDDER", "stub"),
            "model": env.get("RAG_EMBEDDER_MODEL") or None,
            # OpenAI-совместимый эмбеддер ходит по тому же адресу, что и модель,
            # если отдельный не задан (один шлюз на всё).
            "url": (env.get("RAG_EMBEDDER_BASE_URL") or env.get("RAG_EMBEDDER_URL")
                    or env.get("RAG_LM_BASE_URL") or None),
        },
        "vector_db": {
            "provider": env.get("RAG_VECTOR_DB", "sqlite"),
            "path": env.get("RAG_SQLITE_PATH") or str(var_dir / "vectors.db"),
        },
        "knowledge_db": {
            "provider": env.get("RAG_KNOWLEDGE_DB", "sqlite"),
            "path": env.get("RAG_KNOWLEDGE_PATH") or str(var_dir / "knowledge.db"),
        },
        "source": "process-env",
        "note": (
            "значения из env процесса DSH, дефолты совпадают с фабриками providers/*; "
            "доступность служб не проверялась"
        ),
    }


def _execution(providers: dict) -> str:
    """Состояние LM-контура: `stub | live | broken`.

    - `stub` — коннектор-заглушка: вердикты черновые, а не проверка;
    - `broken` — контур настроен, но служба отвечает отказом (ключ не принят,
      адрес недоступен): прогон упадёт, и показывать «live» было бы ложью;
    - `live` — настроено и служба отвечает (или health не проверялся).
    """
    lm = providers.get("lm") or {}
    if (lm.get("provider") or "stub") == "stub":
        return "stub"
    health = lm.get("health") or {}
    if health.get("ok") is False:
        return "broken"
    return "live"



# ------------------------------------------------------------------ домен (P5)
def _corpus_domains() -> list[str]:
    """Домены документов в индексе: папка первого уровня под папкой корпуса.

    Домен = область нормирования (пожарная безопасность / строительство /
    пищевая…), задаётся структурой корпуса: `<корпус>/<домен>/<файл>`.
    Колонка `domain` в чанках заполняется при индексации, если домен известен;
    без структуры доменов считаем один — "общий".
    """
    domains: set[str] = set()
    env_sources = os.environ.get("RAG_CORPUS_DIRS", "")
    roots = [Path(part) for part in env_sources.split(os.pathsep) if part.strip()]
    roots += [PROJECT_DIR / "var" / "corpus", PROJECT_DIR / "tests" / "data" / "corpus"]
    for root in roots:
        if not root.is_dir():
            continue
        for child in root.iterdir():
            if child.is_dir():
                domains.add(child.name)
    return sorted(domains) or ["общий"]


def _domain_ambiguity(domain: str | None) -> dict | None:
    """При нескольких доменах в корпусе домен обязателен — иначе переспрос."""
    domains = _corpus_domains()
    if domain or len(domains) <= 1:
        return None
    return {
        "question": "В корпусе несколько областей нормирования — уточните домен",
        "kind": "domain",
        "options": domains,
    }


def _run_quiet(invoke, data, mode):
    """Прогон графа с перехватом stdout: ноды печатают по-русски в stdout,
    а контракт моста — «только JSON в stdout». Печать нод не теряется:
    уходит в stderr моста (диагностика), JSON остаётся чистым."""
    captured = io.StringIO()
    with contextlib.redirect_stdout(captured):
        result = invoke(data, mode=mode)
    printed = captured.getvalue().strip()
    if printed:
        print(f"[bridge] вывод нод маршрута {mode}:\n{printed}", file=sys.stderr)
    return result


# ------------------------------------------------- компактный режим (P2)
_COMPACT_VERDICTS = 5
_COMPACT_FINDINGS = 5


def _detail(payload: dict) -> str:
    """Флаг сжатия ответа: «compact» (по умолчанию) или «full»."""
    return "full" if str(payload.get("detail") or "").lower() == "full" else "compact"


def _compact_check(result: dict) -> dict:
    """Сводка прогона проверки вместо полного payload (лимит контекста агента)."""
    verdicts = list(result.get("verdicts") or [])
    plan = result.get("check_plan") or {}
    metrics = result.get("metrics") or {}
    presentation = result.get("presentation") or {}
    compact = {
        "ok": result.get("ok"),
        "execution": result.get("execution"),
        "status": result.get("status"),
        "summary_verdict": result.get("summary_verdict"),
        "counts": {
            "verdicts": len(verdicts),
            "planned": metrics.get("planned", plan.get("punkts_total")),
            "checked": metrics.get("checked"),
            "coverage_ratio": metrics.get("coverage_ratio"),
        },
        "report_path": presentation.get("path"),
        "verdicts": verdicts[:_COMPACT_VERDICTS],
        "truncated": (
            f"показаны первые {_COMPACT_VERDICTS} вердикта(ов) из {len(verdicts)}; "
            "полный ответ — detail=\"full\""
            if len(verdicts) > _COMPACT_VERDICTS
            else None
        ),
        "followup_answer": result.get("followup_answer") or None,
        "errors": result.get("errors") or [],
        "providers": {
            "lm": (result.get("providers") or {}).get("lm"),
            "note": (result.get("providers") or {}).get("note"),
        },
    }
    return compact


def _compact_contract(result: dict) -> dict:
    findings = list(result.get("findings") or [])
    # fail никогда не теряются: компактный срез — только по warn/info.
    fails = [f for f in findings if f.get("level") == "fail"]
    others = [f for f in findings if f.get("level") != "fail"]
    shown = findings[: _COMPACT_FINDINGS]
    return {
        "ok": result.get("ok"),
        "scope": result.get("scope"),
        "fail": result.get("fail", 0),
        "warn": result.get("warn", 0),
        "checked": result.get("checked"),
        "findings": fails + others[:_COMPACT_FINDINGS],
        "truncated": (
            f"показаны все {len(fails)} fail + первые {_COMPACT_FINDINGS} остальных из {len(others)}; "
            "полный ответ — detail=\"full\""
            if len(others) > _COMPACT_FINDINGS
            else None
        ),
        "discrepancies": result.get("discrepancies"),
    }



# --------------------------------------------------------------- gost_providers
def _http_ready(url: str, timeout: float = 1.5) -> dict:
    """Жива ли служба: GET <url> (любой HTTP-ответ = жива), сеть только из моста."""
    if not url:
        return {"ok": None, "reason": "URL не задан"}
    import urllib.error
    import urllib.request

    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            return {"ok": True, "http": response.status}
    except urllib.error.HTTPError as exc:
        return {"ok": True, "http": exc.code, "reason": "служба отвечает (HTTP-ошибка — норма для health-пробы)"}
    except Exception as exc:  # noqa: BLE001 - недоступность службы — это данные
        return {"ok": False, "reason": f"{type(exc).__name__}: {exc}"}


_HEALTH_CACHE: dict[tuple[str, str, str], tuple[float, dict]] = {}
_HEALTH_TTL_SECONDS = 10.0


def _lm_health(url: str, api_key: str = "", timeout: float = 2.0) -> dict:
    """Health LM с коротким кешем: панель дёргает снимок чаще, чем нужна проба."""
    import hashlib
    import time

    stamp = hashlib.sha256(f"{url}|{api_key}".encode()).hexdigest()[:16]
    cached = _HEALTH_CACHE.get(("lm", url, stamp))
    now = time.monotonic()
    if cached and now - cached[0] < _HEALTH_TTL_SECONDS:
        return cached[1]
    result = _lm_health_probe(url, api_key, timeout)
    _HEALTH_CACHE[("lm", url, stamp)] = (now, result)
    return result


def _lm_health_probe(url: str, api_key: str = "", timeout: float = 2.0) -> dict:
    """Жива ли модель: `GET <base>/models` — адрес и ключ приняты?

    Проверять чат-эндпоинт GET-ом бессмысленно (он отвечает 405 и «живой» вид
    получают даже мёртвые ключи). Список моделей — стандартная проба
    OpenAI-совместимых служб; 401/403 — честный «ключ не принят».
    """
    import urllib.error
    import urllib.request

    probe = url
    try:
        from providers.lm_provider import normalize_base_url

        probe = normalize_base_url(url)[: -len("/chat/completions")] + "/models"
    except Exception:  # noqa: BLE001 - кривой адрес: проверим как есть
        probe = url
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    try:
        with urllib.request.urlopen(
            urllib.request.Request(probe, headers=headers), timeout=timeout
        ) as response:
            body = response.read(2000).decode("utf-8", "replace")
            models: list[str] = []
            try:
                models = [str(m.get("id")) for m in (json.loads(body).get("data") or [])][:8]
            except Exception:  # noqa: BLE001 - список моделей не обязателен
                pass
            return {"ok": True, "http": response.status, "url": probe, "models": models}
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            return {"ok": False, "http": exc.code, "url": probe,
                    "reason": "ключ не принят службой"}
        if exc.code in (404, 405):
            return {"ok": None, "http": exc.code, "url": probe,
                    "reason": "служба отвечает, список моделей не отдаёт"}
        return {"ok": True, "http": exc.code, "url": probe, "reason": "служба отвечает"}
    except Exception as exc:  # noqa: BLE001 - недоступность службы — это данные
        return {"ok": False, "url": probe, "reason": f"{type(exc).__name__}: {exc}"}


def _store_health() -> dict:
    """Векторная БД и база знаний: фабрики проекта, счёт и режим журнала."""
    out: dict = {}
    try:
        from providers.stores import get_vector_store

        store = get_vector_store()
        info = {"provider": getattr(store, "backend", type(store).__name__), "ok": True}
        try:
            info["vectors"] = int(store.count())
        except Exception as exc:  # noqa: BLE001
            info["vectors_error"] = f"{type(exc).__name__}: {exc}"
        journal = getattr(store, "journal_mode", None)
        if callable(journal):
            try:
                info["journal_mode"] = journal()
            except Exception:  # noqa: BLE001
                pass
        path = getattr(store, "path", None)
        if path:
            info["path"] = str(path)
        out["vector_db"] = info
    except Exception as exc:  # noqa: BLE001
        out["vector_db"] = {"ok": False, "reason": f"{type(exc).__name__}: {exc}"}
    try:
        from providers.stores import get_knowledge_base

        kb = get_knowledge_base()
        info = {"provider": getattr(kb, "backend", type(kb).__name__), "ok": True}
        try:
            info["facts"] = int(kb.count_facts())
        except Exception as exc:  # noqa: BLE001
            info["facts_error"] = f"{type(exc).__name__}: {exc}"
        path = getattr(kb, "path", None)
        if path:
            info["path"] = str(path)
        out["knowledge_db"] = info
    except Exception as exc:  # noqa: BLE001
        out["knowledge_db"] = {"ok": False, "reason": f"{type(exc).__name__}: {exc}"}
    return out


def cmd_providers(payload: dict) -> dict:
    """Честный статус внешнего контура: конфиг (env+providers.env) и доступность.

    Ключевое отличие от прошлой версии: `ok` — это факт (служба отвечает / БД
    открывается и считает), а не догадка по env. При `stub` контур честно
    помечен `ok: null` («не проверялся»).
    """
    env = _provider_env()
    providers = _providers()
    health = _store_health()
    lm_url = env.get("RAG_LM_BASE_URL") or env.get("RAG_LM_URL") or ""
    lm_live = env.get("RAG_LM_PROVIDER", "stub") != "stub"
    providers["lm"]["health"] = (
        _lm_health(lm_url, env.get("RAG_LM_API_KEY", ""))
        if lm_live else {"ok": None, "reason": "модель не подключена (заглушка)"}
    )
    emb_url = (env.get("RAG_EMBEDDER_BASE_URL") or env.get("RAG_EMBEDDER_URL")
               or env.get("RAG_LM_BASE_URL") or "")
    emb_provider = env.get("RAG_EMBEDDER", "stub")
    emb_live = emb_provider != "stub"
    if not emb_live:
        providers["embedder"]["health"] = {
            "ok": None,
            "reason": ("эмбеддер не подключён (заглушка): поиск по смыслу работает на "
                       "заглушке — после настройки модели переиндексируйте корпус"),
        }
    elif emb_provider == "openai":
        providers["embedder"]["health"] = _lm_health(
            emb_url, env.get("RAG_EMBEDDER_API_KEY") or env.get("RAG_LM_API_KEY", "")
        )
    else:
        providers["embedder"]["health"] = _http_ready(emb_url)
    second = env.get("RAG_EMBEDDER2_URL") or ""
    providers["embedder2"] = {
        "provider": env.get("RAG_EMBEDDER2", "llamacpp") if second else None,
        "url": second or None,
        "db_path": env.get("RAG_SQLITE2_PATH") or None,
        "health": _http_ready(second) if second else {"ok": None, "reason": "второй канал не подключён"},
    }
    providers["fusion"] = {"enabled": bool(second and env.get("RAG_SQLITE2_PATH"))}
    providers.update(health)
    providers["source"] = "process-env+" + (
        str(_PROVIDERS_ENV_FILE.relative_to(WORKSPACE)) if _PROVIDERS_ENV_FILE.is_file() else "defaults"
    )
    providers["note"] = "health: службы проверены GET-пробой с таймаутом; БД — фабриками проекта"
    providers["envFile"] = str(_PROVIDERS_ENV_FILE.relative_to(WORKSPACE))
    return {"ok": True, "providers": providers, "execution": _execution(providers)}


# ---------------------------------------------------------------------- check
def cmd_check(payload: dict) -> dict:
    """Сквозная проверка решения: маршрут check через граф (как run_check_demo).

    detail="compact" (по умолчанию) — сводка (лимит контекста агента);
    detail="full" — полный payload (verdicts, check_plan, metrics, trace).
    """
    detail = _detail(payload)
    # Контур (LM/эмбеддер/БД) — до прогона: провайдеры читают os.environ.
    applied_env = _apply_provider_env()
    from core.data_object import CheckRequest, DataObject
    from core.graph_runtime import invoke_main

    file_path = str(payload.get("file_path") or "").strip()
    if not file_path:
        raise ValueError("file_path обязателен")
    target_gosts = [str(t) for t in (payload.get("target_gosts") or []) if str(t).strip()]
    domain = str(payload.get("domain") or "").strip() or None
    normal_type = str(payload.get("normal_type") or "").strip() or None
    # P5: домен и тип норматива — вход проверки (профиль домена урезает перечень
    # нормативов); при нескольких доменах в корпусе и пустом выборе — честный
    # переспрос, а не догадка (TASKS-4 B3 «способ 2»).
    if domain:
        target_gosts = sorted({*target_gosts, domain})
    ambiguity = _domain_ambiguity(domain)
    if ambiguity:
        return {
            "ok": True, "status": "needs_input", "execution": _execution(_providers()),
            "question": ambiguity["question"], "kind": "domain", "options": ambiguity["options"],
            "hint": "передайте domain (один из options) и повторите проверку",
            "verdicts": [], "summary_verdict": None,
        }
    followup = str(payload.get("followup") or "")
    import uuid as _uuid

    # Каждый прогон — свой run_id (иначе все отчёты пишутся в один
    # report-plugin-check.md и журнал не различает прогоны; docs-writer #12).
    run_id = str(payload.get("run_id") or f"plugin-{_uuid.uuid4().hex[:8]}")[:80]

    data = DataObject(
        run_id=run_id,
        mode="check",
        request=CheckRequest(file_path=file_path, target_gosts=target_gosts, followup=followup),
        source_files=[file_path],
    )
    # прогон попадает в журнал прогонов (P6): gost_runs/gost_resume читают
    # артефакты с диска, а не память процесса моста.
    journal_entry = _journal_append({
        "run_id": run_id, "kind": "check", "target": "check",
        "file_path": file_path, "target_gosts": target_gosts, "followup": followup,
        "source_files": [file_path],
    })
    result = _run_quiet(invoke_main, data, "check")
    presentation = result.presentation or {}
    path_hint = presentation.get("path")
    if isinstance(path_hint, str) and Path(path_hint).is_file():
        journal_entry["report_path"] = path_hint
    _journal_update(journal_entry.id, {
        "status": result.status,
        "summary_verdict": result.summary_verdict,
        "metrics": result.metrics,
        "trace": result.trace,
        "errors": result.errors,
        "report_path": journal_entry.get("report_path"),
    })
    providers = _providers()
    out = {
        "run_id": run_id,
        "domain": domain,
        "normal_type": normal_type,
        "ok": result.status == "done",
        "status": result.status,
        "execution": _execution(providers),
        "providers": providers,
        "check_plan": result.check_plan,
        "summary_verdict": result.summary_verdict,
        "verdicts": result.verdicts,
        "metrics": result.metrics,
        "followup_answer": result.followup_answer,
        "presentation": result.presentation,
        "trace": result.trace,
        "errors": result.errors,
    }
    return out if detail == "full" else _compact_check(out)


# ------------------------------------------------------------- contract-check
_PASCAL_CACHE: dict[str, str] = {}


def _expected_class_name(node_name: str) -> str:
    """Ожидаемое имя класса — ПРАВИЛО ЗАГРУЗЧИКА, а не своё.

    `core/node_loader.node_class_name` использует `str.capitalize()` (x2y_test →
    X2yTest); раньше здесь стоял `str.title()` (X2YTest) — ложный fail на папках
    с цифрами (gap-analysis §5.2, тест H). Имя берём из загрузчика напрямую.
    """
    if node_name not in _PASCAL_CACHE:
        try:
            from core.node_loader import node_class_name
            _PASCAL_CACHE[node_name] = node_class_name(node_name)
        except Exception:  # noqa: BLE001 - ядро сломано — фолбэк на capitalize
            _PASCAL_CACHE[node_name] = "".join(part.capitalize() for part in node_name.split("_"))
    return _PASCAL_CACHE[node_name]



# Правило загрузчика: пакет ноды импортируется по `<папка>.<папка>,Py`; папки,
# где это не идентификатор Python, физически не могут стать нодой → fail.
_BANNED_NAMES = {"utils", "helpers", "misc", "common", "temp"}


def _banned_name(name: str) -> bool:
    """Запрещённые имена (module-standard §1, п.3): utils/helpers/.../node_1/module_a."""
    lowered = name.lower()
    if lowered in _BANNED_NAMES:
        return True
    import re as _re

    return bool(_re.fullmatch(r"(node|module|temp|helper|util)[_-]?\d+", lowered))


def _orphan_files() -> list[tuple[Path, str]]:
    """Ходы, которые не образуют ноду (правило 1, тесты A аудита).

    Возвращает (файл, причина). Два случая:
      1) `<папка>/<другое>.py` в папке, где уже есть нода `<папка>/<папка>.py`
         (тест A: project/foo/bar.py) — второй ход-файл не поддержан загрузчиком;
      2) папка без `<папка>/<папка>.py`, но с Python-кодом (кроме __init__/служебных).
    .py в корне project/ — законные CLI-инструменты поверх графа, не ноды.
    """
    orphans: list[tuple[Path, str]] = []
    cli_ok = ("run_", "smoke_", "test_", "prove_", "serve_", "render_", "build_", "node_status")
    for child in sorted(PROJECT_DIR.iterdir()):
        if not child.is_dir() or child.name in _SKIP_DIRS:
            continue
        own = child / f"{child.name}.py"
        py_files = [p for p in sorted(child.glob("*.py")) if p.name != "__init__.py"]
        if own.is_file():
            for path in py_files:
                if path != own:
                    orphans.append((path, "второй файл в папке ноды"))
        elif py_files and not child.name.startswith(cli_ok):
            for path in py_files:
                orphans.append((path, "папка без <папка>/<папка>.py — нодой не станет"))
    return orphans


def _port_type_mismatches(source: str) -> list[tuple[int, str, str, str]]:
    """PORT_TYPES: объявленный тип против фактического типа поля DataObject.

    PORT_TYPES['chunks'] = int, а поле chunks — список → порт сломает
    потребителя («единообразие портов», тест 3 аудита). Работает без импорта
    ядра: читает AST data_object.py (устойчиво к сломанному ядру, R6).
    """
    path = PROJECT_DIR / "core" / "data_object.py"
    if not path.is_file():
        return []
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"), "data_object.py")
    except SyntaxError:
        return []
    ann: dict[str, str] = {}
    port_entries: list[tuple[int, str, str]] = []
    for item in ast.walk(tree):
        if isinstance(item, ast.ClassDef) and item.name == "DataObject":
            for stmt in item.body:
                if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                    ann[stmt.target.id] = ast.unparse(stmt.annotation)
        # PORT_TYPES объявлен как `PORT_TYPES: dict[str, type] = {...}` — это
        # AnnAssign, а не Assign (раньше правило молчало на таких файлах).
        is_assign = (
            isinstance(item, ast.Assign) and len(item.targets) == 1
            and isinstance(item.targets[0], ast.Name) and item.targets[0].id == "PORT_TYPES"
        )
        is_ann = (
            isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name)
            and item.target.id == "PORT_TYPES"
        )
        if (is_assign or is_ann) and isinstance(item.value, ast.Dict):
            for key, value in zip(item.value.keys, item.value.values):
                if isinstance(key, ast.Constant) and isinstance(key.value, str):
                    port_entries.append((item.value.lineno, key.value, ast.unparse(value)))
    kind_of = {
        "str": "str", "int": "int", "dict": "dict", "list": "list", "CheckRequest": "class",
    }
    out: list[tuple[int, str, str, str]] = []
    for _line, port, declared in port_entries:
        annotation = ann.get(port)
        if not annotation:
            continue
        expected = kind_of.get(declared) or kind_of.get(declared.split(".")[-1])
        actual = kind_of.get(annotation.split("[")[0].split("|")[0].strip()) or "class"
        if expected and expected != actual:
            out.append((_line, port, declared, annotation))
    return out


def _node_declared_name(tree: ast.AST) -> tuple[str | None, int | None]:
    """Значение `name = "..."` внутри класса-ноды (правило «имя = папка»)."""
    for cls in getattr(tree, "body", []):
        if not isinstance(cls, ast.ClassDef):
            continue
        for stmt in cls.body:
            target = getattr(stmt, "targets", [None])[0] if isinstance(stmt, ast.Assign) else getattr(stmt, "target", None)
            value = getattr(stmt, "value", None)
            if isinstance(target, ast.Name) and target.id == "name" and isinstance(value, ast.Constant) \
                    and isinstance(value.value, str):
                return value.value, stmt.lineno
    return None, None


def _node_dirs() -> list[Path]:
    dirs = []
    for child in sorted(PROJECT_DIR.iterdir()):
        if child.is_dir() and child.name not in _SKIP_DIRS and (child / f"{child.name}.py").is_file():
            dirs.append(child)
    return dirs


def _base_names(cls: ast.ClassDef) -> set[str]:
    """Имена прямых баз класса (BaseModule, миксины)."""
    names: set[str] = set()
    for base in cls.bases:
        if isinstance(base, ast.Name):
            names.add(base.id)
        elif isinstance(base, ast.Attribute):
            names.add(base.attr)
    return names


def _is_node_class(cls: ast.ClassDef, *, with_mixins: bool) -> bool:
    """Класс-нода: наследует BaseModule (при with_mixins — в любой позиции базы).

    Нода может быть `class X(BaseModule, SomeMixin)` — BaseModule не обязан
    стоять первым; без with_mixins принимается только классическая форма
    `class X(BaseModule)` (строгая проверка «одна нода = BaseModule»).
    """
    bases = _base_names(cls)
    if "BaseModule" not in bases:
        return False
    return with_mixins or len(bases) == 1


def _class_assignments(tree: ast.AST, *, with_mixins: bool = True) :
    """Классы-ноды и их поля name/description (+ строки)."""
    classes: list[ast.ClassDef] = []
    for item in ast.walk(tree):
        if isinstance(item, ast.ClassDef) and _is_node_class(item, with_mixins=with_mixins):
            classes.append(item)
    fields: dict[str, str] = {}
    field_lines: dict[str, int] = {}
    for cls in classes:
        for stmt in cls.body:
            target = None
            value = None
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
                target = stmt.targets[0]
                value = stmt.value
            elif isinstance(stmt, ast.AnnAssign):
                target = stmt.target
                value = stmt.value
            if isinstance(target, ast.Name) and target.id in ("name", "description"):
                if isinstance(value, ast.Constant) and isinstance(value.value, str):
                    fields[target.id] = value.value
                    field_lines[target.id] = stmt.lineno
    return classes, fields, field_lines


def _class_methods(cls: ast.ClassDef) -> set[str]:
    return {
        stmt.name
        for stmt in cls.body
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef))
    }


_CORE_ERROR: ImportError | None = None


def _import_core():
    """Импорт реестров ядра; сломанное ядро не должно убивать всю проверку (R6).

    Возвращает (DataObject, PORT_TYPES, SKILLS) или (None, None, None); причина —
    в `_CORE_ERROR` и в находке `core.data_object/syntax`.
    """
    global _CORE_ERROR
    try:
        from core.data_object import DataObject, PORT_TYPES
        from core.skills_registry import SKILLS
    except Exception as exc:  # noqa: BLE001 - любая поломка ядра — не повод падать
        _CORE_ERROR = exc
        return None, None, None
    return DataObject, PORT_TYPES, SKILLS


def cmd_contract_check(payload: dict) -> dict:
    """Контракт проекта: read-only проверки поверх AST и реестров (без исполнения).

    scope="nodes" — только ноды (быстро, для панели/автопроверки после правок);
    scope="all" — ещё стражи и порты DataObject/PORT_TYPES.
    """
    DataObject, PORT_TYPES, SKILLS = _import_core()

    scope = str(payload.get("scope") or "all")
    if scope not in ("all", "nodes", "docs", "skills"):
        scope = "all"

    findings: list[dict] = []

    if PORT_TYPES is None or SKILLS is None or DataObject is None:
        # Ядро сломано (R6): проверку нод всё равно выполняем (она по AST), а
        # порт/умения-часть честно помечаем fail'ом ядра.
        findings.append({
            "level": "fail", "node": "core.data_object", "rule": "syntax",
            "message": f"ядро не импортируется: {type(_CORE_ERROR).__name__}: {_CORE_ERROR}",
            "file": str(PROJECT_DIR / "core" / "data_object.py"),
        })
        PORT_TYPES = {}
        SKILLS = {}

    def add(level: str, node: str, rule: str, message: str,
            file: Path | None = None, line: int | None = None) -> None:
        finding: dict = {"level": level, "node": node, "rule": rule, "message": message}
        if file is not None:
            finding["file"] = str(file)
        if line is not None:
            finding["line"] = int(line)
        findings.append(finding)

    # --- P4/правило 1: .py вне схемы «папка/папка.py» — нодой не станет
    for orphan, why in _orphan_files():
        add("fail", orphan.parent.name, "node-location",
            f"{orphan.name} — {why}: нода = папка <имя>/<имя>.py (module-standard §1)", orphan)

    node_names: list[str] = []
    descriptions: dict[str, str] = {}
    node_map_text = DOCS_NODE_MAP.read_text(encoding="utf-8") if DOCS_NODE_MAP.is_file() else ""

    # --- ноды: папка = модуль = класс, описание, импорты, execute/predict
    for node_dir in _node_dirs():
        node = node_dir.name
        node_names.append(node)
        node_file = node_dir / f"{node}.py"
        source = node_file.read_text(encoding="utf-8")
        try:
            tree = ast.parse(source, node)
        except SyntaxError as exc:
            add("fail", node, "syntax", f"файл ноды не парсится: {exc}", node_file, exc.lineno)
            continue
        classes, fields, field_lines = _class_assignments(tree)
        if not classes:
            add("fail", node, "base-module", "в файле ноды нет класса-наследника BaseModule", node_file)
        for cls in classes:
            if cls.name != _expected_class_name(node):
                add("fail", node, "naming",
                    f"имя класса {cls.name!r} не соответствует папке (ожидалось {_expected_class_name(node)!r})",
                    node_file, cls.lineno)
        # --- P4/правило 2: имя модуля = имя папки (конституция п.2)
        declared, declared_line = _node_declared_name(tree)
        if declared and declared != node:
            add("fail", node, "name-matches-dir",
                f"name={declared!r} не совпадает с папкой {node!r} (конституция п.2)",
                node_file, declared_line)
        # --- P4/правило 3: запрещённые имена
        if _banned_name(node):
            add("fail", node, "banned-name",
                f"запрещённое имя ноды {node!r} (utils/helpers/misc/common/temp/node_N, module-standard §1)",
                node_file)
        # --- P13: ровно один класс-нода на файл (module-standard §1)
        if len(classes) > 1:
            add("fail", node, "one-class",
                f"в файле {len(classes)} классов-нод (должен быть ровно один): "
                + ", ".join(cls.name for cls in classes),
                node_file, classes[1].lineno)
        # --- P13: нода без observe()/pace() (contract Observable/Throttleable)
        source_text = source
        if "pace()" not in source_text or "observe(" not in source_text:
            add("warn", node, "observe", "execute() не вызывает observe()/pace() (Observable/Throttleable, §2)",
                node_file, classes[0].lineno if classes else None)
        description = fields.get("description", "")
        if len(description.strip()) < 30:
            add("fail", node, "description", "описание короче 30 символов (контракт Semantically identifiable)",
                node_file, field_lines.get("description"))
        descriptions[node] = description
        first_line = classes[0].lineno if classes else None
        for cls in classes:
            methods = _class_methods(cls)
            if "execute" not in methods:
                add("fail", node, "execute", "execute() не определён в классе ноды", node_file, cls.lineno)
            if "predict" not in methods:
                add("warn", node, "predict", "predict() не переопределён (контракт Predictable)", node_file, cls.lineno)
        # прямые импорты БД и sleep в ноде — нарушение внешнего контура / pace()
        for imported in ast.walk(tree):
            if isinstance(imported, ast.Import):
                for alias in imported.names:
                    if alias.name.split(".")[0] in _DB_MODULES:
                        add("fail", node, "external-contour",
                            f"прямой импорт {alias.name} внутри ноды — только через providers/* (п.8)",
                            node_file, imported.lineno)
            elif isinstance(imported, ast.ImportFrom):
                module = (imported.module or "").split(".")[0]
                if module in _DB_MODULES:
                    add("fail", node, "external-contour",
                        f"прямой импорт из {imported.module} внутри ноды — только через providers/* (п.8)",
                        node_file, imported.lineno)
            elif isinstance(imported, ast.Call) and isinstance(imported.func, ast.Attribute) \
                    and imported.func.attr == "sleep" \
                    and isinstance(imported.func.value, ast.Name) and imported.func.value.id == "time":
                add("warn", node, "pace", "time.sleep в ноде — троттлинг через pace() (module-standard)",
                    node_file, imported.lineno)
        if node_map_text and f"`{node}`" not in node_map_text:
            add("warn", node, "node-map", "нода не упомянута в docs/node-map.md", node_file)

    # --- отличимость описаний (конституция п.12): дубли бракуются
    seen: dict[str, str] = {}
    import re as _re

    def _norm(text: str) -> str:
        # Нормализация как у стража DistinctnessGuard (core/guards.py): схлопнуть
        # пробелы, чтобы «тот же текст с двойным пробелом» не считался различимым.
        return _re.sub(r"\s+", " ", text).strip().lower()

    # Фикстуры стенда (`dup_*`) НЕ пропускаются: инъекция D/R3 именно на них и
    # проверяет ловлю дублей; исключение — живое дерево без фикстур (флаг ниже).
    stand_fixtures = bool(payload.get("exclude_stand_fixtures"))
    for node, description in descriptions.items():
        if stand_fixtures and node in _STAND_FIXTURES:
            continue
        key = _norm(description)
        if key and key in seen:
            add("fail", node, "distinctness",
                f"описание дублирует ноду {seen[key]!r} — модуль неразличим",
                PROJECT_DIR / node / f"{node}.py")
        elif key:
            seen[key] = node

    ports_count = len(PORT_TYPES)
    skills_count = len(SKILLS)

    data_object_source = (PROJECT_DIR / "core" / "data_object.py").read_text(encoding="utf-8") \
        if (PROJECT_DIR / "core" / "data_object.py").is_file() else ""

    if scope == "all":
        # --- стражи: таймеры запрещены (п.10)
        guards_path = PROJECT_DIR / "core" / "guards.py"
        if guards_path.is_file():
            try:
                guards_tree = ast.parse(guards_path.read_text(encoding="utf-8"), "guards.py")
            except SyntaxError as exc:
                add("fail", "core.guards", "syntax", f"guards.py не парсится: {exc}", guards_path, exc.lineno)
            else:
                for item in ast.walk(guards_tree):
                    if not isinstance(item, ast.Call):
                        continue
                    func = item.func
                    name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
                    if name in ("sleep", "Timer", "setInterval"):
                        add("fail", "core.guards", "no-timers",
                            f"{name}() в стражах запрещён — события, не таймеры (п.10)",
                            guards_path, item.lineno)

        # --- P13: типы PORT_TYPES против фактических полей (устройство портов)
        for line_no, port, declared, annotation in _port_type_mismatches(source=data_object_source):
            add("fail", "core.data_object", "port-type",
                f"PORT_TYPES[{port!r}] = {declared}, а поле DataObject: {annotation} — потребитель не «съест»",
                PROJECT_DIR / "core" / "data_object.py", line_no)

        # --- P4: цепочки умений ссылаются только на существующие ноды
        skill_nodes = set(node_names)
        for skill_name, definition in SKILLS.items():
            chain = getattr(definition, "chain", ()) or ()
            ghosts = [node for node in chain if node not in skill_nodes]
            if ghosts:
                add("fail", "core.skills_registry", "skills-chain",
                    f"умение {skill_name!r}: в цепочке нет нод {', '.join(ghosts)}",
                    PROJECT_DIR / "core" / "skills_registry.py")

        # --- P13: правило 6 по факту — поле пишут ноды, не являющиеся владельцем
        try:
            from core.data_object import PORT_OWNERS  # noqa: F401
        except Exception:  # noqa: BLE001 - без реестра владельцев правило молчит
            PORT_OWNERS = None
        if PORT_OWNERS:
            writers: dict[str, list[str]] = {}
            for node_dir in _node_dirs():
                node = node_dir.name
                try:
                    tree = ast.parse((node_dir / f"{node}.py").read_text(encoding="utf-8"), node)
                except SyntaxError:
                    continue
                for call in ast.walk(tree):
                    if not isinstance(call, ast.Call):
                        continue
                    name = ast.unparse(call.func)
                    if name not in ("validate_port", "setattr"):
                        continue
                    first = call.args[0] if call.args else None
                    field = first.value if isinstance(first, ast.Constant) and isinstance(first.value, str) else None
                    if field is None and name == "setattr" and len(call.args) >= 3:
                        # setattr(data, "<поле>", значение) — тоже запись поля
                        field = call.args[1].value if isinstance(call.args[1], ast.Constant) \
                            and isinstance(call.args[1].value, str) else None
                    if field:
                        writers.setdefault(field, []).append(node)
            # прямые присваивания data.<поле> = ... (самая частая форма записи)
            for node_dir in _node_dirs():
                node = node_dir.name
                try:
                    tree = ast.parse((node_dir / f"{node}.py").read_text(encoding="utf-8"), node)
                except SyntaxError:
                    continue
                for stmt in ast.walk(tree):
                    targets = []
                    if isinstance(stmt, ast.Assign):
                        targets = stmt.targets
                    elif isinstance(stmt, ast.AnnAssign):
                        targets = [stmt.target]
                    for target in targets:
                        if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) \
                                and target.value.id == "data":
                            writers.setdefault(target.attr, []).append(node)
            for field, nodes in sorted(writers.items()):
                owners = {str(o) for o in (PORT_OWNERS.get(field) or ())}
                offenders = sorted({n for n in nodes if n not in owners})
                if offenders:
                    add("fail", offenders[0], "port-owner",
                        f"поле {field!r} пишут {', '.join(offenders)}, а владелец — {', '.join(sorted(owners)) or 'не указан'} "
                        "(конституция п.6: одно поле = одна нода)",
                        PROJECT_DIR / offenders[0] / f"{offenders[0]}.py")

        # --- порты: PORT_TYPES покрывает поля DataObject (единообразие, п.5)
        from dataclasses import fields as dataclass_fields
        object_fields = {f.name for f in dataclass_fields(DataObject)} if DataObject is not None else set()
        data_object_file = PROJECT_DIR / "core" / "data_object.py"
        for field in sorted(object_fields - set(PORT_TYPES)):
            add("fail", "core.data_object", "port-types",
                f"поле {field!r} есть в DataObject, но не зафиксировано в PORT_TYPES", data_object_file)
        for port in sorted(set(PORT_TYPES) - object_fields):
            add("fail", "core.data_object", "port-types",
                f"порт {port!r} есть в PORT_TYPES, но поля в DataObject нет", data_object_file)

    fails = [f for f in findings if f["level"] == "fail"]
    warns = [f for f in findings if f["level"] == "warn"]
    result = {
        "ok": not fails,
        "fail": len(fails),
        "warn": len(warns),
        "scope": scope,
        "findings": findings,
        "checked": {
            "nodes": len(node_names),
            "node_map": bool(node_map_text),
            "ports": ports_count,
            "skills": skills_count,
        },
    }
    return result if _detail(payload) == "full" else _compact_contract(result)


# ---------------------------------------------------------------- capabilities
def cmd_capabilities(payload: dict) -> dict:
    """«Умеет ли система X» — маршрут status через граф (нода system_self_awareness)."""
    from core.data_object import CheckRequest, DataObject
    from core.graph_runtime import invoke_main

    question = str(payload.get("question") or "")
    data = DataObject(
        run_id="plugin-status",
        mode="status",
        request=CheckRequest(followup=question),
    )
    result = _run_quiet(invoke_main, data, "status")
    return {
        "ok": result.status == "done",
        "capabilities_report": result.capabilities_report,
        "trace": result.trace,
        "errors": result.errors,
    }





def cmd_set_provider(payload: dict) -> dict:
    """Переключение провайдера проекта: записать RAG_* в project/var/providers.env.

    Плагин не трогает env процесса DSH (это решение оператора): файл читается
    мостом при каждом прогоне, поэтому смена контура действует сразу и
    переживает перезапуск. `key` — имя провайдера («lm», «embedder», «vector_db»,
    «knowledge_db») или env-переменная `RAG_*`; `value` — значение.
    """
    key = str(payload.get("key") or "").strip()
    value = str(payload.get("value") or "").strip()
    if not key:
        raise ValueError("key обязателен (lm|embedder|vector_db|knowledge_db или RAG_*)")
    if not key.startswith("RAG_"):
        mapping = {
            "lm": "RAG_LM_PROVIDER",
            "embedder": "RAG_EMBEDDER",
            "embedder2": "RAG_EMBEDDER2",
            "vector_db": "RAG_VECTOR_DB",
            "knowledge_db": "RAG_KNOWLEDGE_DB",
        }
        env_key = mapping.get(key)
        if not env_key:
            raise ValueError(f"неизвестный ключ {key!r}: {sorted(mapping)} или RAG_*")
        # для http-коннекторов значение может быть URL → пишем в *_URL
        if key in ("lm", "embedder", "embedder2") and value.startswith("http"):
            env_key = env_key + "_URL"
    else:
        env_key = key
    import re as _re

    if not _re.fullmatch(r"RAG_[A-Z0-9_]+", env_key):
        raise ValueError(f"недопустимая переменная {env_key!r}")
    _PROVIDERS_ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    if _PROVIDERS_ENV_FILE.is_file():
        lines = [line for line in _PROVIDERS_ENV_FILE.read_text(encoding="utf-8").splitlines()
                 if line.split("=", 1)[0].strip() != env_key]
    lines.append(f"{env_key}={value}")
    _PROVIDERS_ENV_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return {"ok": True, "key": env_key, "value": value, "file": str(_PROVIDERS_ENV_FILE.relative_to(WORKSPACE))}


# ------------------------------------------------------- журнал прогонов (P6)
_RUNS_DIR = PROJECT_DIR / "var" / "runs"
_RUN_INDEX = _RUNS_DIR / "index.json"


class _RunEntry(dict):
    """Запись журнала: dict + атрибутный доступ к id для удобства."""

    @property
    def id(self) -> str:
        return str(self["id"])


def _journal_append(payload: dict) -> _RunEntry:
    """Новый прогон в журнале: <run_id>-<n>.json + строка в index.json."""
    import datetime
    import uuid

    _RUNS_DIR.mkdir(parents=True, exist_ok=True)
    created = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    entry = _RunEntry({
        "id": uuid.uuid4().hex[:12],
        "created": created,
        "updated": created,
        **{k: v for k, v in payload.items() if v not in (None, "", [], {})},
    })
    _write_run(entry)
    return entry


def _write_run(entry: dict) -> None:
    ( _RUNS_DIR / f"{entry['id']}.json").write_text(
        json.dumps(entry, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    index: list = []
    if _RUN_INDEX.is_file():
        try:
            index = json.loads(_RUN_INDEX.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            index = []
    index = [row for row in index if row.get("id") != entry["id"]]
    index.append({k: entry.get(k) for k in ("id", "created", "updated", "kind", "target", "status",
                                            "file_path", "report_path", "summary_verdict")})
    index.sort(key=lambda row: row.get("created") or "", reverse=True)
    _RUN_INDEX.write_text(json.dumps(index[:200], ensure_ascii=False, indent=2), encoding="utf-8")


def _journal_update(run_id: str, patch: dict) -> None:
    path = _RUNS_DIR / f"{run_id}.json"
    if not path.is_file():
        return
    import datetime

    entry = json.loads(path.read_text(encoding="utf-8"))
    entry.update({k: v for k, v in patch.items() if v is not None})
    entry["updated"] = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    _write_run(entry)


def _journal_get(run_id: str) -> dict | None:
    path = _RUNS_DIR / f"{run_id}.json"
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def cmd_runs(payload: dict) -> dict:
    """Список прогонов (последние первыми): id, когда, что, статус, отчёт."""
    limit = int(payload.get("limit") or 20)
    rows: list = []
    if _RUN_INDEX.is_file():
        try:
            rows = json.loads(_RUN_INDEX.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            rows = []
    return {"ok": True, "count": len(rows), "runs": rows[: max(1, min(limit, 200))],
            "dir": str(_RUNS_DIR.relative_to(WORKSPACE))}


def cmd_resume(payload: dict) -> dict:
    """Продолжить/уточнить прошлый прогон: заново по тем же входным данным.

    `followup` — уточнение к прошлому прогону («проверь только пункт 5.2»);
    `run_id` — запись журнала. Новый прогон ссылается на прошлый (parent).
    """
    from_run = str(payload.get("run_id") or "").strip()
    if not from_run:
        latest = cmd_runs({"limit": 1}).get("runs") or []
        if not latest:
            raise ValueError("в журнале нет прогонов — сначала проверь решение (gost_check)")
        from_run = latest[0]["id"]
    entry = _journal_get(from_run)
    if entry is None:
        raise ValueError(f"прогон {from_run!r} не найден в журнале ({_RUNS_DIR})")
    if entry.get("kind") not in ("check", None) or not entry.get("file_path"):
        raise ValueError(f"прогон {from_run!r} ({entry.get('kind')}) не проверка решения — продолжать нечего")
    payload_next = {
        "file_path": entry["file_path"],
        "target_gosts": entry.get("target_gosts") or [],
        "followup": str(payload.get("followup") or entry.get("followup") or ""),
        "run_id": f"resume-{from_run}",
        "detail": payload.get("detail"),
        "parent": from_run,
    }
    return cmd_check(payload_next)


# --------------------------------------------------------------- guard-report
def cmd_guard_report(payload: dict) -> dict:
    """Вердикты собственных стражей проекта: guards.guard_reports() по сборке графа.

    Источник — стражи проекта (`core/guards.py`), а не своя копия правил:
    мост только сбрасывает отчёты, собирает граф (`core.graph_builder.build_graph`
    эмитит `node_added`) и, если указан маршрут, прогоняет его через граф.
    Значения поля `guard` — классы стражей без свойств (str), для JSON.
    """
    route = str(payload.get("route") or "check").strip()
    if route not in ("check", "index", "refresh", "status", "none"):
        raise ValueError(f"route={route!r}: допустимы check|index|refresh|status|none")
    _apply_provider_env()
    from core import guards
    from core.data_object import CheckRequest, DataObject
    from core.graph_runtime import invoke_main, main_app

    from core.node_loader import list_node_names

    guards.reset_guard_reports()
    graph = main_app()
    build_verdicts = [v for v in guards.guard_reports()]
    run_verdicts: list[dict] = []
    status = "built"
    trace: list[str] = []
    errors: list[str] = []
    if route != "none":
        data = DataObject(run_id=f"guard-report-{route}", mode=route, request=CheckRequest())
        if route == "check":
            data.request = CheckRequest(file_path=str(payload.get("file_path") or "").strip() or
                                        str(PROJECT_DIR / "var" / "tmp" / "solution-sample.txt"))
        if route in ("index", "refresh"):
            data.source_files = [str(s) for s in (payload.get("source_files") or [])]
        result = _run_quiet(invoke_main, data, route)
        status = result.status
        trace = list(result.trace or [])
        errors = list(result.errors or [])
        run_verdicts = [v for v in guards.guard_reports() if v not in build_verdicts]

    def as_dict(v) -> dict:
        return {"guard": str(getattr(v, "guard", "")), "node": str(getattr(v, "node", "")),
                "level": str(getattr(v, "level", "")), "reason": str(getattr(v, "reason", ""))}

    build = [as_dict(v) for v in build_verdicts]
    run = [as_dict(v) for v in run_verdicts]
    def _summ(items: list[dict]) -> dict:
        by_level: dict[str, int] = {}
        by_guard: dict[str, dict[str, int]] = {}
        for item in items:
            by_level[item["level"]] = by_level.get(item["level"], 0) + 1
            by_guard.setdefault(item["guard"], {})[item["level"]] = by_guard.setdefault(item["guard"], {}).get(item["level"], 0) + 1
        return {"by_level": by_level, "by_guard": by_guard}

    result = {
        "ok": not errors,
        "route": route,
        "status": status,
        "trace": trace,
        "errors": errors,
        "nodes": len(list_node_names()),
        "counts": {"build": len(build), "run": len(run)},
        "summary": _summ(build + run),
        "verdicts": build + run,
    }
    if _detail(payload) == "full":
        return result
    return {
        "ok": result["ok"],
        "route": route,
        "status": status,
        "nodes": result["nodes"],
        "counts": result["counts"],
        "summary": result["summary"],
        "verdicts": [v for v in (build + run) if v["level"] != "ok"][:10],
        "truncated": None if sum(1 for v in build + run if v["level"] != "ok") <= 10 else "показаны первые 10 не-ok вердиктов; detail=full — все",
        "trace": trace,
    }


# ----------------------------------------------------------------------- run
def cmd_run(payload: dict) -> dict:
    """Прогон графа выбранным действием: маршрут / умение / нода (LangGraph, п.11)."""
    action = str(payload.get("action") or "route")
    target = str(payload.get("target") or "").strip()
    if action not in ("route", "skill", "node"):
        raise ValueError(f"action={action!r}: допустимы route|skill|node")
    if not target:
        raise ValueError("target обязателен")
    _apply_provider_env()
    from core.data_object import CheckRequest, DataObject
    from core.graph_runtime import invoke_main, invoke_node, invoke_skill

    data = DataObject(run_id=str(payload.get("run_id") or f"plugin-run-{action}-{target}")[:80])
    if action == "route":
        if target not in ("check", "index", "refresh", "status"):
            raise ValueError(f"target={target!r}: маршруты check|index|refresh|status")
        data.mode = target
        data.request = CheckRequest(
            file_path=str(payload.get("file_path") or "").strip(),
            target_gosts=[str(t) for t in (payload.get("target_gosts") or []) if str(t).strip()],
            followup=str(payload.get("followup") or ""),
        )
        data.source_files = [str(p) for p in (payload.get("source_files") or [])]
        if target == "index" and not data.source_files:
            raise ValueError("маршрут index требует source_files (файлы/папки корпуса)")
        if target == "refresh" and not data.source_files:
            raise ValueError("маршрут refresh требует source_files (папки корпуса; diff по манифесту)")
        result = _run_quiet(invoke_main, data, target)
    elif action == "skill":
        result = _run_quiet(lambda d, mode=None: invoke_skill(target, d), data, target)
    else:
        result = _run_quiet(lambda d, mode=None: invoke_node(target, d), data, target)

    providers = _providers()
    out = {
        "ok": not result.errors,
        "action": action,
        "target": target,
        "execution": _execution(providers),
        "status": result.status,
        "trace": list(result.trace or []),
        "errors": list(result.errors or []),
    }
    if _detail(payload) == "full":
        for field in ("stored_count", "facts_stored", "summary_verdict", "metrics", "capabilities_report",
                      "presentation", "check_plan", "report"):
            value = getattr(result, field, None)
            if value not in (None, [], {}, 0):
                out[field] = value
    return out


# ------------------------------------------------------------------- snapshot
def cmd_snapshot(payload: dict) -> dict:
    """Снимок для панели: ноды, умения, провайдеры, лёгкий контракт-скан."""
    from core.node_loader import list_node_names
    from core.skills_registry import SKILLS

    contract = cmd_contract_check({"scope": "nodes"})
    # Снимок панели показывает контур с health: иначе «модель не отвечает»
    # неотличима от «модель работает» (health кешируется на 10 с).
    providers = cmd_providers({})["providers"]
    return {
        "ok": True,
        "workspace": str(WORKSPACE),
        "execution": _execution(providers),
        "nodes": list_node_names(),
        "skills": {name: list(defn.chain) for name, defn in SKILLS.items()},
        "providers": providers,
        "contract": {
            "ok": contract["ok"],
            "fail": contract["fail"],
            "warn": contract["warn"],
            "scope": contract["scope"],
            "findings": contract["findings"][:15],
        },
    }


def _check_http_url(url: str, what: str) -> str:
    """Адрес службы: только абсолютный http(s), без «додумывания» схемы."""
    raw = str(url or "").strip().rstrip("/")
    if not raw.lower().startswith(("http://", "https://")):
        raise ValueError(f"{what}: адрес должен начинаться с http:// или https://, получено {raw!r}")
    return raw


def cmd_lm_config(payload: dict) -> dict:
    """Настроить модель одной операцией (панель: «Модель не настроена» → «Настроить»).

    Обычный пользователь не должен знать про переменные окружения, поэтому
    панель присылает три поля — адрес, модель, ключ — а мост записывает их в
    `project/var/providers.env` (файл 0600, применяется к следующему прогону).
    Ключ никогда не возвращается и не логируется: в ответе только «задан».

    `clear=true` — вернуть проект к заглушке (отключить модель).
    """
    import os as _os
    import re as _re

    clear = bool(payload.get("clear"))
    provider = "stub" if clear else str(payload.get("provider") or "openai").strip().lower()
    if provider in ("openai-compatible", "openai_compatible", "openrouter"):
        provider = "openai"
    if provider not in ("openai", "http", "stub"):
        raise ValueError(f"provider={provider!r}: допустимы openai | http | stub")

    base_url = str(payload.get("base_url") or "").strip()
    model = str(payload.get("model") or "").strip()
    api_key = str(payload.get("api_key") or "").strip()

    updates: dict[str, str] = {}
    if clear or provider == "stub":
        # Отключение модели: убираем только LM-переменные, остальной контур цел.
        for key in ("RAG_LM_PROVIDER", "RAG_LM_BASE_URL", "RAG_LM_URL",
                    "RAG_LM_MODEL", "RAG_LM_API_KEY", "RAG_LM_KEY_FILE"):
            updates[key] = ""          # пустое значение = удалить строку
        updates["RAG_LM_PROVIDER"] = "stub"  # но сам выбор бэкенда фиксируем явно
    else:
        if provider == "openai":
            if not base_url:
                raise ValueError("не задан адрес модели (например http://127.0.0.1:11434 "
                                 "или https://api.openai.com/v1)")
            # Проверяем адрес до записи: понятная ошибка лучше немого прогона.
            from providers.lm_provider import normalize_base_url
            normalize_base_url(base_url)
            if not model:
                raise ValueError("не задана модель (например qwen3:8b или gpt-4o-mini)")
            updates["RAG_LM_BASE_URL"] = base_url
            updates["RAG_LM_MODEL"] = model
            if api_key:
                updates["RAG_LM_API_KEY"] = api_key
            # Поиск по смыслу: модель эмбеддингов — ОТДЕЛЬНАЯ служба, и это норма:
            # чат может быть в облаке, а векторы — локально (или наоборот). Поэтому
            # адрес и ключ эмбеддера задаются своими полями; если их не дали,
            # коннектор берёт адрес/ключ модели (один шлюз на всё — тоже норма).
            embedder_model = str(payload.get("embedder_model") or "").strip()
            embedder_base = str(payload.get("embedder_base_url") or "").strip()
            embedder_key = str(payload.get("embedder_api_key") or "").strip()
            if embedder_model:
                updates["RAG_EMBEDDER"] = "openai"
                updates["RAG_EMBEDDER_MODEL"] = embedder_model
                if embedder_base:
                    updates["RAG_EMBEDDER_BASE_URL"] = _check_http_url(
                        embedder_base, "адрес эмбеддера")
                if embedder_key:
                    updates["RAG_EMBEDDER_API_KEY"] = embedder_key
            elif embedder_base or embedder_key:
                raise ValueError(
                    "задан адрес/ключ эмбеддера, но не названа его модель "
                    "(поле «Модель поиска по смыслу»)")

        else:  # http — собственный шлюз со своим договором
            if not base_url:
                raise ValueError("не задан адрес шлюза (RAG_LM_URL)")
            updates["RAG_LM_URL"] = base_url
            updates["RAG_LM_BASE_URL"] = ""
        updates["RAG_LM_PROVIDER"] = provider

    _PROVIDERS_ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    if _PROVIDERS_ENV_FILE.is_file():
        lines = _PROVIDERS_ENV_FILE.read_text(encoding="utf-8").splitlines()
    for key, value in updates.items():
        lines = [line for line in lines
                 if line.split("=", 1)[0].strip() != key and line.strip()]
        if value:
            if not _re.fullmatch(r"RAG_[A-Z0-9_]+", key):
                raise ValueError(f"недопустимая переменная {key!r}")
            lines.append(f"{key}={value}")
    _PROVIDERS_ENV_FILE.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    try:
        _os.chmod(_PROVIDERS_ENV_FILE, 0o600)  # в файле может быть ключ
    except OSError:  # noqa: BLE001 - права не критичны для работы, но пытаемся
        pass

    # Сразу проверяем результат: «сохранено» без проверки — это не ответ.
    _apply_provider_env()
    status = cmd_providers({})
    lm = status["providers"]["lm"]
    return {
        "ok": True,
        "provider": provider,
        "base_url": lm.get("url"),
        "model": lm.get("model"),
        "embedder": status["providers"].get("embedder"),
        "embedder_separate": bool(str(payload.get("embedder_base_url") or "").strip()),
        "api_key": "задан" if (api_key or _provider_env().get("RAG_LM_API_KEY")) else "не требуется",
        "health": lm.get("health"),
        "execution": status.get("execution"),
        "file": str(_PROVIDERS_ENV_FILE.relative_to(WORKSPACE)),
        "hint": (
            "модель отключена: вердикты будут черновыми (stub)"
            if provider == "stub" else
            "адрес и модель сохранены; действуют со следующего прогона"
        ),
    }


_CORPUS_ROOTS = ("project/var/corpus", "project/tests/data/corpus", "corpus")
_CORPUS_SUFFIXES = {".pdf", ".docx", ".txt", ".md", ".djvu"}


def cmd_corpus(payload: dict) -> dict:
    """Что лежит в базе нормативов и в каком оно состоянии.

    Обычный пользователь должен видеть, что именно проверяется: какие ГОСТ/СТО
    уже в базе, сколько векторов и фактов построено, когда база обновлялась
    последний раз. Источник — папки корпуса (файлы на диске), манифест хэшей
    (`project/var/corpus_manifest.json` — что уже проиндексировано) и фабрики
    `providers/*` (счётчики). Ничего не додумываем: «есть в корпусе» и «есть в
    индексе» — разные факты и показываются отдельно.
    """
    from datetime import datetime, timezone

    manifest: dict = {}
    manifest_path = PROJECT_DIR / "var" / "corpus_manifest.json"
    if manifest_path.is_file():
        try:
            loaded = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                manifest = loaded
        except (json.JSONDecodeError, OSError):
            manifest = {}

    documents: list[dict] = []
    for relative in _CORPUS_ROOTS:
        root = WORKSPACE / relative
        if not root.is_dir():
            continue
        for file_path in sorted(root.rglob("*")):
            if not file_path.is_file() or file_path.suffix.lower() not in _CORPUS_SUFFIXES:
                continue
            absolute = str(file_path)
            stat = file_path.stat()
            try:
                shown = str(file_path.relative_to(WORKSPACE))
            except ValueError:
                shown = absolute
            documents.append({
                "name": file_path.name,
                "path": shown,
                "root": relative,
                "domain": file_path.parent.name if file_path.parent != root else None,
                "bytes": stat.st_size,
                "modified": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
                .astimezone().isoformat(timespec="seconds"),
                "indexed": absolute in manifest,
            })

    health = _store_health()
    vector_db = health.get("vector_db") or {}
    knowledge_db = health.get("knowledge_db") or {}

    # Когда база обновлялась: последняя запись журнала вида refresh (по диску).
    last_refresh = None
    try:
        runs = cmd_runs({"limit": 200}).get("runs") or []
        for run in runs:
            if run.get("kind") == "refresh" or run.get("target") == "refresh":
                last_refresh = {"at": run.get("updated") or run.get("created"),
                                "status": run.get("status"), "id": run.get("id")}
                break
    except Exception:  # noqa: BLE001 - журнала может не быть: это не ошибка списка
        last_refresh = None

    return {
        "ok": True,
        "documents": documents,
        "totals": {
            "documents": len(documents),
            "indexed": sum(1 for item in documents if item["indexed"]),
            "not_indexed": sum(1 for item in documents if not item["indexed"]),
            "roots": [relative for relative in _CORPUS_ROOTS
                      if (WORKSPACE / relative).is_dir()],
        },
        "index": {
            "vectors": vector_db.get("vectors"),
            "facts": knowledge_db.get("facts"),
            "vector_db": vector_db.get("provider"),
        },
        "last_refresh": last_refresh,
        "note": "«есть в корпусе» ≠ «есть в индексе»: после добавления файла нужна переиндексация",
    }


_COMMANDS = {
    "check": cmd_check,
    "contract-check": cmd_contract_check,
    "capabilities": cmd_capabilities,
    "guard-report": cmd_guard_report,
    "run": cmd_run,
    "providers": cmd_providers,
    "set-provider": cmd_set_provider,
    "runs": cmd_runs,
    "resume": cmd_resume,
    "snapshot": cmd_snapshot,
    "lm-config": cmd_lm_config,
    "corpus": cmd_corpus,
}


def main() -> int:
    if len(sys.argv) < 2 or sys.argv[1] not in _COMMANDS:
        print(json.dumps({"ok": False, "error": f"нет команды; доступны: {sorted(_COMMANDS)}"},
                         ensure_ascii=False), file=sys.stderr)
        return 2
    try:
        if len(sys.argv) > 2 and sys.argv[2] == "-":
            # payload через stdin: argv виден в `ps`, а в нём бывает API-ключ.
            payload = json.loads(sys.stdin.read() or "{}")
        else:
            payload = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except json.JSONDecodeError as exc:
        print(json.dumps({"ok": False, "error": f"payload не JSON: {exc}"}, ensure_ascii=False),
              file=sys.stderr)
        return 2
    try:
        result = _COMMANDS[sys.argv[1]](payload)
    except Exception as exc:  # noqa: BLE001 - контракт: ошибка JSON'ом в stderr
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"},
                         ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
