/**
 * dsh-gost — Host-половина: инструменты агента, страж мутаций,
 * секция системного промпта, команда для человека и JSON-маршруты для панели.
 *
 * Всё исполнение — поверх графа проекта (конституция п.11): единственный
 * канал к ядру — Python-мост `python/rag_bridge.py`, который зовёт те же
 * точки входа, что и CLI (`core.graph_runtime.invoke_main`). Плагин не
 * дублирует бизнес-логику — он обёртка и страж.
 *
 * Страж (v0.2.0) разделён по цене ошибки:
 *  - DENY — только необратимое: рекурсивное удаление/перемещение/затирание
 *    кода проекта (`rm -r`, `mv`, `truncate`, `shred`, `find -delete`, `dd`).
 *    Проверка path-aware: разбирается команда, heredoc/кавычки не считаются
 *    кодом; удаление `project/var/**` разрешено.
 *  - WARN — нарушения контракта (папка/класс/описание/execute/БД/таймеры/
 *    PORT_TYPES). Они не блокируют правку, но после неё `tools/post-execute`
 *    прогоняет `contract-check` и кладёт находки в контекст агента; журнал
 *    виден в панели.
 *  - `denyOnFail` (старое поведение «fail → deny») удалён: текстовые эвристики
 *    не дают права блокировать работу.
 *
 * API сверены с установленными пакетами DSH 0.2.2-rc.1:
 *  - инструменты: dsh-tools/lib/types/contracts.d.ts (ToolDefinition,
 *    output.schema + render, execute(args, exec));
 *  - страж: события `tools/pre-execute` / `tools/post-execute` — waterfall;
 *    решения `{kind:"deny"|"accept", ...}` / `await next()`;
 *  - промпт: ctx.systemPrompt.section({name, order, text});
 *  - команды: ctx.commands.register({definitionId, name, description,
 *    input, recordInput, handler}) — ввод приходит в `invocation.rawInput`;
 *  - маршруты: ctx.inject(["webServer"], …) + webServer.register({kind, path, handler})
 *    (образец — dsh-client-modules/lib/index.js:621-628). `ctx.get("webServer")`
 *    на этапе apply возвращает undefined, поэтому регистрация отложена.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";


const name = "gost";
// webServer не в inject: в headless-профиле службы нет. Маршруты регистрируются
// отложенно через ctx.inject(["webServer"], …) — это не ломает headless.
const inject = ["tools", "systemPrompt", "commands"];
const PLUGIN_VERSION = "0.4.0"; // синхрон с package.json (проверяется сценарием L2)
const BRIDGE_PATH = fileURLToPath(new URL("../python/rag_bridge.py", import.meta.url));
const CommandDefinitionId = (id) => id; // бренд-тождество: @deepseek-ai/dsh-commands/brand

const PROMPT_SECTION = [
  "Проект RAG «проверка решений по ГОСТ» в этом воркспейсе — правила контракта (docs/constitution.md):",
  "нода = папка `project/<имя>/<имя>.py` = один класс, наследующий BaseModule (осмысленное snake_case имя,",
  "различимое описание ≥ 30 символов, ровно один класс на файл; запрещены utils/helpers/misc/common/temp);",
  "данные ходят одним объектом DataObject, информационные поля фиксируются в PORT_TYPES (validate_port перед",
  "записью); тяжёлое — за внешним контуром, доступ только через `providers/*` (импорты sqlite3/psycopg2 внутри",
  "нод запрещены); троттлинг — `pace()`, таймеры в стражах запрещены (события, не таймеры);",
  "исполнение — только в среде LangGraph (core.graph_runtime), CLI и смоуки — инструменты поверх графа;",
  "умение — подграф из тех же нод, регистрируется в docs/skills-registry.md. Проверка контракта после правок —",
  "инструмент `gost_contract_check` или команда `/gost-check`; проверка решения — `gost_check`; индексация",
  "корпуса — `gost_run` и умения `gost-index-corpus`/`gost-refresh-freshness`. Модель — любой",
  "OpenAI-совместимый API (чат и эмбеддинги могут быть на разных службах); настраивается панелью «ГОСТ»,",
  "командой `/gost-set-provider` или в `project/var/providers.env`, а не в коде нод.",
].join(" ");

/** Настройки сервиса: конфиг из cordis.patch.yml с безопасными дефолтами. */
function resolveConfig(config) {
  const cfg = config ?? {};
  return {
    workspaceRoot: path.resolve(cfg.workspaceRoot || process.cwd()),
    pythonPath: cfg.pythonPath || "python3",
    runTimeoutMs: Number(cfg.runTimeoutMs) || 180000,
    // необратимое удаление кода проекта — блокируем (решение пользователя 26.11)
    denyDestructive: cfg.denyDestructive !== false,
    // автопроверка контракта после правок: находки уходят агенту контекстом
    checkAfterEdit: cfg.checkAfterEdit !== false,
  };
}

// ------------------------------------------------------------------ мост
/**
 * Вызов моста: stdout — только JSON; stderr при сбое — JSON {"ok":false,"error"}.
 *
 * Отмена (exec.signal): сначала SIGTERM (ядро проекта понимает его как операцию
 * остановки), через GRACE_MS — SIGKILL, чтобы отмена не ждала runTimeoutMs.
 * execFile берём напрямую (не promisify), чтобы иметь pid дочернего процесса.
 */
const ABORT_GRACE_MS = 2000;

function bridge(cfg, command, payload = {}, signal, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    // options.stdin — передать payload через stdin: argv виден в `ps`, а в нём
    // бывает API-ключ. Для остальных команд argv-форма остаётся.
    const useStdin = Boolean(options.stdin);
    const child = execFile(
      cfg.pythonPath,
      [BRIDGE_PATH, command, useStdin ? "-" : JSON.stringify(payload)],
      {
        cwd: cfg.workspaceRoot,
        timeout: cfg.runTimeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, RAG_GOST_WORKSPACE: cfg.workspaceRoot, PYTHONIOENCODING: "utf-8" },
        signal,
      },
      (error, stdout, stderr) => {
        settled = true;
        if (error) {
          error.stderr = stderr;
          reject(error);
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          parseError.stderr = stderr;
          reject(parseError);
        }
      },
    );
    if (useStdin && child.stdin) {
      child.stdin.end(JSON.stringify(payload));
    }
    let hardKill = null;
    const killHard = () => {
      hardKill = setTimeout(() => {
        if (!settled && child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* процесс уже завершён */
          }
        }
      }, ABORT_GRACE_MS);
      hardKill.unref?.();
    };
    if (signal?.aborted) killHard();
    else signal?.addEventListener?.("abort", killHard, { once: true });
    child.on("close", () => {
      settled = true;
      if (hardKill) clearTimeout(hardKill);
    });
  });
}

/** Куда панель складывает выбранные файлы (внутри проекта, не /tmp). */
function uploadsDir(cfg) {
  return path.join(cfg.workspaceRoot, "project", "var", "uploads");
}

/** Расширения, которые умеет разбирать проект (см. providers/parsers.py). */
const UPLOAD_SUFFIXES = new Set([".txt", ".md", ".pdf", ".docx", ".djvu"]);
const UPLOAD_LIMIT_BYTES = 64 * 1024 * 1024;

/** Имя файла от пользователя → безопасное имя на диске (без путей и сюрпризов). */
function safeUploadName(raw) {
  const decoded = (() => {
    try {
      return decodeURIComponent(String(raw ?? ""));
    } catch {
      return String(raw ?? "");
    }
  })();
  const base = path.basename(decoded.replace(/\\/g, "/")).normalize("NFC");
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "_").trim();
  const suffix = path.extname(cleaned).toLowerCase();
  if (!UPLOAD_SUFFIXES.has(suffix)) {
    throw new Error(`формат ${suffix || "(без расширения)"} не поддерживается: ${[...UPLOAD_SUFFIXES].join(", ")}`);
  }
  const stem = cleaned.slice(0, cleaned.length - path.extname(cleaned).length) || "solution";
  return `${Date.now()}-${stem.slice(0, 120)}${suffix}`;
}

