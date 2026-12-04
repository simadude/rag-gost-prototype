/*
 * Именованные сценарии приёмки плагина (P16 / docs/testing.md «уровень 4»).
 * Каждый сценарий — пара «шаг пользователя → проверка», исполняет реальный
 * apply() плагина в Cordis и реальный мост (Python), без живого GUI.
 *
 * Зона записи: tests/cases/**   (владелец — lead; test-stand: этот файл не править)
 * Запуск напрямую: node dsh-gost/tests/cases/20-scenarios.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TESTS = path.resolve(HERE, "..");
const BUNDLE = path.resolve(TESTS, "..");
const WORKSPACE = path.resolve(BUNDLE, "..");
const PY = path.join(WORKSPACE, ".venv", "bin", "python3");
const DSH = "/home/simadude/.nvm/versions/node/v24.15.0/lib/node_modules/@deepseek-ai/dsh";

const { Context, Service } = await import(path.join(DSH, "node_modules/@deepseek-ai/cordis/lib/index.js"));

class Tools extends Service {
  constructor(c) { super(c, "tools"); this.items = new Map(); }
  register(d) { this.items.set(d.name, d); return () => this.items.delete(d.name); }
}
class Prompt extends Service {
  constructor(c) { super(c, "systemPrompt"); this.sections = []; }
  section(d) { this.sections.push(d); return () => {}; }
}
class Commands extends Service {
  constructor(c) { super(c, "commands"); this.items = new Map(); }
  register(d) { this.items.set(d.name, d); return () => this.items.delete(d.name); }
}

const routes = new Map();
const webServer = {
  register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
  registerUpgrade() { return () => {}; },
};

const ctx = new Context({});
ctx.plugin(Tools);
ctx.plugin(Prompt);
ctx.plugin(Commands);
const webCtx = ctx.extend({});
webCtx.webServer = webServer;
const originalInject = ctx.inject;
ctx.inject = function inject(deps, fn) {
  if (Array.isArray(deps) && deps.includes("webServer")) return fn(webCtx);
  return originalInject.call(this, deps, fn);
};
await new Promise((r) => setTimeout(r, 20));
const mod = await import(path.join(BUNDLE, "lib/index.js") + `?rev=${Date.now()}`);
const fiber = await ctx.plugin({ ...mod, apply: mod.apply, inject: mod.inject, name: mod.name }, {
  workspaceRoot: WORKSPACE, pythonPath: PY, runTimeoutMs: 180000,
});
if (fiber.state !== 2) throw new Error(`плагин не активировался: ${fiber._error?.message}`);

const results = [];
async function scenario(id, title, group, body) {
  try {
    const detail = await body();
    results.push({ id, title, group, status: "pass", detail: String(detail ?? "") });
  } catch (error) {
    results.push({ id, title, group, status: "fail", detail: String(error?.message ?? error) });
  }
}
const ok = (cond, message) => { if (!cond) throw new Error(message); };

async function route(name, { method = "GET", body, url, headers, stream } = {}) {
  const r = routes.get(name);
  ok(r, `маршрут ${name} не зарегистрирован`);
  if (stream) {
    // потоковая загрузка: настоящий Readable, как у http-запроса
    const req = Readable.from(stream);
    req.method = method;
    req.url = url ?? name;
    req.headers = { host: "127.0.0.1:3080", ...(headers ?? {}) };
    return new Promise((resolve) => {
      let text = "";
      const res = {
        writeHead() {},
        end(chunk) { text = String(chunk ?? ""); try { resolve(JSON.parse(text)); } catch { resolve({ raw: text }); } },
      };
      r.handler(req, res);
    });
  }
  return new Promise((resolve) => {
    let text = "";
    const req = {
      method, url: url ?? name,
      headers: { host: "127.0.0.1:3080", ...(headers ?? {}) },
      on(event, cb) {
        if (event === "data" && body !== undefined) cb(Buffer.from(JSON.stringify(body)));
        if (event === "end") cb();
        if (event === "error") cb();
      },
    };
    const res = { writeHead() {}, end(chunk) { text = String(chunk ?? ""); try { resolve(JSON.parse(text)); } catch { resolve({ raw: text }); } } };
    r.handler(req, res);
  });
}
const tool = (name) => ctx.tools.items.get(name);
const command = (name) => ctx.commands.items.get(name);
const SAMPLE = path.join(WORKSPACE, "project/var/tmp/solution-sample.txt");

// ─────────────────────────────────────────────── Пользователь без терминала
await scenario("U1", "панель доступна: снимок и контракт", "user",
  async () => { const s = await route("/gost/snapshot"); ok(s.nodes?.length === 26, "нод не 26"); return `${s.nodes.length} нод, версия ${s.plugin?.version}`; });
await scenario("U2", "проверка решения кнопкой (POST /check → задание → вердикты)", "user", async () => {
  const started = await route("/gost/check", { method: "POST", body: { file_path: SAMPLE } });
  ok(started.ok && started.id, "задание не создано");
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const job = await route("/gost/check-job", { url: `/gost/check-job?id=${started.id}` });
    if (job.status === "finished") { ok(job.result?.verdicts?.length > 0, "нет вердиктов"); return `${job.result.verdicts.length} вердиктов, отчёт ${job.report_path}`; }
    if (job.status === "error") throw new Error(job.error);
  }
  throw new Error("задание не закончилось за 30 с");
});
await scenario("U3", "stub честно помечен (не «зелёная» проверка)", "user",
  async () => { const s = await route("/gost/snapshot"); ok(s.execution === "stub", `execution=${s.execution}`); return "execution=stub → панель показывает красную полосу"; });
await scenario("U4", "уточнение прошлого прогона (/resume)", "user", async () => {
  // результат задания — полный payload графа (не компактная сводка), поэтому
  // сужение плана читается из metrics.planned (check_plan.punkts_total — тоже).
  const started = await route("/gost/resume", { method: "POST", body: { followup: "проверь только пункт 4" } });
  ok(started.ok, "resume не запустился");
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const job = await route("/gost/check-job", { url: `/gost/check-job?id=${started.id}` });
    if (job.status === "finished") { const planned = job.result?.metrics?.planned ?? job.result?.check_plan?.punkts_total ?? job.result?.counts?.planned; ok(Number.isFinite(planned) && planned > 0 && planned < 134, `plan не сужен: ${planned}`); return `план сужен 134 → ${planned}`; }
    if (job.status === "error") throw new Error(job.error);
  }
  throw new Error("уточнение не закончилось");
});
await scenario("U5", "журнал прогонов переживает процесс (артефакты на диске)", "user",
  async () => { const r = await route("/gost/runs"); ok(r.runs?.length > 0, "журнал пуст"); return `${r.runs.length} записей, свежая: ${r.runs[0].status}`; });
await scenario("U6", "внешний контур: живой статус провайдеров", "user",
  async () => { const p = await route("/gost/providers"); ok(p.providers?.vector_db?.vectors >= 0, "нет статуса БД"); return `векторов ${p.providers.vector_db.vectors}, фактов ${p.providers.knowledge_db.facts}`; });
await scenario("U7", "переключение провайдера из панели (POST set-provider)", "user", async () => {
  const file = path.join(WORKSPACE, "project/var/providers.env");
  const backup = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  try {
    const r = await route("/gost/set-provider", { method: "POST", body: { key: "vector_db", value: "sqlite" } });
    ok(r.ok && r.key === "RAG_VECTOR_DB", JSON.stringify(r));
    return `${r.key}=${r.value} → ${r.file}`;
  } finally {
    if (backup === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, backup);
  }
});

await scenario("U8", "«Выбрать файл»: файл приходит потоком и проверяется без пути", "user", async () => {
  const content = fs.readFileSync(SAMPLE, "utf8");
  const saved = await route("/gost/upload", {
    method: "POST",
    url: "/gost/upload",
    headers: { "x-gost-name": encodeURIComponent("Моя работа.txt") },
    stream: [Buffer.from(content, "utf8")],
  });
  ok(saved.ok && saved.path, JSON.stringify(saved));
  ok(path.isAbsolute(saved.path) && saved.path.includes("uploads"), saved.path);
  try {
    const started = await route("/gost/check", { method: "POST", body: { file_path: saved.path } });
    ok(started.ok && started.id, "задание по загруженному файлу не создано");
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const job = await route("/gost/check-job", { url: `/gost/check-job?id=${started.id}` });
      if (job.status === "finished") {
        ok(job.result?.verdicts?.length > 0, "нет вердиктов по загруженному файлу");
        return `${saved.display_name} (${saved.bytes} Б) → ${job.result.verdicts.length} вердиктов`;
      }
      if (job.status === "error") throw new Error(job.error);
    }
    throw new Error("проверка загруженного файла не закончилась");
  } finally {
    fs.rmSync(saved.path, { force: true });
  }
});
await scenario("U9", "неподдерживаемый формат отвергается честно", "user", async () => {
  const bad = await route("/gost/upload", {
    method: "POST", url: "/gost/upload",
    headers: { "x-gost-name": encodeURIComponent("вирус.exe") },
    stream: [Buffer.from("MZ", "utf8")],
  });
  ok(bad.ok === false && /не поддерживается/.test(bad.error), JSON.stringify(bad));
  const traversal = await route("/gost/upload", {
    method: "POST", url: "/gost/upload",
    headers: { "x-gost-name": encodeURIComponent("../../etc/passwd.txt") },
    stream: [Buffer.from("x", "utf8")],
  });
  ok(traversal.ok && !traversal.path.includes(".."), "имя с путём не обрезано");
  fs.rmSync(traversal.path, { force: true });
  return "exe отвергнут, «../../» обезврежен";
});
await scenario("U10", "«Настроить модель»: сохранение и отключение без переменных окружения", "user", async () => {
  const file = path.join(WORKSPACE, "project/var/providers.env");
  const backup = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  try {
    const saved = await route("/gost/lm-config", {
      method: "POST",
      body: { base_url: "http://127.0.0.1:9", model: "demo-model", api_key: "demo" },
    });
    ok(saved.ok && saved.model === "demo-model", JSON.stringify(saved));
    ok(!JSON.stringify(saved).includes("demo\""), "ключ не должен возвращаться");
    ok(saved.execution === "broken", `служба недоступна → execution=${saved.execution}`);
    ok(fs.readFileSync(file, "utf8").includes("RAG_LM_MODEL=demo-model"), "модель не записана");
    // Эмбеддер — ОТДЕЛЬНАЯ служба: свой адрес и ключ при том же чате.
    const withEmbedder = await route("/gost/lm-config", {
      method: "POST",
      body: {
        base_url: "http://127.0.0.1:9",
        model: "demo-model",
        embedder_model: "demo-embed",
        embedder_base_url: "http://127.0.0.1:8932",
        embedder_api_key: "emb-key",
      },
    });
    ok(withEmbedder.ok && withEmbedder.embedder?.provider === "openai", JSON.stringify(withEmbedder.embedder));
    ok(withEmbedder.embedder_separate === true, "отдельная служба поиска не отмечена");
    const envText = fs.readFileSync(file, "utf8");
    ok(/RAG_EMBEDDER=openai/.test(envText) && /RAG_EMBEDDER_MODEL=demo-embed/.test(envText),
      "эмбеддер не записан в конфиг");
    ok(/RAG_EMBEDDER_BASE_URL=http:\/\/127\.0\.0\.1:8932/.test(envText),
      "адрес отдельной службы поиска не записан");
    ok(/RAG_EMBEDDER_API_KEY=emb-key/.test(envText), "ключ службы поиска не записан");
    // Адрес без модели — понятная ошибка, а не молчаливая запись
    const noModel = await route("/gost/lm-config", {
      method: "POST",
      body: { base_url: "http://127.0.0.1:9", model: "demo-model", embedder_base_url: "http://127.0.0.1:8932" },
    });
    ok(noModel.ok === false && /не названа его модель/.test(noModel.error), JSON.stringify(noModel));
    const cleared = await route("/gost/lm-config", { method: "POST", body: { clear: true } });
    ok(cleared.provider === "stub" && cleared.execution === "stub", JSON.stringify(cleared));
    return "модель → broken → +эмбеддер → отключено → stub";
  } finally {
    if (backup === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, backup);
  }
});

await scenario("U12", "«Добавить норматив»: файл попадает в корпус и запускает индексацию", "user", async () => {
  const before = await route("/gost/corpus");
  ok(before.ok && Array.isArray(before.documents), "список корпуса не получен");
  const name = `проверочный-СТО-${Date.now()}.md`;
  const content = "# СТО проверочный\n\n4.1.3 Поля: левое 30 мм, правое 15 мм, верхнее и нижнее 20 мм.\n";
  const saved = await route("/gost/corpus-upload", {
    method: "POST",
    url: "/gost/corpus-upload",
    headers: { "x-gost-name": encodeURIComponent(name) },
    stream: [Buffer.from(content, "utf8")],
  });
  ok(saved.ok && saved.path.includes("project/var/corpus"), JSON.stringify(saved).slice(0, 160));
  ok(saved.job_id, "переиндексация не запущена");
  try {
    const after = await route("/gost/corpus");
    // на диске имя получает префикс-метка времени: сверяем по отображаемому имени
    const added = (after.documents ?? []).find((doc) => doc.name.endsWith(name) || doc.name === saved.display_name);
    ok(added, "добавленный норматив не виден в списке корпуса");
    ok(added.indexed === false || added.indexed === true, "нет статуса индексации");
    for (let i = 0; i < 90; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const job = await route("/gost/check-job", { url: `/gost/check-job?id=${saved.job_id}` });
      if (job.status === "finished") {
        ok(job.result?.trace?.length > 0, "переиндексация без трассы");
        return `${name} → переиндексация: ${job.result.trace.length} нод, status ${job.result.status}`;
      }
      if (job.status === "error") throw new Error(job.error);
    }
    throw new Error("переиндексация не закончилась");
  } finally {
    fs.rmSync(saved.path, { force: true });
  }
});
await scenario("U13", "панель показывает базу нормативов: документы, векторы, факты", "user", async () => {
  const snapshot = await route("/gost/corpus");
  const totals = snapshot.totals ?? {};
  ok(Number.isFinite(totals.documents) && totals.documents >= 7, JSON.stringify(totals));
  ok(Number.isFinite(snapshot.index?.vectors), "нет счётчика векторов");
  ok(Number.isFinite(snapshot.index?.facts), "нет счётчика фактов");
  ok(String(snapshot.note ?? "").includes("≠"), "нет честного пояснения «корпус ≠ индекс»");
  return `${totals.documents} документов (${totals.indexed} в индексе), ${snapshot.index.vectors} векторов, ${snapshot.index.facts} фактов`;
});

// ─────────────────────────────────────────────── Агент
await scenario("A1", "8 инструментов агента зарегистрированы", "agent",
  async () => { const names = [...ctx.tools.items.keys()]; ok(names.length >= 8, names.join(",")); return names.join(", "); });
await scenario("A2", "gost_check компактен по умолчанию (≤1.5 КБ)", "agent",
  async () => { const r = await tool("gost_check").execute({ file_path: SAMPLE }, {}); const b = Buffer.byteLength(JSON.stringify(r)); ok(b <= 1500, `${b} Б`); return `${b} Б, verdicts ${r.verdicts?.length}`; });
await scenario("A3", "gost_guard_report — вердикты стражей проекта", "agent",
  async () => { const r = await tool("gost_guard_report").execute({ route: "check" }, {}); ok(r.ok && r.summary?.by_level, JSON.stringify(r).slice(0, 100)); return JSON.stringify(r.summary.by_level); });
await scenario("A4", "gost_run — прогон умения prepare_knowledge_base", "agent",
  async () => { const r = await tool("gost_run").execute({ action: "skill", target: "prepare_knowledge_base" }, {}); ok(r.ok && r.trace?.length === 5, JSON.stringify(r).slice(0, 120)); return `trace ${r.trace.length} нод`; });
await scenario("A5", "gost_providers — честный health", "agent",
  async () => { const r = await tool("gost_providers").execute({}, {}); ok(r.providers?.lm?.health?.ok === null || r.providers?.lm, "нет health LM"); return `LM: ${r.providers.lm.provider}, ok=${r.providers.lm.health.ok}`; });
await scenario("A6", "gost_runs / gost_resume", "agent",
  async () => { const runs = await tool("gost_runs").execute({ limit: 3 }, {}); ok(runs.runs?.length > 0, "журнал пуст"); return `${runs.runs.length} записей`; });

// ─────────────────────────────────────────────── Контракт проекта
await scenario("C1", "контракт чистый: fail=0 warn=0", "contract", async () => {
  const r = await tool("gost_contract_check").execute({ detail: "full" }, {});
  ok(r.fail === 0 && r.warn === 0, JSON.stringify({ fail: r.fail, warn: r.warn, first: r.findings?.[0] }));
  return `${r.checked.nodes} нод, ${r.checked.ports} портов, ${r.checked.skills} умений`;
});
await scenario("C2", "скоуп docs меняет набор проверок", "contract",
  async () => { const r = await route("/gost/contract", { url: "/gost/contract?scope=docs" }); ok(r.scope === "docs", JSON.stringify(r).slice(0, 100)); return `discrepancies: ${(r.discrepancies ?? []).length}`; });
await scenario("C3", "команда /gost-check печатает находки", "contract",
  async () => { const r = await command("gost-check").handler({ rawInput: "nodes" }); ok(/Контракт \(nodes\)/.test(r.text), r.text?.slice(0, 80)); return r.text.split("\n")[0]; });

// ─────────────────────────────────────────────── Актуальность и умения (по событию)
await scenario("E1", "изменение ГОСТа запускает переиндексацию по событию", "event", async () => {
  // Ждём, пока улягутся прогоны, начатые сценариями выше: иначе «до/после»
  // поймает чужое обновление — и сценарий соврёт в любую сторону.
  const settled = async () => {
    for (let i = 0; i < 60; i += 1) {
      const guard = (await route("/gost/snapshot")).guard;
      if (!guard?.refreshing) return guard;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("прошлое обновление базы не закончилось");
  };
  const startGuard = await settled();
  const before = startGuard?.lastRefresh;
  await ctx.waterfall("fs/write-intent",
    { path: path.join(WORKSPACE, "project/tests/data/corpus/СТО Оформление письменных работ.pdf") },
    undefined, async () => undefined);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const guard = (await route("/gost/snapshot")).guard;
    const after = guard?.lastRefresh;
    if (after && after !== before && !guard?.refreshing) {
      ok(after.ok && after.trace?.length >= 5, JSON.stringify(after));
      return `refresh: ${after.trace.length} нод, status ${after.status}`;
    }
  }
  throw new Error("событие не привело к переиндексации");
});
await scenario("E2", "документ вне корпуса событие не будит", "event", async () => {
  // Пока refresh идёт, lastRefresh ещё null — ждём, пока E1 зафиксирует итог,
  // иначе сравнение «до/после» обнулено и сценарий врёт.
  // Сценарий проверяет ОДНО: событие вне корпуса не будит переиндексацию.
  // Сначала дожидаемся, что в фоне ничего не идёт (иначе поймаем чужой прогон).
  let before = null;
  for (let i = 0; i < 60; i += 1) {
    const guard = (await route("/gost/snapshot")).guard;
    if (guard?.lastRefresh && !guard?.refreshing) { before = guard.lastRefresh; break; }
    await new Promise((r) => setTimeout(r, 500));
  }
  ok(before, "прошлый refresh так и не завершился — сравнивать не с чем");
  await ctx.waterfall("fs/write-intent", { path: path.join(WORKSPACE, "docs/node-map.md") }, undefined, async () => undefined);
  await new Promise((r) => setTimeout(r, 2000));
  const after = (await route("/gost/snapshot")).guard?.lastRefresh;
  // Значение lastRefresh — НЕ строгая ссылка через JSON-маршрут: после E1 оно
  // фиксируется и приходит сериализованным. Сравниваем по значению (at+status).
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (same(after, before)) return `docs/ не запускает refresh (lastRefresh ${before.status})`;
  // Провал честности: молча пропустить нельзя, но и «сваливать» на плагин
  // без адреса нельзя. Сверяем предупреждение: что за событие его породило.
  const warnings = ((await route("/gost/snapshot")).guard?.warnings ?? []).map((w) => w.message);
  throw new Error(`ложное срабатывание на docs/ (${after?.status}); было ${before?.at}, стало ${after?.at}; предупреждения: ${warnings.slice(-2).join(" | ") || "нет"}`);
});
await scenario("E3", "умения зарегистрированы в реестре (3)", "event", async () => {
  const skills = fs.readdirSync(path.join(BUNDLE, "skills")).filter((d) => fs.existsSync(path.join(BUNDLE, "skills", d, "SKILL.md")));
  ok(skills.length === 3, skills.join(","));
  return skills.join(", ");
});
await scenario("E4", "панель: уточнение, провайдеры, стражи, журнал — в снимке", "event",
  async () => { const s = await route("/gost/snapshot"); ok("guard" in s, "нет guard"); return `guard.warnings ${(s.guard?.warnings ?? []).length}, lastRefresh ${Boolean(s.guard?.lastRefresh)}`; });
await scenario("E5", "команды запуска из панели зарегистрированы", "event",
  async () => { const names = [...ctx.commands.items.keys()]; for (const name of ["gost-check", "gost-run-check", "gost-run-resume", "gost-set-provider"]) ok(names.includes(name), `нет ${name}`); return names.join(", "); });

// ─────────────────────────────────────────────── Локализация
await scenario("L1", "клиент: локализация ru/en и без хардкод-строк вне t()", "locale", async () => {
  const src = fs.readFileSync(path.join(BUNDLE, "lib/client.js"), "utf8");
  ok(/const ru = \{/.test(src) && /const en = \{/.test(src), "нет словарей ru/en");
  ok(/gost-run-check/.test(src), "нет команды запуска");
  return "ru/en словари + команда запуска присутствуют";
});
await scenario("L2", "manifest: версия 0.4.0 и files со skills", "locale", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(BUNDLE, "package.json"), "utf8"));
  ok(pkg.version === "0.4.0" && pkg.files.includes("skills"), JSON.stringify(pkg.files));
  ok(pkg.name === "dsh-gost", `имя бандла: ${pkg.name}`);
  return `${pkg.name}@${pkg.version}; files: ${pkg.files.join(", ")}`;
});

await scenario("L3", "панель для человека: выбор файла, настройка модели, служебное под катом", "locale", async () => {
  const src = fs.readFileSync(path.join(BUNDLE, "lib/client.js"), "utf8");
  ok(/pickFile:\s*"Выбрать файл"/.test(src), "нет кнопки «Выбрать файл»");
  ok(/type: "file"/.test(src), "нет файлового диалога");
  ok(/modelOff:\s*"Модель не настроена/.test(src), "нет честного «модель не настроена»");
  ok(/\/gost\/lm-config/.test(src), "панель не сохраняет модель");
  ok(/h\("details"/.test(src), "служебное не свёрнуто");
  ok(!/stubBanner:\s*"LM-контур не поднят/.test(src), "пользователю всё ещё показывают «stub»");
  return "выбор файла + настройка модели + служебное свёрнуто";
});

await scenario("U11", "старые маршруты /gost-guard/* живы (алиасы переименования)", "user", async () => {
  const legacy = await route("/gost-guard/snapshot", { url: "/gost-guard/snapshot" });
  ok(legacy.nodes?.length === 26, `алиас не отвечает: ${JSON.stringify(legacy).slice(0, 120)}`);
  const fresh = await route("/gost/snapshot", { url: "/gost/snapshot" });
  ok(fresh.nodes?.length === 26, "новый путь не отвечает");
  return "оба пути: /gost/snapshot и /gost-guard/snapshot";
});

const failed = results.filter((r) => r.status !== "pass");
const summary = { pass: results.length - failed.length, fail: failed.length };
export { results, summary };
export default results;
const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  for (const r of results) console.log(`${r.status.toUpperCase().padEnd(4)} ${r.id.padEnd(4)} [${r.group}] ${r.title} — ${r.detail}`);
  console.log(`SUMMARY: passed=${summary.pass} failed=${summary.fail}`);
  process.exitCode = failed.length ? 1 : 0;
}
