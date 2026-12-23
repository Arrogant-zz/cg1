// Экран «Прогоны»: что идёт сейчас, очередь, завершённые с баллом и успехом среди оценённых (RUN-03, RES-02).
import { html, icon, get, post, typeBadge, runStatus, fmtDate, fmtTime, fmtDur, since, plural, hint, mk, exchangeCard, toast, removeRun, scoreBox, SCORE_HINT } from '../lib.js';

export const title = 'Прогоны';

const bar = (cells, width) => html`<div class="bar"${width ? html` style="width: ${width}px"` : ''} aria-hidden="true">${cells.map((c) => html`<i class="${c}"></i>`)}</div>`;
/** Полоса прогона: у прогона с повторениями — блок на каждую линию с её номером слева, как вкладки «Повторение N» прогона. */
const lineBars = (lines, width) =>
  lines.length > 1 ? html`<div class="bar-lines" aria-hidden="true">${lines.map((cells, k) => html`<span>${k + 1}</span>${bar(cells, width)}`)}</div>` : bar(lines[0] ?? [], width);
const DONE = new Set(['ok', 'no', 'tech', 'na']);
/** Ход прогона с повторениями — по его полосе, чтобы подпись сходилась с отметками: сколько кейсов с исходом из всех. */
function linesProgress(lines) {
  const cells = lines.flat();
  return `Готово ${cells.filter((c) => DONE.has(c)).length} из ${cells.length} · повторений ${lines.length}`;
}

const runSource = (r) => r.configFile || `корзина ${r.basketId ?? '—'} · из интерфейса`;

function runningCard(r) {
  const p = r.progress;
  const phase = p.phase ? ` · ${p.phase}` : '';
  return html`<article class="card p24" style="display: flex; flex-direction: column; gap: 18px">
<div class="row" style="justify-content: space-between">${typeBadge(r.type)}${runStatus(r, r.startedAt ? fmtDur(since(r.startedAt)) : '')}</div>
<div class="col" style="gap: 4px"><a class="h3" href="/runs/${r.id}" style="text-decoration: none">#${r.id} ${r.title}</a><span class="cap mono">${runSource(r)}${r.mcpFile ? ` · MCP: ${r.mcpFile}` : ''}</span></div>
<div class="col" style="gap: 8px">
${lineBars(r.bars)}
<span class="sm t2">${r.bars.length > 1 ? linesProgress(r.bars) : `${p.pos ? `Решение ${p.pos} из ${p.total}` : `Готово ${p.done} из ${p.total}`}${phase}`}</span>
</div>
<dl class="kvs sm" style="grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px">
<dt>Тестовый оператор</dt><dd>${r.testOperator}</dd>
<dt>Модели</dt><dd>LLM-оператор ${r.models.operator ?? '—'} · оценка ${r.models.judge ?? '—'}</dd>
</dl>
<div class="row" style="margin-top: auto"><a class="btn" href="/runs/${r.id}" style="flex: 1">Открыть ход</a><button class="btn stop" type="button" data-action="stop" data-id="${r.id}">${icon('stop')}Остановить</button></div>
</article>`;
}

function queuedCard(r, ahead) {
  return html`<article class="soft p24" style="display: flex; flex-direction: column; gap: 18px">
<div class="row" style="justify-content: space-between">${typeBadge(r.type)}<span class="st"><span class="dot queue"></span>В очереди${r.startAt ? ` · старт ${fmtDate(r.startAt)}` : ''}</span></div>
<div class="col" style="gap: 4px"><a class="h3" href="/runs/${r.id}" style="text-decoration: none">#${r.id} ${r.title}</a><span class="cap mono">${runSource(r)}${r.mcpFile ? ` · MCP: ${r.mcpFile}` : ''}</span></div>
<span class="sm t2">${ahead.length ? `Начнётся после ${ahead.map((x) => `#${x.id}`).join(', ')} · ` : 'Ждёт свободную сессию агента · '}${r.progress.total} ${plural(r.progress.total, 'решение', 'решения', 'решений')}${r.type === 'checking' ? ' · capture и curator выключены' : ''}</span>
<span class="cap">Тестовый оператор: ${r.testOperator}</span>
<div class="row" style="margin-top: auto"><button class="btn ghost" type="button" style="margin-left: -18px" data-action="stop" data-id="${r.id}">Убрать из очереди</button></div>
</article>`;
}

