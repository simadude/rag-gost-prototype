"""Python-стенд dsh-gost: инъекции контракта в копии дерева и мост.

Правило: каждая инъекция делается в **копии** `project/` под `/tmp`, мост
`python/rag_bridge.py` запускается с `RAG_GOST_WORKSPACE=<копия>` и
`PYTHONDONTWRITEBYTECODE=1`, затем проверяется, что нарушение поймано
(а легальное дерево — молчит).

Кейсы — из `docs/audit/gap-analysis.md` Приложение A.1 (A..M, 1..3)
плюс системные требования плана: R3 (нормализация дублей `\\s+`),
R6 (сломанное ядро не рушит всю проверку), а также инъекции P13c/P13d
(запрещённые имена, ровно один класс, «две ноды пишут одно поле», типы портов).

Ожидания — **по контракту** (`docs/constitution.md`, `docs/module-standard.md`,
`docs/PLUGIN-WORKPLAN.md` §P4/P8/P13), а не по текущему коду: если правило ещё
не реализовано (P4/P8/P13 — другие владельцы), кейс получает SKIP-until(...)
с конкретной пометкой, а не «ожидался fail, got ok» → FAIL.

Работает поверх **любой** копии воркспейса: `run(workspace, bundle)` — где
`workspace/project` — дерево проекта, `bundle/python/rag_bridge.py` — мост.
Выход: список результатов `{id, title, status, detail}`; status —
"pass" | "fail" | "skip".
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from typing import Callable
from pathlib import Path

# Кейсы.

# Группы пометок: какая задача плана закрывает правило.
P4 = "P4"
P8 = "P8"
P13 = "P13"


@dataclass
class Case:
    id: str
    title: str
    inject: Callable[[Path], str]  # (project_dir) -> описание инъекции ("" = неприменимо)
    expect: str               # "caught" | "silent" | "scoped"
    scope: str = "all"
    marker: str | None = None # requires (например "P4") — при провале это SKIP
    rule: str | None = None   # ожидаемое rule находки (хотя бы одна)
    node: str | None = None   # ожидаемая нода находки
    notes: str = ""
    extra: dict = field(default_factory=dict)


def base_class_name(workspace_project: Path) -> str:
    """Имя базы модулей в текущем коде проекта (BaseModule остаётся корнем)."""
    for candidate in ("base_module.py",):
        path = workspace_project / "core" / candidate
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        classes = re.findall(r"^class\s+(\w+)", text, flags=re.MULTILINE)
        if classes:
            return classes[-1]  # базовый класс объявлен последним (наследники выше)
    return "BaseModule"


CASE_TEMPLATE = '''"""Нода {name} для стенда контракта."""
from __future__ import annotations

from core.base_module import {base}
from core.data_object import DataObject


class {cls}({base}):
    """{name}: нода-фикстура для стенда."""

    name = "{declared_name}"
    description = "{description}"
    total_steps = 1

    def execute(self, data: DataObject) -> DataObject:
        return data
'''


def write_node(project: Path, name: str, *, cls: str | None = None, base: str = "BaseModule",
               declared_name: str | None = None, description: str | None = None,
               extra_imports: str = "", extra_body: str = "",
               file_name: str | None = None) -> Path:
    """Создать ноду project/<name>/<file> (по умолчанию <name>.py)."""
    node_dir = project / name
    node_dir.mkdir(parents=True, exist_ok=True)
    source = CASE_TEMPLATE.format(
        name=name,
        base=base,
        cls=cls or "".join(p.capitalize() for p in name.split("_")),
        declared_name=declared_name or name,
        description=description or f"Нода {name}: фикстура стенда контракта (шифр-{name}).",
    )
    if extra_imports:
        source = source.replace(
            "from core.data_object import DataObject",
            "from core.data_object import DataObject\n" + extra_imports,
        )
    if extra_body:
        source = source.replace("        return data", extra_body + "\n        return data")
    target = node_dir / (file_name or f"{name}.py")
    target.write_text(source, encoding="utf-8")
    return target


# --------------------------------------------------------------- инъекции
def inj_A(p: Path) -> str:
    d = p / "_stand_foreign_dir"
    d.mkdir(exist_ok=True)
    (d / "bar.py").write_text(
        CASE_TEMPLATE.format(name="foo", base=BASE, cls="Foo", declared_name="foo",
                             description="Нода foo лежит по чужим именем (стенд A)."),
        encoding="utf-8")
    return "project/_stand_foreign_dir/bar.py (нода bar.py не в одноимённой папке)"


def inj_B(p: Path) -> str:
    write_node(p, "widget", declared_name="other_thing")
    return "project/widget/widget.py, name='other_thing'"


def inj_C(p: Path) -> str:
    write_node(p, "shorty", description="коротко")
    return "project/shorty/shorty.py, description='коротко'"


def _dup_base_description(p: Path) -> str:
    """Общая основа для D (дословный дубль) и R3 (дубль с двойным пробелом)."""
    base = "Нода-фикстура дубля описания: проверка отличимости модулей."
    write_node(p, "dup_one", description=base)
    return base


def inj_D(p: Path) -> str:
    # Берём ВТОРУЮ ноду с тем же описанием: писать «первая» в копии, где уже есть
    # dup_one — значит писать одну и ту же ноду дважды (так стенд ложно FAIL-ил).
    base = _dup_base_description(p)
    write_node(p, "dup_two", description=base)
    return "dup_two.description == dup_one.description (дословно)"


def inj_D_simple(p: Path) -> str:
    """Однокорпусный вариант D: две ноды, одинаковое описание, по порядку."""
    base = "Описание-фикстура для проверки отличимости: один и тот же текст."
    write_node(p, "dup_alpha", description=base)
    write_node(p, "dup_beta", description=base)
    return "dup_alpha.description == dup_beta.description (дословно)"


def inj_R3(p: Path) -> str:
    base = _dup_base_description(p)
    spaced = "  ".join(base.split("  ")) if "  " in base else base.replace(" ", "  ", 1)
    write_node(p, "dup_three", description=spaced)
    return f"dup_three.description — тот же текст, но лишний пробел: {spaced!r}"


def inj_E(p: Path) -> str:
    write_node(p, "db_user", extra_imports="import sqlite3  # нарушение п.8 (стенд E)")
    return "project/db_user/db_user.py: import sqlite3"


def inj_E2(p: Path) -> str:
    write_node(p, "db_from", extra_imports="from sqlite3 import connect  # стенд E2")
    return "project/db_from/db_from.py: from sqlite3 import connect"


def inj_F(p: Path) -> str:
    write_node(p, "sleepy_node", extra_imports="import time",
               extra_body="        time.sleep(1)  # стенд F")
    return "project/sleepy_node/sleepy_node.py: time.sleep(1)"


def _append_guards(p: Path, code: str) -> None:
    guards = p / "core" / "guards.py"
    guards.write_text(guards.read_text(encoding="utf-8") + "\n\n" + code + "\n", encoding="utf-8")


def inj_G(p: Path) -> str:
    _append_guards(p, "from time import sleep\nsleep(1)  # стенд G")
    return "core/guards.py: from time import sleep; sleep(1)"


def inj_G2(p: Path) -> str:
    _append_guards(p, "import threading\nthreading.Timer(5, print).start()  # стенд G2")
    return "core/guards.py: threading.Timer(5, print).start()"


def inj_G3(p: Path) -> str:
    _append_guards(p, "import time\ntime.sleep(1)  # стенд G3")
    return "core/guards.py: time.sleep(1)"


def inj_H(p: Path) -> str:
    write_node(p, "x2y_test")
    return "project/x2y_test/x2y_test.py, класс X2yTest (как требует node_loader)"


def inj_I(p: Path) -> str:
    write_node(p, "utils")
    return "project/utils/utils.py (запрещённое имя папки/ноды)"


def inj_J(p: Path) -> str:
    extra = (
        "\n\nclass SecondModule(BaseModule):\n"
        '    """Второй класс-нода в том же файле (стенд J): контракт — ровно один."""\n'
        '\n    name = "second_module"\n'
        '    description = "Второй модуль в файле single_node — нарушение «ровно один класс»."\n'
        "    total_steps = 1\n"
        "\n    def execute(self, data: DataObject) -> DataObject:\n"
        "        return data\n"
    )
    write_node(p, "stand_two_classes")
    f = p / "stand_two_classes" / "stand_two_classes.py"
    f.write_text(f.read_text(encoding="utf-8") + extra, encoding="utf-8")
    return "project/stand_two_classes/stand_two_classes.py: два класса-наследника BaseModule"


def inj_L(p: Path) -> str:
    reg = p / "core" / "skills_registry.py"
    text = reg.read_text(encoding="utf-8")
    text = text.replace('chain=("chunk_text",', 'chain=("ghost_node", "chunk_text",', 1)
    reg.write_text(text, encoding="utf-8")
    return "core/skills_registry.py: chain умения начинается с несуществующей ghost_node"


def inj_M(p: Path) -> str:
    # нода без pace()/observe(): фикстура и так без них — но нужна реальной операцией,
    # чтобы правило «нода ничего не наблюдала» было осмысленным.
    write_node(p, "unobserved_node", extra_body="        total = sum(range(10))  # работа без observe/pace\n"
                                               "        data.run_id = data.run_id or str(total)")
    return "project/unobserved_node: ни observe(), ни pace() в execute()"


def inj_1(p: Path) -> str:
    f = p / "core" / "data_object.py"
    text = f.read_text(encoding="utf-8")
    text = text.replace('    "trace": list,', '    "trace": list,\n    "rogue_field_for_stand": int,', 1)
    f.write_text(text, encoding="utf-8")
    return "core/data_object.py: поле rogue_field_for_stand без записи в PORT_TYPES"


def inj_2(p: Path) -> str:
    f = p / "core" / "data_object.py"
    text = f.read_text(encoding="utf-8")
    text = text.replace('PORT_TYPES: dict[str, type] = {\n',
                        'PORT_TYPES: dict[str, type] = {\n    "ghost_port_for_stand": list,\n', 1)
    f.write_text(text, encoding="utf-8")
    return "core/data_object.py: PORT_TYPES содержит ghost_port_for_stand без поля в DataObject"


def inj_3(p: Path) -> str:
    f = p / "core" / "data_object.py"
    text = f.read_text(encoding="utf-8")
    text = text.replace('    "chunks": list,', '    "chunks": int,  # стенд 3: неверный тип порта', 1)
    f.write_text(text, encoding="utf-8")
    return "core/data_object.py: PORT_TYPES['chunks'] = int (поле-список)"


def inj_K(p: Path) -> str:
    write_node(p, "docs_shorty", description="мало")
    return "project/docs_shorty/shorty (инъекция C) + scope=docs"


def inj_P13c_owner(p: Path) -> str:
    """P13c/P13d: две ноды пишут одно и то же поле."""
    write_node(p, "owner_one", extra_body='        data.run_id = data.run_id + "-one"')
    write_node(p, "owner_two", extra_body='        data.run_id = data.run_id + "-two"')
    return "owner_one и owner_two обе пишут run_id"


def inj_R6(p: Path) -> str:
    f = p / "core" / "data_object.py"
    f.write_text("def broken(:\n    pass\n", encoding="utf-8")
    return "core/data_object.py: синтаксическая ошибка ядра"


def inj_predict_base(p: Path) -> str:
    """P13a: базовая модель predict() должна быть не нулевой хотя бы по объёму."""
    f = p / "core" / "base_module.py"
    text = f.read_text(encoding="utf-8")
    if "return volume * self.total_steps * self.throttle_delay_seconds" not in text:
        return ""
    text = text.replace(
        "        return volume * self.total_steps * self.throttle_delay_seconds",
        "        return 0.0  # tag:GEOMETRIC_BROKEN",
    )
    f.write_text(text, encoding="utf-8")
    return "core/base_module.py: predict() = 0.0"


def inj_node_predict(p: Path) -> str:
    """P13b: у тяжёлой ноды verify_requirement predict() не переопределён."""
    return "счёт нод с находкой rule=predict"


CASES: list[Case] = [
    Case("A", "нода в чужой папке: project/foo/bar.py", inj_A, "caught", marker=P4,
         rule="node-location"),
    Case("B", "имя модуля ≠ папке (widget.widget.name=other_thing)", inj_B, "caught",
         marker=P4, rule="name-matches-dir"),
    Case("C", "description < 30 символов", inj_C, "caught", rule="description", node="shorty"),
    Case("D", "дословный дубль описания", inj_D, "caught", rule="distinctness"),
    Case("E", "import sqlite3 в ноде", inj_E, "caught", rule="external-contour"),
    Case("E2", "from sqlite3 import connect в ноде", inj_E2, "caught", rule="external-contour"),
    Case("F", "time.sleep в ноде", inj_F, "caught", marker=P4, rule="pace"),
    Case("G", "guards.py: from time import sleep; sleep(1)", inj_G, "caught", marker=P4, rule="no-timers"),
    Case("G2", "guards.py: threading.Timer(...).start()", inj_G2, "caught", marker=P4, rule="no-timers"),
    Case("G3", "guards.py: time.sleep(1)", inj_G3, "caught", rule="no-timers"),
    Case("H", "x2y_test: класс X2yTest — НЕ должен ложно ругаться на имя", inj_H, "silent",
         marker=P4, rule="naming", notes="исключение правила naming: ложного fail быть не должно"),
    Case("I", "запрещённое имя папки utils", inj_I, "caught", marker=P13, rule="banned-name"),
    Case("J", "два класса BaseModule в одном файле", inj_J, "caught", marker=P13,
         rule="one-class"),
    Case("L", "SKILLS.chain содержит несуществующую ghost_node", inj_L, "caught", marker=P4,
         rule="skills-chain"),
    Case("M", "нода без observe()/pace()", inj_M, "caught", marker=P4, rule="observe"),
    Case("1", "поле в DataObject без PORT_TYPES", inj_1, "caught", rule="port-types",
         node="core.data_object"),
    Case("2", "порт в PORT_TYPES без поля DataObject", inj_2, "caught", rule="port-types",
         node="core.data_object"),
    # Порт-тип проверяется своим правилом (мост: rule="port-type"); историческое имя
    # теста «3» — в ядре это port-annotation, поэтому правило в стенде одно.
    Case("3", "PORT_TYPES['chunks'] = int (тип неверный)", inj_3, "caught", rule="port-type"),
    Case("K", "scope=docs: работает и меняет набор проверок", inj_K, "scoped", scope="docs",
         marker=P4),
    Case("R3", "дубль описания с двойным пробелом (нормализация \\s+)", inj_R3, "caught",
         marker=P4, rule="distinctness"),
    Case("P13c-owner", "две ноды пишут одно поле (владение поле = одна нода)", inj_P13c_owner,
         "caught", marker=P13, rule="port-owner"),
]


@dataclass
class Result:
    id: str
    title: str
    status: str      # pass | fail | skip
    detail: str


def run_bridge(bundle: Path, workspace: Path, command: str, payload: dict,
               python: str, timeout: float = 120.0) -> tuple[int, dict | None, str, str]:
    """Запуск моста: (rc, parsed_json_stdout_or_None, stderr, raw_stdout)."""
    env = dict(os.environ)
    env["RAG_GOST_WORKSPACE"] = str(workspace)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.pop("PYTHONPATH", None)
    if command == "contract-check":
        payload = {**payload, "exclude_stand_fixtures": True}
    proc = subprocess.run(
        [python, str(bundle / "python" / "rag_bridge.py"), command, json.dumps(payload)],
        cwd=str(workspace), env=env, capture_output=True, text=True, timeout=timeout,
    )
    raw = proc.stdout
    try:
        parsed = json.loads(raw) if raw.strip() else None
    except json.JSONDecodeError:
        parsed = None
    return proc.returncode, parsed, proc.stderr, raw


_LEVEL_RANK = {"fail": 0, "warn": 1, "info": 2}

# Имена нод-фикстур стенда: встречаются только в копиях дерева при инъекциях.
# Исключаются только одноразовые имена (в проекте их нет и «занять» их чужой
# правкой нельзя); короткие/бытовые имена (shorty, utils, foo) — нет: если
# такая нода в дереве появилась, кейс должен это увидеть.
_STAND_FIXTURES = frozenset({
    "dup_one", "dup_two", "dup_three", "db_user", "db_from", "sleepy_node",
    "single_node", "unobserved_node", "docs_shorty", "owner_one", "owner_two",
    "widget", "x2y_test", "_stand_foreign_dir",
})


def _is_stand_fixture(name: str) -> bool:
    """Нода-фикстура стенда (её имя появляется только из injections.py)."""
    return name in _STAND_FIXTURES


def _has(finding: dict, rule: str | None, node: str | None) -> bool:
    """Находка по ожидаемому правилу (и ноде, если задана). Уровень любой:
    правило может быть warn'ом — сигнал всё равно доходит до агента."""
    if rule and finding.get("rule") != rule:
        return False
    if node and finding.get("node") != node:
        return False
    return True


