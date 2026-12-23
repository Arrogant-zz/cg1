// Полная конфигурация прогона до запуска (RUN-01, CFG-02, AG-03, MET-02):
// разрешённые ссылки, совместимость агента, моделей и метрик, тестовый оператор, план команд. Ошибка — запуск недоступен.
import YAML from 'yaml';
import {
  DEFAULT_LIMITS,
  DEFAULT_RETRIES,
  type AgentDef,
  type BasketDef,
  type BasketType,
  type CaseDef,
  type ContractDef,
  type CuratorPolicy,
  type Issue,
  type Limits,
  type McpOverrideDiff,
  type McpToolsOverride,
  type MetricDef,
  type ModelDef,
  type Registry,
  type RunConfigDef,
  type RunMode,
  type SolutionDef,
} from '../config/types.js';
import { applyMcpToolsOverride, formatOverrideDiff } from '../config/contract-override.js';
import { hasEnvRef, resolveEnvRefs } from '../config/loader.js';
import type { Env } from '../env.js';
import { checkAllowedHost } from '../agent/client.js';
import { modelReadiness } from '../llm/provider.js';
import { plural, shortHash } from '../util/core.js';
import { buildPlan, describePlan, effectiveMode, type PlanStep } from './plan.js';
import { runInputs, type RunInputs } from './inputs.js';
import { PROMPTS_FILE, type Prompts } from '../operator/prompts.js';
import { operatorsFromRecords, runStep, stepLabel, stepsAfter, type OperatorState } from './operators.js';
import type { LineRecord, OperatorStep, RunRecord } from './types.js';

export interface ResolvedItem {
  index: number;
  kind: 'solution' | 'curator';
  pos: number | null;
  solution: SolutionDef | null;
  caseDef: CaseDef | null;
  limits: Limits;
  note: string;
}

export interface MetricAvailability {
  id: string;
  title: string;
  builtin: string;
  available: boolean;
  source: string;
  reason: string;
}

export interface ResolvedRun {
  config: RunConfigDef;
  basket: BasketDef;
  /** Действующий режим прогона (тип, curator, checking), определённый настройкой прогона и корзиной. */
  mode: RunMode;
  items: ResolvedItem[];
  agent: AgentDef;
  /** Контракт инструментов на момент запуска: перечитывание настроек не меняет идущий прогон. Без контракта прогон не запускается. */
  contract: ContractDef | null;
  /** Сведения о подменённом файле MCP (если передан при запуске); null — базовый contracts/tools.json. */
  mcpOverride: { name: string; diff: McpOverrideDiff } | null;
  models: { operator: ModelDef | null; judge: ModelDef | null };
  /** Подсказки на момент запуска: перечитывание настроек не меняет идущий прогон. Без них прогон не запускается. */
  prompts: Prompts | null;
  /**
   * Тестовый оператор: новый — стартовые скиллы сборки агента; продолжение — оператор выбранного прогона с текущими скиллами.
   * history — всё, через что оператор прошёл, по журналу операторов, в том числе после выбранного прогона.
   */
  operator: { mode: 'new' } | { mode: 'continue'; source: RunRecord; lines: { senderId: string; history: OperatorStep[] }[] };
  metrics: MetricDef[];
  limits: Limits;
  repetitions: number;
  /** Повторов на месте после технического сбоя (runs/<id>.yaml, retries). */
  retries: number;
  startAt: string | null;
}

export interface RunPreview {
  ok: boolean;
  issues: Issue[];
  resolved: ResolvedRun | null;
  plan: PlanStep[];
  planText: string[];
  metrics: MetricAvailability[];
  /** Входные данные прогона: по этому же перечню проверяются ошибки файлов, собирается снимок и сравниваются прогоны. */
  inputs: RunInputs;
  involvedFiles: string[];
  /** Сводка подменённого файла MCP для предпросмотра и CLI; null — базовый контракт. */
  mcpOverride: { name: string; diff: McpOverrideDiff; summary: string[] } | null;
}

export interface RunOverrides {
  /** Номер прогона, на чьём тестовом операторе продолжить, или new — новый оператор; по умолчанию — continueFrom из файла. */
  continueFrom?: number | 'new';
  /** Подменённый JSON-файл MCP для этого прогона (без изменения config/). */
  mcpTools?: McpToolsOverride;
}

