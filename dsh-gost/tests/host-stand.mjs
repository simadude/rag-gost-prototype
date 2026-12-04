/*
 * Стенд плагина под НАСТОЯЩИМ Cordis (пакет @deepseek-ai/cordis из DSH):
 * `ctx.effect`, `ctx.on`, `ctx.waterfall` — оригинальные; сервисы
 * tools/systemPrompt/commands/webServer — тонкие фейки поверх настоящего ctx.
 *
 * Запуск: echo '<json>' | node dsh-gost/tests/host-stand.mjs
 * План (stdin): {"workspaceRoot": "...", "config": {...}, "canned": {...}}
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const DSH_ROOT = "/home/simadude/.nvm/versions/node/v24.15.0/lib/node_modules/@deepseek-ai/dsh";
const { Context } = await import(path.join(DSH_ROOT, "node_modules/@deepseek-ai/cordis/lib/index.js"));
const PLUGIN_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const plan = JSON.parse(fs.readFileSync(0, "utf8"));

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
    if (!route) return { status: 404, routes: [...this.routes.keys()] };
    let status = 0;
    let headers = {};
    let body = "";
    const augment = (res) => ({
      writeHead(s, h) {
        status = s;
        headers = h ?? {};
      },
      end(chunk) {
        body = typeof chunk === "string" ? chunk : chunk ? Buffer.from(chunk).toString("utf8") : "";
      },
    });
    let error;
    try {
      await route.handler(
        { method: "GET", url: `${routePath}${query ? `?${query}` : ""}` },
        augment(),
      );
    } catch (e) {
      error = String(e?.message ?? e);
    }
    let json;
    try {
      json = JSON.parse(body || "null");
    } catch {
      json = undefined;
    }
    return { status, headers, json, body, error };
  }
}

const ctx = new Context({});
const tools = new Map();
const promptSections = [];
const commands = new Map();
const webServer = new FakeWebServer();

ctx.tools = { register: (definition) => void tools.set(definition.name, definition) };
ctx.systemPrompt = { section: (definition) => void promptSections.push(definition) };
ctx.commands = { register: (definition) => void commands.set(definition.name, definition) };
ctx.webServer = webServer;

// ---------------------------------------------------------------- плагин
const mod = await import(path.join(PLUGIN_ROOT, "lib/index.js") + `?rev=${Date.now()}`);
const config = {
  workspaceRoot: plan.workspaceRoot,
  pythonPath: plan.pythonPath ?? "/home/simadude/Downloads/HW/accelerator/.venv/bin/python3",
  runTimeoutMs: plan.runTimeoutMs ?? 180000,
  ...(plan.config ?? {}),
};
mod.apply(ctx, config);

const preCount = () => (ctx.events._hooks["tools/pre-execute"] ?? []).length;
const postCount = () => (ctx.events._hooks["tools/post-execute"] ?? []).length;

const facts = {
  inject: mod.inject,
  name: mod.name,
  tools: [...tools.keys()],
  commands: [...commands.keys()],
  promptSections: promptSections.map((s) => ({ name: s.name, order: s.order, length: s.text?.length ?? 0 })),
  routes: [...webServer.routes.keys()],
  onPreExecute: preCount(),
  onPostExecute: postCount(),
};
process.stdout.write(JSON.stringify(facts));
