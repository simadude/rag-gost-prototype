#!/usr/bin/env node
/**
 * Единый раннер автостенда dsh-gost (P17): `node dsh-gost/tests/run.mjs`.
 *
 * Две половины:
 *  - node:  stand-nodes.mjs  — плагин поверх фейкового ctx (присоединяется к прогону);
 *  - python: lib/injections.py — инъекции нарушений контракта в копии project/
 *           под /tmp + вызовы моста (поток NDJSON, построчный вывод сразу).
 *
 * Выход: PATH-строка на каждый кейс (`PASS|FAIL|SKIP`), затем одна строка
 * `SUMMARY: passed=N failed=N skipped=M` и расшифровка по половинам.
 * Код возврата: 0 — FAIL нет; 1 — есть FAIL. SKIP — не провал (правило ещё
 * не реализовано другой задачей плана, помечено SKIP-until(<P#>) в деталях).
 *
 * Переменные окружения:
 *   GOST_STAND_PYTHON     — python для моста (по умолчанию: .venv/bin/python3 в воркспейсе, иначе python3)
 *   GOST_STAND_SKIP_PYTHON=1 — только node-половина
 *   GOST_STAND_QUIET=1    — не печатать PASS-кейсы (итог и провалы остаются)
 *   GOST_STAND_SCAN=1     — писать отчёт прогона в docs/audit/stand-report.md
 *   GOST_STAND_SANDBOX    — корень для временных копий (по умолчанию /tmp/gost-stand-<pid>)
 *   GOST_STAND_SKIP_SCENARIOS=1 — без уровня 4 (сценарии приёмки, ~2 мин)
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, "..");
const WORKSPACE = path.resolve(BUNDLE, "..");
const QUIET = Boolean(process.env.GOST_STAND_QUIET);

/** Кейсы, которые сейчас честно упираются в чужую задачу плана.
 *  Нужны для сверки: если все они «зелёные кейсы», а в прогоне их нет — раннер
 *  предупреждает, что половина стенда не запускалась. */
const EXPECTED_GUARD_CASES = 36;
const EXPECTED_NODES_CASES = 38;
const EXPECTED_PY_CASES = 29;
const EXPECTED_SCENARIO_CASES = 30; // tests/cases/20-scenarios.mjs — сценарии приёмки (P16)

function pickPython() {
  if (process.env.GOST_STAND_PYTHON) return process.env.GOST_STAND_PYTHON;
  const venv = path.join(WORKSPACE, ".venv", "bin", "python3");
  return fs.existsSync(venv) ? venv : "python3";
}

