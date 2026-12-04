/*
 * Unit-проверки хоста dsh-gost на НАСТОЯЩЕМ Cordis-контексте.
 * Запуск: node dsh-gost/tests/unit-tools.mjs
 *
 * Здесь — инструменты агента и маршруты панели. Страж мутаций и
 * post-execute — в unit-guard.mjs (владелец test-stand).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const DSH_ROOT = "/home/simadude/.nvm/versions/node/v24.15.0/lib/node_modules/@deepseek-ai/dsh";
const { Context } = await import(path.join(DSH_ROOT, "node_modules/@deepseek-ai/cordis/lib/index.js"));
const HERE = path.dirname(new URL(import.meta.url).pathname);
const PLUGIN_ROOT = path.resolve(HERE, "..");
const WORKSPACE = "/home/simadude/Downloads/HW/accelerator";
const PYTHON = path.join(WORKSPACE, ".venv/bin/python3");

const results = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
}

class FakeWebServer {
  constructor() {
    this.routes = new Map();
  }
  register(route) {
    this.routes.set(route.path, route);
    return () => this.routes.delete(route.path);
  }
  async call(routePath, query = "") {
    const route = this.routes.get(routePath);
    if (!route) return { status: 404 };
    let status = 0;
    let body = "";
    await route.handler(
      { method: "GET", url: `${routePath}${query ? `?${query}` : ""}` },
      { writeHead: (s) => (status = s), end: (chunk) => (body = typeof chunk === "string" ? chunk : "") },
    );
    let json;
    try {
      json = JSON.parse(body || "null");
    } catch {
      json = undefined;
    }
    return { status, json, body };
  }
}

// СЕРВИСЫ — настоящие Cordis Service (плагин запускается фиброй и требует
// зависимости как сервисы: простые объекты Cordis не «оплагинивает»).
const { Service } = await import(path.join(DSH_ROOT, "node_modules/@deepseek-ai/cordis/lib/index.js"));
class ToolsService extends Service {
  constructor(c) {
    super(c, "tools");
    this.items = new Map();
  }
  register(definition) {
    this.items.set(definition.name, definition);
    return () => this.items.delete(definition.name);
  }
}
class PromptService extends Service {
  constructor(c) {
    super(c, "systemPrompt");
    this.sections = [];
  }
  section(definition) {
    this.sections.push(definition);
    return () => {};
  }
}
class CommandsService extends Service {
  constructor(c) {
    super(c, "commands");
    this.items = new Map();
  }
  register(definition) {
    this.items.set(definition.name, definition);
    return () => this.items.delete(definition.name);
  }
}

async function mount(config) {
  const ctx = new Context({});
  ctx.plugin(ToolsService);
  ctx.plugin(PromptService);
  ctx.plugin(CommandsService);
  const webServer = new FakeWebServer();
  // webServer — свойство веб-контекста: ставим как значение на дочерний контекст,
  // который плагин получает через ctx.inject(["webServer"], …)
  const webCtx = ctx.extend({});
  webCtx.webServer = webServer;
  ctx.inject = ((original) =>
    function inject(deps, fn) {
      if (Array.isArray(deps) && deps.includes("webServer")) {
        fn(webCtx.extend({ effect: (cb, label) => ctx.effect(cb, label), webServer }));
        return;
      }
      return original.call(this, deps, fn);
    })(ctx.inject);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const mod = await import(path.join(PLUGIN_ROOT, "lib/index.js") + `?rev=${Date.now()}`);
  const fiber = await ctx.plugin({ ...mod, apply: mod.apply, inject: mod.inject, name: mod.name }, config);
  if (fiber.state !== 2) throw new Error(`плагин не активировался: state=${fiber.state} error=${fiber._error?.message}`);
  return { ctx, tools: ctx.tools.items, commands: ctx.commands.items, webServer, mod };
}

const cfg = { workspaceRoot: WORKSPACE, pythonPath: PYTHON, runTimeoutMs: 180000 };
const { tools, commands, webServer, mod } = await mount(cfg);

check("tools registered", tools.has("gost_check") && tools.has("gost_contract_check") && tools.has("gost_capabilities"), [...tools.keys()].join(","));
check("command /gost-check registered", commands.has("gost-check"));
check("inject exposes services", Array.isArray(mod.inject) && mod.inject.includes("tools") && mod.inject.includes("commands"));
check("no webServer in inject (headless-safe)", !(mod.inject ?? []).includes("webServer"));

const contract = tools.get("gost_contract_check");
const compact = await contract.execute({}, { signal: undefined });
const full = await contract.execute({ detail: "full" }, { signal: undefined });
const compactBytes = Buffer.byteLength(JSON.stringify(compact));
const fullBytes = Buffer.byteLength(JSON.stringify(full));
check("contract.check compact default", compact.detail === "compact" && (compact.findings ?? []).length <= 5, `bytes=${compactBytes}`);
check("contract full is full answer", full.detail === undefined && Array.isArray(full.findings) && fullBytes > 0, `compact=${compactBytes} full=${fullBytes}`);
check("contract full keeps traceability fields", Array.isArray(full.findings) && full.findings.every((f) => f.node && f.rule && f.message), `n=${(full.findings ?? []).length}`);
check("contract compact counts match full", compact.fail === full.fail && compact.warn === full.warn, `flex ${compact.fail}/${compact.warn} vs ${full.fail}/${full.warn}`);
check("contract compact has checked counts", compact.checked && typeof compact.checked.nodes === "number");

const gostCheck = tools.get("gost_check");
const sample = path.join(WORKSPACE, "project/var/tmp/solution-sample.txt");
check("sample solution exists", fs.existsSync(sample), sample);
const checkCompact = await gostCheck.execute({ file_path: sample }, { signal: undefined });
const checkFull = await gostCheck.execute({ file_path: sample, detail: "full" }, { signal: undefined });
const cb = Buffer.byteLength(JSON.stringify(checkCompact));
const fb = Buffer.byteLength(JSON.stringify(checkFull));
check("check default compact ≤1500 B", cb <= 1500, `bytes=${cb}`);
check("check full > compact", fb > cb, `${fb} > ${cb}`);
check("check compact keeps execution+summary+report", checkCompact.execution && checkCompact.summary_verdict && checkCompact.report_path, JSON.stringify(checkCompact.report_path));
check("check compact declares truncation", (checkCompact.verdicts ?? []).length <= 5 && (checkCompact.counts?.verdicts ?? 0) >= (checkCompact.verdicts ?? []).length);
check("check verdict matrix preserved in full", Array.isArray(checkFull.verdicts) && checkFull.check_plan && Array.isArray(checkFull.trace) && checkFull.trace.length > 0, `verdicts=${checkFull.verdicts?.length} trace=${checkFull.trace?.length}`);

const missing = await gostCheck.execute({ file_path: path.join(WORKSPACE, "no-such-solution.txt") }, { signal: undefined });
check("missing solution rejected honestly", missing?.execution === "stub" || missing?.ok === false || missing?.status === "rejected" || (missing?.verdicts ?? []).length > 0, JSON.stringify(missing).slice(0, 160));

const caps = await tools.get("gost_capabilities").execute({ question: "парсер PDF" }, { signal: undefined });
check("capabilities has report+verdict", Boolean(caps?.capabilities_report?.verdict), (caps?.capabilities_report?.verdict ?? "").slice(0, 60));

const routeCompact = await webServer.call("/gost/contract", "scope=all");
const routeFull = await webServer.call("/gost/contract", "scope=all&detail=full");
check("route /contract default compact", routeCompact.status === 200 && routeCompact.json?.detail === "compact" && (routeCompact.json?.findings ?? []).length <= 5, `status=${routeCompact.status} detail=${routeCompact.json?.detail}`);
check("route /contract detail=full works", routeFull.status === 200 && Array.isArray(routeFull.json?.findings));
const snapshot = await webServer.call("/gost/snapshot");
check("route /snapshot alive", snapshot.status === 200 && Array.isArray(snapshot.json?.nodes) && snapshot.json.nodes.length > 0, `nodes=${snapshot.json?.nodes?.length}`);

const cmdOut = await commands.get("gost-check").handler({ rawInput: "nodes" });
check("command /gost-check nodes prints findings", Boolean(cmdOut?.text) && /Контракт \(nodes\)/.test(cmdOut.text), (cmdOut?.text ?? "").slice(0, 60));

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
console.log(`SUMMARY passed=${results.length - failed.length} failed=${failed.length} skipped=0`);
// Агрегатор run.mjs импортирует этот модуль и ждёт `results` со статусами
// pass|fail (как unit-guard.mjs). Встроенный прогон НЕ должен убивать процесс,
// поэтому exit вызываем только при прямом запуске.
export const results_forStand = results.map((r) => ({
  id: r.name,
  status: r.ok ? "pass" : "fail",
  title: r.name,
  detail: r.detail,
}));
export { results_forStand as default };
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exit(failed.length ? 1 : 0);
}
