// Загрузка и проверка файловых настроек (CFG-01, CFG-02). Ошибка указывает файл, строку, поле и причину.
import fsp from 'node:fs/promises';
import path from 'node:path';
import YAML, { LineCounter, isNode, visit, type Alias } from 'yaml';
import AjvModule from 'ajv';
import type { ErrorObject, ValidateFunction } from 'ajv';
import {
  agentSchema,
  basketSchema,
  caseSchema,
  contractSchema,
  metricSchema,
  metricParamsSchemas,
  metricsFileSchema,
  modelSchema,
  runSchema,
  solutionSchema,
  toolDefaultsSchema,
} from './schemas.js';
import {
  BUILTIN_METRICS,
  DEFAULT_LIMITS,
  DEFAULT_RETRIES,
  type ActionRequirement,
  type AgentDef,
  type BasketDef,
  type BasketItem,
  type CaseDef,
  type ContractDef,
  type Criterion,
  type Issue,
  type MetricDef,
  type ModelDef,
  type RefTool,
  type Registry,
  type RunConfigDef,
  type SolutionDef,
  type Source,
  type StubDef,
  type StubResponse,
  type ToolDef,
} from './types.js';
import { errorMessage, isPlainObject, shortHash } from '../util/core.js';
import { whenRegexErrors } from '../stubs/engine.js';
import { mcpPart } from './tools-import.js';
import { safeJoin, walkFiles } from '../util/fsx.js';
import { isForbiddenKey } from '../util/jsonpath.js';
import { PROMPTS_FILE, PROMPT_VERSIONS, type Prompts } from '../operator/prompts.js';

const Ajv: any = (AjvModule as any).default ?? AjvModule;
const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
const compiled = new Map<object, ValidateFunction>();
function validator(schema: object): ValidateFunction {
  let v = compiled.get(schema);
  if (!v) {
    v = ajv.compile(schema) as ValidateFunction;
    compiled.set(schema, v);
  }
  return v;
}

interface Parsed {
  rel: string;
  text: string;
  data: any;
  doc?: YAML.Document.Parsed;
  lc?: LineCounter;
}

export const DEFAULT_ERRORS = {
  rejected: 'Оператор отклонил вызов инструмента {{tool}}.',
  noStub: 'Инструмент {{tool}} вернул ошибку: данные для этих аргументов не найдены.',
  unknownTool: 'Инструмент {{tool}} не найден.',
  unknownTask: 'Вызов не привязан к обращению: неизвестный или отсутствующий x-task-id.',
  timeout: 'Время ожидания решения по вызову {{tool}} истекло.',
  stopped: 'Обращение остановлено на стенде.',
  closed: 'Обращение уже закрыто: инструмент {{tool}} недоступен.',
};

const REGEX_ACTION = 'Исправьте выражение: ClawGym проверяет его с флагом u, где, например, дефис в классе символов ставится последним — [\\w.-]';

export const DEFAULT_COMMANDS = {
  reset: '/reset',
  capture: '/skill:case-capture request_ref={{taskId}} category={{topic}}',
  curator: '/skill:skill-curator',
};

class Collector {
  issues: Issue[] = [];
  files = 0;
  add(i: Issue) {
    this.issues.push(i);
  }
  error(file: string, reason: string, extra: Partial<Issue> = {}) {
    this.add({ severity: 'error', file, reason, ...extra });
  }
  warn(file: string, reason: string, extra: Partial<Issue> = {}) {
    this.add({ severity: 'warning', file, reason, ...extra });
  }
}

function fieldFromPath(p: (string | number)[]): string {
  let s = '';
  for (const part of p) {
    if (typeof part === 'number' || /^\d+$/.test(String(part))) s += `[${part}]`;
    else s += s ? `.${part}` : String(part);
  }
  return s || '(корень)';
}

function lineOf(parsed: Parsed, p: (string | number)[]): number | undefined {
  if (!parsed.doc || !parsed.lc) return undefined;
  for (let n = p.length; n >= 0; n--) {
    const node = parsed.doc.getIn(p.slice(0, n).map((x) => (typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : x)), true);
    if (isNode(node) && node.range) return parsed.lc.linePos(node.range[0]).line;
  }
  return undefined;
}

function translate(e: ErrorObject): { reason: string; extraPath?: string; severity: 'error' | 'warning' } {
  const p: any = e.params;
  switch (e.keyword) {
    case 'required':
      return { reason: `Нет обязательного поля «${p.missingProperty}»`, extraPath: p.missingProperty, severity: 'error' };
    case 'additionalProperties':
      return { reason: `Неизвестное поле «${p.additionalProperty}» — будет проигнорировано`, extraPath: p.additionalProperty, severity: 'warning' };
    case 'type':
      return { reason: `Ожидался тип ${p.type}`, severity: 'error' };
    case 'enum':
      return { reason: `Допустимые значения: ${(p.allowedValues ?? []).join(', ')}`, severity: 'error' };
    case 'pattern':
      return { reason: 'Идентификатор может содержать латиницу, цифры и символы . _ / -', severity: 'error' };
    case 'minItems':
      return { reason: `Нужно не меньше ${p.limit} элементов`, severity: 'error' };
    case 'minimum':
      return { reason: `Значение должно быть не меньше ${p.limit}`, severity: 'error' };
    case 'maximum':
      return { reason: `Значение должно быть не больше ${p.limit}`, severity: 'error' };
    case 'anyOf':
      return { reason: 'Значение не подходит ни под один допустимый вариант', severity: 'error' };
    default:
      return { reason: e.message ?? e.keyword, severity: 'error' };
  }
}