function sandboxRoot() {
  const fromEnv = process.env.GOST_STAND_SANDBOX;
  const root = fromEnv
    ? path.resolve(fromEnv)
    : path.join(os.tmpdir(), `gost-stand-${process.pid}`);
  const tmp = path.resolve(os.tmpdir());
  if (!root.startsWith(tmp + path.sep) && root !== tmp) {
    throw new Error(`временные копии можно держать только под ${tmp}: ${root}`);
  }
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function line(tag, id, title, detail) {
  const colored = process.stdout.isTTY && !QUIET;
  const paint = (code, text) => (colored ? `\x1b[${code}m${text}\x1b[0m` : text);
  const tagText = tag === "PASS" ? paint(32, "PASS") : tag === "FAIL" ? paint(31, "FAIL") : paint(33, "SKIP");
  if (tag === "PASS" && QUIET) return;
  process.stdout.write(`${tagText} ${String(id).padEnd(24)} ${title}${detail ? ` — ${detail}` : ""}\n`);
}

// Собственная песочница прогона (python-копии) и флаг преждевременного выхода.
const OWN_SANDBOX = sandboxRoot();
process.on("exit", () => {
  // убираем только свой каталог (/tmp/gost-stand-<pid>), если вышли раньше конца
  const tmp = path.resolve(os.tmpdir());
  const target = path.resolve(OWN_SANDBOX);
  if (path.dirname(target) === tmp && /^gost-stand-\d+$/.test(path.basename(target))) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

const summary = { pass: 0, fail: 0, skip: 0 };
const byHalf = {
  node: { pass: 0, fail: 0, skip: 0, cases: 0 },
  python: { pass: 0, fail: 0, skip: 0, cases: 0 },
  scenarios: { pass: 0, fail: 0, skip: 0, cases: 0 },
};
const failList = [];
function count(half, status, item) {
  summary[status] += 1;
  byHalf[half][status] += 1;
  byHalf[half].cases += 1;
  if (status === "fail") failList.push({ half, ...item });
}

// ------------------------------------------------------------------ node-половина
async function runHalf(half, file, expected) {
  let results;
  try {
    ({ results } = await import(new URL(file, import.meta.url).href));
  } catch (error) {
    const msg = String(error?.message ?? error).split("\n")[0];
    line("FAIL", `${half}-runner`, `${file}: не загрузился`, msg);
    count("node", "fail", { id: `${half}-runner`, title: file, detail: msg });
    return;
  }
  for (const r of results) {
    line(r.status.toUpperCase(), r.id, r.title, r.detail);
    count("node", r.status, { id: r.id, title: r.title, detail: r.detail });
  }
  if (results.length !== expected) {
    process.stderr.write(
      `[stand] ВНИМАНИЕ: ${file}: кейсов ${results.length}, ожидалось ${expected} `
        + "(добавили/убрали кейс — обновите EXPECTED_* в run.mjs)\n",
    );
  }
}

async function runNode() {
  await runHalf("guard", "./unit-guard.mjs", EXPECTED_GUARD_CASES);
  await runHalf("nodes", "./stand-nodes.mjs", EXPECTED_NODES_CASES);
  // Настоящий cordis (если найден в установке DSH) — дым плагина без фейкового ctx.
  try {
    const { runRealCordis } = await import(new URL("./lib/real-cordis.mjs", import.meta.url).href);
    for (const r of await runRealCordis()) {
      line(r.status.toUpperCase(), r.id, r.title, r.detail);
      count("node", r.status, { id: r.id, title: r.title, detail: r.detail });
    }
  } catch (error) {
    line("FAIL", "real-cordis-runner", "реальный cordis: ошибка раннера", String(error?.message ?? error));
    count("node", "fail", { id: "real-cordis-runner", title: "реальный cordis", detail: String(error?.message ?? error) });
  }
  // Готовые кейсы других владельцев: unit-tools.mjs (инструменты/маршруты).
  // Подключаем, если файл есть и экспортирует results (или массив).
  const extra = path.join(HERE, "unit-tools.mjs");
  if (fs.existsSync(extra)) {
    try {
      const mod = await import(new URL("./unit-tools.mjs", import.meta.url).href);
      const items = mod.results_forStand ?? mod.results ?? mod.default ?? [];
      for (const r of items) {
        const status = String(r.status ?? (r.pass ? "pass" : "fail")).toLowerCase();
        line(status.toUpperCase(), r.id ?? r.name ?? "?l", r.title ?? "", r.detail ?? r.reason ?? "");
        count("node", status, { id: r.id ?? r.name, title: r.title, detail: r.detail });
      }
      if (!items.length) process.stderr.write("[stand] unit-tools.mjs: нет кейсов (results пуст)\n");
    } catch (error) {
      const msg = String(error?.message ?? error).split("\n")[0];
      line("FAIL", "unit-tools-runner", "unit-tools.mjs не отработал", msg);
      count("node", "fail", { id: "unit-tools-runner", title: "unit-tools.mjs", detail: msg });
    }
  }
}

// ------------------------------------------------------- уровень 4: сценарии приёмки
/** tests/cases/**: «шаг пользователя → проверка» на реальном apply() плагина.
 *  Каждый сценарий поднимает свой живой ctx, поэтому его кейсы идут отдельной
 *  половиной (не смешиваются с unit-стендом) и учитываются в SUMMARY. */
async function runScenarios() {
  const dir = path.join(HERE, "cases");
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort();
  for (const file of files) {
    let items;
    try {
      const mod = await import(new URL(`./cases/${file}`, import.meta.url).href);
      items = mod.results ?? mod.default ?? [];
    } catch (error) {
      const msg = String(error?.message ?? error).split("\n")[0];
      line("FAIL", `cases/${file}`, "сценарии приёмки: не загрузились", msg);
      count("scenarios", "fail", { id: `cases/${file}`, title: "сценарии приёмки", detail: msg });
      continue;
    }
    for (const r of items) {
      line(String(r.status).toUpperCase(), r.id, `[${r.group ?? "case"}] ${r.title}`, r.detail);
      count("scenarios", r.status, { id: r.id, title: r.title, detail: r.detail });
    }
  }
  if (byHalf.scenarios.cases !== EXPECTED_SCENARIO_CASES) {
    process.stderr.write(
      `[stand] ВНИМАНИЕ: сценариев ${byHalf.scenarios.cases}, ожидалось ${EXPECTED_SCENARIO_CASES} `
        + "(добавили/убрали сценарий — обновите EXPECTED_SCENARIO_CASES в run.mjs)\n",
    );
  }
}

// ---------------------------------------------------------------- python-половина
async function runPython() {
  const python = pickPython();
  const sandbox = path.join(OWN_SANDBOX, "python");
  const script = path.join(HERE, "lib", "injections.py");
  const child = spawn(python, [script, WORKSPACE, BUNDLE, python, sandbox, "--emit=ndjson"], {
    cwd: WORKSPACE,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const finished = new Promise((resolve) => {
    child.on("close", (code) => resolve(code));
  });
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const row = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!row) continue;
      let item;
      try {
        item = JSON.parse(row);
      } catch (error) {
        process.stderr.write(`[stand] нечитаемая строка python-стенда: ${row.slice(0, 200)}\n`);
        continue;
      }
      const status = String(item.status).toLowerCase();
      line(status.toUpperCase(), item.id, item.title, item.detail);
      count("python", status, { id: item.id, title: item.title, detail: item.detail });
    }
  });
  const code = await finished;
  if (buffer.trim()) {
    // последняя строка без \n — не теряем
    try {
      const item = JSON.parse(buffer.trim());
      const status = String(item.status).toLowerCase();
      line(status.toUpperCase(), item.id, item.title, item.detail);
      count("python", status, { id: item.id, title: item.title, detail: item.detail });
    } catch {
      process.stderr.write(`[stand] хвост вывода python-стенда: ${buffer.slice(-300)}\n`);
    }
  }
  if (code !== 0) {
    const msg = stderr.trim().split("\n").slice(-6).join("\n");
    line("FAIL", "python-runner", "python-стенд завершился с ошибкой", `rc=${code}: ${msg}`);
    count("python", "fail", { id: "python-runner", title: "python-стенд завершился с ошибкой", detail: msg });
  }
  if (byHalf.python.cases === 0 && code === 0) {
    process.stderr.write("[stand] ВНИМАНИЕ: python-половина не дала ни одного кейса\n");
  } else if (byHalf.python.cases !== EXPECTED_PY_CASES) {
    process.stderr.write(
      `[stand] ВНИМАНИЕ: python-кейсов ${byHalf.python.cases}, ожидалось ${EXPECTED_PY_CASES} `
        + `(добавили/убрали кейс — обновите EXPECTED_PY_CASES в run.mjs)\n`,
    );
  }
}

const startedAt = Date.now();
await runNode();
if (!process.env.GOST_STAND_SKIP_PYTHON) await runPython();
if (!process.env.GOST_STAND_SKIP_SCENARIOS) await runScenarios();

const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
process.stdout.write(
  `\nSUMMARY: passed=${summary.pass} failed=${summary.fail} skipped=${summary.skip}\n`
    + `  node:   passed=${byHalf.node.pass} failed=${byHalf.node.fail} skipped=${byHalf.node.skip}`
    + ` (${byHalf.node.cases} кейсов)\n`
    + `  python: passed=${byHalf.python.pass} failed=${byHalf.python.fail} skipped=${byHalf.python.skip}`
    + ` (${byHalf.python.cases} кейсов)\n`
    + `  сценарии: passed=${byHalf.scenarios.pass} failed=${byHalf.scenarios.fail} skipped=${byHalf.scenarios.skip}`
    + ` (${byHalf.scenarios.cases} сценариев приёмки)\n`
    + `  время: ${elapsed} с\n`,
);
if (failList.length) {
  process.stdout.write("FAIL:\n");
  for (const f of failList) process.stdout.write(`  [${f.half}] ${f.id}: ${f.detail}\n`);
}
if (summary.skip) {
  process.stdout.write("SKIP (правило ещё не реализовано — задача плана указана):\n");
}

if (process.env.GOST_STAND_SCAN) {
  const out = path.join(WORKSPACE, "docs", "audit", "stand-report.md");
  const rows = failList.map((f) => `| ${f.half} | ${f.id} | ${f.detail.replace(/\|/g, "\\|")} |`).join("\n");
  fs.writeFileSync(
    out,
    `# Прогон автостенда dsh-gost\n\nДата: ${new Date().toISOString()}\n\n`
      + `SUMMARY: passed=${summary.pass} failed=${summary.fail} skipped=${summary.skip}\n\n`
      + `| половина | кейс | деталь |\n|---|---|---|\n${rows || "| — | — | — |"}\n`,
  );
  process.stdout.write(`отчёт: ${out}\n`);
}
process.exitCode = summary.fail > 0 ? 1 : 0;
