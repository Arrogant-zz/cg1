// Экран «Запуск прогона»: конструктор запуска из интерфейса (с необязательными шаблонами из runs/),
// выбор корзины и типа прогона, тестовый оператор (включая очередь), подмена MCP и живой предпросмотр.
import { html, icon, get, post, typeBadge, planView, planLegend, issuesBox, warningsList, fmtDate, hint, mk, plural, toast } from '../lib.js';

export const title = 'Запуск прогона';

const DEFAULT_LIMITS = { maxTurns: 20, maxDurationSec: 900, maxOperatorCalls: 30, maxReminders: 2 };
const DEFAULT_CURATOR = { enabled: true, every: 0, final: true, resetBefore: true };

const STATUS_SHORT = {
  running: 'идёт',
  queued: 'в очереди',
  stopped: 'остановлен',
  completed: '',
};

function autoTitle(form, baskets) {
  const b = baskets.find((x) => x.id === form.basket);
  const base = (b?.title ?? form.basket).replace(/^(?:Проверка|Обучение)\s*[·:\-–—]\s*/i, '');
  return `${form.type === 'training' ? 'Обучение' : 'Проверка'} · ${base}`;
}

function defaultCuratorFor(basket) {
  if (basket?.hasCurator || basket?.hasExplicitCurator) return { ...basket.curator };
  return { ...DEFAULT_CURATOR };
}

function defaultCheckingFor(basket) {
  return { confirmations: basket?.checking?.confirmations ?? 'approve' };
}

function buildPayload(form, mcpTools) {
  const overrides = {};
  if (form.continueFrom) overrides.continueFrom = form.continueFrom;
  if (mcpTools) overrides.mcpTools = mcpTools;
  if (form.presetId) {
    return { config: form.presetId, overrides };
  }
  const spec = {
    basket: form.basket,
    type: form.type,
    ...(form.type === 'training' ? { curator: form.curator } : { checking: form.checking }),
    agent: form.agent,
    models: { operator: form.operatorModel || null, judge: form.judgeModel || null },
    metrics: form.metricsAll ? 'all' : form.metrics,
    limits: form.limits,
    repetitions: form.repetitions,
    retries: form.retries,
    overrides,
  };
  if (form.title.trim()) spec.title = form.title.trim();
  if (form.startAt.trim()) spec.startAt = form.startAt.trim();
  return spec;
}

