// План служебных команд прогона (BASK-02, BASK-03): /reset перед каждым кейсом, capture после
// каждого завершённого обучающего кейса, curator по политике прогона и финальный проход неполной пачки.
import { DEFAULT_TRAINING_CURATOR, type BasketDef, type BasketType, type CuratorPolicy, type RunConfigDef, type RunMode } from '../config/types.js';

export type PlanStep =
  | { kind: 'case'; pos: number; itemIndex: number; solution: string; reset: true; capture: boolean }
  | { kind: 'curator'; pass: number; afterPos: number; itemIndex: number | null; reason: 'every' | 'final' | 'explicit' };

const DISABLED_CURATOR: CuratorPolicy = { enabled: false, every: 0, final: false, resetBefore: true };

/** Действующий режим прогона: настройка прогона поверх дефолтов корзины (решение владельца от 29.11.2026). */
export function effectiveMode(cfg: Pick<RunConfigDef, 'type' | 'curator' | 'checking'>, basket: BasketDef): RunMode {
  const type: BasketType = cfg.type ?? basket.type ?? 'checking';
  const checking = { confirmations: cfg.checking?.confirmations ?? basket.checking.confirmations };
  if (type === 'checking') {
    return { type, curator: { ...DISABLED_CURATOR }, checking };
  }
  const hasExplicitCurator = basket.items.some((i) => i.kind === 'curator');
  const base = basket.hasCurator || hasExplicitCurator ? basket.curator : DEFAULT_TRAINING_CURATOR;
  const ov = cfg.curator;
  const curator: CuratorPolicy = ov
    ? {
        enabled: ov.enabled !== undefined ? ov.enabled : base.enabled || (ov.every ?? 0) > 0 || !!ov.final,
        every: ov.every ?? base.every,
        final: ov.final ?? base.final,
        resetBefore: ov.resetBefore ?? base.resetBefore,
      }
    : { ...base };
  return { type, curator, checking };
}

/** Режим по умолчанию для просмотра корзины без конкретного прогона. */
export function basketDefaultMode(basket: BasketDef, typeOverride?: BasketType): RunMode {
  return effectiveMode({ type: typeOverride ?? basket.type ?? 'checking', curator: null, checking: null }, basket);
}

export function buildPlan(basket: BasketDef, mode: RunMode = basketDefaultMode(basket)): PlanStep[] {
  const training = mode.type === 'training';
  const cur = mode.curator;
  const steps: PlanStep[] = [];
  let counter = 0;
  let pass = 0;
  let pos = 0;
  for (const item of basket.items) {
    if (item.kind === 'solution') {
      pos++;
      steps.push({ kind: 'case', pos, itemIndex: item.index, solution: item.solution, reset: true, capture: training });
      if (training && cur.enabled) {
        counter++;
        if (cur.every > 0 && counter >= cur.every) {
          steps.push({ kind: 'curator', pass: ++pass, afterPos: pos, itemIndex: null, reason: 'every' });
          counter = 0;
        }
      }
    } else if (training) {
      steps.push({ kind: 'curator', pass: ++pass, afterPos: pos, itemIndex: item.index, reason: 'explicit' });
      counter = 0;
    }
  }
  if (training && cur.enabled && cur.final && counter > 0) steps.push({ kind: 'curator', pass: ++pass, afterPos: pos, itemIndex: null, reason: 'final' });
  return steps;
}

/** Текстовое описание правил для экрана запуска и результата. */
export function describePlan(basket: BasketDef, steps: PlanStep[], mode: RunMode = basketDefaultMode(basket)): string[] {
  const passes = steps.filter((s): s is Extract<PlanStep, { kind: 'curator' }> => s.kind === 'curator');
  if (mode.type === 'checking') {
    return [
      '/reset перед каждым кейсом: проверка не опирается на переписку прошлого кейса.',
      '/case-capture и /skill-curator не отправляются — запрет держат и настройки, и раннер.',
      mode.checking.confirmations === 'approve'
        ? 'Подтверждения инструментов разрешаются без вмешательства оператора; оператор только уточняет факты кейса.'
        : 'Решения по подтверждениям принимает LLM-оператор без обучающих поправок.',
    ];
  }
  const out = ['/reset перед каждым кейсом, следующий шаг — только после успешного ответа.', '/case-capture после каждого завершённого кейса, в том числе решённого неверно.'];
  if (!passes.length) out.push('/skill-curator в этом прогоне не запускается.');
  else {
    // Описание — по проходам плана: явный шаг выполняется и без блока curator, и при enabled: false.
    const cur = mode.curator;
    const where = passes.map((p) => (p.reason === 'final' ? `финальный после ${p.afterPos}-го` : `после ${p.afterPos}-го`)).join(', ');
    const freq = [...(cur.enabled && cur.every > 0 ? [`каждые ${cur.every} завершённых решения`] : []), ...(passes.some((p) => p.reason === 'explicit') ? ['на явных шагах корзины'] : [])];
    out.push(`/skill-curator ${freq.length ? freq.join(' и ') : 'один раз в конце корзины'}: ${where}.`);
    if (cur.resetBefore) out.push('Перед /skill-curator отправляется /reset, как в INTEGRATION.md.');
  }
  out.push('Если кейс прерван технически, capture не отправляется и кейс не входит в счётчик curator.');
  return out;
}