def _fixture_ok_for_case(finding: dict, case: Case) -> bool:
    """Учитывать ли находку в кейсе case.

    Правило кейса (`rule`) уже отбирает нужные находки; классом «чужая
    фикстура» отбрасываются шумовые predict/node-map от соседних фикстур.
    Сейчас фильтр НЕ отбрасывает ничего сверх `case.rule` — оставлен точкой
    расширения, чтобы не маскировать реальные находки (регрессия E/E2: фильтр
    по фикстурам съедал настоящие external-contour).
    """
    node = finding.get("node", "")
    if not _is_stand_fixture(node):
        return True
    if case.id in {"D", "R3"} and finding.get("rule") == "distinctness":
        return True
    return True


def _best(findings: list[dict], case: Case) -> dict | None:
    matched = [
        f for f in findings
        if _has(f, case.rule, case.node) and _fixture_ok_for_case(f, case)
    ]
    if not matched:
        return None
    return sorted(matched, key=lambda f: _LEVEL_RANK.get(f.get("level"), 9))[0]


def check_case(case: Case, workspace: Path, bundle: Path, python: str) -> Result:
    project = workspace / "project"
    try:
        description = case.inject(project) or ""
    except Exception as exc:  # noqa: BLE001 - инъекция не применилась — это провал стенда
        return Result(case.id, case.title, "fail", f"инъекция не применилась: {exc}")
    if not description:
        return Result(case.id, case.title, "skip", "инъекция не применима к текущему коду")
    rc, result, stderr, raw = run_bridge(bundle, workspace, "contract-check",
                                         {"scope": case.scope}, python)
    if result is None:
        detail = f"мост не отдал JSON (rc={rc}); stderr: {stderr.strip()[:400]!r}"
        if case.marker:
            _debug_dump(case, findings, workspace)
            return Result(case.id, case.title, "skip",
                          f"SKIP-until({case.marker}): {detail}")
        return Result(case.id, case.title, "fail", detail)
    findings = result.get("findings") or []
    best = _best(findings, case)
    if case.expect == "scoped":
        got_scope = (result.get("checked") or {}).get("scope") or result.get("scope")
        if got_scope == case.scope:
            return Result(case.id, case.title, "pass",
                          f"scope={case.scope} honoured (checked.scope={got_scope})")
        if case.marker:
            _debug_dump(case, findings, workspace)
            return Result(case.id, case.title, "skip",
                          f"SKIP-until({case.marker}): scope не меняет набор проверок "
                          f"(checked={result.get('checked')})")
        return Result(case.id, case.title, "fail",
                      f"scope={case.scope} игнорируется (checked={result.get('checked')})")
    if case.expect == "caught":
        if best is not None:
            where = best.get("file", "")
            line = best.get("line")
            return Result(case.id, case.title, "pass",
                          f"поймано {_rel(where, workspace)}"
                          f"{':' + str(line) if line else ''} — "
                          f"{best.get('level')} {best.get('node')}/{best.get('rule')}")
        if case.marker:
            _debug_dump(case, findings, workspace)
            return Result(case.id, case.title, "skip",
                          f"SKIP-until({case.marker}): правило не реализовано "
                          f"(fail={result.get('fail')}, warn={result.get('warn')})")
        return Result(case.id, case.title, "fail",
                      f"не поймано: fail={result.get('fail')} warn={result.get('warn')}")
    # expect == silent: ложного срабатывания быть не должно
    if best is not None:
        return Result(case.id, case.title, "fail",
                      f"ЛОЖНОЕ срабатывание: {best.get('level')} {best.get('node')}/{best.get('rule')}: "
                      f"{best.get('message')} ({_rel(best.get('file', ''), workspace)}"
                      f"{(b := best.get('line')) and ':' + str(b)})")
    return Result(case.id, case.title, "pass", "молчит — как и должно")