/** Принять файл потоком и вернуть путь, по которому его прочитает проект.
 *
 *  `options.dir` — куда положить: по умолчанию `project/var/uploads` (решение
 *  пользователя), для норматива — `project/var/corpus` (тогда файл попадает в
 *  корпус и запускает переиндексацию по событию «принесён ГОСТ»).
 */
function receiveUpload(cfg, req, options = {}) {
  return new Promise((resolve, reject) => {
    const dir = options.dir || uploadsDir(cfg);
    let target;
    try {
      const name = safeUploadName(req.headers["x-gost-name"]);
      fs.mkdirSync(dir, { recursive: true });
      target = path.join(dir, name);
    } catch (error) {
      reject(error);
      req.resume();
      return;
    }
    const out = fs.createWriteStream(target, { mode: 0o600 });
    let size = 0;
    let failed = false;
    const fail = (error) => {
      if (failed) return;
      failed = true;
      out.destroy();
      fs.rm(target, { force: true }, () => reject(error));
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > UPLOAD_LIMIT_BYTES) {
        fail(new Error(`файл больше ${Math.round(UPLOAD_LIMIT_BYTES / 1024 / 1024)} МБ`));
        req.destroy();
      }
    });
    req.on("error", fail);
    req.pipe(out);
    out.on("error", fail);
    out.on("finish", () => {
      if (failed) return;
      if (size === 0) {
        fs.rm(target, { force: true }, () => reject(new Error("пустой файл")));
        return;
      }
      resolve({
        ok: true,
        path: target,
        name: path.basename(target),
        display_name: path.basename(target).replace(/^\d+-/, ""),
        bytes: size,
      });
    });
  });
}

/** Мост с честной ошибкой вместо исключения: инструмент возвращает {ok:false,error}. */
async function bridgeSafe(cfg, command, payload = {}, signal) {
  try {
    return await bridge(cfg, command, payload, signal);
  } catch (error) {
    let message = String(error?.message ?? error);
    if (error && typeof error.stderr === "string" && error.stderr.trim()) {
      try {
        const detail = JSON.parse(error.stderr);
        if (detail?.error) message = detail.error;
      } catch {
        /* stderr не JSON — берём сырую строку */
      }
    }
    return { ok: false, error: message };
  }
}

// ------------------------------------------------------------- пути проекта
function projectRoot(cfg) {
  return path.join(cfg.workspaceRoot, "project");
}

/** Абсолютный путь внутри project/ или null. */
function pathInProject(candidate, cfg) {
  if (!candidate || typeof candidate !== "string") return null;
  const resolved = path.isAbsolute(candidate)
    ? path.normalize(candidate)
    : path.resolve(cfg.workspaceRoot, candidate);
  const rel = path.relative(projectRoot(cfg), resolved);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return resolved;
  return null;
}

const PROTECTED_TOP = new Set(["core", "providers", "tests"]);

