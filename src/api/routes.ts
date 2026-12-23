// HTTP API интерфейса и автоматизации (запуск прогона без UI — тоже через этот API или CLI).
import path from 'node:path';
import type { App } from '../app.js';
import { HttpError, Router, sendFile } from '../util/http.js';
import { isPlainObject } from '../util/core.js';
import { buildZip } from '../util/zip.js';
import { compareRuns } from '../results/compare.js';
import { isExecName, runKey } from '../results/store.js';
import * as v from './views.js';
import type { RunOverrides, RunSpecInput } from '../runner/resolve.js';
import { normalizeRunTitle } from '../runner/runner.js';
import type { RunRecord } from '../runner/types.js';
import type { BasketType, CuratorPolicy, Limits } from '../config/types.js';

/** Номер прогона или сессии — только цифры в пределах безопасного целого: Number() принял бы «1e0» и «0x1» и округлил бы большое число. */
const num = (s: string) => {
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n)) throw new HttpError(400, 'Ожидался номер');
  return n;
};

/** Имя журнала кейса из адреса: неверное — 400, а не чтение файла вне каталога прогона. */
const execParam = (name: string) => {
  if (!isExecName(name)) throw new HttpError(400, `Неверное имя журнала кейса «${name}»`);
  return name;
};

/** Позиции дозапуска: список ключей L1-P04; без поля — все подходящие. */
function itemsOf(b: Record<string, unknown>): { items?: string[] } {
  const v = b.items;
  if (v === undefined || v === null) return {};
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && /^L\d+-P\d+$/.test(x))) throw new HttpError(400, 'items — список позиций вида L1-P04');
  return { items: [...new Set(v as string[])] };
}

/** Линии продолжения: список номеров; без поля — все, которые можно продолжить. */
function linesOf(b: Record<string, unknown>): { lines?: number[] } {
  const v = b.lines;
  if (v === undefined || v === null) return {};
  if (!Array.isArray(v) || !v.every((x) => Number.isSafeInteger(x) && (x as number) >= 1)) throw new HttpError(400, 'lines — список номеров линий');
  return { lines: [...new Set(v as number[])] };
}

/** Переопределения при запуске/предпросмотре: тестовый оператор (continueFrom) и подменённый файл MCP (mcpTools). */
function overridesOf(raw: unknown): RunOverrides {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw new HttpError(400, 'overrides должен быть объектом');
  const out: RunOverrides = {};
  const c = raw.continueFrom;
  if (c !== undefined && c !== null && c !== '') {
    if (c === 'new') out.continueFrom = 'new';
    else {
      // Номер — числом или строкой из цифр: Number(true) дал бы прогон №1.
      const n = typeof c === 'number' ? c : typeof c === 'string' && /^\d+$/.test(c) ? Number(c) : NaN;
      if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(400, 'continueFrom — номер прогона или new');
      out.continueFrom = n;
    }
  }
  const m = raw.mcpTools;
  if (m !== undefined && m !== null) {
    if (!isPlainObject(m) || typeof m.name !== 'string' || typeof m.text !== 'string') {
      throw new HttpError(400, 'overrides.mcpTools — объект { name, text } из строк');
    }
    const cleanName = path.basename(m.name.trim()).replace(/[\x00-\x1f\x7f]/g, '');
    if (!cleanName || !m.text.trim()) throw new HttpError(400, 'overrides.mcpTools: нужны непустые строки name и text');
    out.mcpTools = { name: cleanName, text: m.text };
  }
  return out;
}

const SPEC_KEYS = ['basket', 'type', 'curator', 'checking', 'agent', 'models', 'title', 'metrics', 'limits', 'repetitions', 'retries', 'startAt'] as const;
const hasSpecFields = (b: Record<string, unknown>) => SPEC_KEYS.some((k) => b[k] !== undefined);

const intInRange = (val: unknown, min: number, max: number, name: string): number => {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw new HttpError(400, `${name} — целое число от ${min} до ${max}`);
  }
  return val;
};