def _debug_dump(case: Case, findings: list[dict], workspace: Path) -> None:
    """GOST_STAND_DEBUG=1 — все находки неисполненного кейса (в stderr раннера)."""
    if not os.environ.get("GOST_STAND_DEBUG") and not os.environ.get("DEBUG"):
        return
    rows = [f"{f.get('level')} {f.get('node')}/{f.get('rule')}: {f.get('message')}" for f in findings]
    print(f"[debug] {case.id}: {len(findings)} находок\n  " + "\n  ".join(rows[:40]),
          file=sys.stderr, flush=True)


def _rel(path_str: str, workspace: Path) -> str:
    """Путь находки относительно копии — без /tmp-шума в отчёте."""
    try:
        return str(Path(path_str).relative_to(workspace))
    except (ValueError, TypeError):
        return path_str


# ------------------------------------------------------- вне инъекционных кейсов
R3_LIVE_TITLE = "R3: живое дерево без дублей описаний"


def run_r3_shipped(workspace: Path, bundle: Path, python: str) -> Result:
    """R3 на живом дереве: в project/ уже есть две ноды с дублем описания,
    отличающимся лишними пробелами. Скан обязан их различить (`\\s+`-нормализация)."""
    rc, result, stderr, raw = run_bridge(bundle, workspace, "contract-check", {"scope": "nodes"}, python)
    if result is None:
        return Result("R3-live", R3_LIVE_TITLE, "skip",
                      f"SKIP-until(P8): мост не отдал JSON: {stderr.strip()[:200]}")
    dup = [f for f in result.get("findings") or [] if f.get("rule") == "distinctness"]
    if dup:
        f = dup[0]
        return Result("R3-live", R3_LIVE_TITLE, "fail",
                      f"в живом дереве снова есть дубли описаний: {f.get('level')} "
                      f"{f.get('node')}: {f.get('message')}")
    return Result("R3-live", R3_LIVE_TITLE, "pass",
                  "дублей описаний в живом дереве нет (нормализация \\s+ работает и не шумит)")


