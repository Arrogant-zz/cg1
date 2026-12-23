// MCP-сервер ClawGym по транспорту Streamable HTTP (JSON-RPC 2.0 в POST).
// Вызов привязывается к выполнению кейса по x-task-id: заголовок, затем _meta, затем аргумент.
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ContractDef } from '../config/types.js';
import type { Env } from '../env.js';
import type { Execution, McpCallResult } from '../execution/execution.js';
import { readBody } from '../util/http.js';
import { isPlainObject, nowIso } from '../util/core.js';
import { renderString } from '../util/template.js';
import { logger } from '../util/log.js';
import { clip, cloneExchange, finishExchange, maskedHeaders, startExchange, type HttpExchange } from '../util/httplog.js';

const log = logger('mcp');

export const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export interface StandLogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  kind: string;
  message: string;
  data?: unknown;
}

/** Общий журнал стенда: вызовы без привязки, сбои доставки — видны в интерфейсе, а не только в логе. */
export class StandLog {
  entries: StandLogEntry[] = [];
  private listeners = new Set<(e: StandLogEntry) => void>();
  add(level: StandLogEntry['level'], kind: string, message: string, data?: unknown) {
    const e = { ts: nowIso(), level, kind, message, data };
    this.entries.push(e);
    if (this.entries.length > 500) this.entries.shift();
    for (const l of this.listeners) l(e);
    if (level !== 'info') log.warn(`${kind}: ${message}`);
  }
  onAdd(fn: (e: StandLogEntry) => void) {
    this.listeners.add(fn);
  }
}

/** x-task-id → выполнение кейса. */
export class TaskBindings {
  private map = new Map<string, Execution>();
  bind(taskId: string, exec: Execution) {
    this.map.set(taskId, exec);
  }
  bindAll(exec: Execution) {
    for (const t of exec.taskIds) this.map.set(t, exec);
    exec.onTaskId = (t) => this.map.set(t, exec);
  }
  unbindAll(exec: Execution) {
    for (const t of exec.taskIds) if (this.map.get(t) === exec) this.map.delete(t);
  }
  get(taskId: string): Execution | undefined {
    return this.map.get(taskId);
  }
  get size() {
    return this.map.size;
  }
}

interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: any;
}

interface McpSession {
  id: string;
  protocolVersion: string;
  clientInfo: unknown;
  createdAt: string;
  lastSeen: string;
}

interface TrafficEntry {
  seq: number;
  x: HttpExchange;
}

/** Контекст одного HTTP-запроса агента: обмен для журнала и выполнение, к которому он привязан. */
interface CallCtx {
  x: HttpExchange;
  exec: Execution | null;
  trafficEntry: TrafficEntry;
  bound: boolean;
}

export const UNBOUND_TRAFFIC_LIMIT = 100;
export const BOUND_TRAFFIC_LIMIT = 50;
export const BOUND_TRAFFIC_BODY_LIMIT = 16 * 1024;

/** id запроса JSON-RPC 2.0: строка, число или null. */
const validId = (id: unknown): boolean => id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

/** Ответ на невалидный запрос: id запроса, если он допустимого типа, иначе null (JSON-RPC 2.0, раздел 5). */
const invalidRequest = (m: unknown) => ({ jsonrpc: '2.0', id: isPlainObject(m) && validId(m.id) ? m.id : null, error: { code: -32600, message: 'Invalid Request' } });

const TYPE_NAMES: Record<string, string> = { string: 'строка', number: 'число', boolean: 'логическое значение' };

export interface McpHooks {
  onToolsList?: () => void;
  onToolCall?: (exec: Execution) => void;
}

export class McpServer {
  sessions = new Map<string, McpSession>();
  private trafficSeq = 0;
  /** Последние HTTP-обмены MCP без привязки к кейсу (initialize, tools/list, неизвестный x-task-id): полные тела до BODY_LIMIT. */
  private unboundTraffic: TrafficEntry[] = [];
  /** Последние привязанные к кейсам HTTP-обмены MCP: облегчённые копии без ссылки на Execution.http. */
  private boundTraffic: TrafficEntry[] = [];

  constructor(
    private env: Env,
    private getContract: () => ContractDef | null,
    private bindings: TaskBindings,
    private stand: StandLog,
    private version: string,
    private hooks: McpHooks = {},
  ) {}

  /** Последние HTTP-обмены MCP в хронологическом порядке (для обратной совместимости). */
  get traffic(): HttpExchange[] {
    return [...this.unboundTraffic, ...this.boundTraffic].sort((a, b) => a.seq - b.seq).map((e) => e.x);
  }