/** Внутри ли путь project/ (без требования «защищённости»). */
function isInsideProject(abs, cfg) {
  const rel = path.relative(projectRoot(cfg), abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Код проекта, который нельзя терять: корень, ноды, ядро, провайдеры, тесты. */
function isProtectedProjectPath(abs, cfg) {
  const project = projectRoot(cfg);
  const rel = path.relative(project, abs);
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  const top = parts[0];
  if (PROTECTED_TOP.has(top)) return true;
  const topDir = path.join(project, top);
  const isNodeDir = fs.existsSync(path.join(topDir, `${top}.py`));
  if (!isNodeDir) return false;
  if (parts.length === 1) return true;
  // любой .py внутри папки-ноды — код (включая helper-файлы)
  return parts.slice(1).some((part) => part.endsWith(".py"));
}

// --------------------------------------------------------- разбор bash-команд
/** Убрать heredoc-тела: их содержимое — данные, а не команды. */
function stripHeredocs(command) {
  return String(command).replace(
    /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?(?:\n\s*\2\s*(?:\n|$))/g,
    "\n",
  );
}

/** Разбить команду на сегменты по ; | & и переводам строк (вне кавычек). */
function shellSegments(command) {
  const text = stripHeredocs(command);
  const segments = [];
  let current = "";
  let quote = null;
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

/** Токенизация сегмента с учётом кавычек (кавычки отбрасываются). */
function tokenize(segment) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Разрешить операнд относительно текущего каталога; glob → его родитель. */
function resolveOperand(operand, cwd) {
  const clean = operand.replace(/^~(?=\/|$)/, process.env.HOME || "~");
  if (/[*?]/.test(clean)) return path.resolve(cwd, path.dirname(clean));
  return path.resolve(cwd, clean);
}

/**
 * Необратимые команды над кодом проекта. Возвращает {message} или null.
 * Намеренно узко: только то, что нельзя откатить (проект не в git).
 * `bash -c "…"` разбирается рекурсивно — иначе это готовый обход.
 */
function destructiveFinding(exec, cfg) {
  if (String(exec?.name ?? "") !== "bash") return null;
  const command = String(exec?.arguments?.command ?? "");
  if (!command.trim()) return null;
  return scanCommand(command, cfg.workspaceRoot, cfg, 0);
}

function scanCommand(command, initialCwd, cfg, depth) {
  if (depth > 3) return null;
  let cwd = initialCwd;
  for (const segment of shellSegments(command)) {
    const tokens = tokenize(segment);
    if (tokens.length === 0) continue;
    const head = tokens[0];
    if (head === "cd") {
      if (tokens[1]) cwd = path.resolve(cwd, tokens[1]);
      continue;
    }
    const args = tokens.slice(1);
    if (head === "bash" || head === "sh" || head === "zsh") {
      const dashC = args.indexOf("-c");
      if (dashC >= 0 && args[dashC + 1]) {
        const nested = scanCommand(args[dashC + 1], cwd, cfg, depth + 1);
        if (nested) return nested;
      }
      continue;
    }
    const operands = args.filter((a) => !a.startsWith("-"));
    if (head === "rm") {
      // nm -rf распознаём и короткие флаги, и длинные: --recursive/--force = -r/-f.
      const flags = args.filter((a) => a.startsWith("-"));
      const recursive = flags.some((f) =>
        f === "--recursive" ||
        f === "--force" ||
        (f.startsWith("-") && !f.startsWith("--") && /[rR]/.test(f)),
      );
      if (!recursive) continue;
      for (const operand of operands) {
        if (isProtectedProjectPath(resolveOperand(operand, cwd), cfg)) {
          return { message: `команда необратимо удаляет код проекта (${operand}); проект не в git — откат невозможен` };
        }
      }
    } else if (head === "mv") {
      // необратимо только перемещение кода ЗА пределы проекта; rename внутри — обратим
      const destination = operands[operands.length - 1];
      if (!destination) continue;
      const destinationAbs = resolveOperand(destination, cwd);
      if (isInsideProject(destinationAbs, cfg)) continue;
      for (const operand of operands.slice(0, -1)) {
        if (isProtectedProjectPath(resolveOperand(operand, cwd), cfg)) {
          return { message: `команда перемещает код проекта за его пределы (${operand} → ${destination}); проект не в git` };
        }
      }
    } else if (head === "truncate" || head === "shred") {
      for (const operand of operands) {
        if (isProtectedProjectPath(resolveOperand(operand, cwd), cfg)) {
          return { message: `команда затирает код проекта (${operand}); проект не в git` };
        }
      }
    } else if (head === "find") {
      if (!args.includes("-delete")) continue;
      for (const operand of args.filter((a) => !a.startsWith("-") && a !== "-delete")) {
        if (isProtectedProjectPath(resolveOperand(operand, cwd), cfg)) {
          return { message: `find -delete затрагивает код проекта (${operand}); проект не в git` };
        }
      }
    } else if (head === "dd") {
      const of = args.find((a) => a.startsWith("of="));
      if (of && isProtectedProjectPath(resolveOperand(of.slice(3), cwd), cfg)) {
        return { message: `dd пишет поверх кода проекта (${of.slice(3)}); проект не в git` };
      }
    }
  }
  return null;
}

// --------------------------------------------------- автопроверка контракта
/** Имя сущности в отчёте contract-check для пути файла. */
function nodeNameForPath(abs, cfg) {
  const rel = path.relative(projectRoot(cfg), abs).split(path.sep);
  if (rel[0] === "core" && rel[1] === "guards.py") return "core.guards";
  if (rel[0] === "core" && rel[1] === "data_object.py") return "core.data_object";
  if (rel.length === 2 && rel[1].endsWith(".py")) return rel[0];
  return null;
}

/**
 * Разбор bash: находим сегменты, которые пишут в project/.
 * Возвращает { segments: [...], writes, targets } — какие именно пути тронуты.
 * Намеренно консервативно: `>`/`>>` и каталог проекта → post-execute прогонит
 * contract-check; sed -i / cp / mv / rm / tee / python / node / perl — тоже.
 */
const BASH_WRITERS = /\bsed\b[^\n]*\s-i\b|\b(?:cp|mv|rm|truncate|tee|shred|install|patch)\b|\bpython[0-9.]*\b|\bperl\b|\bnode\b|\bpip[0-9.]*\b/;

function bashProjectWrites(command, cfg) {
  const text = stripHeredocs(command);
  const targets = [];
  let cwd = cfg.workspaceRoot;
  const mutates = BASH_WRITERS.test(text);
  for (const segment of shellSegments(text)) {
    const tokens = tokenize(segment);
    if (tokens.length === 0) continue;
    if (tokens[0] === "cd" && tokens[1]) {
      cwd = path.resolve(cwd, tokens[1]);
      continue;
    }
    // редирект «в файл» — тоже запись
    const redirect = segment.match(/>>?\s*("[^"]+"|'[^']+'|\S+)/);
    for (const operand of [...tokens.slice(1), redirect?.[1] ?? ""].filter(Boolean)) {
      const clean = operand.replace(/^['"]|['"]$/g, "");
      if (clean.startsWith("-") || /[*?]/.test(clean)) continue;
      const abs = pathInProject(path.isAbsolute(clean) ? clean : path.resolve(cwd, clean), cfg);
      if (abs && !abs.includes(`${path.sep}var${path.sep}`)) targets.push(abs);
    }
  }
  return { mutates, targets };
}

/** Что именно затронула правка: {node} для write/edit, {node:null} для bash. */
function touchedProject(exec, cfg) {
  const tool = String(exec?.name ?? "");
  const args = exec?.arguments ?? {};
  if (tool === "write" || tool === "edit") {
    const target = pathInProject(args.file_path, cfg);
    if (!target) return null;
    return { node: target.endsWith(".py") ? nodeNameForPath(target, cfg) : null, file: target };
  }
  if (tool === "bash") {
    const command = String(args.command ?? "");
    if (!/project/.test(command) && !command.includes(cfg.workspaceRoot)) return null;
    const { mutates, targets } = bashProjectWrites(command, cfg);
    if (!mutates && targets.length === 0) return null;
    if (!mutates && targets.length === 0) return null;
    return { node: targets.length === 1 ? nodeNameForPath(targets[0], cfg) : null, files: targets };
  }
  return null;
}

function findingKey(finding) {
  return `${finding.level}|${finding.node}|${finding.rule}|${finding.message}`;
}

function formatContext(findings) {
  const lines = [
    "[gost] после правки найдены нарушения контракта проекта. Правка НЕ заблокирована — исправь их:",
  ];
  for (const f of findings.slice(0, 10)) {
    const loc = f.file ? ` — ${f.file}${f.line ? `:${f.line}` : ""}` : "";
    lines.push(`- ${String(f.level).toUpperCase()} ${f.node} (${f.rule}): ${f.message}${loc}`);
  }
  if (findings.length > 10) lines.push(`- … ещё ${findings.length - 10}`);
  lines.push("Полная проверка: инструмент gost_contract_check (scope=all|nodes).");
  return lines.join("\n");
}

/** Сообщение в контекст следующего шага (форма UserMessage DSH). */
function contextMessage(text) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  };
}

// ------------------------------------------------- компактный режим ответов (P2)
/**
 * Лимиты ответа: агент не должен жечь контекст (аудит: один gost_check —
 * 3–20 тыс. токенов). По умолчанию — сводка, `detail:"full"` — прежний ответ.
 * Мост сжимает payload по тому же флагу; здесь — render и защитный фильтр.
 */
const COMPACT_VERDICTS = 5;
const COMPACT_FINDINGS = 5;
const COMPACT_LEVELS = ["fail", "warn"]; // info в сводку не попадает

function compactCheckValue(value) {
  if (!value || typeof value !== "object") return value;
  if (value.error && value.ok === false) return value;
  const verdicts = Array.isArray(value.verdicts) ? value.verdicts : [];
  const plan = value.check_plan ?? {};
  const metrics = value.metrics ?? {};
  return {
    ok: value.ok,
    execution: value.execution,
    status: value.status,
    question: value.question ?? null, // переспрос (needs_input): что уточнить
    options: value.options ?? null,
    summary_verdict: value.summary_verdict ?? null,
    counts: {
      verdicts: verdicts.length,
      planned: metrics.planned ?? plan.punkts_total ?? null,
      checked: metrics.checked ?? null,
      coverage_ratio: metrics.coverage_ratio ?? null,
    },
    report_path: value.presentation?.path ?? value.report_path ?? null,
    verdicts: verdicts.slice(0, COMPACT_VERDICTS),
    truncated:
      verdicts.length > COMPACT_VERDICTS
        ? `показаны первые ${COMPACT_VERDICTS} вердикта(ов) из ${verdicts.length}; полный ответ — detail="full"`
        : null,
    followup_answer: value.followup_answer || null,
    errors: value.errors ?? [],
    providers_note: value.providers?.note ?? null,
  };
}

function compactContractValue(value, scope) {
  if (!value || typeof value !== "object") return value;
  if (value.error && value.ok === false) return value;
  const findings = Array.isArray(value.findings) ? value.findings : [];
  const shown = findings.reduce(
    (acc, f) => {
      const level = f.level ?? "warn";
      if (!COMPACT_LEVELS.includes(level)) return acc;
      acc[level] = (acc[level] ?? 0) + 1;
      return acc;
    },
    {},
  );
  return {
    detail: "compact",
    ok: value.ok,
    scope: value.scope ?? scope,
    fail: value.fail ?? shown.fail ?? 0,
    warn: value.warn ?? shown.warn ?? 0,
    checked: value.checked ?? null,
    // fail никогда не теряются: срез — только по warn/info (иначе находка D уходила за край)
    findings: [
      ...findings.filter((f) => (f.level ?? "warn") === "fail"),
      ...findings.filter((f) => (f.level ?? "warn") !== "fail").slice(0, COMPACT_FINDINGS),
    ],
    truncated:
      findings.filter((f) => (f.level ?? "warn") !== "fail").length > COMPACT_FINDINGS
        ? `показаны все fail + первые ${COMPACT_FINDINGS} warn из ${findings.length}; полный ответ — detail="full"`
        : null,
    discrepancies: value.discrepancies ?? null,
  };
}

// Сводка guard_reports() для агента и панели: по уровням и по стражам.
function summarizeGuardVerdicts(verdicts) {
  const by_level = {};
  const by_guard = {};
  for (const v of verdicts) {
    const level = v.level ?? "ok";
    by_level[level] = (by_level[level] ?? 0) + 1;
    const guard = v.guard ?? "unknown";
    by_guard[guard] ??= {};
    by_guard[guard][level] = (by_guard[guard][level] ?? 0) + 1;
  }
  return { by_level, by_guard };
}

// --------------------------------------------------------------------- инструменты
function gostCheckTool(cfg) {
  return {
    name: "gost_check",
    description:
      "Проверить техническое решение на соответствие ГОСТ/СТО через граф RAG-проекта (маршрут check, " +
      "LangGraph). Возвращает вердикты по пунктам (status/quote/comment), сводный статус, метрики, план " +
      "проверки и путь к markdown-отчёту. Поле execution честно говорит состояние модели: " +
      "execution=\"stub\" — модель не настроена, вердикты черновые (needs_review), это НЕ проверка; " +
      "execution=\"broken\" — модель настроена, но служба не отвечает (причина в providers.lm.health); " +
      "execution=\"live\" — вердикты получены от модели. Модель подключается панелью «ГОСТ» → " +
      "«Модель проверки» → «Настроить» (любой OpenAI-совместимый API) или через gost_providers/lm-config. " +
      "Уточнение пользователя передавай в followup.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Путь к файлу решения (txt/md/pdf/docx)" },
        target_gosts: {
          type: "array",
          items: { type: "string" },
          description: "Целевые нормативы — подстроки имён/кодов документов; пусто = весь проиндексированный корпус",
        },
        followup: {
          type: "string",
          description: "Уточнение к прогону: вопрос по отчёту, «проверь только пункт N», переход к нормативу",
        },
        domain: {
          type: "string",
          description:
            "Домен/область нормирования (пожарная безопасность, строительство, пищевая…). При нескольких " +
            "доменах в корпусе обязателен — иначе ответ status=needs_input с вариантами options",
        },
        normal_type: {
          type: "string",
          description: "Тип норматива (ГОСТ / СТО / ТУ / СП); сужает перечень проверяемых документов",
        },
        detail: {
          type: "string",
          enum: ["compact", "full"],
          description:
            "compact (по умолчанию) — сводка: ok, execution, status, summary_verdict, counts, report_path, " +
            "первые 5 вердиктов, followup_answer, errors; full — весь ответ (verdicts, check_plan, metrics, trace)",
        },
      },
      required: ["file_path"],
    },
    timeoutMs: 190000,
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      const detail = args?.detail === "full" ? "full" : "compact";
      const payload = { ...(args ?? {}), detail };
      delete payload.detail_requested;
      const result = await bridgeSafe(cfg, "check", payload, exec?.signal);
      return detail === "full" ? result : compactCheckValue(result);
    },
  };
}