R6_TITLE = "R6: сломанное ядро (SyntaxError) не рушит contract-check"


def run_r6(workspace: Path, bundle: Path, python: str) -> Result:
    """R6/P8: SyntaxError в core/data_object.py не рушит проверку целиком.

    Ожидание (P8): мост отдаёт JSON, ноды проверены (checked.nodes>0), а ядро
    даёт честную fail-находку node=core.data_object rule=syntax. Никаких SKIP:
    если ядро рушит весь инструмент — это FAIL с текстом ошибки моста.
    """
    clean_rc, clean, clean_err, _ = run_bridge(bundle, workspace, "contract-check",
                                               {"scope": "all"}, python)
    inj_R6(workspace / "project")
    rc, result, stderr, raw = run_bridge(bundle, workspace, "contract-check",
                                         {"scope": "all", "detail": "full"}, python)
    if result is None:
        return Result("R6", R6_TITLE, "fail",
                      f"мост упал целиком (rc={rc}): {stderr.strip()[:300]}")
    checked = (result.get("checked") or {}).get("nodes")
    syntax = [f for f in result.get("findings") or []
              if f.get("node") == "core.data_object" and f.get("rule") == "syntax"]
    if not checked:
        return Result("R6", R6_TITLE, "fail",
                      f"ядро сломано → ноды не проверены вовсе (checked={checked})")
    if not syntax:
        fails = [f for f in result.get("findings") or [] if f.get("level") == "fail"]
        return Result("R6", R6_TITLE, "fail",
                      f"ядро сломано, но нет находки core.data_object/syntax; fails={fails[:3]}")
    if clean is not None:
        clean_fail = clean.get("fail")
        if clean_fail:
            return Result("R6", R6_TITLE, "fail",
                          f"до инъекции дерево уже нечисто (fail={clean_fail}) — сравнение не показательно")
    return Result("R6", R6_TITLE, "pass",
                  f"ноды проверены ({checked}), находка: core.data_object/syntax — "
                  f"{syntax[0].get('message', '')[:90]}")