/** Разбор и проверка типов прямой спецификации прогона (без файла в config/runs/). */
function parseRunSpec(b: Record<string, unknown>): RunSpecInput {
  if (typeof b.basket !== 'string' || !b.basket.trim()) throw new HttpError(400, 'Нужно поле basket — идентификатор корзины');
  if (typeof b.agent !== 'string' || !b.agent.trim()) throw new HttpError(400, 'Нужно поле agent — идентификатор агента');
  if (!isPlainObject(b.models)) throw new HttpError(400, 'Нужно поле models — объект { operator, judge? }');
  const readModel = (val: unknown, name: string): string | null => {
    if (val === undefined || val === null || val === '') return null;
    if (typeof val !== 'string') throw new HttpError(400, `models.${name} — строка или null`);
    return val.trim() || null;
  };
  const out: RunSpecInput = {
    basket: b.basket.trim(),
    agent: b.agent.trim(),
    models: { operator: readModel(b.models.operator, 'operator'), judge: readModel(b.models.judge, 'judge') },
  };
  if (b.title !== undefined && b.title !== null) {
    if (typeof b.title !== 'string') throw new HttpError(400, 'title должен быть строкой');
    out.title = b.title;
  }
  if (b.type !== undefined && b.type !== null && b.type !== '') {
    if (b.type !== 'training' && b.type !== 'checking') throw new HttpError(400, 'type — training или checking');
    out.type = b.type as BasketType;
  }
  if (b.curator !== undefined && b.curator !== null) {
    if (!isPlainObject(b.curator)) throw new HttpError(400, 'curator должен быть объектом');
    const c: Partial<CuratorPolicy> = {};
    for (const [k, val] of Object.entries(b.curator)) {
      if (k === 'enabled' || k === 'final' || k === 'resetBefore') {
        if (typeof val !== 'boolean') throw new HttpError(400, `curator.${k} — логическое значение`);
        c[k] = val;
      } else if (k === 'every') {
        c.every = intInRange(val, 0, 1000, 'curator.every');
      } else {
        throw new HttpError(400, `Неизвестное поле curator.${k}`);
      }
    }
    out.curator = c;
  }
  if (b.checking !== undefined && b.checking !== null) {
    if (!isPlainObject(b.checking)) throw new HttpError(400, 'checking должен быть объектом');
    const ch: { confirmations?: 'approve' | 'operator' } = {};
    for (const [k, val] of Object.entries(b.checking)) {
      if (k === 'confirmations') {
        if (val !== 'approve' && val !== 'operator') throw new HttpError(400, 'checking.confirmations — approve или operator');
        ch.confirmations = val;
      } else {
        throw new HttpError(400, `Неизвестное поле checking.${k}`);
      }
    }
    out.checking = ch;
  }
  if (b.metrics !== undefined && b.metrics !== null) {
    if (b.metrics === 'all') out.metrics = 'all';
    else if (Array.isArray(b.metrics) && b.metrics.every((x) => typeof x === 'string' && x.trim().length > 0)) out.metrics = (b.metrics as string[]).map((x) => x.trim());
    else throw new HttpError(400, 'metrics — "all" или список непустых строк');
  }
  if (b.limits !== undefined && b.limits !== null) {
    if (!isPlainObject(b.limits)) throw new HttpError(400, 'limits должен быть объектом');
    const lim: Partial<Limits> = {};
    const ranges: Record<keyof Limits, [number, number]> = { maxTurns: [1, 500], maxDurationSec: [10, 86400], maxOperatorCalls: [1, 1000], maxReminders: [1, 20] };
    for (const [k, val] of Object.entries(b.limits)) {
      if (!(k in ranges)) throw new HttpError(400, `Неизвестное поле limits.${k}`);
      const [lo, hi] = ranges[k as keyof Limits];
      lim[k as keyof Limits] = intInRange(val, lo, hi, `limits.${k}`);
    }
    out.limits = lim;
  }
  if (b.repetitions !== undefined && b.repetitions !== null) out.repetitions = intInRange(b.repetitions, 1, 10, 'repetitions');
  if (b.retries !== undefined && b.retries !== null) out.retries = intInRange(b.retries, 0, 3, 'retries');
  if (b.startAt !== undefined && b.startAt !== null && b.startAt !== '') {
    if (typeof b.startAt !== 'string') throw new HttpError(400, 'startAt — строка даты и времени ISO 8601');
    out.startAt = b.startAt.trim();
  }
  return out;
}

/** Разбор тела PATCH /api/runs/:id: допускается только поле title. */
function parseRunPatch(b: Record<string, unknown>): { title: string } {
  for (const k of Object.keys(b)) {
    if (k !== 'title') throw new HttpError(400, `Неизвестное поле «${k}»: разрешено только title`);
  }
  if (!('title' in b)) throw new HttpError(400, 'Нужно поле title');
  return { title: normalizeRunTitle(b.title) };
}