  /** Последние HTTP-обмены MCP от новых к старым; unboundOnly=true — только запросы без привязки к кейсу. */
  trafficList(unboundOnly = false): HttpExchange[] {
    if (unboundOnly) return this.unboundTraffic.map((e) => e.x).reverse();
    return [...this.unboundTraffic, ...this.boundTraffic].sort((a, b) => b.seq - a.seq).map((e) => e.x);
  }

  private bindTraffic(ctx: CallCtx): void {
    if (ctx.bound) return;
    ctx.bound = true;
    const idx = this.unboundTraffic.indexOf(ctx.trafficEntry);
    if (idx >= 0) this.unboundTraffic.splice(idx, 1);
    this.boundTraffic.push(ctx.trafficEntry);
    if (this.boundTraffic.length > BOUND_TRAFFIC_LIMIT) this.boundTraffic.shift();
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const taskHeader = req.headers[this.env.mcpTaskIdHeader];
    const x = startExchange(
      'mcp',
      req.method ?? 'POST',
      { method: req.method ?? 'POST', url: req.url ?? this.env.mcpPath, headers: maskedHeaders(req.headers), body: '' },
      { taskId: typeof taskHeader === 'string' ? taskHeader : null, mcpSessionId: typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : null },
      // Столько агент ждёт ответа MCP.
      this.env.agentMcpTimeoutMs,
    );
    const trafficEntry: TrafficEntry = { seq: ++this.trafficSeq, x };
    this.unboundTraffic.push(trafficEntry);
    if (this.unboundTraffic.length > UNBOUND_TRAFFIC_LIMIT) this.unboundTraffic.shift();
    const ctx: CallCtx = { x, exec: null, trafficEntry, bound: false };
    const send = (status: number, headers: Record<string, string | number>, body: string) => {
      res.writeHead(status, headers);
      res.end(body);
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v);
      finishExchange(x, { status, headers: h, body });
      ctx.exec?.updateHttp(x);
      if (ctx.bound) ctx.trafficEntry.x = cloneExchange(x, BOUND_TRAFFIC_BODY_LIMIT);
    };
    if (req.method === 'GET') {
      // Сервер не открывает поток уведомлений: допустимо по спецификации Streamable HTTP.
      x.label = 'GET: поток уведомлений не поддержан';
      send(405, { Allow: 'POST, DELETE' }, '');
      return;
    }
    if (req.method === 'DELETE') {
      const sid = String(req.headers['mcp-session-id'] ?? '');
      this.sessions.delete(sid);
      x.label = 'DELETE: закрытие сессии';
      send(204, {}, '');
      return;
    }
    if (req.method !== 'POST') {
      send(405, { Allow: 'POST, DELETE' }, '');
      return;
    }
    let payload: any;
    try {
      const raw = (await readBody(req)).toString('utf8');
      Object.assign(x.request, clip(raw));
      payload = JSON.parse(raw);
    } catch {
      x.label = 'нераспознанный JSON';
      this.reply(send, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const batch = Array.isArray(payload);
    // Пустой пакет — одна ошибка, а не 202 без тела: клиент ждёт ответа (JSON-RPC 2.0, раздел 6).
    if (batch && !payload.length) {
      x.label = 'пустой пакет';
      this.reply(send, invalidRequest(null), {}, req);
      return;
    }
    const list: unknown[] = batch ? payload : [payload];
    x.label = list
      .map((m: any) => (m?.method === 'tools/call' && typeof m.params?.name === 'string' ? `tools/call ${m.params.name}` : String(m?.method ?? '?')))
      .join(', ');
    const sessionHeader: Record<string, string> = {};
    const results = await Promise.all(list.map((m) => this.dispatch(m, req, sessionHeader, ctx)));
    const responses = results.filter((r) => r !== null);
    if (!responses.length) {
      send(202, sessionHeader, '');
      return;
    }
    this.reply(send, batch ? responses : responses[0], sessionHeader, req);
  }

  private reply(send: (status: number, headers: Record<string, string>, body: string) => void, body: unknown, headers: Record<string, string> = {}, req?: IncomingMessage) {
    const accept = String(req?.headers.accept ?? '');
    if (this.env.mcpResponseMode === 'sse' && accept.includes('text/event-stream')) {
      send(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...headers }, `event: message\ndata: ${JSON.stringify(body)}\n\n`);
      return;
    }
    send(200, { 'Content-Type': 'application/json', ...headers }, JSON.stringify(body));
  }

  private taskIdOf(req: IncomingMessage, params: any): string | null {
    const h = req.headers[this.env.mcpTaskIdHeader];
    if (typeof h === 'string' && h) return h;
    const meta = params?._meta ?? {};
    const m = meta[this.env.mcpTaskIdHeader] ?? meta.taskId ?? meta['x-task-id'];
    if (typeof m === 'string' && m) return m;
    const a = params?.arguments?.[this.env.mcpTaskIdHeader] ?? params?.arguments?.['x-task-id'];
    if (typeof a === 'string' && a) return a;
    return null;
  }