function contractCheckTool(cfg, state) {
  return {
    name: "gost_contract_check",
    description:
      "Проверить контракт проекта RAG (конституция и module-standard): нода = папка = класс BaseModule, " +
      "описания различимы, execute/predict определены, поля DataObject покрыты PORT_TYPES, владелец поля " +
      "один, прямые импорты БД и таймеры в нодах/стражах запрещены. Read-only: только чтение и AST-разбор. " +
      "scope=all — ноды, стражи, порты и доки; nodes — только ноды; docs — расхождения доки↔код; " +
      "skills — цепочки умений. Каждая находка содержит file и, где известно, line; fail не урезаются.",
    parameters: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["all", "nodes", "docs", "skills"],
          description: "all — ноды+стражи+порты+доки; nodes — только ноды; docs — расхождения доки↔код; skills — цепочки умений",
        },
        detail: {
          type: "string",
          enum: ["compact", "full"],
          description:
            "compact (по умолчанию) — ok, fail, warn, checked, первые 5 находок; full — все находки с file/line",
        },
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      const detail = args?.detail === "full" ? "full" : "compact";
      const result = await bridgeSafe(cfg, "contract-check", { ...(args ?? {}), detail }, exec?.signal);
      if (result.ok !== undefined) state.lastCheck = result;
      return detail === "full" ? result : compactContractValue(result, args?.scope ?? "all");
    },
  };
}

function guardReportTool(cfg, state) {
  return {
    name: "gost_guard_report",
    description:
      "Вердикты собственных стражей проекта (core/guards.py) за сборку графа и прогон маршрута: " +
      "guard, node, level (ok/warning/fail/agent-check), reason. Источник — guards.guard_reports() " +
      "через core.graph_runtime, без дублирования логики стража. route: check | index | refresh | status | " +
      "none (только сборка графа, без прогона), по умолчанию check.",
    parameters: {
      type: "object",
      properties: {
        route: {
          type: "string",
          enum: ["check", "index", "refresh", "status", "none"],
          description: "маршрут, по которому собирать вердикты (none — только сборка графа)",
        },
        detail: { type: "string", enum: ["compact", "full"], description: "compact — сводка по уровням, full — все вердикты" },
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      const result = await bridgeSafe(cfg, "guard-report", args ?? {}, exec?.signal);
      if (result.ok !== undefined) state.lastGuardReport = result;
      return result;
    },
  };
}

function runTool(cfg) {
  return {
    name: "gost_run",
    description:
      "Прогнать граф проекта через LangGraph (конституция п.11): маршрут (check/index/refresh/status), " +
      "умение-подграф (prepare_knowledge_base) или одну ноду (одноузловой подграф). Отвечает trace, " +
      "status, ошибками и execution (контур LM). Индексация корпуса — action=\"skill\"; актуализация " +
      "по событию «пришёл/изменился ГОСТ» — action=\"route\", target=\"refresh\", source_files.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["route", "skill", "node"], description: "что прогонять" },
        target: {
          type: "string",
          description: "route: check|index|refresh|status; skill: имя из реестра; node: имя папки project/<нода>",
        },
        file_path: { type: "string", description: "action=route check: решение для проверки" },
        source_files: {
          type: "array",
          items: { type: "string" },
          description: "action=route index/refresh: файлы/папки корпуса (для refresh — diff по манифесту)",
        },
        followup: { type: "string", description: "уточнение к прогону" },
        detail: { type: "string", enum: ["compact", "full"], description: "compact — трасса и статус, full — поля данных" },
      },
      required: ["action", "target"],
    },
    timeoutMs: 190000,
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => bridgeSafe(cfg, "run", args ?? {}, exec?.signal),
  };
}

function providersTool(cfg) {
  return {
    name: "gost_providers",
    description:
      "Честный статус внешнего контура проекта: LM (URL/модель/жива ли служба), эмбеддер и второй " +
      "канал (BGE-M3), векторная БД (путь, число векторов, journal_mode) и база знаний (факты) — " +
      "по фабрикам providers/* и GET-пробам. ok:true — служба отвечает, ok:false — причина, ok:null — " +
      "не проверялась (stub). Переопределение RAG_* — файл project/var/providers.env (перекрывает env " +
      "процесса, без перезапуска DSH).",
    parameters: {
      type: "object",
      properties: {},
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => bridgeSafe(cfg, "providers", args ?? {}, exec?.signal),
  };
}

function runsTool(cfg) {
  return {
    name: "gost_runs",
    description:
      "Журнал прогонов (последние первыми): id, когда, что проверялось, статус, путь к отчёту. " +
      "Артефакты на диске (project/var/runs) — переживают перезапуск DSH. Продолжить прогон — gost_resume.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "сколько записей вернуть (по умолчанию 20, максимум 200)" },
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => bridgeSafe(cfg, "runs", args ?? {}, exec?.signal),
  };
}

function resumeTool(cfg) {
  return {
    name: "gost_resume",
    description:
      "Продолжить/уточнить прошлый прогон проверки: заново по тем же входным данным (файл решения, " +
      "нормативы), с уточнением followup («проверь только пункт 5.2»). Без run_id — последний прогон из " +
      "журнала. Новый прогон ссылается на прошлый (parent).",
    parameters: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "id прогона из gost_runs; пусто — последний" },
        followup: { type: "string", description: "уточнение к прошлому прогону" },
        detail: { type: "string", enum: ["compact", "full"], description: "compact — сводка (по умолчанию)" },
      },
    },
    timeoutMs: 190000,
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => bridgeSafe(cfg, "resume", args ?? {}, exec?.signal),
  };
}

