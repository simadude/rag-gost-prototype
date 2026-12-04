/**
 * DSH-умения плагина dsh-gost (план P7, задача task-24).
 *
 * Откуда тексты. Источник истины — файлы бандла `skills/<имя>/SKILL.md`
 * (формат `dsh-skill-filesystem`: директория `<root>/<name>/SKILL.md`,
 * YAML-фронтматтер `name`/`description`/`whenToUse`). Их же видит системный
 * провайдер умений, если у него в `customSkillDirs` добавлен `skills` бандла.
 *
 * Зачем дублировать. `ctx.skills.register` несёт умения **вместе с бандлом**:
 * они появятся, даже если файловый провайдер не смонтирован или его сканируемые
 * корни не включают `dsh-gost/skills`. Тексты при этом не расходятся:
 *  - при сборке плагина тексты читаются из тех же SKILL.md;
 *  - если файлов не оказалось (обрезка пакета при `files` без `skills`), берутся
 *    строки-фолбэки ниже, а стенд (`tests/skills-stand.mjs`, кейс `skills-parity`)
 *    сверяет оба пути по разделам («## ») и падает при расхождении.
 *
 * Регистрация в `lib/index.js` — отложенная: `ctx.inject(["skills"], cb)`, а не
 * статический `inject: [..., "skills"]` (в headless-профиле службы может не быть,
 * и статический inject удержал бы весь плагин). Пример:
 *
 *     import { SKILL_REGISTRATIONS } from "./skills.js";
 *     // в apply():
 *     ctx.inject(["skills"], (skillCtx) => {
 *       for (const entry of SKILL_REGISTRATIONS) {
 *         skillCtx.effect(() => skillCtx.skills.register(entry), `gost: skill ${entry.name}`);
 *       }
 *     });
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

/** Имена умений в порядке каталога (kebab-case, `^[a-z0-9]+(?:-[a-z0-9]+)*$`). */
export const SKILL_NAMES = ["gost-add-node", "gost-index-corpus", "gost-refresh-freshness"];

/** Копии фронтматтера для фолбэка (держать в синхроне с SKILL.md — стенд сверяет). */
const FALLBACK_FRONTMATTER = {
  "gost-index-corpus": {
    description:
      "Проиндексировать принесённый ГОСТ/СТО в базу знаний через граф RAG-проекта (умение prepare_knowledge_base) и проверить, что найденное попало в индекс",
    whenToUse:
      "Пользователь принёс новый ГОСТ, СТО, ТУ или папку с ними и просит «проиндексируй», «добавь в базу»; вердикты проверки ссылаются на норматив, которого в корпусе нет; пустой check_plan.docs при наличии документа на диске.",
  },
  "gost-refresh-freshness": {
    description:
      "Актуализировать корпус по СОБЫТИЮ «принесён/изменён ГОСТ»: diff хэшей с манифестом и переиндексация только изменённых файлов",
    whenToUse:
      "Пользователь загрузил, заменил или отредактировал файл ГОСТа/СТО в корпусе и спрашивает «актуализируй», «переиндексируй изменённое», «новую редакцию учли?». НЕ для вопросов «давно ли обновляли базу» с требованием поставить расписание.",
  },
  "gost-add-node": {
    description:
      "Добавить ноду в граф RAG-проекта строго по стандарту модуля: папка, класс BaseModule, порты, predict, регистрация в картах и проверка контракта",
    whenToUse:
      "Нужна новая бизнес-функция шага в графе (правило: один модуль = одна бизнес-функция), или пользователь просит «добавь ноду/шаг/обработку» в project/. НЕ для правки существующей ноды и НЕ для общей утилиты без папки-ноды.",
  },
};

/**
 * Фолбэк-тексты: те же SKILL.md, свёрнутые до строки. Пересборка (после правки
 * любого SKILL.md): `node dsh-gost/tests/skills-stand.mjs --regen-skill-text`
 * (пишет через `files.path`, вне песочницы — только этот файл). Читается лениво:
 * импорт модуля не должен зависеть от наличия файла (его может не быть в
 * неполной установке — тогда умение честно не регистрируется, а не роняет плагин).
 */
let fallbackCache = null;
function fallbackContent() {
  if (fallbackCache === null) {
    try {
      fallbackCache = JSON.parse(fs.readFileSync(new URL("./skills-fallback.json", import.meta.url), "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      fallbackCache = {};
    }
  }
  return fallbackCache;
}

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Мини-разбор YAML-фронтматтера SKILL.md: `key: "строка"` (в кавычках или без). */
export function parseSkillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text ?? "");
  if (!match) throw new Error("в SKILL.md нет YAML-фронтматтера (--- … ---)");
  const fields = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return { fields, content: text.slice(match[0].length).trim() };
}

/**
 * Собрать SkillRegistration для одного умения.
 *
 * @param {string} skillName — kebab-case имя (папка skills/<name>/).
 * @param {object} options
 * @param {string} [options.skillsDir] — альтернативный корень умений (стенд).
 * @param {boolean} [options.fallback] — true: не читать файлы, взять фолбэки.
 * @returns {{name: string, description: string, whenToUse?: string, content: string, source: "files"|"fallback"}}
 */
export function buildSkillRegistration(skillName, options = {}) {
  const skillsDir = options.skillsDir ?? SKILLS_DIR;
  if (!NAME_PATTERN.test(skillName)) {
    throw new Error(`имя умения ${JSON.stringify(skillName)} не kebab-case`);
  }
  if (!options.fallback) {
    const file = path.join(skillsDir, skillName, "SKILL.md");
    try {
      const parsed = parseSkillFrontmatter(fs.readFileSync(file, "utf8"));
      if (parsed.fields.name !== skillName) {
        throw new Error(`${file}: name фронтматтера ${JSON.stringify(parsed.fields.name)} ≠ ${skillName}`);
      }
      if (!parsed.fields.description) throw new Error(`${file}: пустой description`);
      // Сверка с фолбэком, если он есть: описание в двух местах не должно разъезжаться.
      const twin = FALLBACK_FRONTMATTER[skillName];
      const content = fallbackContent()[skillName];
      if (twin && content !== undefined && (twin.description !== parsed.fields.description
          || twin.whenToUse !== parsed.fields.whenToUse)) {
        throw new Error(`${file}: фронтматтер расходится с lib/skills.js (пересборка: tests/skills-stand.mjs --regen-skill-text)`);
      }
      const entry = { name: skillName, description: parsed.fields.description, content: parsed.content };
      if (parsed.fields.whenToUse) entry.whenToUse = parsed.fields.whenToUse;
      entry.source = "files";
      return entry;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error; // битый фронтматтер — не молчим
    }
  }
  const meta = FALLBACK_FRONTMATTER[skillName];
  const content = fallbackContent()[skillName];
  if (!meta || !content) throw new Error(`нет фолбэка умения ${skillName}`);
  return { name: skillName, description: meta.description, whenToUse: meta.whenToUse, content, source: "fallback" };
}

/** Готовые SkillRegistration для `ctx.skills.register` (собираются один раз при импорте). */
export const SKILL_REGISTRATIONS = SKILL_NAMES.map((skillName) => {
  const { source, ...registration } = buildSkillRegistration(skillName);
  return Object.freeze(registration);
});