export function buildRoutes(app: App): Router {
  const r = new Router();

  r.get('/api/status', () => v.status(app));
  r.get('/api/config/issues', () => ({ loadedAt: app.registry.loadedAt, files: app.registry.fileCount, issues: app.registry.issues }));
  r.post('/api/config/reload', async () => {
    const reg = await app.reload();
    return { loadedAt: reg.loadedAt, files: reg.fileCount, issues: reg.issues };
  });
  r.get('/api/stand-log', () => app.stand.entries.slice().reverse());

  r.get('/api/cases', () => v.cases(app));
  r.get('/api/cases/:id', ({ params }) => v.caseDetail(app, params.id));
  r.get('/api/baskets', () => v.baskets(app));
  r.get('/api/baskets/:id', ({ params }) => v.basketDetail(app, params.id));
  r.get('/api/directory', () => v.directory(app));

  r.get('/api/run-configs', () => v.runConfigs(app));
  r.get('/api/run-configs/:id/preview', ({ params, query }) => v.preview(app, params.id, overridesOf({ continueFrom: query.get('continueFrom') ?? undefined })));
  r.post('/api/run-configs/:id/preview', async ({ params, body }) => {
    const b = await body();
    return v.preview(app, params.id, overridesOf(b.overrides ?? {}));
  });

  const runItem = (run: RunRecord) => v.runListItem(run, app.runs.waits().get(run.id));
  r.get('/api/runs', () => {
    const waits = app.runs.waits();
    return {
      runs: app.runs.list().map((run) => v.runListItem(run, waits.get(run.id))),
      manual: app.manual
        .list()
        .filter((s) => s.status === 'active')
        .map((s) => ({ ...s, execution: { pending: app.manual.liveExec(s.id)?.pendingList() ?? [] } })),
    };
  });
  r.post('/api/runs/preview', async ({ body }) => {
    const b = await body();
    const overrides = overridesOf(b.overrides ?? {});
    if (b.config !== undefined && b.config !== null && b.config !== '') {
      if (typeof b.config !== 'string') throw new HttpError(400, 'config должен быть строкой');
      if (hasSpecFields(b)) throw new HttpError(400, 'Укажите либо config, либо прямые параметры прогона (basket, agent, models)');
      return v.preview(app, b.config, overrides);
    }
    return v.previewSpec(app, parseRunSpec(b), overrides);
  });
  r.post('/api/runs', async ({ body }) => {
    const b = await body();
    const overrides = overridesOf(b.overrides ?? {});
    if (b.config !== undefined && b.config !== null && b.config !== '') {
      if (typeof b.config !== 'string') throw new HttpError(400, 'config должен быть строкой');
      if (hasSpecFields(b)) throw new HttpError(400, 'Укажите либо config, либо прямые параметры прогона (basket, agent, models)');
      const run = await app.runs.create(b.config, overrides);
      return runItem(run);
    }
    if (!hasSpecFields(b)) throw new HttpError(400, 'Нужно поле config или параметры прогона (basket, agent, models)');
    const run = await app.runs.createSpec(parseRunSpec(b), overrides);
    return runItem(run);
  });
  r.get('/api/runs/:id', async ({ params }) => {
    const run = app.runs.get(num(params.id));
    return v.runDetail(run, await app.runs.dorun(run), app.runs.waits().get(run.id));
  });
  r.patch('/api/runs/:id', async ({ params, body }) => {
    const id = num(params.id);
    const { title } = parseRunPatch(await body());
    return runItem(await app.runs.rename(id, title));
  });
  r.post('/api/runs/:id/stop', async ({ params }) => runItem(await app.runs.stop(num(params.id))));
  // Дозапуск завершённого прогона (решение владельца от 12.11.2026): перезапуск позиций проверки, продолжение линий обучения, переоценка.
  r.post('/api/runs/:id/rerun', async ({ params, body }) => runItem(await app.runs.dorunStart(num(params.id), 'rerun', itemsOf(await body()))));
  r.post('/api/runs/:id/resume', async ({ params, body }) => runItem(await app.runs.dorunStart(num(params.id), 'resume', linesOf(await body()))));
  r.post('/api/runs/:id/reevaluate', async ({ params, body }) => runItem(await app.runs.dorunStart(num(params.id), 'reevaluate', itemsOf(await body()))));
  r.get('/api/runs/:id/executions/:name', async ({ params }) => {
    const id = num(params.id);
    const name = execParam(params.name);
    const run = app.runs.get(id);
    const live = app.runs.liveExecution(id, name);
    // Позиция журнала: итоговая попытка или прежняя. У прежней в журнале сохранена позиция на её конец.
    const item = run.lines.flatMap((l) => l.items).find((i) => i.execName === name || i.attempts?.some((a) => a.execName === name)) ?? null;
    const current = !!item && item.execName === name;
    const attempts = item ? v.attemptsOf(item) : [];
    // Ожидания — только у идущего выполнения: в запись они не входят.
    if (live && current) return { ...live.toJSON(), item, attempts, live: true, waits: live.waits() };
    const saved = live && !current ? { ...live.toJSON(), item: null } : await app.store.loadExecution(id, name);
    if (!saved) throw new HttpError(404, 'Журнал кейса не найден');
    return { ...saved, item: current ? item : (saved.item ?? item), attempts, live: false, waits: [] };
  });
  r.get('/api/runs/:id/executions/:name/http', async ({ params, query, res }) => {
    const id = num(params.id);
    const name = execParam(params.name);
    app.runs.get(id);
    const live = app.runs.liveExecution(id, name);
    const list = live ? live.http : ((await app.store.loadHttp(id, name)) ?? []);
    if (query.get('download')) return sendFile(res, `${runKey(id)}-${name}-http.json`, JSON.stringify(list, null, 2), 'application/json');
    return list;
  });
  r.delete('/api/runs/:id', async ({ params }) => {
    await app.runs.delete(num(params.id));
    return { ok: true };
  });
  r.get('/api/runs/:id/materials.zip', async ({ params, res }) => {
    const id = num(params.id);
    app.runs.get(id);
    const files = await app.store.listRunFiles(id);
    const entries = await Promise.all(files.map(async (f) => ({ path: `${runKey(id)}/${f}`, data: await app.store.readRunFile(id, f) })));
    sendFile(res, `${runKey(id)}.zip`, buildZip(entries), 'application/zip');
  });
  r.get('/api/runs/:id/file', async ({ params, query }) => {
    const id = num(params.id);
    const rel = query.get('path') ?? '';
    try {
      return { path: rel, content: (await app.store.readRunFile(id, rel)).toString('utf8') };
    } catch {
      throw new HttpError(404, 'Файл не найден');
    }
  });
  r.get('/api/compare', async ({ query }) => {
    const a = app.runs.get(num(query.get('a') ?? ''));
    const b = app.runs.get(num(query.get('b') ?? ''));
    const shaA = a.snapshot.files.find((f) => f.file === 'contracts/tools.json')?.sha256 ?? null;
    const shaB = b.snapshot.files.find((f) => f.file === 'contracts/tools.json')?.sha256 ?? null;
    let contracts: { a?: string | null; b?: string | null } | undefined;
    if (shaA && shaB && shaA !== shaB) {
      const read = async (id: number) => (await app.store.readRunFile(id, 'snapshot/contracts/tools.json').catch(() => null))?.toString('utf8') ?? null;
      contracts = { a: await read(a.id), b: await read(b.id) };
    }
    return compareRuns(a, b, contracts);
  });

  r.get('/api/manual', () => app.manual.list());
  r.post('/api/manual', async ({ body }) => {
    const rec = await app.manual.create(await body());
    return { id: rec.id, key: rec.key };
  });
  r.get('/api/manual/:id', ({ params }) => {
    const id = num(params.id);
    return { ...app.manual.get(id), waits: app.manual.liveExec(id)?.waits() ?? [] };
  });
  r.post('/api/manual/:id/message', async ({ params, body }) => {
    await app.manual.message(num(params.id), await body());
    return { ok: true };
  });
  r.post('/api/manual/:id/command', async ({ params, body }) => {
    const b = await body();
    if (!['reset', 'capture', 'curator'].includes(b.name)) throw new HttpError(400, 'Команда: reset, capture или curator');
    await app.manual.command(num(params.id), b.name);
    return { ok: true };
  });
  r.post('/api/manual/:id/tool/:callId', async ({ params, body }) => {
    app.manual.tool(num(params.id), params.callId, await body());
    return { ok: true };
  });
  r.post('/api/manual/:id/mark', async ({ params, body }) => {
    const b = await body();
    app.manual.mark(num(params.id), Number(b.seq), b);
    return { ok: true };
  });
  r.post('/api/manual/:id/finish', async ({ params, body }) => app.manual.finish(num(params.id), await body()));
  r.delete('/api/manual/:id', async ({ params }) => {
    await app.manual.delete(num(params.id));
    return { ok: true };
  });
  r.get('/api/manual/:id/http', async ({ params, query, res }) => {
    const id = num(params.id);
    const list = await app.manual.http(id);
    if (query.get('download')) return sendFile(res, `${app.manual.get(id).key}-http.json`, JSON.stringify(list, null, 2), 'application/json');
    return list;
  });
  r.get('/api/mcp/traffic', ({ query }) => {
    const unbound = query.get('unbound') === '1';
    return app.mcp.trafficList(unbound);
  });
  r.get('/api/manual/:id/export', ({ params, res }) => {
    const s = app.manual.get(num(params.id));
    sendFile(res, `${s.key}.json`, JSON.stringify(s, null, 2), 'application/json');
  });
  return r;
}