function capabilitiesTool(cfg) {
  return {
    name: "gost_capabilities",
    description:
      "«Умеет ли система X?» — система самознания проекта (маршрут status через граф): реестр нод и умений, " +
      "точный поиск по реестру; отвечает capabilities_report + след прогона.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Вопрос о способности системы, напр. «парсер PDF»" },
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => bridgeSafe(cfg, "capabilities", args ?? {}, exec?.signal),
  };
}

// ------------------------------------------------------------ форматирование
function formatContract(result, scope) {
  if (result?.error) return `[gost] мост недоступен: ${result.error}`;
  const findings = result.findings ?? [];
  const fails = findings.filter((f) => f.level === "fail");
  const warns = findings.filter((f) => f.level === "warn");
  // Явно показываем, что именно добавил scope=all: на чистом дереве иначе
  // вывод all/nodes выглядит одинаково (все warn — нодовые predict).
  const guardFails = fails.filter((f) => f.node === "core.guards").length;
  const portFails = fails.filter((f) => f.node === "core.data_object").length;
  const ports = result.checked?.ports;
  const scopeNote = scope === "all"
    ? `; стражи: ${guardFails ? `${guardFails} fail` : "ok"}; ` +
      `порты: ${portFails ? `${portFails} fail` : "ok"}${ports !== undefined ? ` (${ports})` : ""}`
    : "; стражи и порты не проверялись";
  const lines = [
    `Контракт (${scope}): ok=${result.ok}, fail=${result.fail ?? fails.length}, warn=${result.warn ?? warns.length}, ` +
      `проверено: ${result.checked?.nodes ?? "?"} нод${scopeNote}`,
  ];
  for (const f of [...fails, ...warns].slice(0, 15)) {
    const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
    lines.push(`${f.level === "fail" ? "FAIL" : "warn"} ${f.node}: ${f.message}${loc}`);
  }
  if (fails.length + warns.length > 15) lines.push(`… ещё ${fails.length + warns.length - 15}`);
  return lines.join("\n");
}



// ------------------------------------------------------------------ умения (P7)
const SKILL_NAMES = ["gost-index-corpus", "gost-refresh-freshness", "gost-add-node"];

/** YAML-фронтматтер SKILL.md: name/description/whenToUse (простая подмножество-терпимость). */
function parseSkillFrontmatter(text) {
  const meta = {};
  const match = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return meta;
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!line) continue;
    let value = line[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\"/g, '"');
    else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    if (value) meta[line[1]] = value;
  }
  return meta;
}

// ------------------------------------------------------------------- задания прогонов
/** Пустое задание прогона: стадии, отчёт, события для панели. */
function newJob() {
  return {
    id: randomUUID(),
    status: "queued",
    stage: "queued",
    checked: 0,
    planned: null,
    createdAt: Date.now(),
    result: null,
    error: null,
    events: [],
    listeners: new Set(),
  };
}

function jobEvent(job, patch) {
  Object.assign(job, patch);
  job.updatedAt = Date.now();
  const event = {
    id: job.id,
    status: job.status,
    stage: job.stage,
    checked: job.checked,
    planned: job.planned,
    error: job.error,
    result: job.result,
    summary_verdict: job.result?.summary_verdict ?? null,
    counts: job.result?.counts ?? null,
    execution: job.result?.execution ?? null,
    report_path: job.result?.report_path ?? null,
  };
  for (const listener of job.listeners) {
    try {
      listener(event);
    } catch {
      /* слушатель отвалился — не мешаем заданию */
    }
  }
  return event;
}

/** Тело POST-запроса: JSON с ограничением (панель шлёт маленький payload). */
function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("payload больше лимита"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new Error(`payload не JSON: ${error.message}`));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Защита маршрутов панели (R10 / D5): те же проверки, что у index/API —
 * Host и Origin, затем подписанная cookie/API-credential через `connection`.
 * Если службы `connection` в композиции нет (headless) — маршруты остаются
 * открытыми, как раньше: панели там всё равно нет.
 */
function admissionGuard(ctx, handler) {
  return async (req, res) => {
    // `connection` регистрирует @deepseek-ai/dsh-client-connection (web-композиция);
    // в headless профиле службы нет — маршрутов панели там тоже нет, поэтому
    // отсутствие службы не должно ронять регистрацию.
    const connection = typeof ctx.get === "function" ? ctx.get("connection") : null;
    if (!connection || typeof connection.requestRejection !== "function") return handler(req, res);
    const rejection = connection.requestRejection({ headers: req.headers ?? {} });
    if (rejection) {
      res.writeHead(rejection, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: rejection === 401 ? "нужна авторизация" : "запрос не принят (Host/Origin)" }));
      return undefined;
    }
    return handler(req, res);
  };
}

/** JSON-маршрут: тело — результат моста, ошибки — 502 JSON. */
/** Обёртка регистрации маршрутов с алиасом старого имени `/gost-guard/*`.
 *
 *  Bundle 0.4.0 переименован (`dsh-gost-guard` → `dsh-gost`), потому что плагин
 *  делает весь проект, а не только стража. На один выпуск старые пути остаются
 *  рабочими: пользовательские закладки, внешние интеграции и чужие профили не
 *  должны ломаться молча. Служба `webServer` не патчится — обёртка держит ссылку
 *  и снимает обе регистрации при разгрузке Cordis.
 */
function withLegacyRouteAliases(webServer) {
  const aliasOf = (value) => {
    const raw = String(value ?? "");
    if (!raw.startsWith("/gost/")) return null;
    return "/gost-guard/" + raw.slice("/gost/".length);
  };
  // Регистрация возвращает либо функцию, либо объект с dispose() (фейковый ctx
  // стенда — объект, настоящий webServer — функция): поддерживаем обе формы.
  const disposeOf = (handle) => {
    if (!handle) return;
    try {
      if (typeof handle === "function") handle();
      else if (typeof handle.dispose === "function") handle.dispose();
    } catch {
      /* уже снят */
    }
  };
  const registerWithAlias = (method) => (route, ...rest) => {
    if (!method) return () => {};
    const dispose = method.call(webServer, route, ...rest);
    const legacyPath = aliasOf(route?.path);
    const disposeLegacy = legacyPath ? method.call(webServer, { ...route, path: legacyPath }, ...rest) : null;
    return () => {
      disposeOf(dispose);
      disposeOf(disposeLegacy);
    };
  };
  return {
    register: registerWithAlias(webServer?.register),
    registerUpgrade: registerWithAlias(webServer?.registerUpgrade),
  };
}

function jsonRoute(ctx, handler) {
  const guarded = admissionGuard(ctx, handler);
  return async (req, res) => {
    try {
      const payload = await guarded(req, res);
      if (res.writableEnded || res.headersSent) return;
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
    }
  };
}

export { apply, inject, name };

/**
 * Применение бандла: регистрация эффектов сервиса. Вызывается лоадером Cordis
 * с конфигом из cordis.patch.yml.
 */