function presetCard(c, selected) {
  return html`<button class="choice ${selected ? 'on' : ''}" type="button" data-action="pickPreset" data-id="${c.id}" aria-pressed="${selected ? 'true' : 'false'}">
<span class="row" style="justify-content: space-between">${c.basket.type ? typeBadge(c.basket.type) : html`<span class="pill fail">нет корзины</span>`}${c.errors ? html`<span class="pill fail">${icon('warn')}${c.errors} ${plural(c.errors, 'ошибка', 'ошибки', 'ошибок')}</span>` : c.lastRun ? html`<span class="cap">#${c.lastRun.id} · ${fmtDate(c.lastRun.createdAt, false)}</span>` : html`<span class="cap">не запускался</span>`}</span>
<span class="h3">${c.title}</span>
<span class="cap mono">${c.file}</span>
<span class="sm t2">${c.basket.items} ${plural(c.basket.items, 'решение', 'решения', 'решений')} · ${c.testOperator}</span>
</button>`;
}

/** Применяет параметры предпросмотра шаблона из runs/ в состояние конструктора. */
function applyPresetPreview(form, cfgId, p, baskets, opModels, judgeModels, dirMetrics, contOverride) {
  const r = p.resolved;
  const b = baskets.find((x) => x.id === r?.basket.id) ?? baskets[0];
  form.presetId = cfgId;
  form.presetContinueFrom = p.continueFrom ?? null;
  if (r) {
    form.basket = r.basket.id;
    form.type = r.mode?.type ?? r.basket.type ?? b?.type ?? 'checking';
    form.curator = r.mode?.type === 'training' ? { ...r.mode.curator } : defaultCuratorFor(b);
    form.checking = r.mode?.type === 'checking' ? { ...r.mode.checking } : defaultCheckingFor(b);
    form.agent = r.agent.id;
    form.operatorModel = r.operator?.id ?? opModels[0]?.id ?? '';
    form.judgeModel = r.judge?.id ?? '';
    form.title = r.title ?? '';
    form.limits = { ...DEFAULT_LIMITS, ...(r.limits ?? {}) };
    form.repetitions = r.repetitions ?? 1;
    form.retries = r.retries ?? 1;
    form.startAt = r.startAt ?? '';
    const allIds = dirMetrics.map((m) => m.id);
    const chosen = (p.metrics ?? []).map((m) => m.id);
    form.metricsAll = !allIds.length || (chosen.length === allIds.length && allIds.every((id) => chosen.includes(id)));
    form.metrics = chosen.length ? chosen : allIds;
  }
  if (contOverride) form.continueFrom = contOverride;
  else if (r?.testOperator.mode === 'continue') form.continueFrom = String(r.testOperator.run);
  else form.continueFrom = p.continueFrom ? '' : 'new';
}

async function initForm(ctx, { baskets, dir, configs, opModels, judgeModels }) {
  const q = ctx.query;
  const allMetricIds = (dir.metrics ?? []).map((m) => m.id);
  const qBasket = q.get('basket');
  const firstBasket = (qBasket && baskets.find((b) => b.id === qBasket)) || baskets[0];
  const qType = q.get('type');
  const initType = qType === 'training' || qType === 'checking' ? qType : firstBasket.type ?? 'checking';
  const defaultAgent = dir.agents.find((a) => a.health?.ok === true) ?? dir.agents[0];
  const defaultOp = opModels.find((m) => !m.readiness) ?? opModels[0];
  const defaultJudge = judgeModels.find((m) => !m.readiness) ?? judgeModels[0];
  const form = {
    presetId: null,
    presetContinueFrom: null,
    basket: firstBasket.id,
    type: initType,
    curator: defaultCuratorFor(firstBasket),
    checking: defaultCheckingFor(firstBasket),
    agent: defaultAgent.id,
    operatorModel: defaultOp.id,
    judgeModel: defaultJudge?.id ?? '',
    continueFrom: q.get('continue') ?? 'new',
    title: '',
    limits: { ...DEFAULT_LIMITS },
    repetitions: 1,
    retries: 1,
    metricsAll: true,
    metrics: allMetricIds,
    startAt: '',
  };

  const fromId = q.get('from');
  const cfgId = q.get('config');
  if (fromId) {
    try {
      const src = await get(`/api/runs/${encodeURIComponent(fromId)}`);
      const sb = baskets.find((b) => b.id === src.settings?.basket?.id) ?? firstBasket;
      const type = qType === 'training' || qType === 'checking' ? qType : src.type;
      form.basket = src.settings?.basket?.id ?? sb.id;
      form.type = type;
      form.curator = src.type === 'training' && src.settings?.basket?.curator ? { ...src.settings.basket.curator } : defaultCuratorFor(sb);
      form.checking = src.type === 'checking' && src.settings?.basket?.checking ? { ...src.settings.basket.checking } : defaultCheckingFor(sb);
      if (src.settings?.agent?.id) form.agent = src.settings.agent.id;
      if (src.settings?.operator?.id) form.operatorModel = src.settings.operator.id;
      form.judgeModel = src.settings?.judge?.id ?? '';
      form.limits = { ...DEFAULT_LIMITS, ...(src.settings?.limits ?? {}) };
      form.repetitions = src.settings?.repetitions ?? 1;
      form.retries = src.settings?.retries ?? 1;
      const srcMetrics = (src.settings?.metrics ?? []).map((m) => m.id);
      if (srcMetrics.length) {
        form.metricsAll = allMetricIds.length > 0 && srcMetrics.length === allMetricIds.length && allMetricIds.every((id) => srcMetrics.includes(id));
        form.metrics = srcMetrics;
      }
      if (q.get('continue')) form.continueFrom = q.get('continue');
      else if (src.settings?.testOperator?.mode === 'continue') form.continueFrom = String(src.settings.testOperator.run);
      else form.continueFrom = 'new';
      form.title = '';
    } catch {
      /* исходный прогон не найден — оставляем дефолты */
    }
  } else if (cfgId && configs.some((c) => c.id === cfgId)) {
    try {
      const cont = q.get('continue');
      const p = await get(`/api/run-configs/${encodeURIComponent(cfgId)}/preview${cont ? `?continueFrom=${encodeURIComponent(cont)}` : ''}`);
      applyPresetPreview(form, cfgId, p, baskets, opModels, judgeModels, dir.metrics ?? [], cont);
    } catch {
      /* шаблон не прочитан */
    }
  }
  ctx.state.form = form;
  return form;
}

function operatorRow(form, p) {
  const value = form.continueFrom;
  const t = p.resolved?.testOperator;
  const training = form.type === 'training';
  const kind = (x) => (x.type === 'training' ? 'обучение' : 'проверка');
  const statusOf = (o) => (STATUS_SHORT[o.status] ? ` · ${STATUS_SHORT[o.status]}` : '');
  const activeChain = t?.mode === 'continue' && (t.status === 'queued' || t.status === 'running');
  const current = activeChain
    ? `Прогон #${t.run} сейчас ${t.status === 'running' ? 'идёт' : 'стоит в очереди'}: новый прогон встанет за ним с тем же оператором и снимется с очереди, если #${t.run} остановится или упадёт.`
    : t?.later?.length
      ? `После него оператор прошёл ${t.later.join(', ')}: агент продолжит с текущими скиллами оператора, а не с теми, что были сразу после #${t.run}.`
      : 'Агент продолжит со скиллами, которые оператор получил там.';
  const note =
    t?.mode === 'continue'
      ? `Тот же x-a2a-sender-id, что в прогоне #${t.run}. ${current} ${training ? 'Обучение продолжит менять его скиллы.' : 'Проверка не отправляет /case-capture и /skill-curator — скиллы оператора не меняются.'}`
      : 'Новый x-a2a-sender-id: агент начнёт со стартовых скиллов своей сборки. Идентификатор выдаётся сразу при постановке в очередь, поэтому следующий прогон можно добавить сразу.';
  return html`<span class="col" style="gap: 8px">
<select class="input" data-change="operator" aria-label="Тестовый оператор">
<option value="new" ${value === 'new' ? 'selected' : ''}>Новый — стартовые скиллы сборки агента</option>
${p.continueFrom && !value ? html`<option value="" selected disabled>Продолжить на последнем прогоне ${p.continueFrom} — завершённого нет</option>` : ''}
${p.continueOptions.map((o) => html`<option value="${o.id}" ${value === String(o.id) ? 'selected' : ''}>Продолжить на операторе #${o.id}${statusOf(o)} · ${kind(o)} · ${o.title}${o.finishedAt && o.status === 'completed' ? ` · ${fmtDate(o.finishedAt, false)}` : ''}${o.manualBusy ? ` · занят ${o.manualBusy}` : ''}${o.later.length ? ` · потом прошёл ${o.later.join(', ')}` : ''}</option>`)}
</select>
<span class="cap">${note}${p.continueFrom ? ` По умолчанию шаблон продолжает последний завершённый прогон «${p.continueFrom}».` : ''}</span>
</span>`;
}

function mcpRow(p, ctx) {
  const file = ctx.state.mcpTools ?? null;
  const ov = p.mcpOverride ?? null;
  const c = p.contract ?? null;
  const baseInfo = c ? `${c.file} · ${c.enabledTools} из ${c.tools} инструментов` : 'contracts/tools.json';
  const picker = html`<label class="btn" style="cursor: pointer"><input type="file" accept=".json,application/json" data-change="mcpFile" style="display: none">${icon('file')}${file ? 'Выбрать другой файл…' : 'Подложить файл MCP…'}</label>`;
  if (!file) {
    return html`<span class="col" style="gap: 6px">
<span class="row" style="gap: 10px; align-items: center; flex-wrap: wrap"><span class="m5">Базовый</span><span class="cap mono">${baseInfo}</span>${picker}</span>
<span class="cap">Можно подложить свой JSON-файл с описаниями инструментов на этот прогон — каталог config/ не меняется</span>
</span>`;
  }
  const summary = ov?.summary?.length
    ? html`<ul class="col cap" style="gap: 4px; padding-left: 18px; list-style: disc; overflow-wrap: anywhere">${ov.summary.map((s) => html`<li>${s}</li>`)}</ul>`
    : html`<span class="cap">Файл не прошёл проверку — см. ошибки выше</span>`;
  return html`<span class="col" style="gap: 8px">
<span class="row" style="gap: 10px; align-items: center; flex-wrap: wrap"><span class="pill live">${icon('file')}<span class="mono">${file.name}</span></span>${picker}<button class="btn ghost" type="button" data-action="clearMcp">Сбросить на базовый</button></span>
${summary}
<span class="cap">Итоговый контракт сохранится в снимке прогона (snapshot/contracts/tools.json) и будет отдаваться агенту в tools/list на время этого прогона</span>
</span>`;
}

function modeSettingsRow(form) {
  if (form.type === 'checking') {
    const conf = form.checking.confirmations;
    return html`<div class="col" style="gap: 8px">
<div class="row" style="gap: 12px; align-items: center; flex-wrap: wrap">
<span class="sm t2">Подтверждения инструментов</span>
<select class="input" style="width: auto; min-width: 240px" data-change="confirmations" aria-label="Подтверждения инструментов">
<option value="approve" ${conf === 'approve' ? 'selected' : ''}>Разрешать автоматически (без оператора)</option>
<option value="operator" ${conf === 'operator' ? 'selected' : ''}>Решает LLM-оператор (без поправок)</option>
</select>
</div>
<span class="cap">В проверке /case-capture и /skill-curator не отправляются; блок и шаги curator в корзине пропускаются.</span>
</div>`;
  }
  const c = form.curator;
  return html`<div class="col" style="gap: 8px">
<div class="row" style="gap: 16px; align-items: center; flex-wrap: wrap">
<label class="chk"><input type="checkbox" data-change="curEnabled" ${c.enabled ? 'checked' : ''}><span>Curator включён</span></label>
<label class="row sm" style="gap: 6px; align-items: center"><span>каждые</span><input class="input num" type="number" min="0" max="1000" style="width: 78px" data-change="curEvery" value="${c.every}" ${c.enabled ? '' : 'disabled'} aria-label="Curator каждые N кейсов"><span>кейсов</span></label>
<label class="chk"><input type="checkbox" data-change="curFinal" ${c.final ? 'checked' : ''} ${c.enabled ? '' : 'disabled'}><span>финальный проход</span></label>
<label class="chk"><input type="checkbox" data-change="curReset" ${c.resetBefore ? 'checked' : ''}><span>/reset перед curator</span></label>
</div>
<span class="cap">0 в «каждые N кейсов» — без периодических проходов, останется финальный и явные шаги curator корзины.</span>
</div>`;
}

function advancedSection(form, p, dir, ctx) {
  const mcp = ctx.state.mcpTools;
  const open = !!(mcp || ctx.state.openIds?.has('setup-adv'));
  const summaryParts = [
    `повторений: ${form.repetitions}`,
    `повторы сбоев: ${form.retries}`,
    `лимиты: ${form.limits.maxTurns} х. / ${Math.round(form.limits.maxDurationSec / 60)} мин`,
    `метрики: ${form.metricsAll ? 'все' : `${form.metrics.length} из ${(dir.metrics ?? []).length}`}`,
  ];
  if (mcp) summaryParts.push(`MCP: ${mcp.name}`);
  if (form.startAt) summaryParts.push(`старт: ${form.startAt}`);
  return html`<details class="adv" id="setup-adv" ${open ? 'open' : ''}>
<summary><span class="m5">Дополнительные параметры</span><span class="cap">${summaryParts.join(' · ')}</span></summary>
<div class="adv-b">
<div class="cfg"><span class="t3">Контракт MCP</span>${mcpRow(p, ctx)}</div>
<div class="cfg"><span class="t3">Повторения и сбои</span>
<div class="row" style="gap: 20px; flex-wrap: wrap">
<label class="field" style="min-width: 140px"><span class="lbl">Повторений (1–10)</span><input class="input num" type="number" min="1" max="10" data-change="repetitions" value="${form.repetitions}"></label>
<label class="field" style="min-width: 160px"><span class="lbl">Повтор при техсбое (0–3)</span><input class="input num" type="number" min="0" max="3" data-change="retries" value="${form.retries}"></label>
</div>
</div>
<div class="cfg"><span class="t3">Лимиты кейса</span>
<div class="col" style="gap: 8px">
<span>${form.limits.maxTurns} ${plural(form.limits.maxTurns, 'ход', 'хода', 'ходов')} · ${Math.round(form.limits.maxDurationSec / 60)} мин на кейс · ${form.limits.maxOperatorCalls} ${plural(form.limits.maxOperatorCalls, 'запрос', 'запроса', 'запросов')} оператора${form.type === 'checking' && form.limits.maxReminders ? html` · <span class="tip" title="В проверке: сколько напоминаний стенда подряд агент может оставить без единого вызова инструмента; на лимите кейс завершается">${form.limits.maxReminders} ${plural(form.limits.maxReminders, 'напоминание', 'напоминания', 'напоминаний')} без действий</span>` : ''}</span>
<div class="row" style="gap: 14px; flex-wrap: wrap">
<label class="field" style="width: 130px"><span class="lbl">Ходов (1–500)</span><input class="input num" type="number" min="1" max="500" data-change="limit" data-key="maxTurns" value="${form.limits.maxTurns}"></label>
<label class="field" style="width: 150px"><span class="lbl">Сек. на кейс</span><input class="input num" type="number" min="10" max="86400" data-change="limit" data-key="maxDurationSec" value="${form.limits.maxDurationSec}"></label>
<label class="field" style="width: 160px"><span class="lbl">Запросов оператора</span><input class="input num" type="number" min="1" max="1000" data-change="limit" data-key="maxOperatorCalls" value="${form.limits.maxOperatorCalls}"></label>
${form.type === 'checking' ? html`<label class="field" style="width: 170px"><span class="lbl">Напоминаний (1–20)</span><input class="input num" type="number" min="1" max="20" data-change="limit" data-key="maxReminders" value="${form.limits.maxReminders}"></label>` : ''}
</div>
<span class="cap">Лимиты решения и элемента корзины по-прежнему перекрывают общие лимиты прогона.</span>
</div>
</div>
<div class="cfg"><span class="t3">Метрики</span>
<div class="col" style="gap: 10px">
<label class="chk"><input type="checkbox" data-change="metricsAll" ${form.metricsAll ? 'checked' : ''}><span>Все встроенные метрики (${(dir.metrics ?? []).length})</span></label>
${form.metricsAll
    ? ''
    : html`<div class="row" style="gap: 10px 18px; flex-wrap: wrap">${(dir.metrics ?? []).map((m) => html`<label class="chk sm"><input type="checkbox" data-change="metricItem" data-id="${m.id}" ${form.metrics.includes(m.id) ? 'checked' : ''}><span>${m.title}</span></label>`)}</div>`}
</div>
</div>
<div class="cfg"><span class="t3">Отложенный старт</span>
<div class="col" style="gap: 6px">
<input class="input mono" type="text" style="max-width: 300px" data-change="startAt" value="${form.startAt}" placeholder="ISO 8601, например 2026-12-01T02:00:00+03:00">
<span class="cap">Необязательно: без значения прогон стартует сразу по очереди.</span>
</div>
</div>
</div>
</details>`;
}

function emptyScreen(message) {
  return html`<div class="col" style="gap: 14px">
<nav class="crumbs"><a href="/">Прогоны</a>${icon('chevRight', 's14')}<span>Запуск прогона</span></nav>
<header class="ph"><div class="ph-t"><h1 class="h1">Запуск прогона</h1></div><div class="ph-a"><button class="btn" type="button" data-action="reload">${icon('refresh')}Проверить файлы снова</button></div></header>
</div>
<div class="empty">${message}</div>`;
}

export async function render(ctx) {
  const [baskets, dir, configs] = await Promise.all([
    get('/api/baskets'),
    get('/api/directory'),
    get('/api/run-configs').catch(() => []),
  ]);
  if (!baskets.length) return emptyScreen('В каталоге baskets/ нет корзин. Добавьте файл корзины и нажмите «Проверить файлы снова».');
  if (!dir.agents?.length) return emptyScreen('В каталоге agents/ нет подключений агентов. Добавьте файл агента и нажмите «Проверить файлы снова».');
  const opModels = (dir.models ?? []).filter((m) => m.roles?.includes('operator'));
  const judgeModels = (dir.models ?? []).filter((m) => m.roles?.includes('judge'));
  if (!opModels.length) return emptyScreen('В каталоге models/ нет моделей с ролью operator. Добавьте модель оператора и нажмите «Проверить файлы снова».');

  // Сохраняем справочники в состоянии для обработчиков формы.
  ctx.state.refs = { baskets, dir, configs, opModels, judgeModels };
  const form = ctx.state.form ?? (await initForm(ctx, ctx.state.refs));
  const payload = buildPayload(form, ctx.state.mcpTools ?? null);
  const p = await post('/api/runs/preview', payload);
  const training = form.type === 'training';
  const ahead = p.queueAhead.length;
  const selBasket = baskets.find((b) => b.id === form.basket);
  const selAgent = dir.agents.find((a) => a.id === form.agent);
  const placeholderTitle = autoTitle(form, baskets);

  const builder = html`<div class="mn" style="gap: 28px">
<section class="sec" aria-labelledby="cfg-h" style="gap: 4px">
<div class="sec-h" style="padding-bottom: 10px"><h2 class="h2" id="cfg-h">Параметры прогона</h2>${form.presetId ? html`<span class="cap">шаблон <span class="mono">${form.presetId}</span> · любое изменение переведёт в свой прогон</span>` : html`<span class="cap">настройки сохранятся в снимке прогона; каталог config/ не меняется</span>`}</div>
<div class="cfg"><span class="t3">Корзина</span>
<span class="col" style="gap: 6px">
<span class="row" style="gap: 10px; align-items: center; flex-wrap: wrap">
<select class="input" style="flex: 1 1 260px" data-change="basket" aria-label="Корзина">
${!selBasket && form.basket ? html`<option value="${form.basket}" selected>${form.basket} (не найдена в baskets/)</option>` : ''}
${baskets.map((b) => html`<option value="${b.id}" ${b.id === form.basket ? 'selected' : ''}>${b.title} (${b.items} ${plural(b.items, 'решение', 'решения', 'решений')}${b.type ? ` · по умолч. ${b.type === 'training' ? 'обучение' : 'проверка'}` : ' · универсальная'})</option>`)}
</select>
${selBasket ? html`<a class="btn ghost" href="/baskets/${encodeURIComponent(selBasket.id)}">Состав</a>` : ''}
</span>
${selBasket ? html`<span class="cap mono">${selBasket.file} · ${selBasket.items} ${plural(selBasket.items, 'решение', 'решения', 'решений')}${selBasket.cases ? ` из ${selBasket.cases} ${plural(selBasket.cases, 'кейса', 'кейсов', 'кейсов')}` : ''}</span>` : ''}
</span>
</div>
<div class="cfg"><span class="t3">Тип прогона</span>
<span class="col" style="gap: 10px">
<div class="seg" role="group" aria-label="Тип прогона">
<button type="button" class="${form.type === 'checking' ? 'on' : ''}" data-action="setType" data-type="checking" aria-pressed="${form.type === 'checking'}">Проверка</button>
<button type="button" class="${form.type === 'training' ? 'on' : ''}" data-action="setType" data-type="training" aria-pressed="${form.type === 'training'}">Обучение</button>
</div>
${modeSettingsRow(form)}
</span>
</div>
<div class="cfg"><span class="t3">Агент</span>
<span class="col" style="gap: 6px">
<select class="input" data-change="agent" aria-label="Агент">
${!selAgent && form.agent ? html`<option value="${form.agent}" selected>${form.agent} (не найден в agents/)</option>` : ''}
${dir.agents.map((a) => html`<option value="${a.id}" ${a.id === form.agent ? 'selected' : ''}>${a.title}${a.model ? ` · ${a.model}` : ''}${a.health?.ok === false ? ` · ${a.health.note}` : ''}</option>`)}
</select>
${selAgent ? html`<span class="cap">REST · <span class="mono">${selAgent.file}</span> · сборка ${selAgent.build ?? 'не указана'} · модель ${selAgent.model ?? 'не указана'}</span>` : ''}
</span>
</div>
<div class="cfg"><span class="t3">Модель оператора</span>
<span class="col" style="gap: 6px">
<select class="input" data-change="operatorModel" aria-label="Модель оператора">
${form.operatorModel && !opModels.some((m) => m.id === form.operatorModel) ? html`<option value="${form.operatorModel}" selected>${form.operatorModel} (не найдена в models/)</option>` : ''}
${opModels.map((m) => html`<option value="${m.id}" ${m.id === form.operatorModel ? 'selected' : ''}>${m.title} (${m.provider})</option>`)}
</select>
<span class="cap">LLM-оператор ведёт диалог с агентом по режиму прогона</span>
</span>
</div>
<div class="cfg"><span class="t3">Модель оценки</span>
<span class="col" style="gap: 6px">
<select class="input" data-change="judgeModel" aria-label="Модель оценки">
<option value="" ${!form.judgeModel ? 'selected' : ''}>Не выбрана — смысл ответа останется «не оценён»</option>
${form.judgeModel && !judgeModels.some((m) => m.id === form.judgeModel) ? html`<option value="${form.judgeModel}" selected>${form.judgeModel} (не найдена в models/)</option>` : ''}
${judgeModels.map((m) => html`<option value="${m.id}" ${m.id === form.judgeModel ? 'selected' : ''}>${m.title} (${m.provider})</option>`)}
</select>
<span class="cap">Отдельный вызов после завершения кейса; оценку агент не видит</span>
</span>
</div>
<div class="cfg"><span class="t3">Тестовый оператор</span>${operatorRow(form, p)}</div>
<div class="cfg"><span class="t3">Название</span>
<span class="col" style="gap: 6px">
<input class="input" type="text" data-change="title" value="${form.title}" placeholder="${placeholderTitle}" aria-label="Название прогона">
<span class="cap">Необязательно: если оставить пустым, подставится «${placeholderTitle}»</span>
</span>
</div>
</section>
${advancedSection(form, p, dir, ctx)}
${p.ok
    ? html`<div class="soft p20" style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px">
<div class="col" style="gap: 4px; flex: 1 1 320px">
<span class="row m5" style="gap: 10px">${mk(true)}<span>Настройки проверены: ${p.files} ${plural(p.files, 'файл', 'файла', 'файлов')}, все ссылки разрешены</span></span>
<span class="cap" style="padding-left: 30px">${ahead ? `Встанет в очередь после ${p.queueAhead.map((q) => `#${q.id}`).join(', ')}. ` : `Сессии агента: ${p.sessions.used} из ${p.sessions.capacity}. `}При запуске сохранится снимок настроек: правка файлов потом не изменит результат.</span>
</div>
<div class="row" style="gap: 10px; flex-wrap: wrap">
<button class="btn" type="button" data-action="startNext">${icon('plus')}Запустить и добавить следующий на операторе</button>
<button class="btn pri" type="button" data-action="start">${icon('play')}Запустить прогон</button>
</div>
</div>`
    : html`${issuesBox(p.issues)}<div class="row" style="gap: 12px; flex-wrap: wrap"><button class="btn" type="button" data-action="reload">${icon('refresh')}Проверить снова</button><button class="btn off" type="button" disabled>Запустить прогон</button><span class="cap">Агенту не отправлено ни одного запроса</span></div>`}
<section class="sec" aria-labelledby="plan-h">
<div class="sec-h"><h2 class="h2" id="plan-h">План команд</h2>${planLegend(training)}</div>
${p.plan.length ? html`<div class="col" style="gap: 16px">${planView(p.plan)}<ul class="col sm t2" style="gap: 6px">${p.planText.map((t) => html`<li>${t}</li>`)}</ul></div>` : hint('План команд появится, когда корзина пройдёт проверку.', 'warn')}
</section>
<section class="sec" aria-labelledby="met-h">
<div class="sec-h"><h2 class="h2" id="met-h">Метрики</h2><span class="cap">Встроенные расчёты из <span class="mono">metrics/</span> · недоступное покажется как «нет данных», а не ноль</span></div>
<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr)); column-gap: 36px">
${p.metrics.map((m) => html`<div class="okr">${mk(m.available ? true : 'na')}<span>${m.title}</span><span class="cap">${m.available ? m.reason || m.source : m.reason}</span></div>`)}
</div>
</section>
${p.issues.some((i) => i.severity === 'warning') ? html`<section class="sec" style="gap: 6px"><h2 class="h3">Предупреждения</h2>${warningsList(p.issues)}</section>` : ''}
</div>`;

  return html`<div class="col" style="gap: 14px">
