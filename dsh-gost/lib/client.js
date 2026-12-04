/**
 * dsh-gost — Клиент-половина (Web UI): вкладка «ГОСТ» в правой панели.
 *
 * Формат — как у работающих клиентских бандлов (образцы: dsh-client-ui-deliverables,
 * dsh-mermaid): `window.__ModuleLoader__.load({id, factory(require)})`, factory
 * возвращает {inject, apply}. API сверены по dsh-client-ui-sidebar-right/
 * lib/types/client/tab-registry.d.ts (guide, canOpen, patterns, title) и
 * dsh-client-locale (register/bind).
 *
 * Панель (план docs/PLUGIN-WORKPLAN.md, P11):
 *  1. «Проверить решение» — выбрать файл решения общепринятым способом (путь через
 *     файловый пикер) и нормативы/домен → кнопка «Проверить» → Host-маршрут
 *     /gost/check запускает прогон, панель опрашивает /gost/check-job
 *     (тот же SSE-дух: события, не таймеры) и показывает прогресс и вердикты.
 *     Проверка выполняется на графе; панель ничего не считает сама.
 *  2. «Уточнить» — повторный прогон с followup через /gost/resume.
 *  3. «Отчёт» — путь к markdown-отчёту из журнала прогонов (открывается в чате
 *     как file-ссылка; панель даёт адрес, копируемый в чат).
 *  4. Контур: провайдеры (gost_providers), контракт проекта (gost_contract_check),
 *     стражи (gost_guard_report), журнал стражей, журнал прогонов (gost_runs).
 *
 * Все строки — через локаль (ru/en); только токены темы --dsw-alias-*.
 */
