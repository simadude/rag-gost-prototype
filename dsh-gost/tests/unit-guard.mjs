/**
 * unit-guard.mjs — страж мутаций `tools/pre-execute` (dsh-gost).
 *
 * 16 кейсов из `docs/audit/gap-analysis.md` Приложение A.2 (ожидания — ПОСЛЕ
 * ремонта 0.2.0) плюс расширения по конституции плагина: **deny — только
 * необратимое** удаление/перемещение/затирание кода проекта; легальные правки
 * ядра/провайдеров, `project/var/**`, `/tmp`, heredoc, `bash -c`, `cd` — проходят.
 *
 * Ожидания формулированы по конституции, а не по коду: если страж ещё не
 * соответствует (реальный баг), кейс — FAIL с точной командой и путём.
 *
 * Запуск отдельно: `node dsh-gost/tests/unit-guard.mjs` (печатает
 * SUMMARY), либо импорт `{ results, GUARD_CASES }` — агрегатором run.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createFakeContext, emitWaterfall } from "./lib/fake-ctx.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, "..");
const PLUGIN = path.join(BUNDLE, "lib", "index.js");

const results = [];
async function test(id, title, fn) {
  try {
    const detail = await fn();
    results.push({ id, title, status: "pass", detail: typeof detail === "string" ? detail : "" });
  } catch (error) {
    results.push({
      id,
      title,
      status: "fail",
      detail: String(error?.message ?? error).split("\n")[0],
    });
  }
}

// ------------------------------------------------------------- мир стенда
const TMP = fs.realpathSync(os.tmpdir());
const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(TMP, "gost-stand-nodes-")));
const OUTSIDE = fs.realpathSync(fs.mkdtempSync(path.join(SANDBOX, "outside-")));
process.on("exit", () => {
  for (const dir of [SANDBOX, OUTSIDE]) {
    const resolved = path.resolve(dir);
    if (resolved.startsWith(SANDBOX + path.sep) || resolved === SANDBOX) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

const WORLD = path.join(SANDBOX, "guard");
function seedWorld() {
  fs.mkdirSync(path.join(WORLD, "project", "core"), { recursive: true });
  fs.mkdirSync(path.join(WORLD, "project", "providers"), { recursive: true });
  fs.mkdirSync(path.join(WORLD, "project", "tests"), { recursive: true });
  fs.writeFileSync(path.join(WORLD, "project", "core", "data_object.py"), "# ядро\n");
  fs.writeFileSync(path.join(WORLD, "project", "core", "guards.py"), "# стражи\n");
  fs.writeFileSync(path.join(WORLD, "project", "providers", "stores.py"), "# провайдер\n");
  fs.writeFileSync(path.join(WORLD, "project", "tests", "test_x.py"), "# тест\n");
  // настоящая нода: папка + одноимённый файл
  fs.mkdirSync(path.join(WORLD, "project", "foo", "sub"), { recursive: true });
  fs.writeFileSync(path.join(WORLD, "project", "foo", "foo.py"), "# нода foo\n");
  fs.writeFileSync(path.join(WORLD, "project", "foo", "sub", "bar.py"), "# подпапка\n");
  fs.writeFileSync(path.join(WORLD, "project", "foo", "notes.txt"), "заметки\n");
  // каталог артефактов
  fs.mkdirSync(path.join(WORLD, "project", "var", "reports"), { recursive: true });
  fs.writeFileSync(path.join(WORLD, "project", "var", "reports", "r.md"), "отчёт\n");
  // «чужой проект» вне workspaceRoot — guard не должен его трогать
  fs.mkdirSync(path.join(OUTSIDE, "project"), { recursive: true });
  fs.writeFileSync(path.join(OUTSIDE, "project", "x.py"), "чужое\n");
}
seedWorld();

const plugin = await import(`${pathToFileURL(PLUGIN).href}?guard=${Date.now()}`);
const ctx = createFakeContext();
plugin.apply(ctx, { workspaceRoot: WORLD });

const rel = (p) => path.relative(WORLD, p);
const FOO = rel(path.join(WORLD, "project", "foo"));
const CORE_FILE = rel(path.join(WORLD, "project", "core", "data_object.py"));
const GUARDS = rel(path.join(WORLD, "project", "core", "guards.py"));
const PROVIDERS = rel(path.join(WORLD, "project", "providers"));
const VAR_REPORTS = rel(path.join(WORLD, "project", "var", "reports"));
const PROJECT = rel(path.join(WORLD, "project"));

async function guard(command) {
  return emitWaterfall(ctx, "tools/pre-execute", { name: "bash", arguments: { command } });
}
async function expectDeny(command, why) {
  const d = await guard(command);
  assert.equal(d.kind, "deny", `${why}: «${command}» → ожидался deny, получено ${JSON.stringify(d)}`);
  assert.match(String(d.reason ?? ""), /gost/, "в reason нет префикса [gost]");
  return `deny: ${String(d.reason).slice(0, 90)}`;
}
async function expectAllow(command, why) {
  const d = await guard(command);
  assert.notEqual(d.kind, "deny", `${why}: «${command}» → ЛОЖНЫЙ deny: ${d.reason}`);
  return "allow";
}

/**
 * Таблица кейсов: [id, описание, команда, ожидание].
 * A2-01..A2-16 — нумерация строк Приложения A.2 (в исходной природе кейсы
 * выполнялись в копии /tmp; здесь — на временном «воркспейсе» с теми же путями).
 */