<nav class="crumbs" aria-label="Путь"><a href="/">Прогоны</a>${icon('chevRight', 's14')}<span>Запуск прогона</span></nav>
<header class="ph">
<div class="ph-t"><h1 class="h1">Запуск прогона</h1><p class="lede">Выберите корзину, режим (проверка или обучение), агента, модели и тестового оператора. Прогоны на одном операторе можно сразу поставить в очередь один за другим.</p></div>
<div class="ph-a"><button class="btn" type="button" data-action="reload">${icon('refresh')}Проверить файлы снова</button></div>
</header>
</div>
${configs.length
    ? html`<div class="split">
<aside class="sd" aria-labelledby="files-h" style="flex: 1 1 280px; gap: 12px">
<div class="sec-h"><h2 class="h3" id="files-h">Шаблоны из runs/</h2><span class="cap mono">необязательно</span></div>
${configs.map((c) => presetCard(c, form.presetId === c.id))}
${form.presetId ? html`<button class="btn ghost" type="button" data-action="clearPreset">Сбросить шаблон (свой прогон)</button>` : ''}
${hint('Шаблоны из runs/ лишь предзаполняют форму. Прогон можно собрать с нуля без файлов в runs/.', 'file')}
</aside>
${builder}
</div>`
    : builder}`;
}

export const refreshOn = (msg) =>
  msg.type === 'config' ||
  (msg.type === 'run' &&
    msg.topic === 'runs' &&
    (typeof document === 'undefined' || !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)));

function touchCustom(ctx) {
  if (ctx.state.form) {
    const hadPreset = Boolean(ctx.state.form.presetId);
    ctx.state.form.presetId = null;
    ctx.state.form.presetContinueFrom = null;
    if (!ctx.state.form.continueFrom) ctx.state.form.continueFrom = 'new';
    if (hadPreset && typeof history !== 'undefined' && typeof location !== 'undefined') {
      const q = new URLSearchParams(location.search);
      if (q.has('config')) {
        q.delete('config');
        history.replaceState(null, '', q.size ? `/runs/new?${q}` : '/runs/new');
        ctx.query = q;
      }
    }
  }
}

export const actions = {
  async pickPreset(el, ctx) {
    const id = el.dataset.id;
    const refs = ctx.state.refs;
    const form = ctx.state.form;
    if (!refs || !form) return;
    const p = await get(`/api/run-configs/${encodeURIComponent(id)}/preview`);
    applyPresetPreview(form, id, p, refs.baskets, refs.opModels, refs.judgeModels, refs.dir.metrics ?? [], null);
    if (typeof history !== 'undefined' && typeof location !== 'undefined') {
      const q = new URLSearchParams(location.search);
      q.set('config', id);
      q.delete('from');
      q.delete('continue');
      history.replaceState(null, '', `/runs/new?${q}`);
      ctx.query = q;
    }
    return ctx.rerender();
  },
  clearPreset(el, ctx) {
    touchCustom(ctx);
    return ctx.rerender();
  },
  basket(el, ctx) {
    const form = ctx.state.form;
    const b = ctx.state.refs?.baskets.find((x) => x.id === el.value);
    touchCustom(ctx);
    form.basket = el.value;
    if (b) {
      if (b.type) form.type = b.type;
      form.curator = defaultCuratorFor(b);
      form.checking = defaultCheckingFor(b);
    }
    return ctx.rerender();
  },
  setType(el, ctx) {
    const form = ctx.state.form;
    const next = el.dataset.type;
    if (next !== 'checking' && next !== 'training') return;
    touchCustom(ctx);
    form.type = next;
    const b = ctx.state.refs?.baskets.find((x) => x.id === form.basket);
    if (next === 'training' && !form.curator) form.curator = defaultCuratorFor(b);
    if (next === 'checking' && !form.checking) form.checking = defaultCheckingFor(b);
    return ctx.rerender();
  },
  confirmations(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.checking = { confirmations: el.value === 'operator' ? 'operator' : 'approve' };
    return ctx.rerender();
  },
  curEnabled(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.curator = { ...ctx.state.form.curator, enabled: !!el.checked };
    return ctx.rerender();
  },
  curEvery(el, ctx) {
    touchCustom(ctx);
    const n = Number(el.value);
    ctx.state.form.curator = { ...ctx.state.form.curator, every: Number.isInteger(n) && n >= 0 ? Math.min(1000, n) : 0 };
    return ctx.rerender();
  },
  curFinal(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.curator = { ...ctx.state.form.curator, final: !!el.checked };
    return ctx.rerender();
  },
  curReset(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.curator = { ...ctx.state.form.curator, resetBefore: !!el.checked };
    return ctx.rerender();
  },
  agent(el, ctx) {
    const form = ctx.state.form;
    touchCustom(ctx);
    if (form.agent !== el.value) {
      form.agent = el.value;
      form.continueFrom = 'new';
    }
    return ctx.rerender();
  },
  operatorModel(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.operatorModel = el.value;
    return ctx.rerender();
  },
  judgeModel(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.judgeModel = el.value;
    return ctx.rerender();
  },
  operator(el, ctx) {
    ctx.state.form.continueFrom = el.value || 'new';
    return ctx.rerender();
  },
  title(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.title = el.value;
    return ctx.rerender();
  },
  repetitions(el, ctx) {
    touchCustom(ctx);
    const n = Number(el.value);
    ctx.state.form.repetitions = Number.isInteger(n) ? Math.max(1, Math.min(10, n)) : 1;
    return ctx.rerender();
  },
  retries(el, ctx) {
    touchCustom(ctx);
    const n = Number(el.value);
    ctx.state.form.retries = Number.isInteger(n) ? Math.max(0, Math.min(3, n)) : 1;
    return ctx.rerender();
  },
  limit(el, ctx) {
    touchCustom(ctx);
    const k = el.dataset.key;
    const n = Number(el.value);
    if (k && Number.isInteger(n) && n > 0) ctx.state.form.limits = { ...ctx.state.form.limits, [k]: n };
    return ctx.rerender();
  },
  metricsAll(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.metricsAll = !!el.checked;
    if (!el.checked && !ctx.state.form.metrics.length) {
      ctx.state.form.metrics = (ctx.state.refs?.dir.metrics ?? []).map((m) => m.id);
    }
    return ctx.rerender();
  },
  metricItem(el, ctx) {
    touchCustom(ctx);
    const id = el.dataset.id;
    const set = new Set(ctx.state.form.metrics);
    if (el.checked) set.add(id);
    else set.delete(id);
    ctx.state.form.metrics = [...set];
    return ctx.rerender();
  },
  startAt(el, ctx) {
    touchCustom(ctx);
    ctx.state.form.startAt = el.value;
    return ctx.rerender();
  },
  async mcpFile(el, ctx) {
    const f = el.files?.[0];
    if (!f) return;
    const text = await f.text();
    ctx.state.mcpTools = { name: f.name, text };
    (ctx.state.openIds ??= new Set()).add('setup-adv');
    return ctx.rerender();
  },
  clearMcp(el, ctx) {
    ctx.state.mcpTools = null;
    return ctx.rerender();
  },
  async reload(el, ctx) {
    const r = await post('/api/config/reload');
    const errors = r.issues.filter((i) => i.severity === 'error').length;
    toast(errors ? `Файлы перечитаны: ошибок ${errors}` : 'Файлы перечитаны: ошибок нет', errors > 0);
    return ctx.rerender();
  },
  async start(el, ctx) {
    const run = await post('/api/runs', buildPayload(ctx.state.form, ctx.state.mcpTools ?? null));
    ctx.state.mcpTools = null;
    toast(`Прогон #${run.id} поставлен в очередь`);
    ctx.navigate(`/runs/${run.id}`);
  },
  async startNext(el, ctx) {
    const form = ctx.state.form;
    const run = await post('/api/runs', buildPayload(form, ctx.state.mcpTools ?? null));
    ctx.state.mcpTools = null;
    touchCustom(ctx);
    form.title = '';
    form.continueFrom = String(run.id);
    toast(`Прогон #${run.id} поставлен в очередь — следующий продолжит его оператора`);
    return ctx.rerender();
  },
};
