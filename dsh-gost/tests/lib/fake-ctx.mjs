/**
 * Фейковый `ctx` Cordis для стенда dsh-gost: без настоящего DSH.
 *
 * Повторяет ровно те методы, которые использует `lib/index.js`:
 *  - `ctx.effect(fn, label?)` — Cordis-exec: `fn` может быть:
 *      * генератором: Статус Каррент — значение ДО первого `yield` регистрируется,
 *        `yield disposable` (после того как `on()` вернул вход в шину) кладёт
 *        отписку в тот же слот; при разгрузке — отписка;
 *      * функцией: возвращённое значение — регистрация (`{ ... }` с полями);
 *        если результат — функция, это disposable;
 *  - `ctx.on(event, listener, { prepend })` — вход в шину событий, возвращает
 *    disposable; порядок listener'ов с `prepend` — как в Cordis (сначала);
 *  - `ctx.tools.register(def)` — регистрация инструмента, возвращает disposable;
 *  - `ctx.systemPrompt.section(def)` — то же;
 *  - `ctx.commands.register(def)` — то же;
 *  - `ctx.inject(names, callback)` — отложенный контекст (в настоящем Cordis —
 *    скоуповый): после `__provide(key, value)` callback вызывается с ограниченным
 *    ctx, у которого видны только запрошенные ключи;
 *  - `ctx.get(key)` — `undefined`, пока ключ не подан;
 *  - `ctx.webServer.register({kind, path, handler})` — маршруты;
 *  - `ctx.skills.register(def)` — умения DSH (P7).
 *
 * Разгрузка (`ctx.__dispose()`) — как рестарт профиля/удаление плагина: вызывает
 * все disposables в обратном порядке. Стенд проверяет, что после неё ничего не
 * осталось зарегистрированным (утечек нет).
 */

export function createFakeContext(options = {}) {
  const registry = {
    tools: [],
    promptSections: [],
    commands: [],
    routes: [],
    skills: [],
    listeners: [],
    disposables: [],
  };
  const provided = new Map(Object.entries(options.services ?? {}));
  const present = new Set(Object.keys(options.present ?? {}));
  const injectQueue = []; // { services, callback, fired }

  const log = { effects: [], injects: [], provides: [] };

  function disposable(kind, entry) {
    let disposed = false;
    return {
      kind,
      entry,
      dispose() {
        if (disposed) return;
        disposed = true;
        const list = registry[kind];
        const index = list.indexOf(entry);
        if (index >= 0) list.splice(index, 1);
      },
      get disposed() {
        return disposed;
      },
    };
  }

  /** Имитация Cordis-effect: функция → disposable(её результат) в слоте;
   *  генератор → первый = регистрация в слоте, следующий yield (вход в шину) —
   *  отписка в том же слоте (так `yield ctx.on(...)` убирает слушателя). */
  function runEffect(fn, label) {
    const slot = { value: undefined, label, settled: false };
    log.effects.push(slot);
    const yielded = [];
    const it = fn();
    if (it && typeof it.next === "function") {
      let step = it.next();
      while (!step.done) {
        yielded.push(step.value);
        slot.value = step.value;
        step = it.next();
      }
      if (yielded.length === 0) slot.value = step.value;
    } else {
      slot.value = it;
    }
    slot.settled = true;
    const slotDisposer = () => {
      const targets = yielded.length ? yielded : [slot.value];
      for (const d of targets.reverse()) {
        try {
          if (d && typeof d.dispose === "function") d.dispose();
          else if (typeof d === "function") d();
        } catch (error) {
          slot.error = error;
        }
      }
    };
    registry.disposables.push({ slotDisposer, label });
    return slotDisposer;
  }

  const base = {
    effect(fn, label) {
      return runEffect(fn, label);
    },
    on(event, listener, opts = {}) {
      const entry = { event, listener, prepend: Boolean(opts.prepend), order: registry.listeners.length };
      if (entry.prepend) {
        const firstNonPrepend = registry.listeners.findIndex((l) => !l.prepend && l.event === event);
        if (firstNonPrepend >= 0) registry.listeners.splice(firstNonPrepend, 0, entry);
        else registry.listeners.push(entry);
      } else {
        registry.listeners.push(entry);
      }
      return disposable("listeners", entry);
    },
    tools: {
      register(def) {
        const entry = { ...def, registeredAt: registry.tools.length };
        registry.tools.push(entry);
        return disposable("tools", entry);
      },
      list() {
        return registry.tools.map((t) => t.name);
      },
    },
    systemPrompt: {
      section(def) {
        const entry = { ...def };
        registry.promptSections.push(entry);
        return disposable("promptSections", entry);
      },
    },
    commands: {
      register(def) {
        const entry = { ...def };
        registry.commands.push(entry);
        return disposable("commands", entry);
      },
    },
    skills: {
      register(def) {
        const entry = { ...def };
        registry.skills.push(entry);
        return disposable("skills", entry);
      },
    },
    webServer: {
      register(def) {
        const entry = { ...def };
        registry.routes.push(entry);
        return disposable("routes", entry);
      },
    },
    inject(services, callback) {
      const record = { services: [...services], fired: false };
      log.injects.push(record);
      const fireIfReady = () => {
        if (record.fired) return;
        if (!services.every((s) => provided.has(s))) return;
        record.fired = true;
        const scoped = { ...base };
        for (const s of services) scoped[s] = provided.get(s);
        callback(scoped);
      };
      injectQueue.push(fireIfReady);
      fireIfReady();
    },
    get(key) {
      return provided.get(key);
    },
    /** Стенд: подать сервис задним числом (webServer появляется позже apply). */
    __provide(key, value) {
      provided.set(key, value);
      present.add(key);
      log.provides.push(key);
      for (const fire of injectQueue.slice()) fire();
    },
    /** Стенд: разгрузка плагина — все registrations/disposables назад. */
    __dispose() {
      const errors = [];
      for (const d of registry.disposables.reverse()) {
        try {
          d.slotDisposer();
        } catch (error) {
          errors.push({ label: d.label, error: String(error?.message ?? error) });
        }
      }
      registry.disposables.length = 0;
      return errors;
    },
    __registry: registry,
    __log: log,
    __has(key) {
      return provided.has(key);
    },
    __provided: provided,
  };

  return base;
}

/**
 * Вызов waterfall-события `tools/pre-`/`tools/post-execute` через всех
 * подписчиков, как это делает DSH (`@deepseek-ai/dsh-tools`):
 * первый `next()` — «разрешено», отсутствие возврата у listener'а — тоже.
 */
export async function emitWaterfall(ctx, event, ...args) {
  const listeners = ctx.__registry.listeners.filter((l) => l.event === event).map((l) => l.listener);
  async function callAt(index) {
    if (index >= listeners.length) return { kind: "accept", terminal: true };
    const listener = listeners[index];
    const decision = await listener(...args, () => callAt(index + 1));
    if (decision === undefined) return callAt(index + 1);
    return decision;
  }
  return callAt(0);
}