function manualCard(m) {
  const pending = m.execution?.pending ?? [];
  const p = pending[0];
  const st = p ? html`<span class="st"><span class="dot live"></span>${p.kind === 'confirmation' ? 'Ждёт решения' : 'Ждёт ответа'}${p.deadline ? html` · <span data-deadline="${p.deadline}">—</span>` : ''}</span>` : m.busy ? html`<span class="st"><span class="dot live"></span>${m.busy}</span>` : html`<span class="st"><span class="dot done"></span>Ход агента завершён</span>`;
  return html`<article class="card p24" style="display: flex; flex-direction: column; gap: 18px">
<div class="row" style="justify-content: space-between"><span class="pill">${icon('user')}Ручной кейс</span>${st}</div>
<div class="col" style="gap: 4px"><a class="h3" href="/manual/${m.id}" style="text-decoration: none">${m.case.id} · ${m.case.title}</a><span class="cap">Ведёте вы${m.case.solutions ? '' : ' · у кейса нет автоматических решений'}</span></div>
${p ? html`<div class="tool ${p.kind === 'confirmation' ? 'wait' : 'miss'}" style="width: 100%"><div class="tool-h"><span class="nm">${p.tool}</span><span class="pill ${p.kind === 'confirmation' ? 'live' : 'na'}">${p.kind === 'confirmation' ? 'Подтверждение' : 'Нет заглушки'}</span></div></div>` : ''}
<dl class="kvs sm" style="grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px"><dt>Тестовый оператор</dt><dd>${m.senderMode === 'existing' ? 'существующий' : 'новый'} · <span class="mono" style="font-size: 12px">${m.senderId}</span></dd><dt>Агент</dt><dd>${m.agent.title}${m.agent.model ? ` · ${m.agent.model}` : ''}</dd></dl>
<div class="row" style="margin-top: auto"><a class="btn pri" href="/manual/${m.id}" style="flex: 1">Вернуться в чат</a></div>
</article>`;
}

/**
 * Колонка «Балл» таблицы «Завершённые»: балл прогона от 0 до 100 (docs/CONTRACTS.md, правило 30). У обучающего прогона под ним —
 * число поправок оператора за прогон: в балл они не входят. Без балла — прочерк, причина стоит рядом, в колонке успеха.
 */
function scoreCell(r) {
  const n = r.type === 'training' ? (r.corrections ?? null) : null;
  if (n === null) return scoreBox(r.score);
  return html`<div class="col" style="gap: 4px; align-items: flex-start">${scoreBox(r.score)}<span class="cap nw">${n} ${plural(n, 'поправка', 'поправки', 'поправок')}</span></div>`;
}

function outside(r) {
  const parts = [];
  if (r.status === 'stopped') return html`<span class="st"><span class="dot stop"></span>Остановлен${r.notStarted ? ` · ${r.notStarted} не начаты` : ''}</span>`;
  if (r.status === 'failed') return html`<span class="pill tech note">${icon('bolt')}${r.error ?? 'сбой стенда'}</span>`;
  if (r.tech) parts.push(html`<span class="pill tech">${icon('bolt')}${r.tech} ${plural(r.tech, 'технический сбой', 'технических сбоя', 'технических сбоев')}</span>`);
  if (r.notEvaluated) parts.push(html`<span class="pill na">${r.notEvaluated} не оценено</span>`);
  return parts.length ? html`<span class="row" style="gap: 6px">${parts}</span>` : html`<span class="t3">—</span>`;
}

function comparePair(done) {
  const checks = done.filter((r) => r.type === 'checking' && r.status === 'completed');
  for (let i = 0; i < checks.length; i++) {
    const b = checks[i];
    const a = checks.slice(i + 1).find((x) => x.configId !== b.configId || x.testOperator !== b.testOperator || (x.mcpFile ?? null) !== (b.mcpFile ?? null));
    if (a) return [a, b];
  }
  return null;
}

function standSection(status, traffic) {
  const entries = status.stand ?? [];
  if (!entries.length && !traffic.length) return '';
  return html`<section class="sec" aria-labelledby="stand-h">
<div class="sec-h"><h2 class="h2" id="stand-h">Журнал стенда</h2><span class="cap">События вне кейсов: вызовы MCP без привязки, сбои стенда</span></div>
${entries.length ? html`<div class="col" style="gap: 0">${entries.slice(0, 12).map((e) => html`<div class="okr">${mk(e.level === 'info' ? 'na' : 'tech')}<span>${e.message}${e.data?.httpId ? html` · <a href="#http-${e.data.httpId}" data-action="openUnbound" data-http="${e.data.httpId}">HTTP</a>` : ''}</span><span class="cap num">${fmtTime(e.ts)}</span></div>`)}</div>` : ''}
${traffic.length ? html`<details class="raw" id="mcp-unbound"><summary>MCP-запросы без привязки к кейсу · ${traffic.length}: initialize, tools/list и вызовы без известного x-task-id</summary><div class="col" style="gap: 8px; padding: 8px 0">${traffic.slice(0, 60).map((x) => exchangeCard(x, { live: true }))}</div></details>` : ''}
</section>`;
}

