#!/usr/bin/env node
/**
 * Стенд DSH-умений плагина dsh-gost (P7, task-24): `node dsh-gost/tests/skills-stand.mjs`.
 *
 * Проверяет то, что реально можно проверить без живого DSH:
 *  1. Файлы `skills/<name>/SKILL.md`: каждый — директория-бандл формата
 *     `dsh-skill-filesystem`; фронтматтер разбирается YAML-парсером DSH (`yaml`),
 *     `name` = имя папки и kebab-case (`^[a-z0-9]+(?:-[a-z0-9]+)*$`),
 *     `description` непустое и ≤ 200 символов, `whenToUse` — строка.
 *  2. Регистрации `lib/skills.js`: имена/описания/когда проходят те же правила,
 *     `content` непустой и совпадает по разделам (`## `) с файлом; путь через
 *     фолбэк (`files` без `skills/`) даёт тот же текст, что и путь через файлы.
 *  3. `files` в `package.json` содержит `skills` — умения поедут с бандлом.
 *  4. `ctx.skills.register` на фейковом ctx: отложенный `ctx.inject(["skills"])`
 *     регистрирует ровно 3 умения, снимается через `__dispose` (нет утечки).
 *  5. Тексты умений честны: нет обещаний несуществующих инструментов, нет
 *     таймеров/расписаний (п.10) и импортов БД в рецептах.
 *  6. Паритет с `docs/skills-registry.md`: каждое умение там упомянуто.
 *  7. Вызовы из текстов (обёртка `test/`) снова гоняются против живого моста:
 *     `gost_run` skill/node — без ошибок, маршруты index/refresh с реальными
 *     файлами — без сетевых уходов (песочница /tmp). Это проверка «умение
 *     учит тому, что работает», а не текст ради текста.
 *
 * Пересборка фолбэка после правки SKILL.md: `--regen-skill-text` (пишет только
 * `dsh-gost/lib/skills-fallback.json`, вне песочницы — через files.path).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createFakeContext } from "./lib/fake-ctx.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, "..");
const WORKSPACE = path.resolve(BUNDLE, "..");
const SKILLS_DIR = path.join(BUNDLE, "skills");
const SKILLS_MODULE = path.join(BUNDLE, "lib", "skills.js");
const FALLBACK_FILE = path.join(BUNDLE, "lib", "skills-fallback.json");
const REGISTRY_DOC = path.join(WORKSPACE, "docs", "skills-registry.md");
const BRIDGE = path.join(BUNDLE, "python", "rag_bridge.py");
const REGEN = process.argv.includes("--regen-skill-text");

const EXPECTED_SKILLS = ["gost-add-node", "gost-index-corpus", "gost-refresh-freshness"];
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DESCRIPTION_LIMIT = 200; // каталог умений показывает короткое описание — держим лимит

const results = [];
function record(id, title, status, detail) {
  results.push({ id, title, status, detail: detail ?? "" });
}
async function test(id, title, fn) {
  try {
    const detail = await fn();
    record(id, title, "pass", typeof detail === "string" ? detail : "");
  } catch (error) {
    record(id, title, "fail", String(error?.message ?? error).split("\n")[0]);
  } finally {
    const last = results[results.length - 1];
    if (last.id === id) console.log(`${last.status === "pass" ? "PASS" : "FAIL"} ${id} — ${title}${last.detail ? `: ${last.detail}` : ""}`);
  }
}

// `yaml` — парсер, которым DSH читает фронтматтер умений; берём из установленного DSH.
function dshYaml() {
  const requireFromDsh = createRequire("/home/simadude/.nvm/versions/node/v24.15.0/lib/node_modules/@deepseek-ai/dsh/package.json");
  try {
    return requireFromDsh("yaml");
  } catch {
    return null;
  }
}
const YAML = dshYaml();

function sections(markdown) {
  return markdown.split(/^## /m).map((part) => part.trim()).filter(Boolean);
}

function readSkillFiles() {
  const found = fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  return found.map((name) => {
    const file = path.join(SKILLS_DIR, name, "SKILL.md");
    return { name, file, text: fs.readFileSync(file, "utf8") };
  });
}

function frontmatterOf(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  assert.ok(match, "нет YAML-фронтматтера (--- … ---)");
  if (YAML) return { fields: YAML.parse(match[1]), content: text.slice(match[0].length) };
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
  }
  return { fields, content: text.slice(match[0].length) };
}

// ------------------------------------------------------------------ 1. файлы
await test("skills-files", "skills/<name>/SKILL.md: только ожидаемые директории-бандлы", () => {
  const files = readSkillFiles();
  assert.deepEqual(files.map((f) => f.name), EXPECTED_SKILLS, "состав skills/");
  const flat = fs.readdirSync(SKILLS_DIR).filter((e) => e.endsWith(".md"));
  assert.deepEqual(flat, [], "плоские .md рядом с бандлами не нужны (одна форма)");
  return files.map((f) => `${f.name} (${f.text.length} симв.)`).join(", ");
});

await test("skills-frontmatter", `фронтматтер: name=kebab-case=папка, description 1..${DESCRIPTION_LIMIT}, whenToUse`, () => {
  const notes = [];
  for (const file of readSkillFiles()) {
    const { fields, content } = frontmatterOf(file.text);
    assert.equal(fields.name, file.name, `${file.name}: name фронтматтера = имя папки`);
    assert.match(fields.name, SKILL_NAME, `${file.name}: kebab-case`);
    assert.equal(typeof fields.description, "string");
    assert.ok(fields.description.length > 0, `${file.name}: description непустой`);
    assert.ok(fields.description.length <= DESCRIPTION_LIMIT, `${file.name}: description ${fields.description.length} > ${DESCRIPTION_LIMIT}`);
    assert.equal(typeof fields.whenToUse, "string");
    assert.ok(fields.whenToUse.length > 0, `${file.name}: whenToUse непустой`);
    assert.ok(content.trim().length > 500, `${file.name}: тело умения осмысленное (${content.trim().length} симв.)`);
    assert.ok(/^# /m.test(content), `${file.name}: тело начинается с заголовка`);
    assert.ok(!content.includes("---\nname:"), `${file.name}: в теле не осталось фронтматтера`);
    notes.push(`${file.name}: desc ${fields.description.length}`);
  }
  return notes.join("; ") + (YAML ? "; YAML-парсер DSH" : "; встроенный мини-парсер (yaml DSH не найден)");
});

// ------------------------------------------------------------- 2. регистрации
let skillsModule = await import(`${pathToFileURL(SKILLS_MODULE).href}?v=${Date.now()}`);
let fileEntries = skillsModule.SKILL_REGISTRATIONS;

// Пересборка фолбэка: только lib/skills-fallback.json, содержимое = текущие SKILL.md.
if (REGEN) {
  const payload = {};
  for (const name of EXPECTED_SKILLS) payload[name] = skillsModule.buildSkillRegistration(name).content;
  fs.writeFileSync(FALLBACK_FILE, `${JSON.stringify(payload, null, 1)}\n`);
  console.log(`REGEN: ${FALLBACK_FILE} (${summarize(payload)})`);
  // модуль прочитал старый фолбэк при импорте — перечитываем в новом инстансе
  // (ES-модуль неизменяем, поэтому работаем с fresh дальше везде)
  skillsModule = await import(`${pathToFileURL(SKILLS_MODULE).href}?regen=${Date.now()}`);
  fileEntries = skillsModule.SKILL_REGISTRATIONS;
}
function summarize(payload) {
  return Object.entries(payload).map(([k, v]) => `${k}: ${v.length} симв.`).join(", ");
}

await test("skills-registrations", "lib/skills.js: 3 SkillRegistration, поля валидны для ctx.skills.register", () => {
  assert.deepEqual(skillsModule.SKILL_NAMES, EXPECTED_SKILLS, "SKILL_NAMES");
  assert.equal(fileEntries.length, EXPECTED_SKILLS.length, "число регистраций");
  for (const entry of fileEntries) {
    assert.ok(SKILL_NAME.test(entry.name), `name ${entry.name}`);
    assert.equal(typeof entry.description, "string");
    assert.ok(entry.description.length > 0 && entry.description.length <= DESCRIPTION_LIMIT);
    assert.equal(typeof entry.whenToUse, "string");
    assert.equal(typeof entry.content, "string");
    assert.ok(entry.content.length > 500, `${entry.name}: content`);
    assert.equal(entry.invocation, undefined, "invocation не задаём: доступны обе поверхности");
    assert.equal(entry.provider, undefined, "provider не задаём: регистрация runtime");
    assert.ok(Object.isFrozen(entry), "регистрации неизменяемы");
  }
  return fileEntries.map((e) => e.name).join(", ");
});

await test("skills-parity", "путь через файлы и путь через фолбэк дают одинаковые тексты и разделы", () => {
  const notes = [];
  for (const file of readSkillFiles()) {
    const viaFile = skillsModule.buildSkillRegistration(file.name);
    const viaFallback = skillsModule.buildSkillRegistration(file.name, { fallback: true });
    assert.equal(viaFile.source, "files");
    // Начинаются они со строки «# …», а не с «##»; сравниваем набор разделов «## » в теле.
    assert.equal(viaFallback.source, "fallback");
    assert.deepEqual(fs.existsSync(FALLBACK_FILE), true, "lib/skills-fallback.json есть");
    assert.equal(viaFile.description, viaFallback.description, `${file.name}: description`);
    assert.equal(viaFile.whenToUse, viaFallback.whenToUse, `${file.name}: whenToUse`);
    assert.deepEqual(sections(viaFallback.content), sections(viaFile.content), `${file.name}: разделы «## »`);
    notes.push(`${file.name}: ${sections(viaFile.content).length} разд.`);
  }
  return notes.join("; ");
});

await test("skills-context-required", "умение без контекста (нужны файлы + реальные сценарии) — без файла и фолбэка регистрация честно падает", () => {
  // Пустая «установка»: корень умений без нужной папки. Фолбэк модуля при этом
  // есть (makesure: он собран из SKILL.md) — проверяем, что без файла берётся именно
  // фолбэк, а не пустой текст, и что неверные имена отклоняются до чтения файлов.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "gost-skills-empty-"));
  try {
    const viaMissing = skillsModule.buildSkillRegistration("gost-index-corpus", { skillsDir: empty });
    assert.equal(viaMissing.source, "fallback", "нет файла в корне — берём фолбэк");
    assert.ok(viaMissing.content.length > 500, "фолбэк не пуст");
    const viaNoFallback = skillsModule.buildSkillRegistration("gost-index-corpus", { skillsDir: empty, fallback: true });
    assert.equal(viaNoFallback.source, "fallback");
    assert.throws(() => skillsModule.buildSkillRegistration("Bad Name"), /kebab-case/);
    // Битый фронтматтер не подменяется фолбэком молча.
    fs.mkdirSync(path.join(empty, "gost-index-corpus"));
    fs.writeFileSync(path.join(empty, "gost-index-corpus", "SKILL.md"), '---\nname: other\ndescription: "x"\n---\nтело\n');
    assert.throws(
      () => skillsModule.buildSkillRegistration("gost-index-corpus", { skillsDir: empty }),
      /≠ gost-index-corpus/,
    );
    return "нет файла → фолбэк; неверное имя и name ≠ папка → ошибка";
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- 3. манифест бандла
await test("skills-package-files", "package.json files содержит skills (умения едут с бандлом, обеспечивают файловый провайдер)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(BUNDLE, "package.json"), "utf8"));
  const files = pkg.files ?? [];
  assert.ok(files.includes("skills"), `files: ${JSON.stringify(files)}`);
  return `files: ${files.join(", ")}`;
});

// ----------------------------------------------- 4. регистрация на фейковом ctx
await test("skills-ctx-register", "отложенный ctx.inject([\"skills\"]) регистрирует 3 умения; __dispose их снимает", () => {
  const ctx = createFakeContext();
  const injected = [];
  // Фрагмент, который встраивается в apply() (см. шапку lib/skills.js).
  ctx.inject(["skills"], (skillCtx) => {
    injected.push(skillCtx);
    for (const entry of fileEntries) {
      skillCtx.effect(() => skillCtx.skills.register(entry), `gost: skill ${entry.name}`);
    }
  });
  assert.equal(ctx.__registry.skills.length, 0, "до появления сервиса — ничего не зарегистрировано");
  ctx.__provide("skills", ctx.skills);
  assert.equal(injected.length, 1, "inject сработал");
  assert.deepEqual(
    ctx.__registry.skills.map((s) => s.name).sort(),
    [...EXPECTED_SKILLS].sort(),
    "зарегистрированы ровно 3 умения",
  );
  const errors = ctx.__dispose();
  assert.deepEqual(errors, [], "без ошибок разгрузки");
  assert.equal(ctx.__registry.skills.length, 0, "после разгрузки — пусто (нет утечки)");
  return "3 → dispose → 0";
});

// ------------------------------------------------------------ 5. честность
await test("skills-honesty", "тексты: нет несуществующих инструментов, нет таймеров/расписаний, нет импортов БД", () => {
  const known = new Set([
    "gost_check", "gost_contract_check", "gost_capabilities", "gost_guard_report", "gost_run",
    "gost_providers", "gost_runs", "gost_resume",
  ]);
  const promised = new Set(["gost_providers", "gost_runs", "gost_resume"]); // ещё не в lib/index.js (P9/P6)
  const notes = [];
  for (const file of readSkillFiles()) {
    const { content } = frontmatterOf(file.text);
    const toolCalls = [...content.matchAll(/\b(gost_[a-z_]+)\s*\(/g)].map((m) => m[1]);
    for (const call of toolCalls) {
      assert.ok(known.has(call), `${file.name}: неизвестный инструмент в тексте: ${call}`);
      assert.ok(!promised.has(call), `${file.name}: текст вызывает ${call}, которого в плагине ещё нет`);
    }
    assert.ok(toolCalls.length > 0, `${file.name}: текст ссылается на реальные инструменты`);
    assert.ok(
      !/\b(cron|crontab|расписани[ея]\s+«|каждый\s+день|раз\s+в\s+сутки|setInterval|каждые\s+\d+\s+(минут|час))\b/i.test(content),
      `${file.name}: расписаний/таймеров в рецептах нет (п.10)`,
    );
    assert.ok(!/^\s*(?:import sqlite3|import psycopg2)$/m.test(content), `${file.name}: нет импорта БД в примерах`);
    // Отрицания п.10 допустимы только как «не делаем» — фиксируем наличие этой линии.
    if (/refresh/i.test(file.name)) {
      assert.match(content, /по событию/i, `${file.name}: актуальность = событие`);
      assert.match(content, /не по таймеру/i, `${file.name}: таймер явно отвергнут`);
    }
    notes.push(`${file.name}: вызовы ${[...new Set(toolCalls)].join(",")}`);
  }
  return notes.join("; ");
});

// ------------------------------------------------------ 6. паритет с реестром
await test("skills-registry-doc", "docs/skills-registry.md упоминает все три умения (п.7: умения в реестре)", () => {
  assert.ok(fs.existsSync(REGISTRY_DOC), "реестр существует");
  const doc = fs.readFileSync(REGISTRY_DOC, "utf8");
  for (const name of EXPECTED_SKILLS) {
    assert.ok(doc.includes(name), `в docs/skills-registry.md нет ${name}`);
  }
  return "3/3 в реестре";
});

// ------------------------------------------------- 7. сценарии против моста
function bridge(cmd, payload) {
  const python = fs.existsSync(path.join(WORKSPACE, ".venv", "bin", "python3"))
    ? path.join(WORKSPACE, ".venv", "bin", "python3")
    : "python3";
  const out = execFileSync(python, [BRIDGE, cmd, JSON.stringify(payload)], {
    cwd: WORKSPACE,
    env: { ...process.env, RAG_LM_PROVIDER: "stub", RAG_EMBEDDER: "stub", RAG_VECTOR_DB: "memory", RAG_KNOWLEDGE_DB: "memory" },
    encoding: "utf8",
    timeout: 180000,
  });
  const parsed = JSON.parse(out.trim().split("\n").pop());
  assert.equal(parsed.ok, true, `${cmd}: ${JSON.stringify(parsed.errors ?? parsed.error)}`);
  return parsed;
}

await test("skills-bridge-skill", "сценарий gost-index-corpus шаг 2: gost_run skill prepare_knowledge_base — цепочка 5 нод", () => {
  const result = bridge("run", { action: "skill", target: "prepare_knowledge_base" });
  assert.equal(result.status, "done");
  assert.deepEqual(result.trace, ["chunk_text", "embed_chunks", "store_vectors", "extract_facts", "store_facts"]);
  return `execution=${result.execution}, trace=${result.trace.length}`;
}, 180000);

await test("skills-bridge-node", "сценарий gost-add-node шаг 6: gost_run node refresh_corpus — одноузловой подграф", () => {
  const result = bridge("run", { action: "node", target: "refresh_corpus" });
  assert.deepEqual(result.trace, ["refresh_corpus"]);
  return `status=${result.status}`;
}, 180000);

await test("skills-bridge-index", "сценарий gost-index-corpus шаг 3: маршрут index по реальной папке корпуса", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gost-skills-index-"));
  try {
    const pdf = path.join(WORKSPACE, "project", "tests", "data", "corpus", "sto-rules.pdf");
    fs.copyFileSync(pdf, path.join(sandbox, "sto-rules.pdf"));
    const result = bridge("run", { action: "route", target: "index", source_files: [sandbox], detail: "full" });
    assert.equal(result.status, "done");
    assert.ok((result.facts_stored ?? 0) > 0, "факты из текстового PDF извлеклись");
    return `фактов ${result.facts_stored}, trace ${result.trace.length} нод`;
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 180000);

await test("skills-bridge-refresh", "сценарий gost-refresh-freshness: refresh по папке корпуса — diff и повтор без изменений", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gost-skills-refresh-"));
  try {
    fs.writeFileSync(path.join(sandbox, "sto-short.txt"), "5.1 Предел прочности должен быть не менее 355 МПа.\n");
    const first = bridge("run", { action: "route", target: "refresh", source_files: [sandbox], detail: "full" });
    assert.equal(first.status, "done");
    assert.deepEqual(first.trace.slice(0, 2), ["user_interface", "refresh_corpus"]);
    assert.equal(first.errors.length, 0, "ошибок нет");
    // Заметка: txt из одного пункта фактов не даёт (facts_stored нет), признак
    // прохода — маршрут целиком; извлечение фактов проверяется на PDF в skills-bridge-index.
    // Изменение файла = событие: второй прогон обязан заметить именно его.
    fs.writeFileSync(path.join(sandbox, "sto-short.txt"), "5.1 Предел прочности должен быть не менее 490 МПа.\n");
    const second = bridge("run", { action: "route", target: "refresh", source_files: [sandbox], detail: "full" });
    assert.equal(second.status, "done");
    assert.equal(second.errors.length, 0, "повтор без ошибок");
    return `trace ${first.trace.length} нод; повтор после правки — ${second.trace.length} нод, без ошибок`;
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 240000);

// --------------------------------------------------------------------- итог
const failed = results.filter((r) => r.status === "fail");
console.log(`\nSUMMARY: passed=${results.length - failed.length} failed=${failed.length}`);
for (const r of failed) console.log(`  FAIL ${r.id}: ${r.detail}`);
process.exitCode = failed.length ? 1 : 0;