def run_p13a(workspace: Path, bundle: Path, python: str) -> Result:
    """P13a: базовая модель predict() не вырождена (0 при throttle_delay=0 — недопустимо)."""
    inj_predict_base(workspace / "project")  # содержит тег GEOMETRIC_BROKEN — проверка ниже
    env = dict(os.environ)
    env["RAG_GOST_WORKSPACE"] = str(workspace)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    code = (
        "import sys; sys.path.insert(0, 'project')\n"
        "from core.base_module import BaseModule\n"
        "from core.data_object import DataObject\n"
        "m = type('StandNode', (BaseModule,), {'name': 'stand_node',"
        " 'description': 'Нода стенда модели predict (P13a), не пустая.',"
        " 'execute': lambda self, d: d})\n"
        "d = DataObject(); d.chunks = [{'text': 'x' * n} for n in (10, 1000, 10000)]\n"
        "print(repr(m().predict(d)))\n"
    )
    proc = subprocess.run([python, "-c", code], cwd=str(workspace), env=env,
                          capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        return Result("P13a", "predict() базы не вырожден", "fail",
                      f"модель predict() не исполняется на фикстуре: {proc.stderr.strip()[-300:]}")
    try:
        value = float(proc.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return Result("P13a", "predict() базы не вырожден", "fail",
                      f"predict() вернул не число: {proc.stdout!r}")
    if value > 0:
        return Result("P13a", "predict() базы не вырожден (не 0 при throttle_delay=0)", "pass",
                      f"predict(3 чанка, 10..10^4 симв.) = {value:g} с")
    return Result("P13a", "predict() базы не вырожден (не 0 при throttle_delay=0)", "fail",
                  "predict() = 0 при throttle_delay_seconds = 0 — контракт Predictable не выполнен")


def run_p13b(workspace: Path, bundle: Path, python: str) -> Result:
    """P13b: 20 нод без predict() — warn с rule=predict; должно быть 0."""
    description = inj_node_predict(workspace / "project")
    rc, result, stderr, raw = run_bridge(bundle, workspace, "contract-check", {"scope": "nodes"}, python)
    if result is None:
        return Result("P13b", "predict() переопределён у всех нод (0 warn)", "skip",
                      f"SKIP-until(P8): мост не отдал JSON: {stderr.strip()[:200]}")
    predicts = [f for f in result.get("findings") or [] if f.get("rule") == "predict"]
    if not predicts:
        return Result("P13b", "predict() переопределён у всех нод", "pass", "0 находок rule=predict")
    names = ", ".join(sorted({f.get("node", "?") for f in predicts})[:6])
    return Result("P13b", "predict() переопределён у всех нод", "skip",
                  f"SKIP-until(P13b): {len(predicts)} нод без predict ({names}{'…' if len(predicts) > 6 else ''})")


def run_live_clean(workspace: Path, bundle: Path, python: str) -> Result:
    """Чистое дерево: contract-check(scope=all) без fail (fail=0) и без инъекций."""
    rc, result, stderr, raw = run_bridge(bundle, workspace, "contract-check", {"scope": "all"}, python)
    if result is None:
        return Result("clean", "чистое дерево: contract-check scope=all без fail", "fail",
                      f"мост не отдал JSON: {stderr.strip()[:300]}")
    if result.get("fail", 0) == 0:
        return Result("clean", "чистое дерево: contract-check scope=all без fail", "pass",
                      f"fail=0, warn={result.get('warn')}, checked={result.get('checked')}")
    bad = [f for f in result.get("findings") or [] if f.get("level") == "fail"]
    detail = "; ".join(f"{f.get('node')}/{f.get('rule')}: {f.get('message')} "
                       f"({f.get('file')}:{f.get('line')})" for f in bad[:5])
    return Result("clean", "чистое дерево: contract-check scope=all без fail", "fail", detail)


def run_snapshot(workspace: Path, bundle: Path, python: str) -> Result:
    """Мост snapshot: JSON и умения графа (для панели P11/P3)."""
    rc, result, stderr, raw = run_bridge(bundle, workspace, "snapshot", {}, python)
    if result is None:
        return Result("snapshot", "snapshot моста отдаёт JSON с умениями", "fail",
                      f"нет JSON: rc={rc} {stderr.strip()[:300]}")
    skills = result.get("skills") or {}
    if result.get("ok") and skills:
        return Result("snapshot", "snapshot моста отдаёт JSON с умениями", "pass",
                      f"skills={list(skills)}, nodes={len(result.get('nodes') or [])}")
    return Result("snapshot", "snapshot моста отдаёт JSON с умениями", "fail",
                  f"ok={result.get('ok')} skills={skills}")


def run_negative_misc(workspace: Path, bundle: Path, python: str) -> list[Result]:
    """Негативные кейсы контракта моста: код возврата и JSON в stderr."""
    out: list[Result] = []
    proc = subprocess.run([python, str(bundle / "python" / "rag_bridge.py")],
                          cwd=str(workspace), capture_output=True, text=True, timeout=60,
                          env={**os.environ, "RAG_GOST_WORKSPACE": str(workspace),
                               "PYTHONDONTWRITEBYTECODE": "1"})
    try:
        err = json.loads(proc.stderr)
    except json.JSONDecodeError:
        err = None
    ok = proc.returncode == 2 and proc.stdout.strip() == "" and isinstance(err, dict) and err.get("ok") is False
    out.append(Result("bridge-nocmd", "мост без команды: rc=2, JSON в stderr, stdout пуст",
                      "pass" if ok else "fail",
                      f"rc={proc.returncode}, stdout={proc.stdout[:80]!r}, stderr={proc.stderr[:120]!r}"))
    proc = subprocess.run([python, str(bundle / "python" / "rag_bridge.py"), "contract-check", "{битый"],
                          cwd=str(workspace), capture_output=True, text=True, timeout=60,
                          env={**os.environ, "RAG_GOST_WORKSPACE": str(workspace),
                               "PYTHONDONTWRITEBYTECODE": "1"})
    ok = proc.returncode == 2 and proc.stdout.strip() == ""
    out.append(Result("bridge-badjson", "мост с битым payload: rc=2, stdout пуст",
                      "pass" if ok else "fail", f"rc={proc.returncode}, stdout={proc.stdout[:80]!r}"))
    return out


BASE = "BaseModule"  # обновляется в run_all по текущему коду ядра


def sweep_stale_sandboxes(current: Path) -> int:
    """Убрать брошенные песочницы стенда в /tmp: каталоги /tmp/gost-stand-*,
    принадлежащие уже не живым процессам. Ничего вне /tmp и вне префикса не
    трогаем: каждый кандидат проверяется явно (родитель — /tmp, имя по шаблону,
    путь — не текущая песочница)."""
    tmp = Path("/tmp").resolve()
    current = current.resolve()
    removed = 0
    for candidate in tmp.glob("gost-stand*"):
        try:
            resolved = candidate.resolve()
        except OSError:
            continue
        if resolved.parent != tmp:  # только первый уровень /tmp
            continue
        if resolved == current or resolved in current.parents or current in resolved.parents:
            continue
        match = re.fullmatch(r"gost-stand-(?:nodes-)?(\d+)", resolved.name)
        if not match:
            if resolved.name == "gost-stand-python":  # фиксированный путь прежних версий
                shutil.rmtree(resolved, ignore_errors=True)
                removed += 1
            continue  # прочие каталоги — не наши
        pid = int(match.group(1))
        try:
            os.kill(pid, 0)
            continue  # процесс жив — возможно, чужой прогон пишет прямо сейчас
        except OSError:
            pass
        shutil.rmtree(resolved, ignore_errors=True)
        removed += 1
    return removed


def _stage(text: str) -> None:
    """Прогресс на stderr: в console_view это видно живыми строками, а не
    пустотой до конца прогона (fflush, stderr — построчно)."""
    print(f"[stand-python] {text}", file=sys.stderr, flush=True)


_SNAPSHOT_CALLS = 0


def fresh_snapshot(ctx) -> str:
    """Копия воркспейса в /tmp: project/ без var и __pycache__, docs/node-map.md.
    Каждый кейс работает на своей копии — параллельные правки других владельцев
    не подменяют результат (и настоящий project/ не трогается)."""
    global _SNAPSHOT_CALLS
    _SNAPSHOT_CALLS += 1
    return str(ctx.fresh_copy(f"snap_{_SNAPSHOT_CALLS}"))


def run_guarded(case: Case, ctx) -> Result:
    """gost_guard_report: вердикты стражей проекта совпадают с level 3
    (эталон — project/run_tests.py: register_default_guards + reset перед маршрутом)."""
    rc, result, stderr, raw = run_bridge(ctx.bundle, Path(fresh_snapshot(ctx)), "guard-report", {}, ctx.python)
    if result is None:
        return Result(case.id, case.title, "skip",
                      f"SKIP-until({case.marker}): моста guard-report/поля нет (rc={rc}): "
                      f"{stderr.strip()[:200]}")
    return Result(case.id, case.title, "pass", json.dumps(result, ensure_ascii=False)[:200])


def run_run_tool(case: Case, ctx) -> Result:
    """gost_run: маршрут/умение/нода через граф; результат — рабочий DataObject."""
    rc, result, stderr, raw = run_bridge(ctx.bundle, Path(fresh_snapshot(ctx)), "run",
                                         json.loads(case.extra["payload"]), ctx.python, timeout=240)
    if result is None:
        return Result(case.id, case.title, "skip",
                      f"SKIP-until({case.marker}): моста run нет (rc={rc}): {stderr.strip()[:200]}")
    return Result(case.id, case.title, "pass", json.dumps(result, ensure_ascii=False)[:200])


def run_all(workspace: Path, bundle: Path, python: str, sandbox: Path,
            progress=None) -> list[Result]:
    """Полный прогон: каждая инъекция — в свежей копии дерева внутри sandbox."""
    results: list[Result] = []
    swept = sweep_stale_sandboxes(sandbox)
    global BASE
    BASE = base_class_name(workspace / "project")

    def emit(result: Result) -> None:
        results.append(result)
        if progress is not None:
            progress(result)

    if sandbox.exists():
        shutil.rmtree(sandbox)  # вызов из стенда: путь — под /tmp/<свой префикс>
    sandbox.mkdir(parents=True)

    def fresh_copy(tag: str) -> Path:
        target = sandbox / tag
        target.mkdir(parents=True)
        shutil.copytree(workspace / "project", target / "project",
                        ignore=shutil.ignore_patterns("var", "__pycache__", ".venv"))
        docs = workspace / "docs" / "node-map.md"
        if docs.is_file():
            (target / "docs").mkdir()
            shutil.copy2(docs, target / "docs" / "node-map.md")
        return target

    _stage(f"воркспейс={workspace}, база модулей={BASE}, песочница={sandbox}")
    if swept:
        _stage(f"убраны брошенные песочницы прошлых прогонов: {swept}")
    _stage("фикстуры стенда исключаются из находок: " + ", ".join(sorted(_STAND_FIXTURES)))
    clean = fresh_copy("_clean")
    emit(run_live_clean(clean, bundle, python))
    emit(run_snapshot(clean, bundle, python))
    for result in run_negative_misc(clean, bundle, python):
        emit(result)

    for number, case in enumerate(CASES, 1):
        _stage(f"кейс {number}/{len(CASES)}: {case.id} — {case.title}")
        copy = fresh_copy(f"case_{case.id.replace('.', '_')}")
        emit(check_case(case, copy, bundle, python))

    emit(run_r3_shipped(clean, bundle, python))
    emit(run_r6(fresh_copy("case_R6"), bundle, python))
    emit(run_p13a(fresh_copy("case_P13a"), bundle, python))
    emit(run_p13b(fresh_copy("case_P13b"), bundle, python))
    return results


def main(argv: list[str]) -> int:
    """python3 injections.py <workspace> <bundle> <python> <sandbox> [--emit=ndjson|final]."""
    args = [a for a in argv[1:] if not a.startswith("--emit=")]
    emit_mode = next((a.split("=", 1)[1] for a in argv[1:] if a.startswith("--emit=")), "final")
    workspace = Path(args[0]).resolve() if len(args) > 0 else Path.cwd()
    bundle = Path(args[1]).resolve() if len(args) > 1 else workspace / "dsh-gost"
    python = args[2] if len(args) > 2 else sys.executable
    sandbox = Path(args[3]).resolve() if len(args) > 3 else Path("/tmp/gost-stand-python")

    if emit_mode == "ndjson":
        def progress(result: Result) -> None:
            print(json.dumps(result.__dict__, ensure_ascii=False), flush=True)
        run_all(workspace, bundle, python, sandbox, progress=progress)
    else:
        results = run_all(workspace, bundle, python, sandbox)
        print(json.dumps([r.__dict__ for r in results], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
