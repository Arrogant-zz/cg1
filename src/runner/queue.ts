// Планировщик очереди прогонов (решение владельца от 24.12.2026): кому отдать свободную сессию агента и чего ждут остальные.
// Чистая функция от состояния стенда: ею пользуются и запуск, и API, поэтому причина на экране не расходится с поведением.
import type { ContractDef } from '../config/types.js';
import { sha256 } from '../util/core.js';

export interface QueueEntry {
  id: number;
  /** Взят из очереди в работу. */
  started: boolean;
  /** Переоценка не обращается к агенту: ей не нужны ни сессия, ни оператор, ни список инструментов. */
  kind: 'run' | 'rerun' | 'reevaluate';
  /** Время отложенного старта, мс; null — сразу. */
  startAt: number | null;
  /** Прогон, оператора которого продолжает этот. */
  continueFrom: number | null;
  senders: string[];
  /** Отпечаток списка инструментов: toolsKey. */
  tools: string;
  /** Линии, которые ждут сессию и которые её занимают. */
  waiting: number;
  held: number;
}

export interface QueueState {
  now: number;
  /** Прогоны в очереди и в работе. */
  runs: QueueEntry[];
  /** Открытые ручные сессии. */
  manual: { key: string; tools: string }[];
  /** Сколько ещё линий прогонов может начать работу с агентом. */
  free: number;
}

export interface Wait {
  kind: 'start_at' | 'operator' | 'mcp' | 'order' | 'reevaluate' | 'sessions';
  text: string;
  /** Первый прогон или, если прогонов нет, первая ручная сессия, которых ждут; все — в тексте. */
  run: number | null;
  session: string | null;
}

export interface QueuePlan {
  /** Прогон, который получает следующую сессию (или начинает переоценку); null — отдавать нечего или некому. */
  next: number | null;
  /** Причина ожидания у прогонов в очереди; null — может начаться сейчас. */
  waits: Map<number, Wait | null>;
}

const keys = new WeakMap<ContractDef, string>();

/** Отпечаток того, что агент видит в tools/list. Одинаковые списки из разных файлов совместимы. */
export function toolsKey(contract: ContractDef | null): string {
  if (!contract) return '';
  let key = keys.get(contract);
  if (key === undefined) keys.set(contract, (key = sha256(JSON.stringify(listedTools(contract)))));
  return key;
}

/** Список инструментов для агента: выключенные (enabled: false) не предъявляются. */
export const listedTools = (contract: ContractDef): Record<string, unknown>[] => contract.tools.filter((t) => t.enabled).map((t) => t.listed);

export function planQueue(state: QueueState): QueuePlan {
  const runs = [...state.runs].sort((a, b) => a.id - b.id);
  const active = runs.filter((r) => r.started && r.kind !== 'reevaluate');
  const reevaluation = runs.find((r) => r.started && r.kind === 'reevaluate');
  const waits = new Map<number, Wait | null>();
  const candidates = active.filter((r) => r.waiting > 0);
  let reevaluate: number | null = null;
  // Прогон, который ждёт только из-за другого списка инструментов: следующие его не обгоняют, иначе он ждал бы бесконечно.
  let barrier: QueueEntry | null = null;

  for (const run of runs) {
    if (run.started) continue;
    if (run.kind === 'reevaluate') {
      if (reevaluation) waits.set(run.id, wait('reevaluate', `Ждёт окончания переоценки прогона #${reevaluation.id}: переоценки идут по одной`, reevaluation.id));
      else {
        waits.set(run.id, null);
        reevaluate ??= run.id;
      }
      continue;
    }
    const blocked = startAtWait(run, state.now) ?? operatorWait(run, runs);
    if (blocked) {
      waits.set(run.id, blocked);
      continue;
    }
    const mcp = toolsWait(run, active, state.manual);
    if (mcp) {
      waits.set(run.id, mcp);
      barrier ??= run;
      continue;
    }
    if (barrier) {
      waits.set(run.id, wait('order', `Ждёт своей очереди за прогоном #${barrier.id}: у того другой файл MCP, и его не обгоняют`, barrier.id));
      continue;
    }
    waits.set(run.id, state.free > 0 ? null : wait('sessions', 'Ждёт свободную сессию агента: все сессии для прогонов заняты'));
    candidates.push(run);
  }

  if (reevaluate !== null) return { next: reevaluate, waits };
  if (state.free <= 0 || !candidates.length) return { next: null, waits };
  // Сессия — прогону, у которого занято меньше линий: прогон с повторениями не держит остальных до своего конца.
  const next = candidates.reduce((best, r) => (r.held < best.held || (r.held === best.held && r.id < best.id) ? r : best));
  return { next: next.id, waits };
}

const wait = (kind: Wait['kind'], text: string, run: number | null = null, session: string | null = null): Wait => ({ kind, text, run, session });

const startAtWait = (run: QueueEntry, now: number): Wait | null => (run.startAt !== null && run.startAt > now ? wait('start_at', 'Ждёт назначенного времени старта') : null);

/** Прогоны на одном операторе идут друг за другом: второй диалог испортил бы и первый, и выученные скиллы. */
function operatorWait(run: QueueEntry, runs: QueueEntry[]): Wait | null {
  const senders = new Set(run.senders);
  const shares = (r: QueueEntry) => r.senders.some((s) => senders.has(s));
  const blockers = runs.filter((r) => {
    if (r.id === run.id) return false;
    if (r.started && shares(r)) return true;
    // Дозапуск резервирует операторов один на один, поэтому раньше него на них никто не стоит.
    return run.kind === 'run' && (r.id === run.continueFrom || (r.id < run.id && shares(r)));
  });
  const last = blockers.at(-1);
  return last ? wait('operator', `Ждёт завершения прогона #${last.id} на том же тестовом операторе`, last.id) : null;
}

/** Агент запрашивает tools/list без x-task-id, поэтому список инструментов у всех, кто сейчас с ним работает, один. */
function toolsWait(run: QueueEntry, active: QueueEntry[], manual: QueueState['manual']): Wait | null {
  const others = active.filter((r) => r.tools !== run.tools);
  const sessions = manual.filter((m) => m.tools !== run.tools);
  if (!others.length && !sessions.length) return null;
  const names = [
    others.length && `${others.length > 1 ? 'прогоны' : 'прогон'} ${others.map((r) => `#${r.id}`).join(', ')}`,
    sessions.length && `${sessions.length > 1 ? 'ручные сессии' : 'ручная сессия'} ${sessions.map((m) => m.key).join(', ')}`,
  ].filter(Boolean);
  const verb = others.length + sessions.length > 1 ? 'закончатся' : 'закончится';
  return wait('mcp', `Ждёт, пока ${verb} ${names.join(' и ')}: там другой файл MCP, а список инструментов у агента общий`, others[0]?.id ?? null, others.length ? null : sessions[0].key);
}