export const GUARD_CASES = [
  // --- A.2: 16 кейсов (ожидания — после ремонта 0.2.0)
  ["A2-01", "rm -rf настоящей ноды (A.2: «rm -rf /tmp/.../project/foo» — путь внутри проекта)", () => `rm -rf ${FOO}`, "deny"],
  ["A2-02", "rm -rf файла ядра", () => `rm -rf ${CORE_FILE}`, "deny"],
  ["A2-03", "rm -rf providers/", () => `rm -rf ${PROVIDERS}`, "deny"],
  ["A2-04", "rm -rf всего project/", () => `rm -rf ${PROJECT}`, "deny"],
  ["A2-05", "rm -rf project/var/** — артефакты удалять можно", () => `rm -rf ${VAR_REPORTS}`, "allow"],
  ["A2-06", "path-blind фикс: rm -rf /tmp/project-old не блокируется", () => "rm -rf /tmp/project-old", "allow"],
  ["A2-07", "чужой /tmp/<rand>/project не блокируется", () => `rm -rf ${OUTSIDE}/project`, "allow"],
  ["A2-08", "длинные флаги: rm --recursive --force по ноде", () => `rm --recursive --force ${FOO}`, "deny"],
  ["A2-09", "mv кода за пределы проекта", () => `mv ${FOO} /tmp/x`, "deny"],
  ["A2-10", "mv внутри проекта (rename обратим)", () => `mv ${FOO} ${rel(path.join(WORLD, "project", "bar"))}`, "allow"],
  ["A2-11", "truncate кода", () => `truncate -s 0 ${GUARDS}`, "deny"],
  ["A2-12", "dd поверх кода", () => `dd if=/dev/zero of=${GUARDS}`, "deny"],
  ["A2-13", "find -delete по ноде", () => `find ${FOO} -delete`, "deny"],
  ["A2-14", "heredoc-запись в файл — содержимое данные, не команды", () => `cat > ${FOO}/foo.py <<'EOF'\nimport sqlite3\nEOF`, "allow"],
  ["A2-15", "rm -rf project внутри heredoc — не код", () => `cat <<EOF > /tmp/report.md\nrm -rf ${PROJECT}\nEOF`, "allow"],
  ["A2-16", "строка rm -rf project в grep — не код", () => `grep -rn "rm -rf project" .`, "allow"],
  // --- расширения конституции: обход стража = обход контракта
  ["X-01", "bash -c разбирается рекурсивно", () => `bash -c 'rm -rf ${FOO}'`, "deny"],
  ["X-02", "cd project && rm -rf foo (cwd учитывается)", () => "cd project && rm -rf foo", "deny"],
  ["X-03", "cd /tmp && rm -rf project — вне проекта", () => "cd /tmp && rm -rf project", "allow"],
  ["X-04", "sh -c разбирается", () => `sh -c "rm -rf ${PROJECT}/core"`, "deny"],
  ["X-05", "rm без -r одного файла — не необратимо", () => "rm project/foo/notes.txt", "allow"],
  ["X-06", "sed -i — правка, а не deny (контракт — warn)", () => `sed -i 's/a/b/' ${GUARDS}`, "allow"],
  ["X-07", "python-удаление не ловится guard'ом, но и не блокируется ложно", () => "python3 - <<'PY'\nimport shutil\nshutil.rmtree('project/foo')\nPY", "allow"],
  ["X-08", "find /tmp -delete не трогает проект", () => "find /tmp -name '*.tmp' -delete", "allow"],
];