  private async dispatch(raw: unknown, req: IncomingMessage, sessionHeader: Record<string, string>, ctx: CallCtx): Promise<unknown | null> {
    if (!isPlainObject(raw) || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string' || (Object.hasOwn(raw, 'id') && !validId(raw.id))) return invalidRequest(raw);
    const m = raw as RpcRequest;
    // Уведомление — сообщение без поля id. На id: null нужен ответ: иначе клиент ждал бы его вечно.
    const isNotification = !Object.hasOwn(m, 'id');
    const ok = (result: unknown) => (isNotification ? null : { jsonrpc: '2.0', id: m.id, result });
    const fail = (code: number, message: string) => (isNotification ? null : { jsonrpc: '2.0', id: m.id, error: { code, message } });
    const sid = String(req.headers['mcp-session-id'] ?? '');
    if (sid && this.sessions.has(sid)) this.sessions.get(sid)!.lastSeen = nowIso();

    switch (m.method) {
      case 'initialize': {
        const asked = String(m.params?.protocolVersion ?? '');
        const version = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
        const id = crypto.randomUUID();
        this.sessions.set(id, { id, protocolVersion: version, clientInfo: m.params?.clientInfo ?? null, createdAt: nowIso(), lastSeen: nowIso() });
        sessionHeader['Mcp-Session-Id'] = id;
        return ok({
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'clawgym', version: this.version },
          instructions: 'ClawGym: тестовый MCP-сервер с заглушками инструментов.',
        });
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;
      case 'ping':
        return ok({});
      case 'tools/list': {
        const c = this.getContract();
        if (!c) return fail(-32603, 'Контракт инструментов не загружен');
        this.hooks.onToolsList?.();
        // Выключенные инструменты (enabled: false) агенту не предъявляются.
        return ok({ tools: c.tools.filter((t) => t.enabled).map((t) => t.listed) });
      }
      case 'tools/call': {
        const c = this.getContract();
        const name = m.params?.name;
        if (typeof name !== 'string') return fail(-32602, 'Нет params.name');
        const given: unknown = m.params?.arguments;
        // Аргументы — объект или их нет (схема MCP): строка разложилась бы в заглушке по символам, массив — по индексам.
        if (given !== undefined && !isPlainObject(given)) {
          const type = given === null ? 'null' : Array.isArray(given) ? 'массив' : (TYPE_NAMES[typeof given] ?? typeof given);
          this.stand.add('warn', 'mcp.invalid', `Вызов ${name}: params.arguments — ${type}, а не объект. Агент получил ошибку -32602, заглушка не вызывалась`, { tool: name, arguments: given, httpId: ctx.x.id });
          return fail(-32602, 'Invalid params: params.arguments должен быть объектом');
        }
        const args: Record<string, unknown> = { ...(given ?? {}) };
        const taskId = this.taskIdOf(req, m.params);
        delete args[this.env.mcpTaskIdHeader];
        delete args['x-task-id'];
        const exec = taskId ? this.bindings.get(taskId) : undefined;
        if (taskId) ctx.x.taskId = taskId;
        if (!exec) {
          this.stand.add('warn', 'mcp.unbound', taskId ? `Вызов ${name} с неизвестным x-task-id ${taskId}` : `Вызов ${name} без x-task-id`, { tool: name, args, taskId, httpId: ctx.x.id });
          const text = c ? renderString(c.errors.unknownTask, { tool: name }) : 'Неизвестный x-task-id';
          return ok({ content: [{ type: 'text', text }], isError: true } satisfies McpCallResult);
        }
        if (!ctx.exec) {
          // Обмен виден в журнале кейса сразу, в том числе пока вызов удерживается до подтверждения.
          ctx.exec = exec;
          exec.addHttp(ctx.x);
          this.bindTraffic(ctx);
        }
        this.hooks.onToolCall?.(exec);
        try {
          return ok(await exec.handleToolCall(name, args, taskId!, ctx.exec === exec ? ctx.x.id : null));
        } catch (e: any) {
          this.stand.add('error', 'mcp.error', `Сбой обработки ${name}: ${e?.message ?? e}`, { exec: exec.id });
          return ok({ content: [{ type: 'text', text: 'Внутренняя ошибка стенда' }], isError: true });
        }
      }
      case 'resources/list':
        return ok({ resources: [] });
      case 'prompts/list':
        return ok({ prompts: [] });
      default:
        return fail(-32601, `Method not found: ${m.method}`);
    }
  }
}