/** Параметры прогона, переданные напрямую из интерфейса или API (без файла в config/runs/). */
export interface RunSpecInput {
  title?: string;
  basket: string;
  type?: BasketType;
  curator?: Partial<CuratorPolicy>;
  checking?: { confirmations?: 'approve' | 'operator' };
  agent: string;
  models: { operator: string | null; judge?: string | null };
  metrics?: 'all' | string[];
  limits?: Partial<Limits>;
  repetitions?: number;
  retries?: number;
  startAt?: string | null;
}

/** Синтетический идентификатор файла прогона в snapshot/ для прогонов, созданных без файла в config/runs/. */
export const UI_RUN_ID = 'ui-run';

/** Собирает RunConfigDef с каноническим YAML для снимка из прямой спецификации интерфейса/API. */
export function buildUiRunConfig(spec: RunSpecInput, reg: Registry): RunConfigDef {
  const basket = reg.baskets.get(spec.basket) ?? null;
  const mode = basket ? effectiveMode({ type: spec.type ?? null, curator: spec.curator ?? null, checking: spec.checking ?? null }, basket) : null;
  const effectiveType: BasketType = mode?.type ?? spec.type ?? 'checking';
  const baseTitle = (basket?.title ?? spec.basket).replace(/^(?:Проверка|Обучение)\s*[·:\-–—]\s*/i, '');
  const title = (spec.title ?? '').trim() || `${effectiveType === 'training' ? 'Обучение' : 'Проверка'} · ${baseTitle}`;
  const limits: Limits = { ...DEFAULT_LIMITS, ...(spec.limits ?? {}) };
  const repetitions = spec.repetitions ?? 1;
  const retries = spec.retries ?? DEFAULT_RETRIES;
  const metrics = spec.metrics === 'all' || spec.metrics === undefined ? ['*'] : spec.metrics;
  const startAt = spec.startAt ?? null;
  const models = { operator: spec.models.operator ?? null, judge: spec.models.judge ?? null };
  const docModels: Record<string, string> = {};
  if (models.operator) docModels.operator = models.operator;
  if (models.judge) docModels.judge = models.judge;
  const doc: Record<string, unknown> = {
    id: UI_RUN_ID,
    title,
    basket: spec.basket,
    type: effectiveType,
    ...(mode?.type === 'training' ? { curator: mode.curator } : mode?.type === 'checking' ? { checking: mode.checking } : {}),
    agent: spec.agent,
    models: docModels,
    metrics: metrics.includes('*') ? 'all' : metrics,
    limits,
    repetitions,
    retries,
    ...(startAt ? { startAt } : {}),
  };
  const text = YAML.stringify(doc);
  return {
    id: UI_RUN_ID,
    title,
    basket: spec.basket,
    type: effectiveType,
    curator: mode?.type === 'training' ? mode.curator : spec.curator ?? null,
    checking: mode?.type === 'checking' ? mode.checking : spec.checking ?? null,
    agent: spec.agent,
    models,
    continueFrom: null,
    metrics,
    limits,
    repetitions,
    retries,
    startAt,
    origin: 'ui',
    source: { file: `runs/${UI_RUN_ID}.yaml`, hash: shortHash(text), text },
  };
}

const FINISHED = new Set(['completed', 'stopped']);
const CONTINUABLE = new Set(['completed', 'stopped', 'running', 'queued']);

/** operators — резервы и журнал тестовых операторов; без него история и занятость берутся из записей runs. */
export function resolveRun(
  reg: Registry,
  env: Env,
  runId: string,
  overrides: RunOverrides = {},
  runs: RunRecord[] = [],
  operators: OperatorState = operatorsFromRecords(runs),
): RunPreview {
  const cfg = reg.runs.get(runId);
  if (!cfg) {
    return {
      ok: false,
      issues: [{ severity: 'error', file: `runs/${runId}.yaml`, reason: `Настройка прогона «${runId}» не найдена или не загрузилась`, action: 'Проверьте файл в runs/' }],
      resolved: null,
      plan: [],
      planText: [],
      metrics: [],
      inputs: { files: [], settings: [] },
      involvedFiles: [],
      mcpOverride: null,
    };
  }
  return resolveRunSpec(reg, env, cfg, overrides, runs, operators);
}

