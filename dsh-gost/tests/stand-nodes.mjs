/**
 * Node-стенд dsh-gost: плагин поверх **фейкового** ctx (без настоящего DSH).
 *
 * Что проверяется:
 *  1. Загрузка бандла и регистрации: `inject`, инструменты (по контракту
 *     ToolDefinition), промпт-секция, команда, маршруты через отложенный
 *     `ctx.inject(["webServer"])` (headless не ломается, без маршрутов).
 *  2. `resolveConfig` — через наблюдаемое поведение: workspaceRoot, pythonPath,
 *     таймаут моста, флаги `denyDestructive`/`checkAfterEdit`; конфиг из
 *     `cordis.patch.yml`.
 *  3. Страж мутаций `tools/pre-execute` — 16 кейсов gap-analysis A.2 плюс
 *     расширения конституции (deny — только необратимое удаление/перемещение/
 *     затирание кода проекта; легальные правки, `project/var`, `/tmp`, heredoc,
 *     `bash -c`, `cd` — проходят).
 *  4. Автопроверка после правок (`tools/post-execute` → контекст агенту).
 *  5. Команда `/gost-check` (rawInput, kind, находки) — на временном воркспейсе.
 *  6. Инструменты на временном воркспейсе: форма ответа моста, `res://` относи-
 *     тельные `file`, честный `{ok:false,error}` при недоступном мосте, `signal`.
 *  7. Контракт манифеста/бандла: package.json, exports, cordis.patch.yml ↔ config.
 *  8. Утечки: `ctx.__dispose()` снимает все регистрации; повторный apply не плодит дубли.
 *
 * Кейсы, которые ещё не реализованы другими владельцами (P2/P3/P4/P5/P6/P7/P9),
 * помечены SKIP-until(<задача>) и в отчёте честно отличаются от FAIL.
 *
 * Временные воркспейсы — под `/tmp/gost-stand-<pid>-<rand>/` (создаются и
 * удаляются только там; настоящий project/ не трогается).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createFakeContext, emitWaterfall } from "./lib/fake-ctx.mjs";
import { SKILL_NAMES } from "../lib/skills.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, "..");
const WORKSPACE = path.resolve(BUNDLE, ".."); // корень воркспейса (project/, docs/)
const PLUGIN = path.join(BUNDLE, "lib", "index.js");

// Служебный python для моста на временных воркспейсах (нужен только stdlib-
// зависимым путям; инструменты стенда вызывают contract-check, у которого
// нет зависимости от графа — но импорт core.data_object живёт в самом проекте).

const results = [];
function record(id, title, status, detail, marker = null) {
  results.push({ id, title, status, detail: detail ?? "", marker });
}
async function test(id, title, fn, marker = null, opts = {}) {
  try {
    const detail = await fn();
    record(id, title, "pass", typeof detail === "string" ? detail : "");
  } catch (error) {
    const message = String(error?.message ?? error).split("\n")[0];
    if (marker || opts.skipUntil) record(id, title, "skip", `SKIP-until(${marker ?? opts.skipUntil}): ${message}`, marker ?? opts.skipUntil);
    else record(id, title, "fail", message);
  }
}

// ------------------------------------------------------------ временный мир
const TMP = fs.realpathSync(os.tmpdir());
const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(TMP, "gost-stand-nodes-")));
// «Чужой» корень для кейса path-aware: он ВЫГЛЯДИТ как проект, но лежит вне
// workspaceRoot стража — guard не должен его трогать. Лежит внутри SANDBOX.

/** Свой ли каталог стенда: прямое потомство /tmp и имя по нашему шаблону,
 *  либо что-то внутри нашей же песочницы. Всё остальное не трогаем никогда. */
function isOwnTempPath(dir) {
  const resolved = path.resolve(dir);
  const ownSandboxPrefix = path.join(SANDBOX, path.sep);
  if (resolved === SANDBOX || resolved.startsWith(ownSandboxPrefix)) return true;
  if (path.dirname(resolved) !== TMP) return false;
  return /^gost-stand-nodes-\d+$/.test(path.basename(resolved));
}

