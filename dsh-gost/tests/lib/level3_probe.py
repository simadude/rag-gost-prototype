"""
Сверочный скрипт стенда: одновременно прогоняются
  - `project/run_tests.py --level 3` (эталон анализа: trace и вердикты стражей
    по маршрутам check/index/refresh/status) — в СВОЁМ процессе;
  - мост `rag_bridge.py guard-report` (плагин) — в ДРУГОМ процессе, чтобы
    реестр `guards._VERDICTS` не путался.
Работает на временной копии воркспейса: мост пишет отчёты в `<copy>/project/var`,
настоящий project/ не меняется.

Вывод — JSON на stdout:
  {"level3": {"ok": bool, "routes": {mode: {trace: [...], ok, guard_fail}}, "summary": [строки]},
   "bridge": {...ответ моста или null...}, "bridge_rc": N, "bridge_stderr": "..."}
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path


def level3(copy: Path) -> dict:
    project = copy / "project"
    if str(project) not in sys.path:
        sys.path.insert(0, str(project))
    from core import guards  # noqa: E402
    from core.data_object import DataObject  # noqa: E402
    from core.graph_runtime import invoke_main  # noqa: E402
    from run_tests import EXPECTED_ROUTES, _data  # noqa: E402

    guards.register_default_guards()

    def run(mode):
        guards.reset_guard_reports()
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            data = _data(f"stand-level3-{mode}", mode=mode)
            result = invoke_main(data, mode=mode)
        found = [f"{v.node}: {v.reason}" for v in guards.guard_reports() if v.level in ("fail", "warning")]
        return {
            "status": result.status,
            "trace": list(result.trace),
            "expected": list(EXPECTED_ROUTES[mode]),
            "guard_findings": found,
            "errors": list(result.errors),
        }

    routes = {mode: run(mode) for mode in ("check", "index", "refresh", "status")}

    # уточнение-вопрос (как в level 3, подкейс 5)
    guards.reset_guard_reports()
    captured = io.StringIO()
    with contextlib.redirect_stdout(captured):
        ask = _data("stand-level3-followup-ask")
        ask.request.followup = "Что означает нарушение в отчёте?"
        answer = invoke_main(ask, mode="check")
    ask_findings = [f"{v.node}: {v.reason}" for v in guards.guard_reports()
                    if v.level in ("fail", "warning")]
    routes["followup-answer"] = {
        "status": answer.status,
        "trace": list(answer.trace),
        "expected": list(EXPECTED_ROUTES["check"]),
        "guard_findings": ask_findings,
        "errors": list(answer.errors),
        "followup_answer": bool(answer.followup_answer),
    }
    ok = all(
        r["status"] == "done" and r["trace"] == r["expected"] and not r["errors"]
        for r in routes.values()
    ) and routes["followup-answer"]["followup_answer"]
    return {"ok": ok, "routes": routes}


def main() -> int:
    copy = Path(sys.argv[1]).resolve()
    python = sys.argv[2]
    bundle = Path(sys.argv[3]).resolve()
    out: dict = {}
    try:
        out["level3"] = level3(copy)
    except Exception as exc:  # noqa: BLE001
        out["level3"] = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    env = dict(os.environ)
    env["RAG_GOST_WORKSPACE"] = str(copy)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    for command in ("guard-report", "run"):
        payload = '{"route":"check"}' if command == "guard-report" else '{"action":"route","target":"status"}'
        proc = subprocess.run(
            [python, str(bundle / "python" / "rag_bridge.py"), command, payload],
            cwd=str(copy), env=env, capture_output=True, text=True, timeout=180,
        )
        try:
            parsed = json.loads(proc.stdout) if proc.stdout.strip() else None
        except json.JSONDecodeError:
            parsed = None
        out[command] = {"rc": proc.returncode, "json": parsed, "stderr": proc.stderr[-600:]}
    json.dump(out, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