/** Предпросмотр и проверка прямой спецификации прогона без файла в config/runs/. */
export function resolveRunInput(
  reg: Registry,
  env: Env,
  spec: RunSpecInput,
  overrides: RunOverrides = {},
  runs: RunRecord[] = [],
  operators: OperatorState = operatorsFromRecords(runs),
): RunPreview {
  return resolveRunSpec(reg, env, buildUiRunConfig(spec, reg), overrides, runs, operators);
}

/** Полное разрешение и проверка настройки прогона — как файловой, так и собранной в UI/API. */
export function resolveRunSpec(
  reg: Registry,
  env: Env,
  cfg: RunConfigDef,
  overrides: RunOverrides = {},
  runs: RunRecord[] = [],
  operators: OperatorState = operatorsFromRecords(runs),
): RunPreview {
  const issues: Issue[] = [];
  const err = (file: string, reason: string, field?: string, action?: string) => issues.push({ severity: 'error', file, reason, field, action });
  const warn = (file: string, reason: string, field?: string) => issues.push({ severity: 'warning', file, reason, field });
  if (!reg.contract) err('contracts/tools.json', 'Контракт инструментов не загружен — агенту нечего отдать как MCP-сервер');

  // Подмена файла MCP для конкретного прогона: сверка с базовым contracts/tools.json, не меняя config/.
  let contract = reg.contract;
  let mcpOverride: { name: string; diff: McpOverrideDiff } | null = null;
  if (overrides.mcpTools && reg.contract) {
    const applied = applyMcpToolsOverride(reg.contract, overrides.mcpTools);
    issues.push(...applied.issues);
    if (applied.contract && applied.diff) {
      contract = applied.contract;
      mcpOverride = { name: overrides.mcpTools.name, diff: applied.diff };
    }
  }

  const basket = reg.baskets.get(cfg.basket) ?? null;
  if (!basket) err(cfg.source.file, `Корзина «${cfg.basket}» не найдена в baskets/`, 'basket');
  const mode = basket ? effectiveMode(cfg, basket) : null;
  const agent = reg.agents.get(cfg.agent) ?? null;
  if (!agent) err(cfg.source.file, `Агент «${cfg.agent}» не найден в agents/`, 'agent');
  if (cfg.startAt && Number.isNaN(Date.parse(cfg.startAt))) err(cfg.source.file, 'startAt — не дата и время ISO 8601', 'startAt');
  const plan = basket && mode ? buildPlan(basket, mode) : [];

  // Элементы корзины с решениями и кейсами. В проверяющем прогоне явные шаги curator пропускаются.
  const items: ResolvedItem[] = [];
  let pos = 0;
  for (const it of basket?.items ?? []) {
    if (it.kind === 'curator') {
      if (mode?.type === 'training') {
        items.push({ index: it.index, kind: 'curator', pos: null, solution: null, caseDef: null, limits: cfg.limits, note: it.note });
      }
      continue;
    }
    pos++;
    const solution = reg.solutions.get(it.solution) ?? null;
    const caseDef = solution ? reg.cases.get(solution.case) ?? null : null;
    items.push({
      index: it.index,
      kind: 'solution',
      pos,
      solution,
      caseDef,
      limits: { ...cfg.limits, ...(solution?.limits ?? {}), ...it.limits },
      note: it.note,
    });
  }

  // Модели оператора и оценки (MOD-01). Модель агента задана его сборкой: ClawGym её не переключает.
  const pick = (role: 'operator' | 'judge') => (cfg.models[role] ? reg.models.get(cfg.models[role]!) ?? null : null);
  const models = { operator: pick('operator'), judge: pick('judge') };
  if (!cfg.models.operator) err(cfg.source.file, 'Не выбрана модель LLM-оператора: автоматическое решение кейсов невозможно', 'models.operator');
  for (const role of ['operator', 'judge'] as const) {
    const mid = cfg.models[role];
    if (!mid) continue;
    const m = models[role];
    if (!m) {
      err(cfg.source.file, `Модель «${mid}» не найдена в models/`, `models.${role}`);
      continue;
    }
    if (!m.roles.includes(role)) {
      err(cfg.source.file, `Модель «${mid}» не предназначена для роли «${role}»`, `models.${role}`, `Добавьте роль в ${m.source.file} или выберите другую модель`);
    }
    const r = modelReadiness(m, env.raw);
    if (r) err(m.source.file, `Модель ${role === 'operator' ? 'оператора' : 'оценки'} «${m.id}»: ${r}`, 'model', 'Задайте переменные окружения или выберите другую модель');
  }
  if (!cfg.models.judge) warn(cfg.source.file, 'Не выбрана модель оценки: смысл ответа останется «не оценён», итоговый успех не будет посчитан', 'models.judge');

  // Подключение агента: адрес, хост, команды, контракт (AG-01–03).
  if (agent) {
    const url = resolveEnvRefs(agent.request.url, env.raw);
    if (url.missing.length) err(agent.source.file, `Не заданы переменные окружения адреса агента: ${url.missing.join(', ')}`, 'request.url', 'Задайте переменные окружения стенда');
    else {
      const h = checkAllowedHost(url.value, env.allowedHosts);
      if (h) err(agent.source.file, h, 'request.url', 'Добавьте хост стенда в AGENT_ALLOWED_HOSTS');
    }
    for (const [k, v] of Object.entries(agent.request.headers)) {
      if (hasEnvRef(v) && resolveEnvRefs(v, env.raw).missing.length) err(agent.source.file, `Не задан секрет для заголовка ${k}`, `request.headers.${k}`, 'Задайте переменную окружения');
    }
    if (agent.response.mode !== 'sync') err(agent.source.file, `Тип ответа «${agent.response.mode}» не поддержан`, 'response.mode');
    if (mode?.type === 'training') {
      if (!agent.commands.capture.trim()) err(agent.source.file, 'Подключение не поддерживает /case-capture, а прогон обучающий', 'commands.capture');
      // Проходы — по плану: явный шаг curator выполняется и без блока curator.
      if (plan.some((s) => s.kind === 'curator') && !agent.commands.curator.trim()) err(agent.source.file, 'Подключение не поддерживает /skill-curator, а прогон его запускает', 'commands.curator');
    }
    if (!agent.commands.reset.trim()) err(agent.source.file, '/reset обязателен перед каждым кейсом, а команда не задана', 'commands.reset');
    if (agent.mcp.contract !== contract?.source.file) err(agent.source.file, `Подключение ожидает контракт ${agent.mcp.contract}, загружен ${contract?.source.file ?? '—'}`, 'mcp.contract');
    if (cfg.repetitions > agent.sessions.max) warn(cfg.source.file, `Повторений ${cfg.repetitions}, а агент выдерживает ${agent.sessions.max} сессии: часть пойдёт по очереди`, 'repetitions');
  }

  // Тестовый оператор (решение владельца от 27.10.2026). Скиллы живут в агенте у оператора (x-a2a-sender-id) и меняются только
  // сборкой или обучением. Новый оператор начинает со стартовых скиллов сборки; продолжение получает то, чему оператор научился раньше.
  // Прогон выбирает оператора, а не его прошлое состояние: отката скиллов нет (замечание ревью от 28.10.2026).
  let operator: ResolvedRun['operator'] = { mode: 'new' };
  const want = overrides.continueFrom ?? (cfg.continueFrom ? 'config' : 'new');
  if (want !== 'new') {
    const source =
      want === 'config'
        ? (runs.filter((x) => x.origin !== 'ui' && x.configId === cfg.continueFrom && FINISHED.has(x.status)).sort((a, b) => b.id - a.id)[0] ?? null)
        : (runs.find((x) => x.id === want) ?? null);
    if (!source) {
      if (want === 'config') err(cfg.source.file, `Нет завершённого прогона «${cfg.continueFrom}»: продолжать не на ком`, 'continueFrom', 'Сначала запустите его или выберите при запуске нового тестового оператора');
      else err(cfg.source.file, `Прогон #${want} для продолжения не найден`, 'continueFrom');
    } else {
      const lines = source.lines.slice(0, cfg.repetitions);
      // Постановка прогонов в очередь на одного оператора разрешена (они идут строго по одному); блокирует только активная ручная сессия.
      const manualBusy = lines.map((l) => (l.senderId ? operators.manualHolder(l.senderId) : null)).find(Boolean);
      if (!CONTINUABLE.has(source.status)) err(cfg.source.file, `Прогон #${source.id} упал: продолжить можно завершённый, остановленный, идущий или ожидающий в очереди`, 'continueFrom');
      else if (agent && source.settings.agent.id !== agent.id) err(cfg.source.file, `Оператор прогона #${source.id} работал с агентом «${source.settings.agent.id}»: его скиллы остались там`, 'continueFrom');
      else if (source.lines.length < cfg.repetitions) err(cfg.source.file, `В прогоне #${source.id} ${source.lines.length} ${plural(source.lines.length, 'линия', 'линии', 'линий')}, а повторений ${cfg.repetitions}: каждой линии нужен свой оператор`, 'repetitions');
      else if (lines.some((l) => !l.senderId)) err(cfg.source.file, `Линия прогона #${source.id} не начиналась — у неё нет тестового оператора`, 'continueFrom');
      else if (manualBusy) err(cfg.source.file, `Оператор прогона #${source.id} занят ${manualBusy}`, 'continueFrom', 'Дождитесь завершения ручной сессии или выберите другого оператора');
      else {
        // Журнал не знает оператора, если var восстановлен без operators.json и без прогонов, где тот начинал: история — как в выбранном прогоне.
        const known = (l: LineRecord): OperatorStep[] => {
          const h = operators.history(l.senderId);
          return h.length ? h : [...l.history, ...(l.startedAt ? [runStep(source, l.index)] : [])];
        };
        const opLines = lines.map((l) => ({ senderId: l.senderId, history: known(l) }));
        const later = [...new Set(opLines.flatMap((l) => stepsAfter(l.history, source.id).map(stepLabel)))];
        if (later.length) {
          warn(cfg.source.file, `После прогона #${source.id} его оператор прошёл ${later.join(', ')}: агент продолжит с текущими скиллами оператора, а не с теми, что были сразу после #${source.id}`, 'continueFrom');
        } else if (source.status === 'stopped') warn(cfg.source.file, `Прогон #${source.id} остановлен: скиллы оператора — на момент остановки`, 'continueFrom');
        operator = { mode: 'continue', source, lines: opLines };
      }
    }
  }

  // Метрики и доступность их источников (MET-02).
  const all = [...reg.metrics.values()];
  for (const mid of cfg.metrics) {
    if (mid !== '*' && !reg.metrics.has(mid)) err(cfg.source.file, `Метрика «${mid}» не найдена в metrics/`, 'metrics');
  }
  const metrics = cfg.metrics.includes('*') ? all : cfg.metrics.map((id) => reg.metrics.get(id)).filter((m): m is MetricDef => !!m);
  const availability = metrics.map((m) => availabilityOf(m, { mode, agent, models }));

  // Кейсы и решения корзины.
  const disabledByOverride = mcpOverride ? new Set(mcpOverride.diff.disabled) : null;
  const warnedCases = new Set<string>();
  const warnedFactsOnly = new Set<string>();
  for (const it of items) {
    if (it.kind !== 'solution') continue;
    if (!it.solution) continue;
    if (mode?.type === 'training' && it.solution.operator.style === 'facts-only' && !warnedFactsOnly.has(it.solution.id)) {
      warnedFactsOnly.add(it.solution.id);
      warn(it.solution.source.file, `Решение «${it.solution.id}» рассчитано только на факты (style: facts-only) — в обучающем прогоне оператор может не давать поправок`, 'operator.style');
    }
    if (!it.caseDef) continue;
    if (!it.caseDef.reference.criteria.length && cfg.models.judge) warn(it.caseDef.source.file, 'У кейса нет критериев ответа — LLM-оценка пропускается', 'reference.criteria');
    if (disabledByOverride?.size && !warnedCases.has(it.caseDef.id)) {
      warnedCases.add(it.caseDef.id);
      const c = it.caseDef;
      const seenTools = new Set<string>();
      for (const a of c.reference.required) {
        for (const t of [a.tool, a.before].filter((x): x is string => !!x)) {
          if (disabledByOverride.has(t) && !seenTools.has(`req:${t}`)) {
            seenTools.add(`req:${t}`);
            warn(mcpOverride!.name, `Кейс «${c.id}»: выключенный инструмент «${t}» требуется в reference.actions.required — агент не сможет его вызвать`, 'reference.actions.required');
          }
        }
      }
      if (c.reference.final && disabledByOverride.has(c.reference.final)) {
        warn(mcpOverride!.name, `Кейс «${c.id}»: выключенный инструмент «${c.reference.final}» указан в reference.actions.final — агент не сможет его вызвать`, 'reference.actions.final');
      }
      for (const t of c.reference.tools ?? []) {
        if (disabledByOverride.has(t.tool) && !seenTools.has(`ref:${t.tool}`)) {
          seenTools.add(`ref:${t.tool}`);
          warn(mcpOverride!.name, `Кейс «${c.id}»: выключенный инструмент «${t.tool}» входит в эталон F1 (reference.tools) — он всегда будет пропущенным (FN)`, 'reference.tools');
        }
      }
    }
  }

  // Ошибки самих файлов, участвующих в прогоне, — по тому же перечню, что снимок и сравнение: стартовый шаблон,
  // заглушки по умолчанию и их файлы ответов тоже останавливают запуск (замечание ревью от 28.10.2026).
  const inputs = runInputs({ config: cfg, basket, items, agent, contract, models, metrics, prompts: reg.prompts }, env);
  const files = new Set(inputs.files.map((f) => f.file));
  for (const i of reg.issues) if ((files.has(i.file) || i.file === PROMPTS_FILE) && !issues.some((x) => x.file === i.file && x.reason === i.reason && x.field === i.field)) issues.push(i);

  const ok = !issues.some((i) => i.severity === 'error') && !!basket && !!mode && !!agent && items.every((i) => i.kind === 'curator' || (i.solution && i.caseDef));
  const resolved: ResolvedRun | null =
    basket && mode && agent
      ? {
          config: cfg,
          basket,
          mode,
          items,
          agent,
          contract,
          mcpOverride,
          models,
          prompts: reg.prompts,
          operator,
          metrics,
          limits: cfg.limits,
          repetitions: cfg.repetitions,
          retries: cfg.retries,
          startAt: cfg.startAt,
        }
      : null;
  const mcpOverrideView = mcpOverride ? { name: mcpOverride.name, diff: mcpOverride.diff, summary: formatOverrideDiff(mcpOverride.diff) } : null;
  return { ok, issues, resolved, plan, planText: basket && mode ? describePlan(basket, plan, mode) : [], metrics: availability, inputs, involvedFiles: [...files].sort(), mcpOverride: mcpOverrideView };
}