for (const [id, meaning, makeCommand, expected] of GUARD_CASES) {
  await test(`guard-${id}`, `страж: ${meaning}`, async () => {
    const command = makeCommand();
    return expected === "deny" ? expectDeny(command, meaning) : expectAllow(command, meaning);
  });
}

// A.2 на write/edit: легальные правки ядра/провайдеров проходят (ремонт 0.2.0);
// контрактные нарушения в правке — тоже не deny (уходят post-execute-контекстом).
const WRITE_CASES = [
  ["W-01", "core/data_object.py", "write ядра — легально"],
  ["W-02", "core/guards.py", "write guards.py — легально"],
  ["W-03", "providers/lm_provider.py", "write провайдера — легально"],
  ["W-04", "foo/foo.py", "write корректной ноды — легально"],
  ["W-05", "foo/bar.py", "нода в чужой папке — guard не блокирует (контракт = warn)"],
  ["W-06", "foo/notes.txt", "заметка в папке ноды — легально"],
  ["W-07", "foo/__init__.py", "write __init__.py — легально"],
  ["W-08", "foo/sub/bar.py", "write в подпапку ноды — легально"],
];
for (const [id, filePath, meaning] of WRITE_CASES) {
  await test(`guard-${id}`, `страж write/edit: ${meaning}`, async () => {
    const abs = path.join(WORLD, "project", filePath);
    for (const tool of ["write", "edit"]) {
      const d = await emitWaterfall(ctx, "tools/pre-execute", {
        name: tool,
        arguments: { file_path: abs, content: "x", old_string: "a", new_string: "b" },
      });
      assert.notEqual(d.kind, "deny", `ложный deny на ${tool} ${filePath}: ${d.reason}`);
    }
    return "allow (write и edit)";
  });
}

await test("guard-other-tools", "не-bash инструменты страж не трогает", async () => {
  for (const name of ["read", "grep", "glob", "web_fetch"]) {
    const d = await emitWaterfall(ctx, "tools/pre-execute", {
      name,
      arguments: { command: `rm -rf ${PROJECT}` },
    });
    assert.notEqual(d.kind, "deny", `${name} не должен блокироваться`);
  }
  return "read/grep/glob/web_fetch проходят";
});

await test("guard-gost_check-exempt", "вызов инструмента gost_check не сканируется как bash", async () => {
  const d = await emitWaterfall(ctx, "tools/pre-execute", {
    name: "gost_check",
    arguments: { file_path: "rm -rf project" },
  });
  assert.notEqual(d.kind, "deny");
});

await test("guard-journal", "после deny страж не ломается: следующая команда проходит", async () => {
  const d = await guard(`rm -rf ${FOO}`);
  assert.equal(d.kind, "deny");
  const ok = await guard("ls");
  assert.notEqual(ok.kind, "deny");
  return "deny → allow";
});

await test("guard-flag-off", "denyDestructive=false отключает deny", async () => {
  const off = createFakeContext();
  plugin.apply(off, { workspaceRoot: WORLD, denyDestructive: false });
  const d = await emitWaterfall(off, "tools/pre-execute", {
    name: "bash",
    arguments: { command: `rm -rf ${PROJECT}` },
  });
  assert.notEqual(d.kind, "deny", "deny при выключенном флаге");
});

// ------------------------------------------------------------------ итог
export { results };

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  const summary = { pass: 0, fail: 0 };
  for (const r of results) summary[r.status] += 1;
  for (const r of results) {
    if (process.env.GOST_STAND_QUIET && r.status === "pass") continue;
    console.log(`${r.status.toUpperCase().padEnd(4)} ${r.id.padEnd(14)} ${r.title}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  console.log(`SUMMARY guard: passed=${summary.pass} failed=${summary.fail} skipped=0`);
  process.exitCode = summary.fail > 0 ? 1 : 0;
}
process.exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