export async function render() {
  const [{ runs, manual }, status, traffic] = await Promise.all([get('/api/runs'), get('/api/status'), get('/api/mcp/traffic?unbound=1')]);
  const active = runs.filter((r) => r.status === 'running');
  const queued = runs.filter((r) => r.status === 'queued').sort((a, b) => a.id - b.id);
  const done = runs.filter((r) => !['running', 'queued'].includes(r.status));
  const pair = comparePair(done);
  const now = [...active.map(runningCard), ...manual.map(manualCard), ...queued.map((r, i) => queuedCard(r, [...active, ...queued.slice(0, i)]))];
  return html`<header class="ph">
<div class="ph-t"><h1 class="h1">Прогоны</h1><p class="lede">Прогоны выполняются по одному в порядке очереди. Ручные кейсы идут в свободных сессиях, когда нет прогона с подменённым MCP.</p></div>
<div class="ph-a"><a class="btn" href="/manual">${icon('chat')}Ручной кейс</a><a class="btn pri" href="/runs/new">${icon('play')}Запустить прогон</a></div>
</header>
<section class="sec" aria-labelledby="now-h">
<div class="sec-h"><h2 class="h2" id="now-h">Сейчас на стенде</h2><span class="cap">В одной сессии агента — один диалог за раз</span></div>
${now.length ? html`<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(330px, 100%), 1fr)); gap: 16px">${now}</div>` : html`<div class="empty">Сейчас на стенде ничего не выполняется. Соберите и запустите прогон или пройдите кейс вручную.</div>`}
</section>
<section class="sec" aria-labelledby="done-h">
<div class="sec-h"><h2 class="h2" id="done-h">Завершённые</h2>${pair ? html`<a class="btn" href="/compare?a=${pair[0].id}&b=${pair[1].id}">${icon('compare')}Сравнить #${pair[0].id} и #${pair[1].id}</a>` : ''}</div>
${done.length
    ? html`<div class="tw"><table class="tbl">
<thead><tr><th>Прогон</th><th>Тип</th><th>Тестовый оператор</th><th title="${SCORE_HINT}">Балл</th><th>Успех среди оценённых</th><th>Вне оценки</th><th class="r">Завершён</th><th aria-label="Удаление"></th></tr></thead>
<tbody>${done.map(
        (r) => html`<tr>
<td><a class="rl" href="/runs/${r.id}">#${r.id} ${r.title}</a><div class="cap mono">${runSource(r)}${r.mcpFile ? ` · MCP: ${r.mcpFile}` : ''}</div></td>
<td>${typeBadge(r.type)}</td>
<td class="t2">${r.testOperator}</td>
<td>${scoreCell(r)}</td>
<td>${r.success.evaluated ? html`<div class="col" style="gap: 6px"><span class="num m5">${r.success.passed} из ${r.success.evaluated}</span>${lineBars(r.bars, 128)}</div>` : html`<span class="pill na">нет оценённых</span>`}</td>
<td>${outside(r)}</td>
<td class="r nw num">${fmtDate(r.finishedAt)}</td>
<td class="r"><button class="btn ghost ib del" type="button" data-action="remove" data-id="${r.id}" data-title="${r.title}" aria-label="Удалить прогон #${r.id}" title="Удалить прогон">${icon('trash')}</button></td>
</tr>`,
      )}</tbody></table></div>`
    : html`<div class="empty">Завершённых прогонов пока нет.</div>`}
${hint('Успех считается среди оценённых кейсов. Технические сбои, неоценённые и не начатые кейсы показаны отдельно и не превращаются в неуспех агента. Балл — от 0 до 100 по тем же кейсам: 20 за пройденный кейс и до 80 за близость к эталону; от 80 он зелёный, ниже 40 — красный. Если оценены не все кейсы прогона, балл показан пунктиром без цвета.')}
</section>
${standSection(status, traffic)}`;
}

export const refreshOn = (msg) => (msg.type === 'run' && msg.topic === 'runs') || msg.type === 'manual' || msg.type === 'stand';

export const actions = {
  async remove(el, ctx) {
    if (await removeRun({ id: Number(el.dataset.id), title: el.dataset.title })) return ctx.rerender();
  },
  openUnbound(el, ctx) {
    (ctx.state.openIds ??= new Set()).add('mcp-unbound');
    ctx.state.focus = `http-${el.dataset.http}`;
    return ctx.rerender();
  },
  async stop(el, ctx) {
    await post(`/api/runs/${el.dataset.id}/stop`);
    toast('Остановка отправлена: новые кейсы не начнутся');
    ctx.rerender();
  },
};