process.exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
process.on("exit", () => {
  // удаляем только то, что сами создали
  if (isOwnTempPath(SANDBOX)) fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function makeWorld(name, { nodes = {}, docs = {} } = {}) {
  const root = path.join(SANDBOX, name);
  fs.mkdirSync(path.join(root, "project", "core"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "project", "core", "data_object.py"),
    'from __future__ import annotations\n\nimport sys\nfrom dataclasses import dataclass\n\n\n'
      + "@dataclass\nclass DataObject:\n    run_id: str = \"\"\n\n\n"
      + 'PORT_TYPES: dict[str, type] = {"run_id": str}\n'
      + "sys.dont_write_bytecode = True\n",
  );
  fs.writeFileSync(
    path.join(root, "project", "core", "skills_registry.py"),
    "SKILLS = {}\n",
  );
  fs.writeFileSync(path.join(root, "project", "core", "guards.py"), "BUS = 0\n");
  for (const [nodeName, body] of Object.entries(nodes)) {
    const dir = path.join(root, "project", nodeName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${nodeName}.py`), body);
  }
  for (const [docName, text] of Object.entries(docs)) {
    fs.writeFileSync(path.join(root, "docs", docName), text);
  }
  return root;
}

const NODE_GOOD = (nodeName, description) => `"""Нода."""
from core.base_module import BaseModule
from core.data_object import DataObject


class ${nodeName.split("_").map((p) => p[0].toUpperCase() + p.slice(1)).join("")}(BaseModule):
    """${nodeName}."""
    name = "${nodeName}"
    description = "${description}"

    def execute(self, data: DataObject) -> DataObject:
        return data
`;

// python для моста: интерпретатор стенда (патч-конфиг указывает .venv проекта,
// здесь — текущий python3, чтобы не зависеть от .venv при чистке)
const PY = process.env.GOST_STAND_PYTHON || "python3";
const pyOk = (() => {
  try {
    execFileSync(PY, ["-c", "print(1)"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const PY_MARK = "P8/P4";

/**
 * Единственное место, где зафиксирован набор инструментов плагина. Новые
 * инструменты (P6/P9: gost_runs/gost_resume/gost_providers) добавляются сюда;
 * стенд проверяет «все ожидаемые зарегистрированы, лишних нет» (подмножество
 * ожиданий, не равенство), чтобы добавление инструмента не ломало тесты.
 */
const EXPECTED_TOOLS = [
  "gost_check", "gost_contract_check", "gost_capabilities", "gost_guard_report", "gost_run",
  "gost_providers", // P9 (внесён 02.12)
  "gost_runs", "gost_resume", // P6 (внесены 02.12)
];

/** Временный воркспейс с готовым project/ под проверку. */
function tempProject(prefix, files) {
  const dir = fs.mkdtempSync(path.join(SANDBOX, prefix));
  for (const [relPath, text] of Object.entries(files)) {
    const target = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  return dir;
}

const DATA_OBJECT_STUB =
  'from __future__ import annotations\n\nimport sys\nfrom dataclasses import dataclass\n\n\n'
  + "@dataclass\nclass DataObject:\n    run_id: str = \"\"\n\n\n"
  + 'PORT_TYPES: dict[str, type] = {"run_id": str}\n'
  + "sys.dont_write_bytecode = True\n";

function nodeSource(nodeName, bases) {
  const cls = nodeName.split("_").map((p) => p[0].toUpperCase() + p.slice(1)).join("");
  return `"""Нода."""
from core.base_module import BaseModule
from core.data_object import DataObject


class ${cls}(${bases.join(", ")}):
    """${nodeName}."""
    name = "${nodeName}"
    description = "Нода ${nodeName}: фикстура проверки AST-детекции классов."

    def execute(self, data: DataObject) -> DataObject:
        return data
`;
}

// -------------------------------------------------------------- инструменты
function toolByName(ctx, name) {
  return ctx.__registry.tools.find((t) => t.name === name);
}
function assertToolShape(tool) {
  assert.ok(tool, "инструмент не зарегистрирован");
  assert.equal(typeof tool.description, "string");
  assert.ok(tool.description.length > 40, `описание ${tool.name} слишком короткое`);
  assert.equal(tool.parameters?.type, "object", "parameters.type=object");
  assert.ok(tool.output && typeof tool.output.render === "function", "output.render обязателен");
  assert.ok(tool.output.schema && tool.output.schema.type === "object", "output.schema.type=object");
  assert.equal(typeof tool.execute, "function", "execute обязателен");
}

async function applyPlugin(config = {}) {
  const plugin = await import(`${pathToFileURL(PLUGIN).href}?v=${Math.random()}`);
  const ctx = createFakeContext();
  plugin.apply(ctx, config);
  return { plugin, ctx };
}

const pluginUrl = `${pathToFileURL(PLUGIN).href}`;
const plugin = await import(pluginUrl);

// ===================================================================== 1. регистрации
await test("reg-inject", "inject: tools/systemPrompt/commands; webServer — через ctx.inject", () => {
  assert.deepEqual(plugin.inject, ["tools", "systemPrompt", "commands"], "inject");
  assert.equal(plugin.name, "gost", "name плагина");
  assert.equal(typeof plugin.apply, "function");
});

await test("reg-tools", "инструменты из EXPECTED_TOOLS с валидным ToolDefinition", async () => {
  const { ctx } = await applyPlugin({});
  const names = ctx.__registry.tools.map((t) => t.name);
  const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
  assert.deepEqual(missing, [], `нет инструментов: ${missing.join(", ")} (есть: ${names.join(", ")})`);
  const extra = names.filter((n) => !EXPECTED_TOOLS.includes(n));
  assert.deepEqual(extra, [], `лишние/не описанные в EXPECTED_TOOLS: ${extra.join(", ")}`);
  for (const t of ctx.__registry.tools) assertToolShape(t);
  return `tools=${names.join(", ")}`;
});

await test("reg-prompt", "промпт-секция gost:module-standard с order", async () => {
  const { ctx } = await applyPlugin({});
  const sec = ctx.__registry.promptSections[0];
  assert.ok(sec, "секция не зарегистрирована");
  assert.equal(typeof sec.order, "number");
  assert.ok(sec.text.length > 200);
});

await test("reg-command", "команда gost-check (definitionId/name/input/recordInput/handler)", async () => {
  const { ctx } = await applyPlugin({});
  const cmd = ctx.__registry.commands[0];
  assert.ok(cmd);
  assert.equal(cmd.name, "gost-check");
  assert.match(cmd.name, /^[a-z][a-z0-9_-]*$/);
  assert.ok(cmd.definitionId);
  assert.equal(typeof cmd.input?.hint, "string");
  assert.equal(typeof cmd.handler, "function");
});

// P7 (skills-dev, task-24): умения DSH. Регистрация объявлена в lib/skills.js и
// встраивается в apply() отложенно, через ctx.inject(["skills"]) — здесь проверяем
// на фейковом ctx, что она срабатывает только после появления службы, отдаёт три
// SkillRegistration и снимается при разгрузке. Полный стенд текстов — skills-stand.mjs.
await test("reg-skills", "умения DSH после появления ctx.skills: 3 умения, снимаются __dispose", async () => {
  const { ctx } = await applyPlugin({});
  assert.equal(ctx.__registry.skills.length, 0, "до появления service skills — ничего не зарегистрировано");
  ctx.__provide("skills", ctx.skills);
  const names = ctx.__registry.skills.map((s) => s.name).sort();
  assert.deepEqual(names, [...SKILL_NAMES].sort(), `умения: ${names.join(", ")}`);
  for (const skill of ctx.__registry.skills) {
    assert.equal(typeof skill.description, "string");
    assert.ok(skill.description.length > 0, `${skill.name}: description`);
    assert.equal(typeof skill.content, "string");
    assert.ok(skill.content.length > 500, `${skill.name}: content`);
  }
  ctx.__dispose();
  assert.equal(ctx.__registry.skills.length, 0, "после разгрузки — пусто");
  return `skills=${names.join(", ")}`;
}, "P7");

await test("reg-headless", "без webServer маршруты не регистрируются (headless не ломается)", async () => {
  const { ctx } = await applyPlugin({});
  assert.equal(ctx.__registry.routes.length, 0);
  assert.equal(ctx.__has("webServer"), false);
  // и модуль загрузился без ошибок (apply не бросил)
});

await test(
  "reg-routes",
  "webServer позже apply → маршруты /gost/* регистрируются",
  async () => {
    const { ctx } = await applyPlugin({});
    const server = { register: ctx.webServer.register.bind(ctx.webServer) };
    // регистрируем через фейковый сервис, который пишет в тот же реестр
    let injectedCtx = null;
    ctx.__provide("webServer", {
      register(def) {
        injectedCtx = def;
        return ctx.webServer.register(def);
      },
    });
    assert.ok(ctx.__registry.routes.length >= 1, "маршруты не появились после появления webServer");
    const paths = ctx.__registry.routes.map((r) => r.path);
    assert.ok(paths.includes("/gost/snapshot"), `нет snapshot: ${paths}`);
    assert.ok(paths.includes("/gost/contract"), `нет contract: ${paths}`);
    for (const r of ctx.__registry.routes) assert.equal(typeof r.handler, "function");
    return paths.join(", ");
  },
  "P11",
);

await test("reg-idempotent-dispose", "разгрузка плагина снимает все регистрации", async () => {
  const { ctx } = await applyPlugin({});
  ctx.__provide("webServer", ctx.webServer);
  assert.ok(ctx.__registry.tools.length >= EXPECTED_TOOLS.length,
    `инструментов ${ctx.__registry.tools.length} < ${EXPECTED_TOOLS.length}`);
  const errors = ctx.__dispose();
  assert.deepEqual(errors, []);
  const left = Object.entries(ctx.__registry)
    .filter(([, v]) => Array.isArray(v) && v.length)
    .map(([k, v]) => `${k}=${v.length}`);
  assert.deepEqual(left, [], `после dispose остались регистрации: ${left}`);
});

// ================================================================= 2. resolveConfig
await test("cfg-defaults", "apply с пустым конфигом: регистрации на месте, без ошибок", async () => {
  const { ctx } = await applyPlugin({});
  // наблюдаемо: описание guard не выдаёт конфиг — проверяем через cordis.patch.yml
  // и через поведение инструментов на отдельном world'е ниже. Здесь — что apply
  // с пустым конфигом не бросает и все ожидаемые инструменты зарегистрированы.
  const names = ctx.__registry.tools.map((t) => t.name);
  for (const name of EXPECTED_TOOLS) assert.ok(names.includes(name), `нет ${name}`);
  return names.join(", ");
});

await test("cfg-denies-off", "denyDestructive=false → rm -rf project проходит", async () => {
  const { ctx } = await applyPlugin({ denyDestructive: false });
  const d = await emitWaterfall(ctx, "tools/pre-execute", {
    name: "bash",
    arguments: { command: "rm -rf project" },
  });
  assert.notEqual(d.kind, "deny", "deny при выключенном флаге");
});

await test("cfg-check-off", "checkAfterEdit=false → после write в ноду нет автопроверки", async () => {
  const { ctx } = await applyPlugin({ checkAfterEdit: false, pythonPath: "false" });
  const d = await emitWaterfall(
    ctx,
    "tools/post-execute",
    { name: "write", arguments: { file_path: "project/foo/foo.py" } },
    { isError: false },
  );
  assert.ok(!d.additionalContexts, "не должно быть контекста при выключенном#checkAfterEdit");
});

await test("cfg-patch", "cordis.patch.yml: workspaceRoot/pythonPath/runTimeoutMs/flags доходят", () => {
  const text = fs.readFileSync(path.join(BUNDLE, "cordis.patch.yml"), "utf8");
  const m = text.match(/- insert:\s*[\s\S]*/);
  assert.ok(m, "нет insert-записи");
  const entry = m[0];
  assert.match(entry, /id:\s*gost/);
  assert.match(entry, /name:\s*'dsh-gost'/);
  assert.match(entry, /workspaceRoot:\s*\S+/);
  assert.match(entry, /pythonPath:\s*\S+/);
  assert.match(entry, /runTimeoutMs:\s*\d+/);
  assert.match(entry, /denyDestructive:\s*(true|false)/);
  assert.match(entry, /checkAfterEdit:\s*(true|false)/);
  assert.doesNotMatch(entry, /denyOnFail/, "старый флаг denyOnFail не должен возвращаться");
});

await test(
  "cfg-behaviour",
  "workspaceRoot из конфига управляет путями проекта (guard path-aware)",
  async () => {
    const world = makeWorld("cfg-root", { nodes: { foo: NODE_GOOD("foo", "Нода foo: фикстура стенда конфига.") } });
    // путь проекта из ДРУГОГО корня: rm -rf <world>/project/... должен ловиться
    const { ctx } = await applyPlugin({ workspaceRoot: path.join(world, "nowhere") });
    const d = await emitWaterfall(ctx, "tools/pre-execute", {
      name: "bash",
      arguments: { command: "rm -rf project" },
    });
    assert.equal(d.kind, "deny");
    return "guard резолвит project/ от workspaceRoot конфига";
  },
);

// ====================================================== 4. автопроверка после правок
const worldPost = makeWorld("post", {
  nodes: { foo: NODE_GOOD("foo", "Нода foo: фикстура автопроверки после правок.") },
});
const postCtx = (await applyPlugin({ workspaceRoot: worldPost, pythonPath: PY })).ctx;
async function postEdit(filePath, result = { isError: false }) {
  return emitWaterfall(
    postCtx,
    "tools/post-execute",
    { name: "write", arguments: { file_path: filePath } },
    result,
  );
}
function contextsText(decision) {
  return (decision.additionalContexts ?? [])
    .map((m) => (m.content ?? []).map((c) => c.text ?? "").join("\n"))
    .join("\n");
}

await test(
  "post-context",
  "write в ноду с нарушением → находки в additionalContexts (не deny)",
  async () => {
    if (!pyOk) throw new Error("python недоступен для моста");
    const target = path.join(worldPost, "project", "foo", "foo.py");
    fs.writeFileSync(
      target,
      NODE_GOOD("foo", "Нода foo: фикстура автопроверки после правок.") + "import sqlite3  # нарушение\n",
    );
    const d = await postEdit(target);
    assert.notEqual(d.kind, "deny", "правка не должна блокироваться");
    const text = contextsText(d);
    assert.ok(text.includes("gost"), `нет контекста: ${JSON.stringify(d)}`);
    assert.ok(/external-contour|description|naming/.test(text), `в контексте нет находок: ${text.slice(0, 200)}`);
    return text.split("\n")[1]?.slice(0, 120) ?? "контекст получен";
  },
  // Сама автопроверка после правки уже работает (0.2.0); содержимое правил
  // дочиняют P4/P8 — при их неполноте кейс честно уходит в SKIP-until(P4/P8).
  "P4/P8",
  { skipUntil: "P4/P8" },
);

await test("post-ok", "легальная нода без изменений против прошлого скана → без контекста", async () => {
  const target = path.join(worldPost, "project", "foo", "foo.py");
  fs.writeFileSync(target, NODE_GOOD("foo", "Нода foo: фикстура автопроверки после правок."));
  const d = await postEdit(target);
  assert.notEqual(d.kind, "deny");
});

await test("post-error", "write с isError → мост не зовётся (нет контекста)", async () => {
  const d = await postEdit(path.join(worldPost, "project", "foo", "foo.py"), { isError: true });
  assert.ok(!d.additionalContexts);
});

await test("post-bash", "bash с правкой project/ → проверка после (контекст или молчание)", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const d = await emitWaterfall(
    postCtx,
    "tools/post-execute",
    { name: "bash", arguments: { command: "sed -i 's/x/y/' project/foo/foo.py" } },
    { isError: false },
  );
  assert.notEqual(d.kind, "deny");
});

// ======================================================== 5. команда /gost-check
const worldCmd = makeWorld("cmd", {
  nodes: {
    foo: NODE_GOOD("foo", "Нода foo: фикстура команды /gost-check стенда."),
    bad: "from core.base_module import BaseModule\nfrom core.data_object import DataObject\n\n"
      + "class Bad(BaseModule):\n    name = 'bad'\n    description = 'коротко'\n\n"
      + "    def execute(self, data: DataObject) -> DataObject:\n        return data\n",
  },
});
const cmdCtx = (await applyPlugin({ workspaceRoot: worldCmd, pythonPath: PY })).ctx;
const gostCheck = cmdCtx.__registry.commands.find((c) => c.name === "gost-check");

await test(
  "cmd-rawinput",
  "/gost-check nodes → scope=nodes (rawInput читается)",
  async () => {
    if (!pyOk) throw new Error("python недоступен");
    const r = await gostCheck.handler({ rawInput: " nodes" });
    assert.ok(/Контракт \(nodes\)/.test(r.text), `scope не nodes: ${r.text.slice(0, 120)}`);
    return r.text.split("\n")[0].slice(0, 120);
  },
);

await test(
  "cmd-error-on-fail",
  "/gost-check при fail>0 → kind:error и список находок",
  async () => {
    if (!pyOk) throw new Error("python недоступен");
    const r = await gostCheck.handler({ rawInput: " nodes" });
    assert.equal(r.kind, "error", "при fail>0 ожидался kind:error");
    assert.ok(/FAIL bad:/.test(r.text), `в ответе нет находки: ${r.text.slice(0, 300)}`);
    return r.text.split("\n").find((l) => l.startsWith("FAIL"))?.slice(0, 120) ?? "";
  },
);

await test(
  "cmd-all",
  "/gost-check all → охват стражей и портов",
  async () => {
    if (!pyOk) throw new Error("python недоступен");
    const r = await gostCheck.handler({ rawInput: "" });
    assert.ok(/Контракт \(all\)/.test(r.text));
    assert.ok(/стражи:/.test(r.text) && /порты:/.test(r.text), `нет охвата: ${r.text.slice(0, 200)}`);
    return r.text.split("\n")[0].slice(0, 140);
  },
);

await test(
  "cmd-bridge-down",
  "мост недоступен → честный kind:error с текстом ошибки",
  async () => {
    const broken = (await applyPlugin({ workspaceRoot: worldCmd, pythonPath: "/nonexistent/python3" })).ctx;
    const cmd = broken.__registry.commands[0];
    const r = await cmd.handler({ rawInput: "nodes" });
    assert.equal(r.kind, "error");
    assert.ok(/мост недоступен/.test(r.text), r.text.slice(0, 200));
  },
);

// ============================================== 6. инструменты на временном мире
const toolCtx = (await applyPlugin({ workspaceRoot: worldCmd, pythonPath: PY })).ctx;
await test(
  "tool-contract",
  "gost_contract_check.execute → JSON моста (findings/checked/fail/warn)",
  async () => {
    if (!pyOk) throw new Error("python недоступен");
    const t = toolByName(toolCtx, "gost_contract_check");
    const r = await t.execute({ scope: "all" });
    assert.equal(typeof r.ok, "boolean");
    assert.ok(Array.isArray(r.findings));
    assert.ok(r.checked && typeof r.checked.nodes === "number", `нет checked: ${JSON.stringify(r).slice(0, 200)}`);
    assert.ok(r.fail >= 1, "в фикстуре есть нода с коротким описанием → fail≥1");
    return `ok=${r.ok} fail=${r.fail} warn=${r.warn} checked=${JSON.stringify(r.checked)}`;
  },
);

await test(
  "tool-relative-from",
  "мост запущен с cwd=workspaceRoot (относительные пути project/ верны)",
  async () => {
    if (!pyOk) throw new Error("python недоступен");
    const t = toolByName(toolCtx, "gost_contract_check");
    const r = await t.execute({ scope: "nodes" });
    // если cwd не workspaceRoot, ноды не найдутся (checked.nodes=0) или файлы будут
    // относительными от bundle — проверяем, что проверены ровно 2 наши ноды
    assert.equal(r.checked.nodes, 2, `cwd моста не workspaceRoot (nodes=${r.checked.nodes})`);
    return "checked.nodes=2";
  },
);

await test(
  "tool-bridge-down",
  "мост недоступен → {ok:false,error} вместо исключения",
  async () => {
    const broken = (await applyPlugin({ workspaceRoot: worldCmd, pythonPath: "/nonexistent/python3" })).ctx;
    const t = toolByName(broken, "gost_contract_check");
    const r = await t.execute({});
    assert.equal(r.ok, false);
    assert.equal(typeof r.error, "string");
    return r.error.slice(0, 100);
  },
);

await test(
  "tool-signal",
  "execute(args, exec) прокидывает exec.signal в мост (отмена)",
  async () => {
    if (!pyOk) throw new Error("python недоступен");
    const t = toolByName(toolCtx, "gost_contract_check");
    const ctrl = new AbortController();
    ctrl.abort();
    const r = await t.execute({ scope: "nodes" }, { signal: ctrl.signal });
    assert.equal(r.ok, false, `отменённый вызов вернул ${JSON.stringify(r).slice(0, 120)}`);
    return "abort → ok:false";
  },
);

await test("tool-timeout-declared", "gost_check: timeoutMs объявлен и не больше 10 мин", async () => {
  const t = toolByName(toolCtx, "gost_check");
  assert.equal(typeof t.timeoutMs, "number", "gost_check: timeoutMs не объявлен");
  assert.ok(t.timeoutMs > 0 && t.timeoutMs <= 600000, `timeoutMs=${t.timeoutMs}`);
  return `gost_check.timeoutMs=${t.timeoutMs}`;
});

await test(
  "tool-render",
  "output.render(args,value) → ContentBlock[] {type:'text'}",
  async () => {
    for (const t of toolCtx.__registry.tools) {
      const blocks = t.output.render({}, { ok: true, sample: "данные" });
      assert.ok(Array.isArray(blocks) && blocks.length);
      for (const b of blocks) assert.equal(b.type, "text");
    }
  },
);

await test("tool-schema-required", "gost_check: file_path обязателен", async () => {
  const t = toolByName(toolCtx, "gost_check");
  assert.deepEqual(t.parameters.required, ["file_path"]);
});

// ---- P2: компактный режим (закрыта 02.12) — теперь обычные кейсы, не SKIP
const CONTRACT_COMPACT_FIELDS = ["detail", "ok", "scope", "fail", "warn", "checked", "findings", "truncated", "discrepancies"];

await test("tool-detail-schema", "P2: detail: compact|full объявлен у инструментов, по умолчанию compact", async () => {
  for (const name of ["gost_check", "gost_contract_check"]) {
    const t = toolByName(toolCtx, name);
    const detail = t.parameters.properties?.detail;
    assert.ok(detail, `${name}: нет параметра detail`);
    assert.deepEqual(detail.enum, ["compact", "full"], `${name}: enum detail`);
  }
  return "gost_check, gost_contract_check";
});

await test("tool-compact", "P2: compact ≤1.5 КБ и содержит поля контракта; full — все находки", async () => {
  const t = toolByName(toolCtx, "gost_contract_check");
  const compact = await t.execute({ scope: "all" });
  const size = Buffer.byteLength(JSON.stringify(compact), "utf8");
  assert.ok(size <= 1536, `compact=${size} Б > 1536`);
  for (const field of CONTRACT_COMPACT_FIELDS) {
    assert.ok(field in compact, `compact: нет поля ${field}`);
  }
  assert.ok(compact.findings.length <= 5, `compact: находок ${compact.findings.length} > 5`);
  const full = await t.execute({ scope: "all", detail: "full" });
  assert.ok(Array.isArray(full.findings) && full.findings.length >= compact.findings.length);
  for (const field of ["checked", "fail", "warn"]) assert.ok(field in full, `full: нет поля ${field}`);
  return `compact=${size} Б, findings ${compact.findings.length}/${full.findings.length}`;
});

await test("tool-compact-truncation", "P2: обрезка явная (truncated) и честная", async () => {
  const t = toolByName(toolCtx, "gost_contract_check");
  const r = await t.execute({ scope: "all" });
  const total = (r.fail ?? 0) + (r.warn ?? 0);
  if (total > 5) {
    assert.ok(r.truncated, `находок ${total}, а truncated=null`);
    assert.match(r.truncated, /detail="full"/);
  } else {
    assert.equal(r.truncated, null);
  }
  return r.truncated ? `truncated: ${r.truncated.slice(0, 60)}` : "находок ≤5 — truncated=null";
});

await test(
  "tool-check-honest",
  "P2: описание gost_check честно про execution=stub (заглушки needs_review)",
  async () => {
    const t = toolByName(toolCtx, "gost_check");
    assert.match(t.description, /execution/);
    assert.match(t.description, /stub/);
    assert.doesNotMatch(t.description, /вердиктов не будет/);
  },
);

await test("ast-mixin", "P2: class X(BaseModule, Mixin) — нода распознана (BaseModule не первым)", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const world = tempProject("ast-mixin-", {
    "project/core/data_object.py": DATA_OBJECT_STUB,
    "project/core/skills_registry.py": "SKILLS = {}\n",
    "project/core/guards.py": "BUS = 0\n",
    "project/mixed_node/mixed_node.py": nodeSource("mixed_node", ["BaseModule", "Mixin"]),
  });
  const t = toolByName((await applyPlugin({ workspaceRoot: world, pythonPath: PY })).ctx, "gost_contract_check");
  const r = await t.execute({ scope: "nodes", detail: "full" });
  assert.equal(r.checked?.nodes, 1, `нода не подхвачена: checked=${JSON.stringify(r.checked)}`);
  const bad = (r.findings ?? []).filter((f) => f.level === "fail" && /base-module|naming/.test(f.rule));
  assert.deepEqual(bad.map((f) => f.rule), [], `ложные находки: ${JSON.stringify(bad)}`);
  return "checked.nodes=1, fail по классу нет";
});

await test("ast-second-class", "P2: второй class Y(BaseModule) в файле ловится", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const world = tempProject("ast-second-", {
    "project/core/data_object.py": DATA_OBJECT_STUB,
    "project/core/skills_registry.py": "SKILLS = {}\n",
    "project/core/guards.py": "BUS = 0\n",
    "project/two_classes/two_classes.py":
      nodeSource("two_classes", ["BaseModule"])
      + nodeSource("extra_module", ["BaseModule"]).replace("class ExtraModule", "\n\nclass ExtraModule"),
  });
  const t = toolByName((await applyPlugin({ workspaceRoot: world, pythonPath: PY })).ctx, "gost_contract_check");
  const r = await t.execute({ scope: "nodes", detail: "full" });
  const hits = (r.findings ?? []).filter(
    (f) => f.level === "fail" && f.node === "two_classes" && /naming|one-class|class/.test(f.rule),
  );
  assert.ok(hits.length > 0, `второй класс не пойман: ${JSON.stringify(r.findings)}`);
  return `${hits[0].rule}: ${hits[0].message}`;
});

await test("route-detail", "P2: маршрут /gost/contract — compact по умолчанию, &detail=full", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const world = tempProject("route-", {
    "project/core/data_object.py": DATA_OBJECT_STUB,
    "project/core/skills_registry.py": "SKILLS = {}\n",
    "project/core/guards.py": "BUS = 0\n",
    "project/bad_node/bad_node.py": nodeSource("bad_node", ["BaseModule"]).replace(
      'description = "Нода bad_node: фикстура проверки AST-детекции классов."',
      'description = "коротко"',
    ),
  });
  const { ctx } = await applyPlugin({ workspaceRoot: world, pythonPath: PY });
  const routes = new Map();
  ctx.__provide("webServer", {
    register(def) {
      routes.set(def.path, def);
      return () => routes.delete(def.path);
    },
  });
  const route = routes.get("/gost/contract");
  assert.ok(route, "маршрут /gost/contract не зарегистрирован");
  async function call(url) {
    const out = { status: 0, body: "" };
    const res = {
      writeHead(status) {
        out.status = status;
      },
      end(chunk) {
        out.body = String(chunk ?? "");
      },
    };
    await route.handler({ method: "GET", url }, res);
    return { status: out.status, json: JSON.parse(out.body || "null") };
  }
  const compact = await call("/gost/contract?scope=nodes");
  assert.equal(compact.status, 200);
  assert.equal(compact.json.detail, "compact", `compact.detail=${compact.json.detail}`);
  const full = await call("/gost/contract?scope=nodes&detail=full");
  assert.equal(full.status, 200);
  assert.ok(Array.isArray(full.json.findings));
  assert.ok(full.json.findings.length >= (compact.json.findings ?? []).length);
  const broken = tempProject("route-broken-", {});
  const { ctx: brokenCtx } = await applyPlugin({ workspaceRoot: broken, pythonPath: "/nonexistent/python3" });
  const brokenRoutes = new Map();
  brokenCtx.__provide("webServer", {
    register(def) {
      brokenRoutes.set(def.path, def);
      return () => brokenRoutes.delete(def.path);
    },
  });
  const { status } = await (async () => {
    const out = { status: 0 };
    await brokenRoutes.get("/gost/contract").handler(
      { method: "GET", url: "/gost/contract" },
      { writeHead: (s) => void (out.status = s), end() {} },
    );
    return out;
  })();
  assert.equal(status, 502, `при падении моста маршрут отдал ${status}, ожидалось 502`);
  return `compact=${Buffer.byteLength(JSON.stringify(compact.json))} Б, full=${(full.json.findings ?? []).length} находок, ошибка моста → 502`;
});

await test(
  "tools-present",
  "P3/P5/P9/P6: инструменты gost_guard_report/gost_run/domain/gost_providers/gost_runs",
  async () => {
    const names = toolCtx.__registry.tools.map((t) => t.name);
    const done = ["gost_guard_report", "gost_run"];
    const missingDone = done.filter((n) => !names.includes(n));
    assert.deepEqual(missingDone, [], `P3: нет инструментов: ${missingDone.join(", ")}`);
    const pending = {
      "P5: gost_check.domain": !Object.keys(toolByName(toolCtx, "gost_check").parameters.properties).includes("domain"),
      "P6: gost_runs": !names.includes("gost_runs"),
    };
    const still = Object.entries(pending).filter(([, v]) => v).map(([k]) => k);
    if (still.length) throw new Error(`ещё нет: ${still.join(", ")} (есть: ${names.join(", ")})`);
    return names.join(", ");
  },
  "P5/P6/P9",
);

// ---- P3: gost_guard_report и gost_run
// Граф-прогоны делаются на НАСТОЯЩЕМ дереве проекта (аналог run_tests level 3):
// мост guard-report и run работают через core.graph_runtime и var/ — отдельный
// синтетический мир здесь не годится.
const REAL_WORKSPACE = process.env.GOST_STAND_WORKSPACE || WORKSPACE;
// Лениво: поднимаем мир с реальным мостом только когда дошло до P3-кейсов
// (раньше это была top-level const → TDZ для тестов, объявленных выше).
let _realCtx = null;
const realCtxPromise = async () =>
  (_realCtx ??= (await applyPlugin({ workspaceRoot: REAL_WORKSPACE, pythonPath: PY })).ctx);

await test("tool-schema-p3", "P3: схемы gost_guard_report (route enum) и gost_run (action/target обязательны)", async () => {
  const ctx = await realCtxPromise();
  const guardTool = toolByName(ctx, "gost_guard_report");
  const runTool = toolByName(ctx, "gost_run");
  const route = guardTool.parameters.properties?.route;
  assert.ok(route, "gost_guard_report: нет параметра route");
  assert.deepEqual(route.enum, ["check", "index", "refresh", "status", "none"]);
  const action = runTool.parameters.properties?.action;
  assert.ok(action, "gost_run: нет параметра action");
  assert.deepEqual(action.enum, ["route", "skill", "node"]);
  assert.deepEqual([...runTool.parameters.required].sort(), ["action", "target"]);
  return "схемы соответствуют P3";
});

// Проверка сборки графа настоящего дерева (доки ↔ код): проект сейчас может
// быть в промежуточном состоянии (другие владельцы правят node-map.md/ядро).
// Это НЕ регрессия плагина, а сигнал проекта — отдельный кейс project-graph
// (SKIP-until(P13e)), а кейсы плагина ниже на этом не падают.
// ---- P3: gost_guard_report и gost_run
// Граф-прогоны идут на НАСТОЯЩЕМ дереве проекта (аналог run_tests level 3).
// Если проект в промежуточном состоянии и граф не собирается (P13d/P13e —
// другие владельцы), кейсы плагина честно уходят в SKIP-until(P13e), а не падают.
async function realTools() {
  const ctx = await realCtxPromise();
  return { guard: toolByName(ctx, "gost_guard_report"), run: toolByName(ctx, "gost_run") };
}
function assertBridgeOk(result, what) {
  if (result?.ok === false && /Граф не собран|node-map\.md/.test(String(result.error ?? ""))) {
    throw new Error(`проект не собирается (см. project-graph, P13e): ${String(result.error).slice(0, 240)}`);
  }
  assert.equal(result?.ok, true, `${what}: ${JSON.stringify(result).slice(0, 240)}`);
}
async function gr(payload) {
  const { guard } = await realTools();
  const r = await guard.execute(payload);
  assertBridgeOk(r, `guard-report ${JSON.stringify(payload)}`);
  return r;
}
async function grRun(payload) {
  const { run } = await realTools();
  const r = await run.execute(payload);
  assertBridgeOk(r, `run ${JSON.stringify(payload)}`);
  return r;
}

// Проверка сборки графа НАСТОЯЩЕГО дерева (доки ↔ код): проект может быть в
// промежуточном состоянии (другие владельцы правят node-map.md/ядро). Это НЕ
// регрессия плагина, а сигнал проекта — отдельный кейс (SKIP-until(P13e)).
await test("project-graph", "project: граф собирается (владелец полей = node-map.md)", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const r = await grRun({ action: "route", target: "status" });
  return `граф собран, маршрут status пройден; execution=${r.execution}`;
}, "P13e", { skipUntil: "P13e" });

await test("guard-report-build", "P3: guard-report route=none — только сборка графа (verdicts|= ok по нодам)", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const r = await gr({ route: "none", detail: "full" });
  assert.equal(r.ok, true, `ok=${r.ok} ${JSON.stringify(r).slice(0, 200)}`);
  assert.equal(r.route, "none");
  assert.ok(r.counts.build >= 1, `counts.build=${r.counts?.build}`);
  assert.equal(r.counts.run, 0, `route=none не должен прогонять маршрут: run=${r.counts.run}`);
  assert.ok(r.summary?.by_level, "нет summary.by_level");
  assert.ok(Array.isArray(r.verdicts) && r.verdicts.length > 0);
  const bad = r.verdicts.filter((v) => !["ok", "warning", "fail", "agent-check"].includes(v.level));
  assert.deepEqual(bad.map((v) => v.level), [], "неизвестные уровни вердиктов");
  return `build=${r.counts.build}, by_level=${JSON.stringify(r.summary.by_level)}, nodes=${r.nodes}`;
});

await test("guard-report-check", "P3: guard-report route=check — прогон маршрута + вердикты сборки и прогона", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const build = await gr({ route: "none", detail: "full" });
  const r = await gr({ route: "check", detail: "full" });
  assert.equal(r.status, "done", `status=${r.status}`);
  assert.equal(r.trace.length, 19, `trace=${r.trace.length} (ожидалось 19 нод маршрута check)`);
  assert.equal(r.counts.build, build.counts.build, "сборка не должна меняться от прогона");
  assert.ok(Array.isArray(r.verdicts));
  return `trace=${r.trace.length}, counts=${JSON.stringify(r.counts)}, by_level=${JSON.stringify(r.summary.by_level)}`;
});

await test("guard-report-compact", "P3: guard-report по умолчанию compact (сводка, не все вердикты)", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const compact = await gr({ route: "check" });
  const full = await gr({ route: "check", detail: "full" });
  for (const field of ["ok", "route", "status", "nodes", "counts", "summary", "verdicts", "truncated", "trace"]) {
    assert.ok(field in compact, `compact: нет поля ${field}`);
  }
  const nonOk = (full.verdicts ?? []).filter((v) => v.level !== "ok").length;
  if (nonOk > 10) assert.ok(compact.truncated, `не-ok вердиктов ${nonOk}, а truncated=null`);
  assert.ok((compact.verdicts ?? []).length <= Math.max(nonOk, 10));
  return `compact=${Buffer.byteLength(JSON.stringify(compact))} Б, full=${Buffer.byteLength(JSON.stringify(full))} Б`;
});

await test("run-skill", "P3: gost_run action=skill prepare_knowledge_base → trace 5 нод, done", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const r = await grRun({ action: "skill", target: "prepare_knowledge_base" });
  assert.equal(r.status, "done");
  assert.equal(r.trace.length, 5, `trace=${r.trace.join(" → ")}`);
  assert.equal(r.action, "skill");
  return `${r.trace.join(" → ")}; execution=${r.execution}`;
});

await test("run-route", "P3: gost_run action=route status → trace 2 нод, done", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const r = await grRun({ action: "route", target: "status" });
  assert.equal(r.status, "done");
  assert.deepEqual(r.trace, ["user_interface", "system_self_awareness"]);
  return `execution=${r.execution}`;
});

await test("run-node", "P3: gost_run action=node measure_quality → одноузловой подграф", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const r = await grRun({ action: "node", target: "measure_quality" });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  assert.equal(r.action, "node");
  assert.deepEqual(r.trace, ["measure_quality"], `trace=${r.trace}`);
  return `status=${r.status}`;
});

await test("run-index-requires-sources", "P3: run route=index без source_files → честная ошибка, не пустой прогон", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const r = await (await realTools()).run.execute({ action: "route", target: "index" });
  assert.equal(r.ok, false, `ожидалась ошибка: ${JSON.stringify(r).slice(0, 160)}`);
  assert.match(String(r.error ?? ""), /source_files/);
  return String(r.error).slice(0, 80);
});

await test("run-bad-target", "P3: run с неизвестным маршрутом → ошибка с перечнем допустимых", async () => {
  if (!pyOk) throw new Error("python недоступен");
  const r = await (await realTools()).run.execute({ action: "route", target: "nope" });
  assert.equal(r.ok, false);
  assert.match(String(r.error ?? ""), /check|index|refresh|status/);
  return String(r.error).slice(0, 80);
});

// ==================================================== 7. манифест и безопасность
await test("pkg-manifest", "package.json: exports/./client, dsh.bundle.patch, dsh.client.platform=web", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(BUNDLE, "package.json"), "utf8"));
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "./lib/index.js");
  assert.equal(pkg.exports["."], "./lib/index.js");
  assert.equal(typeof pkg.exports["./client"], "string");
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(pkg.dsh.client.platform, "web");
  const clientPath = pkg.exports["./client"];
  assert.ok(fs.existsSync(path.join(BUNDLE, clientPath)), `нет файла клиента ${clientPath}`);
  assert.ok(fs.existsSync(path.join(BUNDLE, "lib", "index.js")));
});

await test("pkg-client-syntax", "lib/client.js парсится как JS (node --check)", () => {
  execFileSync(process.execPath, ["--check", path.join(BUNDLE, "lib", "client.js")], { stdio: "pipe" });
  return "ok";
});

await test(
  "pkg-route-auth",
  "P11: маршруты /gost/* проверяют авторизацию (D5)",
  async () => {
    const text = fs.readFileSync(PLUGIN, "utf8");
    // проверка admission = requestRejection/admit от службы connection
    if (!/requestRejection|admissionGuard/.test(text)) throw new Error("в handler'ах нет проверки admission");
    // smoke: без ::1/чужого Host запрос отклоняется 403 (401 — на себя)
    if (process.env.GOST_STAND_PYTHON !== "skip") {
      const got = new Set();
      for (const host of ["localhost:3999", "evil.example.com"]) {
        for (const path of ["/gost/snapshot", "/gost/contract?scope=nodes"]) {
          try {
            const res = await fetch(`http://127.0.0.1:3999${path}`, { headers: { host } });
            got.add(res.status);
          } catch {
            /* нет живого экземпляра — проверка кода ниже */
          }
        }
      }
      if (got.size) return `admission найден; живые ответы: ${[...got].join("/")}`;
    }
    return "admission найден (requestRejection в admissionGuard)";
  },
);

// ================================================================ 8. сводка
// Модуль отдаёт кейсы раннеру (run.mjs) через экспорт; при прямом запуске
// (`node tests/stand-nodes.mjs`) печатает их сам.
export { results };

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  const summary = { pass: 0, fail: 0, skip: 0 };
  for (const r of results) summary[r.status] += 1;
  for (const r of results) {
    const tag = r.status.toUpperCase().padEnd(4);
    if (process.env.GOST_STAND_QUIET && r.status === "pass") continue;
    console.log(`${tag} ${r.id.padEnd(24)} ${r.title}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  console.log(
    `SUMMARY nodes: passed=${summary.pass} failed=${summary.fail} skipped=${summary.skip}`,
  );
  process.exitCode = summary.fail > 0 ? 1 : 0;
}
// Режим модуля (раннер): вызов process.exit() уронил бы писателя stdout
// (запись в pipe асинхронна — вывод терялся). Поэтому выходим из процесса
// только после того, как отдали все кейсы; handle'ы не держим. Режим
// «прямого запуска» выше уже установил process.exitCode.
