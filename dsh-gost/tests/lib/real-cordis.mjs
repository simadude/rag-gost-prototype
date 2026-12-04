/**
 * Реальный cordis вместо фейкового ctx — «дым: плагин грузится в настоящем
 * cordis» (не DSH целиком, но настоящая система Известий/эффектов/инъекций).
 *
 * Зачем: фейковый ctx проверяет наш код нашими же представлениями о Cordis.
 * Если установлен `@deepseek-ai/cordis` (входит в DSH), здесь дополнительно
 * прогоняется загрузка плагина через `Context.plugin()` с реальными сервисами
 * (`tools`, `systemPrompt`, `commands` — классы-наследники cordis `Service`,
 * как в самих пакетах DSH): сервисные методы вызываются реальной шиной,
 * `ctx.effect`/`ctx.on` — реальными фибрами; разгрузка плагина — реальная.
 *
 * Если cordis не найден (стенд вне машины с DSH) — кейс SKIP с явной причиной.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, "..", "..");
const PLUGIN = path.join(BUNDLE, "lib", "index.js");

/** Пути, где DSH держит cordis: установка dsh → node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis. */
function findCordis() {
  const candidates = [];
  if (process.env.GOST_STAND_CORDIS) candidates.push(process.env.GOST_STAND_CORDIS);
  const dshRoot = path.join(
    process.env.DSH_CHECKOUT || "/home/simadude/.nvm/versions/node/v24.15.0/lib/node_modules/@deepseek-ai/dsh",
    "node_modules",
    "@deepseek-ai",
    "cordis",
  );
  candidates.push(dshRoot);
  const home = process.env.HOME;
  if (home) {
    candidates.push(path.join(home, ".dsh", "profiles", "web", "node_modules", "@deepseek-ai", "cordis"));
  }
  for (const dir of candidates) {
    const pkg = path.join(dir, "package.json");
    if (fs.existsSync(pkg)) {
      const entry = path.join(dir, "lib", "index.js");
      if (fs.existsSync(entry)) return entry;
    }
  }
  return null;
}

const CORDIS = findCordis();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runRealCordis() {
  const out = [];
  const push = (id, title, status, detail) => out.push({ id, title, status, detail });
  if (!CORDIS) {
    push("real-cordis-load", "плагин грузится в настоящем cordis", "skip",
      "SKIP-until(DSH-машина): @deepseek-ai/cordis не найден (задайте GOST_STAND_CORDIS)");
    return out;
  }
  const { Context, Service } = await import(pathToFileURL(CORDIS).href);
  const calls = [];

  class FakeTools extends Service {
    constructor(ctx) {
      super(ctx, "tools");
    }
    register(def) {
      calls.push({ kind: "tool", name: def.name });
      return () => calls.push({ kind: "tool-dispose", name: def.name });
    }
  }
  class FakePrompt extends Service {
    constructor(ctx) {
      super(ctx, "systemPrompt");
    }
    section(def) {
      calls.push({ kind: "section", name: def.name, order: def.order });
      return () => calls.push({ kind: "section-dispose", name: def.name });
    }
  }
  class FakeCommands extends Service {
    constructor(ctx) {
      super(ctx, "commands");
    }
    register(def) {
      calls.push({ kind: "command", name: def.name });
      return () => calls.push({ kind: "command-dispose", name: def.name });
    }
  }

  let root = null;
  let fork = null;
  try {
    root = new Context();
    root.plugin(
      class Services {
        constructor(ctx) {
          ctx.plugin(FakeTools);
          ctx.plugin(FakePrompt);
          ctx.plugin(FakeCommands);
        }
      },
    );
    await wait(50);
    const plugin = await import(pathToFileURL(PLUGIN).href);
    fork = root.plugin(plugin, { workspaceRoot: process.cwd() });
    await wait(150);
    const applied = calls.filter((c) => c.kind !== "section-dispose");
    const tools = calls.filter((c) => c.kind === "tool").map((c) => c.name);
    // ожидаемый набор живёт в stand-nodes.mjs (EXPECTED_TOOLS); здесь — лишь
    // «набор не пуст и включает ядро инструментов», чтобы новые (P6/P9) не ломали дым.
    const CORE_TOOLS = ["gost_check", "gost_contract_check", "gost_capabilities"];
    const sections = calls.filter((c) => c.kind === "section");
    const commands = calls.filter((c) => c.kind === "command").map((c) => c.name);
    const missingCore = CORE_TOOLS.filter((n) => !tools.includes(n));
    if (missingCore.length === 0 && sections.length === 1 && commands.includes("gost-check")) {
      push("real-cordis-load", "плагин грузится в настоящем cordis (инструменты/промпт/команда)", "pass",
        `tools=${tools.join(",")}; section=${sections[0]?.name}@${sections[0]?.order}; commands=${commands.join(",")}`);
    } else {
      push("real-cordis-load", "плагин грузится в настоящем cordis", "fail",
        `зарегистрировано: ${JSON.stringify(applied)}; нет: ${missingCore.join(", ")}`);
    }
  } catch (error) {
    push("real-cordis-load", "плагин грузится в настоящем cordis", "fail",
      String(error?.message ?? error));
    return out;
  } finally {
    // разгрузка и закрытие контекста — как удаление плагина/рестарт профиля
    try {
      fork?.dispose?.();
      await wait(50);
      const disposed = calls.filter((c) => c.kind.endsWith("-dispose")).map((c) => c.name).sort();
      // каждый зарегистрированный инструмент/секция/команда обязан быть снят
      const registered = calls
        .filter((c) => !c.kind.endsWith("-dispose"))
        .map((c) => c.name)
        .sort();
      if (registered.length > 0 && disposed.join(",") === registered.join(",")) {
        push("real-cordis-dispose", "разгрузка в cordis снимает инструменты/секцию/команду", "pass",
          disposed.join(", "));
      } else {
        push("real-cordis-dispose", "разгрузка в cordis снимает инструменты/секцию/команду", "fail",
          `disposed=${disposed.join(",")}`);
      }
    } catch (error) {
      push("real-cordis-dispose", "разгрузка в cordis", "fail", String(error?.message ?? error));
    }
  }
  return out;
}