function apply(ctx, config) {
  const cfg = resolveConfig(config);
  const state = { lastCheck: null, lastGuardReport: null, warnings: [], seen: new Set() };
  const jobs = new Map(); // id → задание панели (P11)

  /** Запуск задания проверки решения (общий для команды и маршрута). */
  function startCheckJob(body, requestedId) {
    const filePath = String(body?.file_path ?? "").trim();
    if (!filePath) return { ok: false, error: "file_path обязателен" };
    const existing = requestedId ? jobs.get(requestedId) : null;
    if (existing?.status === "running") {
      return { ok: true, id: existing.id, status: "running", stage: existing.stage, reused: true };
    }
    const job = newJob();
    if (requestedId) job.id = String(requestedId);
    jobs.set(job.id, job);
    jobEvent(job, { status: "running", stage: "check" });
    bridge(cfg, "check", { ...body, file_path: filePath, detail: "full" })
      .then((result) => {
        jobEvent(job, {
          status: "finished",
          stage: "done",
          checked: result?.counts?.checked ?? result?.metrics?.checked ?? 0,
          planned: result?.counts?.planned ?? result?.metrics?.planned ?? null,
          report_path: result?.report_path ?? result?.presentation?.path ?? null,
          result: result ? { ...result, report_path: result.report_path ?? result.presentation?.path ?? null } : null,
        });
        state.lastCheck = result;
      })
      .catch((error) => {
        jobEvent(job, { status: "error", stage: "error", error: String(error?.message ?? error) });
      });
    return { ok: true, id: job.id, status: "running", stage: "check" };
  }


  // 1) Инструменты агента
  // ctx.tools.register возвращает функцию снятия регистрации — её и должен
  // возвращать effect: иначе интеграция effect(dispose) упадёт (Invalid effect).
  ctx.effect(() => ctx.tools.register(gostCheckTool(cfg)), "gost: gost_check tool");
  ctx.effect(() => ctx.tools.register(contractCheckTool(cfg, state)), "gost: contract tool");
  ctx.effect(() => ctx.tools.register(capabilitiesTool(cfg)), "gost: capabilities tool");
  ctx.effect(() => ctx.tools.register(guardReportTool(cfg, state)), "gost: guard_report tool");
  ctx.effect(() => ctx.tools.register(runTool(cfg)), "gost: run tool");
  ctx.effect(() => ctx.tools.register(providersTool(cfg)), "gost: providers tool");
  ctx.effect(() => ctx.tools.register(runsTool(cfg)), "gost: runs tool");
  ctx.effect(() => ctx.tools.register(resumeTool(cfg)), "gost: resume tool");

  // 2) Страж: deny — только необратимое; контракт больше не блокируется.
  ctx.effect(function* () {
    yield ctx.on("tools/pre-execute", async (exec, next) => {
      if (String(exec?.name ?? "") === "gost_check") return next();
      const finding = destructiveFinding(exec, cfg);
      if (finding && cfg.denyDestructive) {
        state.warnings.push({ at: new Date().toISOString(), tool: exec?.name, message: finding.message });
        state.warnings.splice(0, Math.max(state.warnings.length - 20, 0));
        return { kind: "deny", reason: `[gost] ${finding.message}` };
      }
      return next();
    }, { prepend: true });
  }, "gost: destructive guard");

  // 3) Автопроверка контракта после правок: находки — в контекст агента, не deny.
  ctx.effect(function* () {
    yield ctx.on("tools/post-execute", async (exec, result, next) => {
      const decision = await next();
      if (!cfg.checkAfterEdit || result?.isError) return decision;
      const touched = touchedProject(exec, cfg);
      if (!touched) return decision;
      const check = await bridgeSafe(cfg, "contract-check", { scope: "all" });
      if (check?.ok === undefined) return decision; // мост недоступен — молча пропускаем
      const all = (check.findings ?? []).filter((f) => f.level !== "info" && f.rule !== "predict");
      const previous = state.seen;
      const fresh = touched.node
        ? all.filter((f) => f.node === touched.node)
        : all.filter((f) => !previous.has(findingKey(f)));
      state.seen = new Set(all.map(findingKey));
      if (fresh.length === 0) return decision;
      state.warnings.push({
        at: new Date().toISOString(),
        tool: exec?.name,
        message: fresh.map((f) => `${f.level}: ${f.node} — ${f.message}`).join("; "),
      });
      state.warnings.splice(0, Math.max(state.warnings.length - 20, 0));
      if (decision?.kind !== "accept") return decision;
      return {
        ...decision,
        additionalContexts: [...(decision.additionalContexts ?? []), contextMessage(formatContext(fresh))],
      };
    });
  }, "gost: post-edit contract check");

  // 4) Секция системного промпта: памятка стандарта
  ctx.effect(() => ctx.systemPrompt.section({
    name: "gost:module-standard",
    order: 120,
    text: PROMPT_SECTION,
  }), "gost: prompt section");

  // 5) Команда для человека: та же операция, что и инструмент
  ctx.effect(() => ctx.commands.register({
    definitionId: CommandDefinitionId("dsh-gost"),
    name: "gost-check",
    description: "Проверить контракт проекта RAG (ноды, стражи, порты, доки): /gost-check [nodes|all]",
    input: { hint: "[nodes|all]" },
    recordInput: false,
    handler: async (invocation) => {
      const text = String(invocation?.rawInput ?? "").trim();
      const scope = text === "nodes" ? "nodes" : "all";
      const result = await bridgeSafe(cfg, "contract-check", { scope });
      state.lastCheck = result;
      if (result?.error) return { kind: "error", text: formatContract(result, scope) };
      return result.ok === false
        ? { kind: "error", text: formatContract(result, scope) }
        : { kind: "success", text: formatContract(result, scope) };
    },
  }), "gost: command");

  // 5а) Команды прогона для панели (P11): /gost-check <id> <файл> [нормативы],
  // /gost-resume <id> <уточнение>. Задание получает тот же id — панель видит его.
  ctx.effect(() => ctx.commands.register({
    definitionId: CommandDefinitionId("dsh-gost"),
    name: "gost-run-check",
    description: "Запустить проверку решения по ГОСТ из панели: /gost-run-check <id> <файл>[, нормативы]",
    input: { hint: "<id> <файл>[, нормативы]" },
    recordInput: false,
    handler: async (invocation) => {
      const [jobId, ...rest] = String(invocation?.rawInput ?? "").trim().split(/\s+/);
      const filePath = rest.join(" ").split(",")[0]?.trim() ?? "";
      if (!jobId || !filePath) return { kind: "error", text: "формат: /gost-run-check <id> <файл>[, нормативы]" };
      const gosts = rest.join(" ").split(",").slice(1).map((s) => s.trim()).filter(Boolean);
      const started = startCheckJob({ file_path: filePath, target_gosts: gosts }, jobId);
      return started.ok
        ? { kind: "success", text: `проверка запущена (задание ${started.id}); результат — в панели «ГОСТ»` }
        : { kind: "error", text: started.error };
    },
  }), "gost: run-check command");

  ctx.effect(() => ctx.commands.register({
    definitionId: CommandDefinitionId("dsh-gost"),
    name: "gost-run-resume",
    description: "Уточнить прошлый прогон из панели: /gost-run-resume <id> <уточнение>",
    input: { hint: "<id> <уточнение>" },
    recordInput: false,
    handler: async (invocation) => {
      const text = String(invocation?.rawInput ?? "").trim();
      const [jobId, ...rest] = text.split(/\s+/);
      if (!jobId) return { kind: "error", text: "формат: /gost-run-resume <id> <уточнение>" };
      const followup = rest.join(" ").trim();
      const job = newJob();
      job.id = jobId;
      jobs.set(job.id, job);
      jobEvent(job, { status: "running", stage: "resume" });
      bridge(cfg, "resume", { followup, detail: "full" })
        .then((result) => jobEvent(job, {
          status: "finished",
          stage: "done",
          checked: result?.counts?.checked ?? 0,
          planned: result?.counts?.planned ?? null,
          result,
        }))
        .catch((error) => jobEvent(job, { status: "error", stage: "error", error: String(error?.message ?? error) }));
      return { kind: "success", text: `уточнение запущено (задание ${jobId}); результат — в панели «ГОСТ»` };
    },
  }), "gost: run-resume command");

  // 5г) Переключение провайдера из панели: /gost-set-provider <ключ> <значение>
  // (пишет project/var/providers.env — env DSH не трогаем).
  ctx.effect(() => ctx.commands.register({
    definitionId: CommandDefinitionId("dsh-gost"),
    name: "gost-set-provider",
    description: "Переключить провайдера проекта: /gost-set-provider <lm|embedder|vector_db|knowledge_db|RAG_*> <значение>",
    input: { hint: "<ключ> <значение>" },
    recordInput: false,
    handler: async (invocation) => {
      const text = String(invocation?.rawInput ?? "").trim();
      const [key, ...rest] = text.split(/\s+/);
      const value = rest.join(" ").trim();
      if (!key || !value) return { kind: "error", text: "формат: /gost-set-provider <ключ> <значение>" };
      const result = await bridgeSafe(cfg, "set-provider", { key, value });
      return result.ok
        ? { kind: "success", text: `${result.key}=${result.value} → ${result.file} (действует со следующего прогона)` }
        : { kind: "error", text: result.error ?? "не удалось записать конфиг" };
    },
  }), "gost: set-provider command");

  // 5в) Актуальность корпуса (P7.2) — ПО СОБЫТИЮ, не по таймеру (конституция п.10):
  // пользователь принёс/изменил файл ГОСТа/СТО (fs/write-intent, fs/observed,
  // upload) → diff по манифесту → переиндексация только изменённого. Идёт через
  // граф (маршрут refresh), результат — в журнал и панель, без догадок.
  const corpusRoots = () => [
    path.join(cfg.workspaceRoot, "project", "var", "corpus"),
    path.join(cfg.workspaceRoot, "project", "tests", "data", "corpus"),
    path.join(cfg.workspaceRoot, "corpus"),
  ];
  const corpusPaths = new Map(); // абсолютный путь файла → папка корпуса
  const isCorpusFile = (target) => {
    const raw = target?.path ?? target?.absolutePath ?? target?.key ?? "";
    const abs = typeof raw === "string" ? path.resolve(String(raw)) : "";
    if (!abs) return false;
    return corpusRoots().some((root) => abs === root || abs.startsWith(root + path.sep));
  };
  // Дедупликация событий: `fs/write-intent` и `fs/observed` сообщают об одной и
  // той же записи, а нам нужен один прогон на реальное изменение файла. Отпечаток
  // «mtime:size» — честный признак: файл не менялся — переиндексировать нечего.
  const seenFiles = new Map();
  const fileStamp = (absolute) => {
    try {
      const stat = fs.statSync(absolute);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null; // файла ещё нет — пусть событие дойдёт, когда появится
    }
  };
  let refreshPending = false;
  let refreshRunning = false;
  let refreshAgain = false;
  const refreshCorpus = () => {
    // Одно событие на пачку файлов + никаких двух прогонов одновременно:
    // второй запрос во время прогона не запускает параллельную индексацию
    // (это была бы двойная работа по одной базе), а ставится в очередь и
    // выполняется сразу после текущего. Задание создаётся сразу, id
    // возвращается — панель подписывается на события, а не гадает.
    if (refreshRunning) {
      refreshAgain = true;
      return null;
    }
    if (refreshPending) return null;
    refreshPending = true;
    const job = newJob();
    jobs.set(job.id, job);
    jobEvent(job, { status: "queued", stage: "refresh" });
    setImmediate(() => {
      refreshPending = false;
      refreshRunning = true;
      state.refreshing = true;
      const finish = () => {
        refreshRunning = false;
        state.refreshing = false;
        if (refreshAgain) {
          refreshAgain = false;
          refreshCorpus();
        }
      };
      const roots = corpusRoots().filter((root) => fs.existsSync(root));
      if (roots.length === 0) {
        jobEvent(job, { status: "finished", stage: "nothing", result: { ok: true, trace: [] } });
        finish();
        return;
      }
      jobEvent(job, { status: "running", stage: "refresh" });
      bridge(cfg, "run", { action: "route", target: "refresh", source_files: roots, detail: "compact" })
        .then((result) => {
          state.lastRefresh = { at: new Date().toISOString(), ok: result?.ok, status: result?.status, trace: result?.trace };
          jobEvent(job, { status: "finished", stage: "done", result });
        })
        .catch((error) => {
          state.lastRefresh = { at: new Date().toISOString(), ok: false, error: String(error?.message ?? error) };
          jobEvent(job, { status: "error", stage: "error", error: String(error?.message ?? error) });
        })
        .finally(finish);
      state.warnings.push({
        at: new Date().toISOString(),
        tool: "fs",
        message: `корпус изменён (${roots.length} папок) → переиндексация изменений запущена`,
      });
      state.warnings.splice(0, Math.max(state.warnings.length - 20, 0));
    });
    return job.id;
  };
  const onCorpusWrite = (target) => {
    if (!isCorpusFile(target)) return;
    const raw = target?.path ?? target?.absolutePath ?? target?.key ?? "";
    const absolute = path.resolve(String(raw));
    const stamp = fileStamp(absolute);
    if (stamp === null) return;
    if (seenFiles.get(absolute) === stamp) return; // этот файл уже учтён
    seenFiles.set(absolute, stamp);
    refreshCorpus();
  };
  // Подписки — отдельными effect'ами (хендлеры на уровне модуля apply), чтобы
  // при разгрузке Cordis снимал их сам: замыкающая функция-«сборщик» терялась.
  ctx.effect(() => ctx.on("fs/write-intent", (target) => onCorpusWrite(target)),
    "gost: corpus freshness (write-intent)");
  ctx.effect(() => ctx.on("fs/observed", (target) => onCorpusWrite(target)),
    "gost: corpus freshness (observed)");

  // 5б) Умения DSH (P7): те же тексты, что лежат в бандле `skills/<имя>/SKILL.md`
  // (project/.dsh/skills — символические ссылки на них; filesystem-провайдер
  // подхватывает их без дублирования). Отложенный inject: в headless-профиле
  // сервиса skills может не быть — плагин не должен из-за этого не грузиться.
  ctx.inject(["skills"], (skillCtx) => {
    const skillsDir = fileURLToPath(new URL("../skills/", import.meta.url));
    for (const skillName of SKILL_NAMES) {
      skillCtx.effect(() => {
        const file = path.join(skillsDir, skillName, "SKILL.md");
        let content = "";
        try {
          content = fs.readFileSync(file, "utf8");
        } catch {
          return undefined; // нет текста — не регистрируем фиктивное умение
        }
        const meta = parseSkillFrontmatter(content);
        return skillCtx.skills.register({
          name: meta.name || skillName,
          description: meta.description || `Умение плагина ГОСТ (проверка решений): ${skillName}`,
          whenToUse: meta.whenToUse,
          content,
        });
      }, `gost: skill ${skillName}`);
    }
  });

  // 6) JSON-маршруты для панели. webServer появляется позже apply — ждём его.
  ctx.inject(["webServer"], (webCtx) => {
    // Алиасы старого имени (bundle 0.3.0 был `dsh-gost-guard`): маршруты
    // `/gost-guard/*` продолжают работать один выпуск, чтобы внешние интеграции
    // и закладки не отвалились молча. Реальная служба не мутируется: обёртка
    // регистрирует и новый путь, и старый, и снимает оба.
    const wiring = withLegacyRouteAliases(webCtx.webServer);
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/snapshot",
      handler: jsonRoute(webCtx, async () => {
        const snapshot = await bridge(cfg, "snapshot", {});
        snapshot.plugin = {
          name: "dsh-gost",
          version: PLUGIN_VERSION,
          denyDestructive: cfg.denyDestructive,
          checkAfterEdit: cfg.checkAfterEdit,
        };
        snapshot.guard = { warnings: state.warnings, lastCheck: state.lastCheck, lastRefresh: state.lastRefresh ?? null, refreshing: Boolean(state.refreshing) };
        return snapshot;
      }),
    }), "gost: snapshot route");

    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/contract",
      handler: admissionGuard(webCtx, async (req, res) => {
        const reply = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
          return undefined;
        };
        const url = new URL(req.url ?? "/", "http://localhost");
        const requested = url.searchParams.get("scope");
        const scope = ["nodes", "docs", "skills"].includes(requested) ? requested : "all";
        // Панель просит полный ответ (detail=full для своих нужд); по умолчанию —
        // компактный, чтобы гонять маршрут руками можно было с теми же лимитами.
        const detail = url.searchParams.get("detail") === "full" ? "full" : "compact";
        let result;
        try {
          result = await bridge(cfg, "contract-check", { scope, detail });
        } catch (error) {
          // Мост упал (Python, ядро, таймаут) — честная 502-ошибка, а не пустой 200.
          return reply(502, { ok: false, error: `мост недоступен: ${error?.message ?? error}` });
        }
            state.lastCheck = result;
        if (scope === "docs" && detail !== "full") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            detail: "compact",
            ok: result.ok,
            scope: "docs",
            discrepancies: result.discrepancies ?? [],
            checked: result.checked ?? null,
            findings: (result.findings ?? []).filter((f) => f.rule === "docs").slice(0, COMPACT_FINDINGS),
          }));
          return undefined;
        }
        const payload = detail === "full" ? { ...result, detail: "full" }
          : result.detail === "compact" ? result : compactContractValue(result, scope);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
        return undefined;
      }),
    }), "gost: contract route");

    // ---------------------------------------------------- прогон проверки (P11)
    // Маршрут POST оставлен для внешних интеграций, но web-панель его не
    // использует: dsh-host-webserver отвечает 405 любому не-GET на handler-
    // маршруте. Тогда панельные прогоны идут через сессионные команды
    // `/gost-check <id> <файл>` и `/gost-resume <id> <уточнение>`, которые
    // создают задание с тем же id — панель подхватывает его по GET /check-job.
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/check",
      handler: async (req, res) => {
        const reply = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        };
        try {
          const body = await readJsonBody(req);
          const started = startCheckJob(body);
          reply(started.ok ? 200 : 400, started);
        } catch (error) {
          reply(400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), "gost: check route");

    // POST /gost/resume {run_id, followup} → {id, ...} (панель — через /gost-resume)
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/resume",
      handler: async (req, res) => {
        const reply = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        };
        try {
          const body = await readJsonBody(req);
          const job = newJob();
          jobs.set(job.id, job);
          jobEvent(job, { status: "running", stage: "resume" });
          reply(200, { ok: true, id: job.id, status: "running", stage: "resume" });
          bridge(cfg, "resume", { ...body, detail: "full" })
            .then((result) => {
              jobEvent(job, {
                status: "finished",
                stage: "done",
                checked: result?.counts?.checked ?? 0,
                planned: result?.counts?.planned ?? null,
                result,
              });
            })
            .catch((error) => {
              jobEvent(job, { status: "error", stage: "error", error: String(error?.message ?? error) });
            });
        } catch (error) {
          reply(400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), "gost: resume route");

    // GET /gost/check-events?id=… — события задания (SSE, если апгрейд
    // разрешён; иначе соединение закрывается — панель берёт стадию из ответа).
    // GET /gost/check-events?id=… — живой поток событий задания (SSE).
    // События, не таймеры (конституция п.10): задание само шлёт прогресс своим
    // слушателям; сокет закрывается, когда прогон закончился.
    webCtx.effect(() => wiring.registerUpgrade({
      path: "/gost/check-events",
      handler: (req, socket) => {
        const id = new URL(req.url ?? "/", "http://localhost").searchParams.get("id") ?? "";
        const job = jobs.get(id);
        if (!job) {
          socket.end?.("HTTP/1.1 404 Not Found\r\n\r\n");
          return;
        }
        socket.write?.(
          "HTTP/1.1 200 OK\r\n"
            + "content-type: text/event-stream; charset=utf-8\r\n"
            + "cache-control: no-store\r\n"
            + "connection: keep-alive\r\n"
            + "x-accel-buffering: no\r\n\r\n",
        );
        const snapshotOf = (value) => ({
          id: value.id, status: value.status, stage: value.stage,
          checked: value.checked, planned: value.planned, error: value.error,
          result: value.result,
          summary_verdict: value.result?.summary_verdict ?? null,
          counts: value.result?.counts ?? null,
          execution: value.result?.execution ?? null,
          report_path: value.result?.report_path ?? null,
        });
        const send = (event) => {
          try {
            socket.write?.(`data: ${JSON.stringify(event)}\n\n`);
          } catch {
            /* сокет закрыт — отписываемся ниже */
          }
          if (event.status === "finished" || event.status === "error") {
            job.listeners.delete(send);
            try { socket.end?.(); } catch { /* уже закрыт */ }
          }
        };
        job.listeners.add(send);
        socket.on?.("close", () => job.listeners.delete(send));
        send(snapshotOf(job));
      },
    }) ?? (() => {}), "gost: check events upgrade");

    // GET /gost/check-job?id=… — состояние задания (без SSE)
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/check-job",
      handler: (req, res) => {
        const id = new URL(req.url ?? "/", "http://localhost").searchParams.get("id") ?? "";
        const job = jobs.get(id);
        const payload = job
          ? jobEvent(job, {})
          : { ok: false, error: `задание ${id || "(пусто)"} не найдено` };
        res.writeHead(job ? 200 : 404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      },
    }), "gost: check job route");

    // POST /gost/upload — «Выбрать файл» в панели: файл приходит потоком
    // (не base64 в JSON), кладётся в project/var/uploads/, обратно — путь для
    // проверки. Обычный пользователь не знает и не пишет путей.
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/upload",
      handler: async (req, res) => {
        const reply = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        };
        try {
          const saved = await receiveUpload(cfg, req);
          reply(200, saved);
        } catch (error) {
          reply(400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), "gost: upload route");

    // POST /gost/corpus-upload — «Добавить норматив»: файл ГОСТ/СТО кладётся в
    // корпус и запускает переиндексацию по СОБЫТИЮ «принесён документ» (не по
    // таймеру). Ответ — задание переиндексации: панель подписывается на события.
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/corpus-upload",
      handler: async (req, res) => {
        const reply = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        };
        try {
          const corpusDir = path.join(cfg.workspaceRoot, "project", "var", "corpus");
          const saved = await receiveUpload(cfg, req, { dir: corpusDir });
          const jobId = refreshCorpus();
          reply(200, { ...saved, job_id: jobId, stage: jobId ? "refresh" : "already-running" });
        } catch (error) {
          reply(400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), "gost: corpus upload route");

    // GET /gost/corpus — что лежит в базе нормативов: документы, счётчики, когда
    // обновлялась; «есть в корпусе» и «есть в индексе» — разные факты.
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/corpus",
      handler: jsonRoute(webCtx, async () => bridge(cfg, "corpus", {})),
    }), "gost: corpus route");

    // POST /gost/lm-config {base_url, model, api_key} — «Настроить модель»
    // из панели. Ключ идёт через stdin моста (не через argv).
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/lm-config",
      handler: async (req, res) => {
        const reply = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        };
        try {
          const body = await readJsonBody(req);
          const result = await bridgeSafe(cfg, "lm-config", body, undefined, { stdin: true });
          reply(result.ok ? 200 : 400, result);
        } catch (error) {
          reply(400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), "gost: lm-config route");

    // GET /gost/runs — журнал прогонов
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/runs",
      handler: jsonRoute(webCtx, async () => bridge(cfg, "runs", { limit: 20 })),
    }), "gost: runs route");

    // POST /gost/set-provider {key, value} — переключение контура (P9)
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/set-provider",
      handler: async (req, res) => {
        const reply = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        };
        try {
          const body = await readJsonBody(req);
          const result = await bridgeSafe(cfg, "set-provider", {
            key: String(body.key ?? ""),
            value: String(body.value ?? ""),
          });
          reply(result.ok ? 200 : 400, result);
        } catch (error) {
          reply(400, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), "gost: set-provider route");

    // GET /gost/providers — честный статус контура
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/providers",
      handler: jsonRoute(webCtx, async () => bridge(cfg, "providers", {})),
    }), "gost: providers route");

    // GET /gost/guards — вердикты стражей проекта (сборка + прогон check)
    webCtx.effect(() => wiring.register({
      kind: "exact",
      path: "/gost/guards",
      handler: jsonRoute(webCtx, async () => bridge(cfg, "guard-report", { route: "check", detail: "full" })),
    }), "gost: guards route");
  });
}