/** Проверка вложенного значения (параметров метрики) с полем и строкой в исходном файле. */
function paramsCheck(c: Collector, parsed: Parsed, base: (string | number)[], schema: object, value: unknown): boolean {
  const v = validator(schema);
  if (v(value)) return true;
  let ok = true;
  for (const e of (v.errors ?? []) as ErrorObject[]) {
    const t = translate(e);
    const full = [...base, ...e.instancePath.split('/').filter(Boolean), ...(t.extraPath ? [t.extraPath] : [])];
    c.add({ severity: t.severity, file: parsed.rel, field: fieldFromPath(full), line: lineOf(parsed, full), reason: t.reason, action: t.severity === 'error' ? 'Исправьте файл и нажмите «Проверить файлы снова»' : undefined });
    if (t.severity === 'error') ok = false;
  }
  return ok;
}

function schemaCheck(c: Collector, parsed: Parsed, schema: object): boolean {
  const v = validator(schema);
  if (v(parsed.data)) return true;
  const errs = (v.errors ?? []) as ErrorObject[];
  const anyOfPaths = errs.filter((e) => e.keyword === 'anyOf').map((e) => ({ inst: e.instancePath, schema: e.schemaPath.replace(/\/anyOf$/, '/anyOf') }));
  let fatal = false;
  const seen = new Set<string>();
  for (const e of errs) {
    if (e.keyword !== 'anyOf' && anyOfPaths.some((a) => e.instancePath.startsWith(a.inst) && e.schemaPath.startsWith(a.schema + '/'))) continue;
    const t = translate(e);
    const segs = e.instancePath.split('/').filter(Boolean).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    const full = t.extraPath ? [...segs, t.extraPath] : segs;
    const key = `${t.reason}|${full.join('/')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (t.severity === 'error') fatal = true;
    c.add({
      severity: t.severity,
      file: parsed.rel,
      field: fieldFromPath(full),
      line: lineOf(parsed, t.extraPath && e.keyword === 'required' ? segs : full),
      reason: t.reason,
      action: t.severity === 'error' ? 'Исправьте файл и нажмите «Проверить файлы снова»' : undefined,
    });
  }
  return !fatal;
}

async function parseFile(c: Collector, configDir: string, rel: string): Promise<Parsed | null> {
  const abs = path.join(configDir, rel);
  let text: string;
  try {
    text = await fsp.readFile(abs, 'utf8');
  } catch (e: any) {
    c.error(rel, `Файл не прочитан: ${e?.message ?? e}`);
    return null;
  }
  c.files++;
  if (rel.endsWith('.json')) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (e: any) {
      c.error(rel, `Некорректный JSON: ${e.message}`, { action: 'Исправьте синтаксис файла' });
      return null;
    }
    // JSON — подмножество YAML: документ нужен только для строк в ошибках, данные — из JSON.parse.
    const lc = new LineCounter();
    const doc = YAML.parseDocument(text, { lineCounter: lc, prettyErrors: false });
    return doc.errors.length ? { rel, text, data } : { rel, text, data, doc, lc };
  }
  const lc = new LineCounter();
  const doc = YAML.parseDocument(text, { lineCounter: lc, prettyErrors: false, uniqueKeys: true });
  if (doc.errors.length) {
    for (const err of doc.errors) {
      c.error(rel, `Ошибка YAML: ${err.message.split('\n')[0]}`, { line: err.linePos?.[0]?.line, action: 'Исправьте синтаксис файла' });
    }
    return null;
  }
  for (const w of doc.warnings) c.warn(rel, `YAML: ${w.message.split('\n')[0]}`, { line: w.linePos?.[0]?.line });
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 100 });
  } catch (e) {
    // Синтаксис верен, а данные не собираются: ссылка *имя без якоря — так YAML читает маску карты ****2208 без кавычек —
    // или «бомба» алиасов. Это ошибка этого файла, а не всей загрузки.
    const alias = unresolvedAlias(doc);
    if (alias) {
      const value = `*${alias.source}`;
      c.error(rel, `Значение «${value}» YAML читает как ссылку на якорь, а якоря с таким именем выше нет`, {
        line: alias.range ? lc.linePos(alias.range[0]).line : undefined,
        action: `Если это значение, а не ссылка, возьмите его в кавычки: "${value}"`,
      });
    } else if (/Excessive alias count/.test(errorMessage(e))) {
      c.error(rel, 'Ошибка YAML: слишком много раскрытий алиасов — файл похож на «бомбу» алиасов', { action: 'Раскройте значения явно или уберите вложенные ссылки *имя' });
    } else c.error(rel, `Ошибка YAML: ${errorMessage(e).split('\n')[0]}`, { action: 'Исправьте синтаксис файла' });
    return null;
  }
  if (!isPlainObject(data)) {
    c.error(rel, 'Ожидался YAML-объект с полями', { line: 1 });
    return null;
  }
  return { rel, text, data, doc, lc };
}

/** Первая ссылка `*имя`, для которой выше по файлу нет якоря `&имя`. */
function unresolvedAlias(doc: YAML.Document.Parsed): Alias | null {
  let found: Alias | null = null;
  visit(doc, {
    Alias(_key, node) {
      if (node.resolve(doc)) return;
      found = node;
      return visit.BREAK;
    },
  });
  return found;
}

/**
 * Файл по ссылке из справочников: путь не выходит из своего каталога. Иначе — ошибка с полем, а файл не читается:
 * его текст ушёл бы в данные кейса, снимок прогона и materials.zip.
 */
function refPath(c: Collector, p: Parsed, dir: string, rel: string, at: (string | number)[], where: string): string | null {
  try {
    return safeJoin(dir, rel);
  } catch {
    c.error(p.rel, `Путь «${rel}» выходит за ${where}`, { field: fieldFromPath(at), line: lineOf(p, at), action: 'Укажите путь внутри каталога: без «..» за его пределы и без начального «/»' });
    return null;
  }
}

const src = (p: Parsed): Source => ({ file: p.rel, hash: shortHash(p.text), text: p.text });

/** Файлы настроек каталога; recursive — с подкаталогами. Файл или папка с именем на «_» пропускаются: так откладывают черновики. */
async function listConfigFiles(configDir: string, dir: string, recursive = false): Promise<string[]> {
  const base = path.join(configDir, dir);
  const files = recursive
    ? await walkFiles(base)
    : (await fsp.readdir(base, { withFileTypes: true }).catch(() => [] as any[])).filter((e: any) => e.isFile()).map((e: any) => e.name);
  return files
    .filter((f: string) => /\.(ya?ml|json)$/.test(f) && !f.split('/').some((seg) => seg.startsWith('_')))
    .map((f: string) => `${dir}/${f}`)
    .sort();
}

/** `${env:NAME}` в строках подключений: секреты задаются окружением и в снимок не попадают. */
export function resolveEnvRefs(value: string, env: NodeJS.ProcessEnv): { value: string; missing: string[] } {
  const missing: string[] = [];
  const v = value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def?: string) => {
    const x = env[name];
    if (x === undefined || x === '') {
      if (def !== undefined) return def;
      missing.push(name);
      return '';
    }
    return x;
  });
  return { value: v, missing };
}

export const hasEnvRef = (s: string | null | undefined): boolean => !!s && /\$\{env:/.test(s);

// ------------------------------------------------------------------ контракт

async function loadContract(c: Collector, configDir: string): Promise<ContractDef | null> {
  const rel = 'contracts/tools.json';
  const p = await parseFile(c, configDir, rel);
  if (!p) {
    c.error(rel, 'Нет определений MCP-инструментов', { action: 'Добавьте contracts/tools.json с инструментами из кода оркестратора' });
    return null;
  }
  if (!schemaCheck(c, p, contractSchema)) return null;
  const d = p.data;
  const tools: ToolDef[] = [];
  const names = new Set<string>();
  (d.tools ?? []).forEach((t: any, i: number) => {
    if (names.has(t.name)) c.error(rel, `Инструмент «${t.name}» описан дважды`, { field: `tools[${i}].name` });
    names.add(t.name);
    for (const bad of isPlainObject(t.terminal?.when) ? whenRegexErrors(t.terminal.when) : []) {
      const at = ['tools', i, 'terminal', 'when', ...bad.path];
      c.error(rel, `Регулярное выражение не компилируется: ${bad.error}`, { field: fieldFromPath(at), line: lineOf(p, at), action: REGEX_ACTION });
    }
    tools.push({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      // Пометки ClawGym вычитаются по тому же списку, что переносит import-tools: агенту они не уходят.
      listed: mcpPart(t),
      requiresConfirmation: !!t.requiresConfirmation,
      kind: t.kind ?? (t.requiresConfirmation ? 'action' : 'info'),
      enabled: t.enabled !== false,
      terminal: t.terminal === true ? { when: null } : isPlainObject(t.terminal) ? { when: t.terminal.when } : null,
    });
  });
  const smRel = d.startMessage ?? 'contracts/start-message.txt';
  let smText = '';
  const smAbs = refPath(c, p, configDir, smRel, ['startMessage'], 'каталог справочников');
  if (smAbs) {
    try {
      smText = await fsp.readFile(smAbs, 'utf8');
      c.files++;
    } catch {
      c.error(smRel, 'Нет шаблона стартового сообщения', { action: 'Добавьте шаблон по коду оркестратора' });
    }
  }
  if (smText && (!/Тематика:/.test(smText) || !/request_ref:/.test(smText))) {
    c.warn(smRel, 'В шаблоне нет строк «Тематика:» и «request_ref:» из INTEGRATION.md');
  }
  const contract: ContractDef = {
    source: src(p),
    version: d.version ?? 'unversioned',
    conditional: d.conditional !== false,
    resultMode: d.result?.mode ?? 'text',
    errors: { ...DEFAULT_ERRORS, ...(d.errors ?? {}) },
    tools,
    startMessage: { file: smRel, text: smText, hash: shortHash(smText) },
    defaults: {},
    defaultsFile: null,
    defaultsData: [],
  };
  const defRel = 'contracts/tool-defaults.yaml';
  try {
    await fsp.access(path.join(configDir, defRel));
    contract.defaultsFile = defRel;
    const dp = await parseFile(c, configDir, defRel);
    if (dp && schemaCheck(c, dp, toolDefaultsSchema)) {
      contract.defaultsSource = src(dp);
      contract.defaults = await normalizeStubs(c, configDir, dp, dp.data.tools ?? {}, 'default', 'tools', contract.defaultsData);
    }
  } catch {
    /* файла умолчаний может не быть */
  }
  return contract;
}

async function normalizeStubs(
  c: Collector,
  configDir: string,
  p: Parsed,
  tools: Record<string, any[]>,
  origin: 'case' | 'default',
  base: string,
  dataFiles: Source[],
): Promise<Record<string, StubDef[]>> {
  const out: Record<string, StubDef[]> = {};
  for (const [tool, list] of Object.entries(tools)) {
    out[tool] = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const field = `${base}.${tool}[${i}]`;
      const line = lineOf(p, [base, tool, i]);
      for (const bad of isPlainObject(s.when) ? whenRegexErrors(s.when) : []) {
        const at = [base, tool, i, 'when', ...bad.path];
        c.error(p.rel, `Регулярное выражение не компилируется: ${bad.error}`, { field: fieldFromPath(at), line: lineOf(p, at), action: REGEX_ACTION });
      }
      if (!s.result && !s.error && !s.sequence) {
        c.error(p.rel, 'Заглушка без ответа: нужен result, error или sequence', { field, line });
        continue;
      }
      const responses: StubResponse[] = s.sequence ? s.sequence : [s];
      for (let k = 0; k < responses.length; k++) {
        const r = responses[k];
        const at = [base, tool, i, ...(s.sequence ? ['sequence', k] : [])];
        if (r.result && r.error) c.error(p.rel, 'В одном ответе заданы и result, и error', { field, line });
        // Ключ effect — точечный путь в состоянии выполнения: служебные имена изменили бы прототипы объектов процесса.
        for (const key of isPlainObject(r.effect) ? Object.keys(r.effect) : []) {
          const bad = key.split('.').find(isForbiddenKey);
          if (bad) c.error(p.rel, `Имя «${bad}» недопустимо в пути effect`, { field: fieldFromPath([...at, 'effect', key]), line: lineOf(p, [...at, 'effect', key]), action: 'Переименуйте поле состояния' });
        }
        if (r.result) {
          const keys = ['json', 'text', 'file'].filter((x) => r.result![x as 'json'] !== undefined);
          if (keys.length !== 1) c.error(p.rel, 'В result нужно ровно одно из json, text, file', { field, line });
          if (r.result.file) {
            const fileRel = `data/${r.result.file}`;
            const abs = refPath(c, p, path.join(configDir, 'data'), String(r.result.file), [...at, 'result', 'file'], 'каталог data/');
            if (!abs) continue;
            try {
              const text = await fsp.readFile(abs, 'utf8');
              dataFiles.push({ file: fileRel, hash: shortHash(text), text });
              r.result.fileContent = fileRel.endsWith('.json') ? JSON.parse(text) : text;
            } catch (e: any) {
              c.error(p.rel, `Файл ответа ${fileRel} не прочитан: ${e.message}`, { field, line, action: 'Добавьте файл в data/ или исправьте путь' });
            }
          }
        }
      }
      out[tool].push({
        id: s.id ?? `${tool}#${i + 1}`,
        tool,
        when: s.when,
        sequence: s.sequence,
        result: s.result,
        error: s.error,
        delayMs: s.delayMs,
        effect: s.effect,
        origin,
        index: i,
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ сущности

/** Эталон F1_tools: имя или { tool, count }; повтор имени в списке складывает число вызовов. */
function refTools(list: (string | { tool: string; count?: number })[]): RefTool[] {
  const out = new Map<string, number>();
  for (const x of list) {
    const t = typeof x === 'string' ? { tool: x, count: 1 } : { tool: x.tool, count: x.count ?? 1 };
    out.set(t.tool, (out.get(t.tool) ?? 0) + t.count);
  }
  return [...out].map(([tool, count]) => ({ tool, count }));
}

async function loadCase(c: Collector, configDir: string, p: Parsed, contract: ContractDef | null): Promise<CaseDef | null> {
  if (!schemaCheck(c, p, caseSchema)) return null;
  const d = p.data;
  const dataFiles: Source[] = [];
  const tools = await normalizeStubs(c, configDir, p, d.tools ?? {}, 'case', 'tools', dataFiles);
  const ref = d.reference ?? {};
  const actions = ref.actions ?? {};
  const toAction = (a: any, i: number, prefix: string): ActionRequirement => ({
    id: a.id ?? `${prefix}-${i + 1}`,
    tool: a.tool,
    before: a.before,
    args: a.args,
    lesson: a.lesson,
    text: a.text,
  });
  const criteria: Criterion[] = (ref.criteria ?? []).map((x: any, i: number) => ({ id: x.id ?? `c${i + 1}`, text: x.text, hint: x.hint, lesson: x.lesson }));
  const cd: CaseDef = {
    id: d.id,
    title: d.title,
    topic: d.topic,
    tags: d.tags ?? [],
    situation: d.situation ?? '',
    start: d.start ?? {},
    facts: d.facts ?? [],
    state: d.state ?? {},
    tools,
    reference: {
      procedure: ref.procedure ?? [],
      answer: ref.answer ?? '',
      finalText: ref.finalText ?? '',
      finalClass: ref.finalClass ?? null,
      tools: ref.tools ? refTools(ref.tools) : null,
      criteria,
      required: (actions.required ?? []).map((a: any, i: number) => toAction(a, i, 'required')),
      forbidden: (actions.forbidden ?? []).map((a: any, i: number) => toAction(a, i, 'forbidden')),
      final: actions.final ?? null,
      lessons: ref.lessons ?? [],
    },
    source: src(p),
    dataFiles,
  };
  const base = path.basename(p.rel).replace(/\.(ya?ml|json)$/, '');
  if (base !== cd.id) c.warn(p.rel, `Идентификатор «${cd.id}» не совпадает с именем файла`, { field: 'id', line: lineOf(p, ['id']) });
  if (contract) {
    const known = new Set(contract.tools.map((t) => t.name));
    for (const tool of Object.keys(tools)) {
      if (!known.has(tool)) c.warn(p.rel, `Инструмента «${tool}» нет в contracts/tools.json — агент его не увидит`, { field: `tools.${tool}`, line: lineOf(p, ['tools', tool]) });
    }
    const disabled = new Set(contract.tools.filter((t) => !t.enabled).map((t) => t.name));
    const check = (a: ActionRequirement, field: string) => {
      for (const t of [a.tool, a.before].filter(Boolean) as string[]) {
        if (!known.has(t)) c.warn(p.rel, `Инструмента «${t}» нет в контракте`, { field });
        else if (disabled.has(t) && field.includes('required')) c.warn(p.rel, `Инструмент «${t}» выключен в контракте (enabled: false): агент не сможет его вызвать, проверка не пройдёт`, { field });
      }
    };
    cd.reference.required.forEach((a, i) => check(a, `reference.actions.required[${i}]`));
    cd.reference.forbidden.forEach((a, i) => check(a, `reference.actions.forbidden[${i}]`));
    if (cd.reference.final && !known.has(cd.reference.final)) c.warn(p.rel, `Итоговое действие «${cd.reference.final}» отсутствует в контракте`, { field: 'reference.actions.final' });
    for (const t of cd.reference.tools ?? []) {
      if (!known.has(t.tool)) c.warn(p.rel, `Инструмента «${t.tool}» из эталона F1 нет в контракте: он всегда будет пропущенным (FN)`, { field: 'reference.tools', line: lineOf(p, ['reference', 'tools']) });
    }
  }
  if (!cd.reference.finalClass && !cd.reference.final) c.warn(p.rel, 'Нет эталонного класса финального действия (reference.finalClass): кейс не войдёт в M1', { field: 'reference.finalClass' });
  if (!cd.reference.tools) c.warn(p.rel, 'Нет эталонного набора инструментов (reference.tools): F1 инструментов и M2 для кейса не посчитаются', { field: 'reference.tools' });
  const lessonIds = new Set(cd.reference.lessons.map((l) => l.id));
  for (const [i, a] of [...cd.reference.required, ...cd.reference.forbidden].entries()) {
    if (a.lesson && !lessonIds.has(a.lesson)) c.warn(p.rel, `Урок «${a.lesson}» не описан в reference.lessons`, { field: `reference.actions[${i}].lesson` });
  }
  if (!cd.reference.criteria.length) c.warn(p.rel, 'Нет критериев ответа: LLM-оценке нечего проверять', { field: 'reference.criteria' });
  return cd;
}

function loadSolution(c: Collector, p: Parsed): SolutionDef | null {
  if (!schemaCheck(c, p, solutionSchema)) return null;
  const d = p.data;
  const derived = p.rel.replace(/^solutions\//, '').replace(/\.(ya?ml|json)$/, '');
  return {
    id: d.id ?? derived,
    case: d.case,
    title: d.title ?? derived,
    goal: d.goal ?? '',
    operator: {
      instruction: d.operator.instruction,
      style: d.operator.style ?? null,
      seesToolResults: d.operator.seesToolResults !== false,
      lessons: d.operator.lessons ?? [],
    },
    limits: d.limits ?? {},
    source: src(p),
  };
}

function loadBasket(c: Collector, p: Parsed): BasketDef | null {
  if (!schemaCheck(c, p, basketSchema)) return null;
  const d = p.data;
  const items: BasketItem[] = [];
  (d.items ?? []).forEach((it: any, i: number) => {
    const field = `items[${i}]`;
    if (it.solution && it.curator !== undefined) c.error(p.rel, 'Элемент содержит и solution, и curator', { field, line: lineOf(p, ['items', i]) });
    else if (it.solution) items.push({ kind: 'solution', index: i, solution: it.solution, limits: it.limits ?? {}, note: it.note ?? '' });
    else if (it.curator !== undefined && it.curator !== false) items.push({ kind: 'curator', index: i, note: it.note ?? '' });
    else c.error(p.rel, 'Элемент корзины должен ссылаться на решение (solution) или быть шагом curator', { field, line: lineOf(p, ['items', i]) });
  });
  const cur = d.curator;
  const hasCurator = cur !== undefined;
  const curator = {
    enabled: cur ? cur.enabled !== false : false,
    every: cur?.every ?? 0,
    final: cur?.final ?? false,
    resetBefore: cur?.resetBefore !== false,
  };
  return {
    id: d.id,
    title: d.title,
    type: d.type ?? null,
    description: d.description ?? '',
    hasCurator,
    curator,
    checking: { confirmations: d.checking?.confirmations ?? 'approve' },
    items,
    source: src(p),
  };
}

async function loadAgent(c: Collector, configDir: string, p: Parsed): Promise<AgentDef | null> {
  if (!schemaCheck(c, p, agentSchema)) return null;
  const d = p.data;
  const r = d.request;
  let body: unknown = r.body ?? { text: '{{text}}' };
  let bodyFile: Source | null = null;
  const bodyAbs = typeof r.body === 'string' ? refPath(c, p, configDir, r.body, ['request', 'body'], 'каталог справочников') : null;
  if (bodyAbs) {
    try {
      const text = await fsp.readFile(bodyAbs, 'utf8');
      c.files++;
      bodyFile = { file: r.body, hash: shortHash(text), text };
      body = JSON.parse(text);
    } catch (e: any) {
      c.error(p.rel, `Шаблон тела ${r.body} не прочитан: ${e.message}`, { field: 'request.body', line: lineOf(p, ['request', 'body']) });
    }
  }
  const mode = d.response.mode ?? 'sync';
  const ag: AgentDef = {
    id: d.id,
    title: d.title,
    kind: 'rest',
    request: {
      url: r.url,
      method: String(r.method ?? 'POST').toUpperCase(),
      headers: stringMap(r.headers),
      body,
      bodyFile,
      textPath: r.textPath ?? null,
      taskIdHeader: (r.taskIdHeader ?? 'x-task-id').toLowerCase(),
      senderIdHeader: (r.senderIdHeader ?? 'x-a2a-sender-id').toLowerCase(),
      taskIdScope: r.taskIdScope ?? 'execution',
      timeoutMs: r.timeoutMs ?? null,
    },
    response: {
      mode,
      replyPath: d.response.replyPath,
      statusPath: d.response.statusPath ?? null,
      errorPath: d.response.errorPath ?? null,
      usage: {
        inputPath: d.response.usage?.inputPath ?? null,
        outputPath: d.response.usage?.outputPath ?? null,
        totalPath: d.response.usage?.totalPath ?? null,
      },
      sample: d.response.sample ?? null,
    },
    commands: { ...DEFAULT_COMMANDS, ...(d.commands ?? {}) },
    mcp: { contract: d.mcp?.contract ?? 'contracts/tools.json' },
    model: d.model ?? null,
    sessions: { max: d.sessions?.max ?? 3 },
    healthUrl: d.healthUrl ?? null,
    build: d.build ?? null,
    learningKit: d.learningKit ?? null,
    source: src(p),
  };
  if (mode !== 'sync') c.error(p.rel, `Тип ответа «${mode}» не поддержан: реализован только синхронный ответ`, { field: 'response.mode', line: lineOf(p, ['response', 'mode']) });
  if (!ag.request.textPath && !JSON.stringify(body).includes('{{text}}')) {
    c.error(p.rel, 'Не задано, куда поместить текст реплики: нужен request.textPath или {{text}} в шаблоне тела', { field: 'request.textPath' });
  }
  return ag;
}

function stringMap(v: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (isPlainObject(v)) for (const [k, x] of Object.entries(v)) out[k] = String(x);
  return out;
}

function loadModel(c: Collector, p: Parsed): ModelDef | null {
  if (!schemaCheck(c, p, modelSchema)) return null;
  const d = p.data;
  const m: ModelDef = {
    id: d.id,
    title: d.title ?? d.id,
    roles: d.roles,
    provider: d.provider,
    baseUrl: d.baseUrl ?? null,
    path: d.path ?? null,
    apiKey: d.apiKey ?? null,
    model: d.model ?? null,
    headers: stringMap(d.headers),
    tls: d.tls ? { cert: d.tls.cert ?? null, key: d.tls.key ?? null, pfx: d.tls.pfx ?? null, passphrase: d.tls.passphrase ?? null, ca: d.tls.ca ?? null } : null,
    params: d.params ?? {},
    description: d.description ?? '',
    source: src(p),
  };
  const gigachat = m.provider === 'gigachat-v1' || m.provider === 'gigachat-v2';
  if (gigachat) {
    if (!m.baseUrl || !m.model) c.error(p.rel, `Для ${m.provider} нужны baseUrl и model`, { field: 'baseUrl' });
    if (m.params.temperature === 0) c.error(p.rel, 'GigaChat принимает temperature больше 0: уберите параметр или задайте, например, 0.01', { field: 'params.temperature' });
  }
  if (m.tls) {
    const t = m.tls;
    if (!gigachat) c.error(p.rel, `Клиентский сертификат поддерживается для gigachat, а не для ${m.provider}`, { field: 'tls' });
    // Сертификат необязателен; если задан, то целиком. Только tls.ca — для https без клиентского сертификата.
    if (t.pfx && (t.cert || t.key)) c.error(p.rel, 'Укажите либо tls.cert и tls.key, либо tls.pfx', { field: 'tls' });
    else if (!t.pfx && !!t.cert !== !!t.key) c.error(p.rel, 'Для клиентского сертификата нужны оба файла: tls.cert и tls.key', { field: t.cert ? 'tls.key' : 'tls.cert' });
    if (t.passphrase && !hasEnvRef(t.passphrase)) c.warn(p.rel, 'Пароль ключа задайте ссылкой ${env:NAME}: файл настроек попадает в снимок прогона', { field: 'tls.passphrase' });
    const literalCert = [t.cert, t.key, t.pfx].some((x) => x && !hasEnvRef(x));
    if (literalCert && m.baseUrl && !hasEnvRef(m.baseUrl) && !m.baseUrl.startsWith('https://')) c.error(p.rel, 'Клиентский сертификат передаётся только по https', { field: 'baseUrl' });
  }
  if (m.apiKey && !hasEnvRef(m.apiKey)) c.warn(p.rel, 'Ключ задайте ссылкой ${env:NAME}: файл настроек попадает в снимок прогона', { field: 'apiKey' });
  return m;
}

function loadMetrics(c: Collector, p: Parsed): MetricDef[] {
  if (!schemaCheck(c, p, metricsFileSchema)) return [];
  const list = p.data.metrics ?? [p.data];
  const out: MetricDef[] = [];
  list.forEach((m: any, i: number) => {
    const v: (x: unknown) => boolean = validator(metricSchema);
    if (!v(m)) return;
    if (!(BUILTIN_METRICS as readonly string[]).includes(m.builtin)) {
      c.error(p.rel, `Встроенного расчёта «${m.builtin}» нет. Доступны: ${BUILTIN_METRICS.join(', ')}`, { field: `metrics[${i}].builtin`, line: lineOf(p, ['metrics', i, 'builtin']) });
      return;
    }
    const base = p.data.metrics ? ['metrics', i] : [];
    const ps = metricParamsSchemas[m.builtin];
    if (ps && !paramsCheck(c, p, [...base, 'params'], ps, m.params ?? {})) return;
    const w = m.params?.weights;
    if (w && Math.abs(w.tools + w.answer - 1) > 1e-9) {
      c.error(p.rel, `Сумма весов должна быть 1, сейчас ${w.tools + w.answer}`, { field: fieldFromPath([...base, 'params', 'weights']), line: lineOf(p, [...base, 'params', 'weights']), action: 'Например, tools: 0.5 и answer: 0.5 или 0.4 и 0.6' });
      return;
    }
    out.push({
      id: m.id,
      builtin: m.builtin,
      title: m.title ?? m.id,
      description: m.description ?? '',
      unit: m.unit ?? '',
      level: m.level ?? ['кейс'],
      needs: m.needs ?? '',
      params: m.params ?? {},
      version: m.version ?? 'v1',
      source: src(p),
    });
  });
  return out;
}

function loadRun(c: Collector, p: Parsed): RunConfigDef | null {
  if (!schemaCheck(c, p, runSchema)) return null;
  const d = p.data;
  if (d.startAt && Number.isNaN(Date.parse(d.startAt))) c.error(p.rel, 'startAt — не дата и время ISO 8601', { field: 'startAt' });
  return {
    id: d.id,
    title: d.title ?? d.id,
    basket: d.basket,
    type: d.type ?? null,
    curator: d.curator ? { ...(d.curator.enabled !== undefined ? { enabled: d.curator.enabled } : {}), ...(d.curator.every !== undefined ? { every: d.curator.every } : {}), ...(d.curator.final !== undefined ? { final: d.curator.final } : {}), ...(d.curator.resetBefore !== undefined ? { resetBefore: d.curator.resetBefore } : {}) } : null,
    checking: d.checking ? { ...(d.checking.confirmations !== undefined ? { confirmations: d.checking.confirmations } : {}) } : null,
    agent: d.agent,
    models: { operator: d.models.operator ?? null, judge: d.models.judge ?? null },
    continueFrom: d.continueFrom ?? null,
    metrics: d.metrics === 'all' || d.metrics === undefined ? ['*'] : d.metrics,
    limits: { ...DEFAULT_LIMITS, ...(d.limits ?? {}) },
    repetitions: d.repetitions ?? 1,
    retries: d.retries ?? DEFAULT_RETRIES,
    startAt: d.startAt ?? null,
    origin: 'config',
    source: src(p),
  };
}

/** Тексты подсказок по версиям из кода. Без любой из них прогон не запустится, а ClawGym работает и пишет, чего не хватает. */
async function loadPrompts(c: Collector, configDir: string): Promise<Prompts | null> {
  const keys = Object.values(PROMPT_VERSIONS);
  const exists = await fsp.access(path.join(configDir, PROMPTS_FILE)).then(() => true, () => false);
  if (!exists) {
    c.error(PROMPTS_FILE, 'Нет файла с подсказками LLM-оператора и оценки: прогоны и LLM-оценка не запустятся', { action: `Положите ${PROMPTS_FILE} в каталог справочников; нужны ключи: ${keys.join(', ')}` });
    return null;
  }
  const p = await parseFile(c, configDir, PROMPTS_FILE);
  if (!p) return null;
  const missing = keys.filter((k) => typeof p.data[k] !== 'string' || !p.data[k].trim());
  for (const k of missing) c.error(PROMPTS_FILE, `Нет текста подсказки «${k}»`, { field: k, line: lineOf(p, [k]), action: 'Добавьте в файл текст подсказки под этим ключом' });
  if (missing.length) return null;
  const text = (k: keyof Prompts): string => p.data[PROMPT_VERSIONS[k]];
  return { operator: text('operator'), operatorCheck: text('operatorCheck'), judge: text('judge'), answerJudge: text('answerJudge') };
}

// ------------------------------------------------------------------ сборка

/**
 * promptsFrom — справочники, из которых взять подсказки вместо prompts.yaml этого каталога: снимок прогона собирается
 * с текущими подсказками, чтобы их расхождение со снимком было видно.
 */
export async function loadRegistry(configDir: string, promptsFrom?: Registry): Promise<Registry> {
  const c = new Collector();
  const contract = await loadContract(c, configDir);
  if (promptsFrom) c.issues.push(...promptsFrom.issues.filter((i) => i.file === PROMPTS_FILE));
  const prompts = promptsFrom ? promptsFrom.prompts : await loadPrompts(c, configDir);
  const reg: Registry = {
    configDir,
    loadedAt: new Date().toISOString(),
    contract,
    prompts,
    cases: new Map(),
    solutions: new Map(),
    baskets: new Map(),
    agents: new Map(),
    models: new Map(),
    metrics: new Map(),
    runs: new Map(),
    issues: c.issues,
    fileCount: 0,
  };

  const put = <T extends { id: string; source: Source }>(map: Map<string, T>, item: T | null, kind: string) => {
    if (!item) return;
    const prev = map.get(item.id);
    if (prev) {
      c.error(item.source.file, `${kind} с идентификатором «${item.id}» уже есть в ${prev.source.file}`, { field: 'id', action: 'Сделайте идентификаторы уникальными' });
      return;
    }
    map.set(item.id, item);
  };

  // Кейсы можно раскладывать по папкам (просьба владельца от 27.10.2026): ссылки на кейс идут по id, а не по пути.
  for (const rel of await listConfigFiles(configDir, 'cases', true)) {
    const p = await parseFile(c, configDir, rel);
    if (p) put(reg.cases, await loadCase(c, configDir, p, contract), 'Кейс');
  }
  for (const rel of await listConfigFiles(configDir, 'solutions', true)) {
    const p = await parseFile(c, configDir, rel);
    if (p) put(reg.solutions, loadSolution(c, p), 'Решение');
  }
  for (const rel of await listConfigFiles(configDir, 'baskets')) {
    const p = await parseFile(c, configDir, rel);
    if (p) put(reg.baskets, loadBasket(c, p), 'Корзина');
  }
  for (const rel of await listConfigFiles(configDir, 'agents')) {
    const p = await parseFile(c, configDir, rel);
    if (p) put(reg.agents, await loadAgent(c, configDir, p), 'Агент');
  }
  for (const rel of await listConfigFiles(configDir, 'models')) {
    const p = await parseFile(c, configDir, rel);
    if (p) put(reg.models, loadModel(c, p), 'Модель');
  }
  for (const rel of await listConfigFiles(configDir, 'metrics')) {
    const p = await parseFile(c, configDir, rel);
    if (p) for (const m of loadMetrics(c, p)) put(reg.metrics, m, 'Метрика');
  }
  for (const rel of await listConfigFiles(configDir, 'runs')) {
    const p = await parseFile(c, configDir, rel);
    if (p) put(reg.runs, loadRun(c, p), 'Настройка прогона');
  }

  crossCheck(c, reg);
  reg.fileCount = c.files;
  return reg;
}

/** Ссылки между файлами: решение → кейс, корзина → решения, прогон → корзина, агент, модели, метрики, продолжаемая настройка. */
function crossCheck(c: Collector, reg: Registry): void {
  for (const s of reg.solutions.values()) {
    if (!reg.cases.has(s.case)) {
      c.error(s.source.file, `Кейс «${s.case}» не найден в cases/`, { field: 'case', action: 'Исправьте ссылку или добавьте файл кейса' });
    }
  }
  for (const b of reg.baskets.values()) {
    for (const it of b.items) {
      if (it.kind === 'solution' && !reg.solutions.has(it.solution)) {
        c.error(b.source.file, `Решение «${it.solution}» не найдено в solutions/`, {
          field: `items[${it.index}].solution`,
          action: 'Исправьте ссылку или добавьте файл решения, затем проверьте файлы снова',
        });
      }
    }
    if (!b.items.some((i) => i.kind === 'solution')) c.error(b.source.file, 'В корзине нет ни одного решения', { field: 'items' });
  }
  for (const r of reg.runs.values()) {
    if (!reg.baskets.has(r.basket)) c.error(r.source.file, `Корзина «${r.basket}» не найдена в baskets/`, { field: 'basket' });
    if (!reg.agents.has(r.agent)) c.error(r.source.file, `Агент «${r.agent}» не найден в agents/`, { field: 'agent' });
    for (const role of ['operator', 'judge'] as const) {
      const mid = r.models[role];
      if (!mid) continue;
      const m = reg.models.get(mid);
      if (!m) c.error(r.source.file, `Модель «${mid}» не найдена в models/`, { field: `models.${role}` });
      else if (!m.roles.includes(role)) c.error(r.source.file, `Модель «${mid}» не предназначена для роли «${role}»`, { field: `models.${role}`, action: `Добавьте роль в ${m.source.file} или выберите другую модель` });
    }
    if (r.continueFrom) {
      const from = reg.runs.get(r.continueFrom);
      if (!from) c.error(r.source.file, `Настройка «${r.continueFrom}» для продолжения не найдена в runs/`, { field: 'continueFrom' });
      else if (from.id === r.id) c.error(r.source.file, 'Прогон не может продолжать сам себя', { field: 'continueFrom' });
      else if (from.agent !== r.agent) c.error(r.source.file, `Оператор «${from.id}» работает с агентом «${from.agent}»: его скиллы остаются в этом агенте`, { field: 'continueFrom', action: 'Укажите настройку с тем же агентом' });
    }
    for (const mid of r.metrics) {
      if (mid !== '*' && !reg.metrics.has(mid)) c.error(r.source.file, `Метрика «${mid}» не найдена в metrics/`, { field: 'metrics' });
    }
  }
}