window.__ModuleLoader__.load({
  id: "dsh-gost",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const NS = "gost";
    const TAB_ID = "@local/dsh-gost";
    const KIND = "gost";

    const ru = {
      tabTitle: "ГОСТ",
      panelTitle: "Проверка решений по ГОСТ",
      subtitle: "Проверка решений по ГОСТ/СТО через граф RAG",
      refresh: "Обновить",
      refreshing: "Обновляю…",
      checkTitle: "Проверить решение",
      fileLabel: "Ваша работа",
      filePlaceholder: "Путь к файлу (для тех, кто знает путь)",
      pickFile: "Выбрать файл",
      dropHint: "или перетащите сюда — .txt, .md, .pdf, .docx",
      pickedFile: "Выбран файл",
      uploading: "Загружаю файл…",
      chooseFileFirst: "Сначала выберите файл работы",
      modelTitle: "Модель проверки",
      modelOff: "Модель не настроена — вердикты будут черновыми",
      modelBroken: "Модель настроена, но не отвечает",
      modelLive: "Модель подключена",
      modelSetup: "Настроить",
      modelChange: "Изменить",
      modelBaseUrl: "Адрес API (локально: http://127.0.0.1:11434, облако: https://api.openai.com/v1)",
      modelName: "Название модели (например qwen3:8b или gpt-4o-mini)",
      modelKey: "Ключ API (локальной модели не нужен)",
      embedderName: "Модель поиска по смыслу (необязательно; например nomic-embed-text)",
      embedderHint: "Поиск по смыслу может жить на другой службе, чем чат (например векторы — локально, чат — в облаке). Адрес и ключ ниже заполняйте только если это отдельная служба.",
      embedderBaseUrl: "Адрес службы поиска (если отличается от адреса модели)",
      embedderKey: "Ключ службы поиска (если отличается)",
      modelSave: "Сохранить и проверить",
      modelOffAction: "Отключить модель (черновой режим)",
      modelHint: "Подойдёт любой OpenAI-совместимый API: OpenAI, DeepSeek, OpenRouter, Groq, а также локальные Ollama, vLLM, LM Studio. Для локальной модели ключ не нужен, работы не покидают машину.",
      modelSaved: "Сохранено",
      brokenBanner: "Модель настроена, но не отвечает: вердикты ниже могли быть черновыми. Проверьте адрес и ключ в блоке «Модель проверки».",
      serviceTitle: "Служебное (для администратора)",
      corpusTitle: "Нормативы в базе",
      corpusAdd: "Добавить норматив",
      corpusHint: "ГОСТ, СТО, СП, ТУ — .pdf, .docx, .txt, .md. После добавления база обновляется сама.",
      corpusEmpty: "Пока пусто: добавьте первый норматив",
      corpusDocuments: "документов",
      corpusIndexed: "проиндексировано",
      corpusPending: "ждут индексации",
      corpusVectors: "векторов",
      corpusFacts: "фактов",
      corpusUpdating: "Обновляю базу…",
      corpusUpdated: "Обновлено",
      corpusAccepted: "Норматив принят, база обновляется",
      corpusNotIndexed: "в корпусе, но ещё не в индексе",
      corpusShowAll: "показать все",
      gostsLabel: "Нормативы (необязательно)",
      gostsPlaceholder: "Например: 2.105, СТО",
      domainLabel: "Домен / тип норматива",
      followupPlaceholder: "Уточнение: «проверь только пункт 5.2»",
      runCheck: "Проверить",
      running: "Идёт проверка…",
      stage: "Стадия",
      progress: "Пункты",
      stubBanner: "Модель не настроена: это черновые вердикты, а не проверка. Настройте модель в блоке «Модель проверки» выше.",
      verdicts: "Вердикты",
      verdict: "Пункт",
      status_: "Статус",
      quote: "Цитата",
      comment: "Комментарий",
      followup: "Уточнить",
      followupAsk: "Что уточнить? (например: проверь только пункт 5.2)",
      report: "Отчёт",
      openReport: "Ссылка на отчёт (вставьте в чат)",
      summary: "Сводный статус",
      lastRun: "Последний прогон",
      runs: "Журнал прогонов",
      noRuns: "Прогонов ещё не было",
      contractTitle: "Контракт проекта",
      contractOk: "Нарушений нет",
      contractCheck: "Проверить контракт",
      findings: "Находки",
      noFindings: "Находок нет",
      guardTitle: "Стражи проекта",
      guardOk: "Стражей: без нарушений",
      guardFail: "Стражей с нарушениями",
      guardWarnings: "Предупреждения стража",
      guardIdle: "Предупреждений нет",
      providersTitle: "Внешний контур",
      providerOk: "ок",
      providerFail: "нет связи",
      providerUnknown: "не проверялся",
      statusTitle: "Система",
      nodes: "Нод в графе",
      skills: "Умения графа",
      execution: "Контур",
      executionStub: "черновой режим (модель не подключена)",
      executionLive: "рабочий (модель подключена)",
      fail: "fail",
      warn: "warn",
      none: "—",
      error: "Панель не получила данные",
      truncated: "показаны первые 25",
      version: "версия",
      busyWait: "Хост-часть отвечает…",
      switchHint: "Новое значение (env-переменные: лм — RAG_LM_PROVIDER=http, url — RAG_LM_URL=…)",
      launchTitle: "Команда запуска",
      launchHint: "Отправьте эту строку в чат (она запустит проверку на Host); панель подхватит результат.",
      waiting: "Жду запуска…",
    };
    const en = {
      tabTitle: "GOST",
      panelTitle: "GOST review",
      subtitle: "GOST/STO compliance checks over the RAG graph",
      refresh: "Refresh",
      refreshing: "Refreshing…",
      checkTitle: "Check a solution",
      fileLabel: "Your document",
      filePlaceholder: "Path to the file (if you know it)",
      pickFile: "Choose file",
      dropHint: "or drop it here — .txt, .md, .pdf, .docx",
      pickedFile: "Selected",
      uploading: "Uploading…",
      chooseFileFirst: "Choose the document first",
      modelTitle: "Review model",
      modelOff: "No model configured — verdicts will be drafts",
      modelBroken: "Model configured but not responding",
      modelLive: "Model connected",
      modelSetup: "Set up",
      modelChange: "Change",
      modelBaseUrl: "API address (local: http://127.0.0.1:11434, cloud: https://api.openai.com/v1)",
      modelName: "Model name (e.g. qwen3:8b or gpt-4o-mini)",
      modelKey: "API key (not needed for a local model)",
      embedderName: "Semantic search model (optional; e.g. nomic-embed-text)",
      embedderHint: "Semantic search may live on a different service than the chat model (e.g. vectors locally, chat in the cloud). Fill the address and key below only for a separate service.",
      embedderBaseUrl: "Search service address (if different from the model address)",
      embedderKey: "Search service key (if different)",
      modelSave: "Save and check",
      modelOffAction: "Disable model (draft mode)",
      modelHint: "Any OpenAI-compatible API works: OpenAI, DeepSeek, OpenRouter, Groq, and local Ollama, vLLM, LM Studio. A local model needs no key and keeps documents on this machine.",
      modelSaved: "Saved",
      brokenBanner: "The model is configured but not responding: the verdicts below may be drafts. Check the address and key in the model block.",
      serviceTitle: "Service details (for administrators)",
      corpusTitle: "Standards in the knowledge base",
      corpusAdd: "Add a standard",
      corpusHint: "GOST, STO, SP, TU — .pdf, .docx, .txt, .md. The base refreshes itself after adding.",
      corpusEmpty: "Empty for now — add the first standard",
      corpusDocuments: "documents",
      corpusIndexed: "indexed",
      corpusPending: "pending indexing",
      corpusVectors: "vectors",
      corpusFacts: "facts",
      corpusUpdating: "Updating the base…",
      corpusUpdated: "Updated",
      corpusAccepted: "Standard accepted, the base is updating",
      corpusNotIndexed: "in corpus, not indexed yet",
      corpusShowAll: "show all",
      gostsLabel: "Standards (optional)",
      gostsPlaceholder: "e.g. 2.105, STO",
      domainLabel: "Domain / standard type",
      followupPlaceholder: "Follow-up: “check point 5.2 only”",
      runCheck: "Check",
      running: "Checking…",
      stage: "Stage",
      progress: "Points",
      stubBanner: "No model configured: these are draft verdicts, not a check. Set up the model in the block above.",
      verdicts: "Verdicts",
      verdict: "Point",
      status_: "Status",
      quote: "Quote",
      comment: "Comment",
      followup: "Follow up",
      followupAsk: "What to refine? (e.g. check point 5.2 only)",
      report: "Report",
      openReport: "Report link (paste into chat)",
      summary: "Summary",
      lastRun: "Last run",
      runs: "Run journal",
      noRuns: "No runs yet",
      contractTitle: "Project contract",
      contractOk: "No violations",
      contractCheck: "Check contract",
      findings: "Findings",
      noFindings: "No findings",
      guardTitle: "Project guards",
      guardOk: "Guards: clean",
      guardFail: "Guards with violations",
      guardWarnings: "Guard warnings",
      guardIdle: "No warnings",
      providersTitle: "External contour",
      providerOk: "ok",
      providerFail: "unreachable",
      providerUnknown: "not checked",
      statusTitle: "System",
      nodes: "Graph nodes",
      skills: "Graph skills",
      execution: "Contour",
      executionStub: "draft mode (no model)",
      executionLive: "active (model connected)",
      fail: "fail",
      warn: "warn",
      none: "—",
      error: "Panel received no data",
      truncated: "first 25 shown",
      version: "version",
      busyWait: "Host part is responding…",
      switchHint: "New value (env vars: LM — RAG_LM_PROVIDER=http, url — RAG_LM_URL=…)",
      launchTitle: "Launch command",
      launchHint: "Send this line to the chat (it starts the check on the Host); the panel picks up the result.",
      waiting: "Waiting for launch…",
    };

    const style = (font) => ({
      padding: "12px 14px",
      overflowY: "auto",
      height: "100%",
      boxSizing: "border-box",
      font: font ?? "13px/1.55 var(--ds-font-family, sans-serif)",
      color: "var(--dsw-alias-label-primary, #ddd)",
    });
    const section = {
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.25))",
      borderRadius: "10px",
      background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.06))",
      padding: "8px 10px",
      margin: "0 0 10px",
    };
    const heading = {
      margin: "0 0 6px", fontSize: "12px", textTransform: "uppercase",
      letterSpacing: ".06em", color: "var(--dsw-alias-label-tertiary, #999)",
    };
    const pill = (level) => ({
      display: "inline-block",
      borderRadius: "999px",
      padding: "1px 8px",
      margin: "0 6px 4px 0",
      fontSize: "11px",
      border: "1px solid",
      borderColor: level === "fail"
        ? "var(--dsw-alias-state-error-primary, #d55)"
        : level === "ok"
          ? "var(--dsw-alias-state-success-primary, #5a5)"
          : "var(--dsw-alias-state-warning-primary, #d90)",
      color: level === "fail"
        ? "var(--dsw-alias-state-error-primary, #d55)"
        : level === "ok"
          ? "var(--dsw-alias-state-success-primary, #5a5)"
          : "var(--dsw-alias-state-warning-primary, #d90)",
    });
    const row = { margin: "2px 0", wordBreak: "break-word" };
    const loc = { color: "var(--dsw-alias-label-tertiary, #999)", fontSize: "11px" };
    const button = (primary) => ({
      appearance: "none",
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.3))",
      background: primary ? "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))" : "transparent",
      color: primary
        ? "var(--dsw-alias-label-primary, #ddd)"
        : "var(--dsw-alias-label-secondary, #bbb)",
      borderRadius: "6px",
      padding: "4px 12px",
      cursor: "pointer",
      font: "inherit",
      fontSize: "12px",
    });
    const input = {
      width: "100%",
      boxSizing: "border-box",
      margin: "2px 0 6px",
      padding: "4px 8px",
      borderRadius: "6px",
      border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.3))",
      background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.04))",
      color: "var(--dsw-alias-label-primary, #ddd)",
      font: "inherit",
      fontSize: "12px",
    };
    const dropZone = {
      display: "flex",
      alignItems: "center",
      gap: "10px",
      flexWrap: "wrap",
      padding: "10px",
      margin: "2px 0 8px",
      borderRadius: "8px",
      border: "1px dashed var(--dsw-alias-border-l1, rgba(127,127,127,.45))",
      background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.04))",
    };
    const dropZoneFilled = {
      border: "1px solid var(--dsw-alias-state-success-primary, #5a5)",
    };
    const banner = {
      border: "1px solid var(--dsw-alias-state-error-primary, #d55)",
      color: "var(--dsw-alias-state-error-primary, #d55)",
      background: "var(--dsw-alias-state-error-bg, rgba(221,85,85,.08))",
      borderRadius: "8px",
      padding: "6px 10px",
      margin: "0 0 10px",
      fontSize: "12px",
    };

    async function getJson(url, options) {
      const response = await fetch(url, options);
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
      return body;
    }

    function Finding({ f, t }) {
      return h("div", { style: row },
        h("span", { style: pill(f.level) }, f.level === "fail" ? t("fail") : t("warn")),
        h("strong", null, f.node),
        " — ", f.message,
        f.file ? h("div", { style: loc }, f.file, f.line ? `:${f.line}` : "") : null);
    }

    function VerdictCard({ v, t, index }) {
      const status = String(v.status ?? v.verdict ?? "needs_review");
      return h("div", { style: { ...row, borderTop: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))", paddingTop: "4px" } },
        h("span", { style: pill(status === "violation" ? "fail" : status === "compliant" ? "ok" : "warn") }, status),
        h("strong", null, `${t("verdict")} ${index + 1}`),
        v.gost ? ` · ${v.gost}` : null,
        v.punkt ? ` · ${v.punkt}` : null,
        v.quote ? h("div", { style: loc }, `«${String(v.quote).slice(0, 300)}»`) : null,
        v.comment ? h("div", null, v.comment) : null);
    }

    function GostPanel({ t: injectedT, sessionId }) {
      const t = injectedT ?? ((key) => key);
      const [snap, setSnap] = React.useState(null);
      const [error, setError] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      const [contractBusy, setContractBusy] = React.useState(false);
      const [providers, setProviders] = React.useState(null);
      const [corpus, setCorpus] = React.useState(null);
      const [corpusBusy, setCorpusBusy] = React.useState(false);
      const [corpusNote, setCorpusNote] = React.useState("");
      const [showAllDocs, setShowAllDocs] = React.useState(false);
      const [guards, setGuards] = React.useState(null);
      const [runs, setRuns] = React.useState([]);
      const [form, setForm] = React.useState({ file_path: "", target_gosts: "", domain: "", followup: "" });
      const [job, setJob] = React.useState(null);
      const [picked, setPicked] = React.useState(null);   // {name, bytes} — что выбрал человек
      const [uploading, setUploading] = React.useState(false);
      const [modelOpen, setModelOpen] = React.useState(false);
      const [modelBusy, setModelBusy] = React.useState(false);
      const [modelForm, setModelForm] = React.useState({
        base_url: "", model: "", api_key: "",
        embedder_model: "", embedder_base_url: "", embedder_api_key: "",
      });

      const load = React.useCallback(async () => {
        setBusy(true);
        try {
          const next = await getJson("/gost/snapshot");
          setSnap(next);
          setError("");
          if (next.contract) {
            const contract = await getJson("/gost/contract?scope=nodes", { cache: "no-store" });
            setSnap((previous) => (previous ? { ...previous, contract } : previous));
          }
        } catch (e) {
          setError(String(e?.message ?? e));
        } finally {
          setBusy(false);
        }
      }, []);

      // Переключение провайдера (P9): открывает команду сессии — панель не
      // пишет конфиг сама, а просит Host (curl/команда), как и запуск проверки.
      const loadExtras = React.useCallback(async () => {
        try {
          setProviders(await getJson("/gost/providers", { cache: "no-store" }));
        } catch { /* контур недоступен — покажем на следующем обновлении */ }
        try {
          setGuards(await getJson("/gost/guards", { cache: "no-store" }));
        } catch { /* стражи недоступны */ }
        try {
          setRuns((await getJson("/gost/runs", { cache: "no-store" }))?.runs ?? []);
        } catch { /* журнала нет */ }
        try {
          setCorpus(await getJson("/gost/corpus", { cache: "no-store" }));
        } catch { /* база недоступна — покажем на следующем обновлении */ }
      }, []);

      const checkContract = React.useCallback(async () => {
        setContractBusy(true);
        try {
          const contract = await getJson("/gost/contract?scope=all&detail=full", { cache: "no-store" });
          setSnap((previous) => (previous ? { ...previous, contract } : previous));
        } catch (e) {
          setError(String(e?.message ?? e));
        } finally {
          setContractBusy(false);
        }
      }, []);

      // Задания прогона: основной путь — POST /gost/check (проверено:
      // handler-маршруты принимают POST). Запасной путь оставлен для чужих
      // профилей/старой Host-части: одноразовая команда в чат.
      const [ticket, setTicket] = React.useState(null);

      const switchProvider = React.useCallback(async (key) => {
        const value = window.prompt(t("switchHint"), "");
        if (!value) return;
        const bytes = new Uint8Array(6);
        if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
        else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
        const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
        try {
          const result = await getJson("/gost/set-provider", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ key, value }),
          });
          setError(`${result.key}=${result.value} → ${result.file}`);
          loadExtras();
        } catch (e) {
          setError(String(e?.message ?? e));
        }
      }, [t]);

      // «Выбрать файл»: браузер отдаёт содержимое, Host кладёт его в
      // project/var/uploads и возвращает путь — человеку путь знать не нужно.
      const uploadFile = React.useCallback(async (file) => {
        if (!file) return;
        setUploading(true);
        setError("");
        try {
          const saved = await getJson("/gost/upload", {
            method: "POST",
            headers: { "x-gost-name": encodeURIComponent(file.name) },
            body: file,
          });
          setForm((previous) => ({ ...previous, file_path: saved.path }));
          setPicked({ name: saved.display_name ?? file.name, bytes: saved.bytes ?? file.size });
        } catch (e) {
          setError(`${t("error")}: ${String(e?.message ?? e)}`);
        } finally {
          setUploading(false);
        }
      }, [t]);

      // «Добавить норматив»: файл уходит в корпус; переиндексация запускается
      // событием «принесён документ», а не таймером. Прогресс — SSE того же job.
      const addStandard = React.useCallback(async (file) => {
        if (!file) return;
        setCorpusBusy(true);
        setCorpusNote(t("corpusUpdating"));
        setError("");
        try {
          const saved = await getJson("/gost/corpus-upload", {
            method: "POST",
            headers: { "x-gost-name": encodeURIComponent(file.name) },
            body: file,
          });
          setCorpusNote(`${t("corpusAccepted")}: ${saved.display_name ?? file.name}`);
          if (saved.job_id) setJob({ id: saved.job_id, status: "running", stage: "refresh" });
          else {
            await loadExtras();
            setCorpusBusy(false);
          }
        } catch (e) {
          setError(`${t("corpusTitle")}: ${String(e?.message ?? e)}`);
          setCorpusBusy(false);
        }
      }, [loadExtras, t]);

      const dropHandlers = {
        onDragOver: (e) => { e.preventDefault(); },
        onDrop: (e) => {
          e.preventDefault();
          const file = e.dataTransfer?.files?.[0];
          if (file) uploadFile(file);
        },
      };

      const saveModel = React.useCallback(async (payload) => {
        setModelBusy(true);
        setError("");
        try {
          const result = await getJson("/gost/lm-config", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          setModelOpen(false);
          await load();
          await loadExtras();
          return result;
        } catch (e) {
          setError(`${t("modelTitle")}: ${String(e?.message ?? e)}`);
          return null;
        } finally {
          setModelBusy(false);
        }
      }, [load, loadExtras, t]);

      const startCheck = React.useCallback(async () => {
        const file = form.file_path.trim();
        if (!file) {
          setError(t("chooseFileFirst"));
          return;
        }
        setError("");
        setJob({ id: null, status: "running", stage: "check" });
        try {
          // Основной путь — POST на маршрут Host: прогон идёт в фоне, панель
          // обновляется событиями /check-events (SSE) или опросом /check-job.
          const started = await getJson("/gost/check", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              file_path: file,
              target_gosts: form.target_gosts.split(",").map((s) => s.trim()).filter(Boolean),
              domain: form.domain.trim() || null,
              followup: form.followup.trim(),
            }),
          });
          setJob({ ...started, done: false });
          setTicket(null);
        } catch (e) {
          // Запасной путь (маршрут недоступен: старая версия Host/иной профиль) —
          // одноразовая команда в чат, задание с тем же id подхватится опросом.
          const bytes = new Uint8Array(16);
          if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
          else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
          const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
          setTicket({ id, command: `/gost-run-check ${id} ${file}` });
          setJob({ id, status: "waiting", stage: "waiting" });
          setError(String(e?.message ?? e));
        }
      }, [form, t]);

      // Прогресс прогона: живой поток событий задания (SSE), а не «крутилка» по
      // таймеру. Если поток недоступен (прокси режет upgrade), честно падаем на
      // опрос /check-job — результат тот же, просто менее живой.
      React.useEffect(() => {
        const id = job?.id;
        if (!id) return undefined;
        if (job?.status === "finished" || job?.status === "error") return undefined;
        let stopped = false;
        let timer = null;
        let source = null;
        const controller = new AbortController();
        const stop = () => {
          stopped = true;
          if (timer) clearTimeout(timer);
          try { source?.close?.(); } catch { /* уже закрыт */ }
          controller.abort();
        };
        const apply = (state) => {
          setJob((previous) => (previous && previous.id === id ? { ...previous, ...state } : previous));
          if (state.status === "finished" || state.status === "error") {
            stop();
            setCorpusBusy(false);
            loadExtras();
          }
        };
        const poll = async () => {
          if (stopped) return;
          try {
            const state = await getJson(`/gost/check-job?id=${encodeURIComponent(id)}`, {
              cache: "no-store",
              signal: controller.signal,
            });
            apply(state);
            if (state.status === "finished" || state.status === "error") return;
          } catch { /* задание ещё не создано */ }
          if (!stopped) timer = setTimeout(poll, 2000);
        };
        if (typeof EventSource === "function") {
          try {
            source = new EventSource(`/gost/check-events?id=${encodeURIComponent(id)}`);
            source.onmessage = (event) => {
              try { apply(JSON.parse(event.data)); } catch { /* нечитаемое событие */ }
            };
            source.onerror = () => {
              try { source?.close?.(); } catch { /* уже закрыт */ }
              source = null;
              if (!stopped) poll();
            };
          } catch {
            poll();
          }
        } else {
          poll();
        }
        return stop;
      }, [job?.id, loadExtras]);

      const refine = React.useCallback(async () => {
        const followup = window.prompt(t("followupAsk"), form.followup || "проверь только пункт ");
        if (!followup) return;
        setForm((previous) => ({ ...previous, followup }));
        try {
          const started = await getJson("/gost/resume", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ followup }),
          });
          setJob({ ...started, done: false });
          setTicket(null);
        } catch (e) {
          const bytes = new Uint8Array(8);
          if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
          else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
          const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
          setTicket({ id, command: `/gost-run-resume ${id} ${followup}` });
          setError(String(e?.message ?? e));
        }
      }, [form.followup, t]);

      React.useEffect(() => { load(); loadExtras(); }, [load, loadExtras]);

      const header = h("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", flexWrap: "wrap" } },
        h("strong", { style: { fontSize: "14px" } }, snap?.plugin ? t("panelTitle") : t("tabTitle")),
        h("span", { style: { flex: 1 } }),
        h("button", { style: button(true), onClick: checkContract, disabled: contractBusy || !snap },
          contractBusy ? "…" : t("contractCheck")),
        h("button", {
          style: button(false),
          onClick: () => { load(); loadExtras(); },
          disabled: busy,
        }, busy ? t("refreshing") : t("refresh")));

      if (error && !snap) {
        return h("div", { style: style() }, header,
          h("div", { style: banner }, t("error"), ": ", error));
      }
      if (!snap) return h("div", { style: style() }, header, "…");

      const contract = snap.contract ?? {};
      const findings = (contract.findings ?? []).filter((f) => f.level !== "info");
      const guard = snap.guard ?? {};
      const result = job?.result ?? null;
      const verdicts = result?.verdicts ?? job?.verdicts ?? [];
      const summary = result?.summary_verdict ?? job?.summary_verdict ?? null;
      const execution = result?.execution ?? job?.execution ?? snap.execution;
      const counts = result?.counts ?? job?.counts ?? null;

      return h("div", { style: style() },
        header,

        // ---------------------------------------------------------- модель
        (() => {
          const lm = providers?.providers?.lm ?? null;
          const contour = providers?.execution ?? execution;
          const state = contour === "live" ? "ok" : contour === "broken" ? "fail" : "warn";
          const title = contour === "live" ? t("modelLive")
            : contour === "broken" ? t("modelBroken") : t("modelOff");
          const reason = lm?.health?.reason ?? null;
          return h("div", { style: section },
            h("div", { style: heading }, t("modelTitle")),
            h("div", { style: row },
              h("span", { style: pill(state) }, title),
              lm?.model ? h("span", { style: loc }, ` · ${lm.model}`) : null,
              h("span", { style: { flex: 1 } }),
              h("button", {
                style: button(false),
                disabled: modelBusy,
                onClick: () => setModelOpen((open) => !open),
              }, modelOpen ? t("none") : contour === "live" ? t("modelChange") : t("modelSetup"))),
            reason ? h("div", { style: loc }, reason) : null,
            modelOpen
              ? h("div", { style: { marginTop: "6px" } },
                h("label", { style: loc }, t("modelBaseUrl")),
                h("input", {
                  style: input,
                  placeholder: "https://api.openai.com/v1",
                  value: modelForm.base_url,
                  onChange: (e) => setModelForm({ ...modelForm, base_url: e.target.value }),
                }),
                h("label", { style: loc }, t("modelName")),
                h("input", {
                  style: input,
                  placeholder: "gpt-4o-mini / qwen3:8b",
                  value: modelForm.model,
                  onChange: (e) => setModelForm({ ...modelForm, model: e.target.value }),
                }),
                h("label", { style: loc }, t("modelKey")),
                h("input", {
                  style: input,
                  type: "password",
                  value: modelForm.api_key,
                  onChange: (e) => setModelForm({ ...modelForm, api_key: e.target.value }),
                }),
                h("label", { style: loc }, t("embedderName")),
                h("input", {
                  style: input,
                  placeholder: "nomic-embed-text / text-embedding-3-small",
                  value: modelForm.embedder_model,
                  onChange: (e) => setModelForm({ ...modelForm, embedder_model: e.target.value }),
                }),
                h("div", { style: loc }, t("embedderHint")),
                h("label", { style: loc }, t("embedderBaseUrl")),
                h("input", {
                  style: input,
                  placeholder: "http://127.0.0.1:8080 / https://api.openai.com/v1",
                  value: modelForm.embedder_base_url,
                  onChange: (e) => setModelForm({ ...modelForm, embedder_base_url: e.target.value }),
                }),
                h("label", { style: loc }, t("embedderKey")),
                h("input", {
                  style: input,
                  type: "password",
                  value: modelForm.embedder_api_key,
                  onChange: (e) => setModelForm({ ...modelForm, embedder_api_key: e.target.value }),
                }),
                h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
                  h("button", {
                    style: button(true),
                    disabled: modelBusy || !modelForm.base_url.trim() || !modelForm.model.trim(),
                    onClick: () => saveModel({
                      base_url: modelForm.base_url.trim(),
                      model: modelForm.model.trim(),
                      api_key: modelForm.api_key.trim(),
                      embedder_model: modelForm.embedder_model.trim(),
                      embedder_base_url: modelForm.embedder_base_url.trim(),
                      embedder_api_key: modelForm.embedder_api_key.trim(),
                    }),
                  }, modelBusy ? "…" : t("modelSave")),
                  h("button", {
                    style: button(false),
                    disabled: modelBusy,
                    onClick: () => saveModel({ clear: true }),
                  }, t("modelOffAction"))),
                h("div", { style: loc }, t("modelHint")))
              : null);
        })(),

        // ------------------------------------------- нормативы в базе (корпус)
        (() => {
          const totals = corpus?.totals ?? {};
          const index = corpus?.index ?? {};
          const docs = corpus?.documents ?? [];
          const shown = showAllDocs ? docs : docs.slice(0, 6);
          return h("div", { style: section },
            h("div", { style: heading }, t("corpusTitle")),
            h("div", { style: { ...dropZone }, ...{
              onDragOver: (e) => e.preventDefault(),
              onDrop: (e) => { e.preventDefault(); const file = e.dataTransfer?.files?.[0]; if (file) addStandard(file); },
            } },
              h("label", { style: button(true) },
                corpusBusy ? t("corpusUpdating") : t("corpusAdd"),
                h("input", {
                  type: "file",
                  accept: ".pdf,.docx,.txt,.md,.djvu",
                  style: { display: "none" },
                  onChange: (e) => { const file = e.target.files?.[0]; if (file) addStandard(file); e.target.value = ""; },
                })),
              h("div", { style: loc }, t("corpusHint"))),
            h("div", { style: row },
              h("strong", null, totals.documents ?? "—"), ` ${t("corpusDocuments")}`,
              h("span", { style: loc },
                ` · ${t("corpusIndexed")}: ${totals.indexed ?? "—"}`),
              totals.not_indexed ? h("span", { style: pill("warn") },
                `${t("corpusPending")}: ${totals.not_indexed}`) : null),
            h("div", { style: row, ...{ } },
              h("span", { style: loc },
                `${t("corpusVectors")}: ${index.vectors ?? "—"} · ${t("corpusFacts")}: ${index.facts ?? "—"}`),
              corpus?.last_refresh?.at
                ? h("span", { style: loc }, ` · ${t("corpusUpdated")}: ${String(corpus.last_refresh.at).slice(0, 16)}`)
                : null),
            corpusNote ? h("div", { style: loc }, corpusNote) : null,
            docs.length === 0
              ? h("div", { style: loc }, t("corpusEmpty"))
              : h("div", null,
                shown.map((doc, position) => h("div", { style: row, key: `${doc.path}-${position}` },
                  h("span", { style: pill(doc.indexed ? "ok" : "warn") }, doc.indexed ? "✓" : "…"),
                  ` ${doc.name} `,
                  h("span", { style: loc }, `${Math.max(1, Math.round((doc.bytes ?? 0) / 1024))} КБ`),
                  doc.indexed ? null : h("span", { style: loc }, ` — ${t("corpusNotIndexed")}`))),
                docs.length > 6
                  ? h("a", {
                    style: { ...loc, cursor: "pointer", textDecoration: "underline" },
                    onClick: () => setShowAllDocs((value) => !value),
                  }, showAllDocs ? t("none") : `${t("corpusShowAll")} (${docs.length})`)
                  : null));
        })(),

        // ---------------------------------------------------------- проверка
        h("div", { style: section },
          h("div", { style: heading }, t("checkTitle")),
          h("div", { style: { ...dropZone, ...(picked ? dropZoneFilled : null) }, ...dropHandlers },
            h("label", { style: button(true) },
              uploading ? t("uploading") : t("pickFile"),
              h("input", {
                type: "file",
                accept: ".txt,.md,.pdf,.docx,.djvu",
                style: { display: "none" },
                onChange: (e) => { const file = e.target.files?.[0]; if (file) uploadFile(file); e.target.value = ""; },
              })),
            h("div", { style: loc }, picked ? `${t("pickedFile")}: ${picked.name}` : t("dropHint"))),
          h("label", { style: loc }, t("fileLabel")),
          h("input", {
            style: input,
            placeholder: t("filePlaceholder"),
            value: form.file_path,
            onChange: (e) => setForm({ ...form, file_path: e.target.value }),
          }),
          h("label", { style: loc }, t("gostsLabel")),
          h("input", {
            style: input,
            placeholder: t("gostsPlaceholder"),
            value: form.target_gosts,
            onChange: (e) => setForm({ ...form, target_gosts: e.target.value }),
          }),
          h("label", { style: loc }, t("domainLabel")),
          h("input", {
            style: input,
            value: form.domain,
            onChange: (e) => setForm({ ...form, domain: e.target.value }),
          }),
          h("input", {
            style: input,
            placeholder: t("followupPlaceholder"),
            value: form.followup,
            onChange: (e) => setForm({ ...form, followup: e.target.value }),
          }),
          h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
            h("button", { style: button(true), onClick: startCheck, disabled: job?.status === "running" || job?.status === "waiting" },
              job?.status === "running" ? t("running") : job?.status === "waiting" ? t("waiting") : t("runCheck")),
            h("button", { style: button(false), onClick: refine, disabled: job?.status === "running" || job?.status === "waiting" },
              t("followup"))),
          ticket?.command
            ? h("div", { style: { ...section, marginTop: "8px" } },
              h("div", { style: heading }, t("launchTitle")),
              h("div", { style: loc }, t("launchHint")),
              h("code", { style: { ...input, display: "block" } }, ticket.command))
            : null,
          job && job.status !== "waiting" && job.status !== "finished"
            ? h("div", { style: { marginTop: "8px" } },
              h("div", { style: row }, t("stage"), ": ", h("strong", null, job.stage ?? t("busyWait"))),
              h("div", { style: row }, t("progress"), ": ", h("strong", null,
                `${job.checked ?? 0} / ${job.planned ?? "?"}`)))
            : null,
          job?.status === "error"
            ? h("div", { style: { ...banner, marginTop: "8px" } }, t("error"), ": ", job.error)
            : null),

        // ---------------------------------------------------------- результат
        result || verdicts.length
          ? h("div", { style: section },
            (providers?.execution ?? execution) === "stub"
              ? h("div", { style: banner }, t("stubBanner"))
              : (providers?.execution ?? execution) === "broken"
                ? h("div", { style: banner }, t("brokenBanner"))
                : null,
            h("div", { style: heading }, t("verdicts")),
            summary
              ? h("div", { style: row }, t("summary"), ": ",
                h("strong", null, summary.document_status ?? t("none")),
                counts ? h("span", { style: loc },
                  ` · ${counts.verdicts ?? verdicts.length} · ${counts.checked ?? "?"}/${counts.planned ?? "?"}`) : null)
              : null,
            verdicts.slice(0, 25).map((v, index) => h(VerdictCard, { v, t, index, key: index })),
            result?.report_path
              ? h("div", { style: row }, t("report"), ": ",
                h("code", { style: loc }, result.report_path))
              : null)
          : null,

        // -------------------------------------------- служебное (под катом)
        h("details", { style: { marginTop: "4px" } },
          h("summary", { style: { ...loc, cursor: "pointer", padding: "4px 0" } }, t("serviceTitle")),

        // ---------------------------------------------------------- система
        h("div", { style: section },
          h("div", { style: heading }, t("statusTitle")),
          h("div", { style: row }, t("nodes"), ": ", h("strong", null, (snap.nodes ?? []).length)),
          h("div", { style: row }, t("skills"), ": ",
            Object.keys(snap.skills ?? {}).join(", ") || t("none")),
          h("div", { style: row }, t("execution"), ": ",
            execution === "stub" ? t("executionStub") : t("executionLive")),
          snap.plugin ? h("div", { style: loc }, `${t("version")} ${snap.plugin.version}`) : null),

        // ---------------------------------------------------------- контур
        h("div", { style: section },
          h("div", { style: heading }, t("providersTitle")),
          providers?.providers
            ? ["lm", "embedder", "embedder2", "vector_db", "knowledge_db"].map((key) => {
              const item = providers.providers[key];
              if (!item) return null;
              const health = item.health ?? { ok: item.ok };
              const state = health?.ok === true ? t("providerOk")
                : health?.ok === false ? t("providerFail") : t("providerUnknown");
              const level = health?.ok === true ? "ok" : health?.ok === false ? "fail" : "warn";
              return h("div", { style: row, key },
                h("span", { style: pill(level) }, state), h("strong", null, key), ": ",
                h("a", {
                  style: { ...loc, cursor: "pointer", textDecoration: "underline" },
                  onClick: () => switchProvider(key),
                  title: t("switchHint"),
                }, "@"),
                " ",
                item.provider ?? t("none"),
                item.model ? ` (${item.model})` : "",
                item.vectors !== undefined ? ` · ${item.vectors}` : "",
                item.facts !== undefined ? ` · facts ${item.facts}` : "",
                item.journal_mode ? ` · ${item.journal_mode}` : "",
                health?.reason ? h("div", { style: loc }, health.reason) : null);
            })
            : h("div", { style: row }, t("busyWait"))),

        // ---------------------------------------------------------- стражи
        h("div", { style: section },
          h("div", { style: heading }, t("guardTitle")),
          guards?.summary
            ? h("div", { style: row },
              Object.entries(guards.summary.by_level ?? {}).map(([level, count]) =>
                h("span", { style: pill(level === "fail" ? "fail" : "ok"), key: level }, `${level}: ${count}`)),
              h("span", { style: loc }, ` · ${t("guardWarnings")}: ${(guards.verdicts ?? []).length}`))
            : h("div", { style: row }, t("none")),
          (guards?.verdicts ?? []).slice(0, 5).map((v, index) =>
            h("div", { style: row, key: index }, `${v.guard} · ${v.node ?? ""} — ${String(v.reason ?? "").slice(0, 160)}`)),
          (guard.warnings ?? []).length
            ? guard.warnings.slice(-5).reverse().map((w, index) =>
              h("div", { style: row, key: `w${index}` }, "⚠ ", w.message))
            : h("div", { style: loc }, t("guardIdle"))),

        // ---------------------------------------------------------- контракт
        h("div", { style: section },
          h("div", { style: heading }, t("contractTitle")),
          h("div", { style: row },
            h("span", { style: pill("fail") }, `${t("fail")}: ${contract.fail ?? "?"}`),
            h("span", { style: pill("warn") }, `${t("warn")}: ${contract.warn ?? "?"}`),
            h("span", { style: loc }, `${contract.checked?.nodes ?? "?"} нод · ${contract.scope ?? "nodes"}`)),
          findings.length
            ? h("div", null,
              h("div", { style: heading }, t("findings")),
              findings.slice(0, 25).map((f, index) =>
                h(Finding, { f, t, key: `${f.node}-${f.rule}-${index}` })),
              findings.length > 25 ? h("div", { style: loc }, t("truncated")) : null)
            : h("div", { style: row }, contract.ok === false ? t("noFindings") : t("contractOk"))),

        // ---------------------------------------------------------- прогоны
        h("div", { style: section },
          h("div", { style: heading }, t("runs")),
          runs.length
            ? runs.slice(0, 5).map((run, index) => h("div", { style: row, key: run.id ?? index },
              h("strong", null, run.created ?? ""), " · ", run.kind ?? "check",
              run.file_path ? ` · ${run.file_path}` : "",
              run.status ? h("span", { style: loc }, ` · ${run.status}`) : null,
              run.report_path ? h("div", { style: loc }, run.report_path) : null))
            : h("div", { style: row }, t("noRuns")))));
    }

    return {
      inject: ["slots", "locale", "sidebarRightTabs", "sidebarRight"],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { ru, en }), "gost: locale");
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          patterns: ["sidebar://gost", "dsh-resource://gost/**"],
          priority: "extension",
          canOpen: (address) => {
            const value = String(address ?? "");
            return value === "sidebar://gost" || value.startsWith("dsh-resource://gost/");
          },
          title: () => t("tabTitle"),
          // Без guide-записи вкладка зарегистрирована, но недостижима из UI:
          // «add tab» открывает только guide, а он перечисляет definition.guide.
          guide: [{
            id: "panel",
            order: 100,
            title: () => t("tabTitle"),
            description: () => t("subtitle"),
          }],
        }), "gost: tab type");
        ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
          name: "sidebar.right.pane.tab",
          key: TAB_ID,
          locale: NS,
        }, GostPanel)), "gost: pane body");
      },
    };
  },
});