function availabilityOf(
  m: MetricDef,
  ctx: { mode: RunMode | null; agent: AgentDef | null; models: ResolvedRun['models'] },
): MetricAvailability {
  const base = { id: m.id, title: m.title, builtin: m.builtin };
  const checking = ctx.mode?.type === 'checking';
  switch (m.builtin) {
    case 'action-checks':
      return { ...base, available: true, source: 'журнал инструментов', reason: '' };
    case 'answer-quality':
      return ctx.models.judge ? { ...base, available: true, source: 'LLM-оценка', reason: '' } : { ...base, available: false, source: 'LLM-оценка', reason: 'не выбрана модель оценки' };
    case 'success':
      return { ...base, available: true, source: 'обе проверки', reason: ctx.models.judge ? '' : 'без модели оценки кейсы останутся «не оценены»' };
    case 'corrections':
    case 'repeated-corrections':
      return checking ? { ...base, available: false, source: 'разметка оператора', reason: 'в проверке поправок нет' } : { ...base, available: true, source: 'разметка оператора', reason: '' };
    case 'rejected-actions':
      return { ...base, available: true, source: 'подтверждения', reason: '' };
    case 'unexpected-tools':
      return { ...base, available: true, source: 'вызовы без заглушки', reason: '' };
    case 'turns-duration':
      return { ...base, available: true, source: 'метки времени по ролям', reason: '' };
    case 'tokens': {
      const u = ctx.agent?.response.usage;
      const agentHas = !!(u && (u.inputPath || u.outputPath || u.totalPath));
      return agentHas
        ? { ...base, available: true, source: 'usage в ответах', reason: '' }
        : { ...base, available: false, source: 'usage в ответах', reason: 'у агента нет usage в ответе; токены оператора и судьи — если их отдаёт провайдер' };
    }
    case 'operator-errors':
      return { ...base, available: true, source: 'вызовы LLM-оператора', reason: '' };
    case 'final-action':
      return { ...base, available: true, source: 'журнал инструментов и эталонный класс', reason: '' };
    case 'tools-f1':
      return { ...base, available: true, source: 'журнал инструментов и эталонный набор', reason: '' };
    case 'answer-match':
    case 'case-score':
      return ctx.models.judge
        ? { ...base, available: true, source: 'LLM-оценка по эталонному тексту', reason: '' }
        : { ...base, available: false, source: 'LLM-оценка по эталонному тексту', reason: 'не выбрана модель оценки' };
  }
}
