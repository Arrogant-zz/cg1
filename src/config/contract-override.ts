// Проверка совместимости и сборка подменённого файла MCP для конкретного прогона (решение владельца от 28.11.2026).
// Принимает полную копию contracts/tools.json или чистый список инструментов (массив, { tools }, ответ tools/list).
// Запрещает структурные изменения, способные сломать заглушки, проверки и метрики; допускает правки описаний, аннотаций,
// порядка и выключение инструментов.
import YAML, { LineCounter, isNode } from 'yaml';
import { DEFAULT_ERRORS } from './loader.js';
import { mcpPart } from './tools-import.js';
import type { ContractDef, Issue, McpOverrideDiff, McpToolsOverride, ToolDef } from './types.js';
import { isPlainObject, plural, shortHash, stableStringify } from '../util/core.js';

/** Описательные поля в узле JSON Schema, которые безопасно менять для экспериментов с формулировками. */
const SCHEMA_DOC_KEYS = new Set(['description', 'title', 'examples']);
/** Словари «имя → узел схемы»: ключи внутри них — имена свойств или определений, они проверяются строго. */
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
/** Вложенные одиночные узлы JSON Schema. */
const SCHEMA_SUB_KEYS = new Set(['items', 'additionalItems', 'contains', 'not', 'if', 'then', 'else', 'propertyNames']);
/** Массивы узлов JSON Schema. */
const SCHEMA_ARR_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);

const TOP_KEYS = new Set(['version', 'conditional', 'note', 'result', 'errors', 'startMessage', 'tools', 'nextCursor']);
const TOOL_KEYS = new Set([
  'name',
  'title',
  'description',
  'inputSchema',
  'outputSchema',
  'annotations',
  '_meta',
  'requiresConfirmation',
  'kind',
  'enabled',
  'terminal',
]);

interface ParsedOverride {
  file: string;
  data: unknown;
  doc?: YAML.Document.Parsed;
  lc?: LineCounter;
}

export interface AppliedMcpOverride {
  contract: ContractDef | null;
  diff: McpOverrideDiff | null;
  issues: Issue[];
}

function fieldFromPath(p: (string | number)[]): string {
  let s = '';
  for (const part of p) {
    if (typeof part === 'number' || /^\d+$/.test(String(part))) s += `[${part}]`;
    else s += s ? `.${part}` : String(part);
  }
  return s || '(корень)';
}

function lineOf(p: ParsedOverride, path: (string | number)[]): number | undefined {
  if (!p.doc || !p.lc) return undefined;
  for (let n = path.length; n >= 0; n--) {
    const node = p.doc.getIn(
      path.slice(0, n).map((x) => (typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : x)),
      true,
    );
    if (isNode(node) && node.range) return p.lc.linePos(node.range[0]).line;
  }
  return undefined;
}

function parseJsonWithLines(file: string, text: string, issues: Issue[]): ParsedOverride | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e: any) {
    issues.push({ severity: 'error', file, reason: `Некорректный JSON: ${e?.message ?? e}`, action: 'Исправьте синтаксис файла' });
    return null;
  }
  const lc = new LineCounter();
  const doc = YAML.parseDocument(text, { lineCounter: lc, prettyErrors: false });
  return doc.errors.length ? { file, data } : { file, data, doc, lc };
}

/** Нормализация массива required как отсортированного множества; null — не массив строк. */
function normRequired(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
  return [...new Set(v)].sort();
}

/** Нормализация terminal из сырого JSON инструмента; undefined — некорректное значение. */
function normTerminal(v: unknown): { when: Record<string, unknown> | null } | null | undefined {
  if (v === false) return null;
  if (v === true) return { when: null };
  if (isPlainObject(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === 'when' && isPlainObject(v.when)) return { when: v.when };
  }
  return undefined;
}

/**
 * Структурная сверка двух узлов JSON Schema. Описательные поля узла (description, title, examples) разрешено менять,
 * при этом ключи внутри словарей properties / patternProperties / $defs / definitions — это имена аргументов или
 * определений, и они обязаны совпадать 1-в-1 (даже если аргумент назван description или title).
 */
function compareSchemaNode(
  p: ParsedOverride,
  toolName: string,
  baseNode: unknown,
  incNode: unknown,
  at: (string | number)[],
  argPath: string,
  issues: Issue[],
  changedFields: Set<string>,
): void {
  const err = (path: (string | number)[], reason: string) =>
    issues.push({
      severity: 'error',
      file: p.file,
      field: fieldFromPath(path),
      line: lineOf(p, path),
      reason: `Инструмент «${toolName}»: ${reason}`,
      action: 'Сохраните структуру аргументов как в базовом contracts/tools.json — менять можно только описания, заголовки и примеры',
    });

  if (!isPlainObject(baseNode) || !isPlainObject(incNode)) {
    if (stableStringify(baseNode) !== stableStringify(incNode)) {
      err(at, `изменилась структура схемы${argPath ? ` для «${argPath}»` : ''}`);
    }
    return;
  }

  for (const dk of SCHEMA_DOC_KEYS) {
    if (Object.hasOwn(incNode, dk)) {
      const val = incNode[dk];
      if ((dk === 'description' || dk === 'title') && typeof val !== 'string') {
        err([...at, dk], `поле «${dk}» в схеме должно быть строкой`);
      } else if (dk === 'examples' && !Array.isArray(val)) {
        err([...at, dk], 'поле «examples» в схеме должно быть массивом');
      }
    }
    if (stableStringify(baseNode[dk]) !== stableStringify(incNode[dk])) {
      changedFields.add(argPath ? `inputSchema.${argPath}` : 'inputSchema');
    }
  }

  // required сравнивается без учёта порядка; отсутствие required и пустой required: [] равнозначны.
  if (Object.hasOwn(baseNode, 'required') || Object.hasOwn(incNode, 'required')) {
    const br = normRequired(baseNode.required);
    const ir = normRequired(incNode.required);
    if (ir === null) {
      err([...at, 'required'], 'поле «required» должно быть массивом строк');
    } else if (br !== null && stableStringify(br) !== stableStringify(ir)) {
      const removed = br.filter((x) => !ir.includes(x));
      const added = ir.filter((x) => !br.includes(x));
      const parts: string[] = [];
      if (removed.length) parts.push(`убраны: ${removed.join(', ')}`);
      if (added.length) parts.push(`добавлены: ${added.join(', ')}`);
      err([...at, 'required'], `изменился список обязательных полей required (${parts.join('; ')})`);
    }
  }

  // Словари свойств и определений: набор ключей обязан совпадать полностью.
  for (const mk of SCHEMA_MAP_KEYS) {
    const hasB = Object.hasOwn(baseNode, mk);
    const hasI = Object.hasOwn(incNode, mk);
    if (!hasB && !hasI) continue;
    const bm = hasB ? baseNode[mk] : {};
    const im = hasI ? incNode[mk] : {};
    if (!isPlainObject(bm) || !isPlainObject(im)) {
      if (stableStringify(bm) !== stableStringify(im)) err([...at, mk], `поле «${mk}» должно быть объектом`);
      continue;
    }
    const bKeys = Object.keys(bm);
    const iKeys = Object.keys(im);
    for (const k of bKeys) {
      if (!Object.hasOwn(im, k)) err([...at, mk], `удалено поле «${k}» из ${mk}${argPath ? ` (${argPath})` : ''}`);
    }
    for (const k of iKeys) {
      if (!Object.hasOwn(bm, k)) err([...at, mk, k], `добавлено неизвестное поле «${k}» в ${mk}${argPath ? ` (${argPath})` : ''}`);
    }
    for (const k of bKeys) {
      if (!Object.hasOwn(im, k)) continue;
      const nextArg = mk === 'properties' ? (argPath ? `${argPath}.${k}` : k) : argPath;
      compareSchemaNode(p, toolName, bm[k], im[k], [...at, mk, k], nextArg, issues, changedFields);
    }
  }

  // Одиночные вложенные узлы схемы (включая items).
  for (const sk of SCHEMA_SUB_KEYS) {
    const hasB = Object.hasOwn(baseNode, sk);
    const hasI = Object.hasOwn(incNode, sk);
    if (!hasB && !hasI) continue;
    const bv = baseNode[sk];
    const iv = incNode[sk];
    if (hasB !== hasI) {
      err([...at, sk], `${hasI ? 'добавлено' : 'удалено'} структурное поле «${sk}»`);
      continue;
    }
    if (Array.isArray(bv) && Array.isArray(iv)) {
      if (bv.length !== iv.length) {
        err([...at, sk], `изменилась длина кортежа «${sk}» (${bv.length} → ${iv.length})`);
      } else {
        for (let i = 0; i < bv.length; i++) compareSchemaNode(p, toolName, bv[i], iv[i], [...at, sk, i], argPath, issues, changedFields);
      }
      continue;
    }
    const nextArg = sk === 'items' && argPath ? `${argPath}[]` : argPath;
    compareSchemaNode(p, toolName, bv, iv, [...at, sk], nextArg, issues, changedFields);
  }

  // additionalProperties: может быть булевым или узлом схемы.
  if (Object.hasOwn(baseNode, 'additionalProperties') || Object.hasOwn(incNode, 'additionalProperties')) {
    const bv = baseNode.additionalProperties;
    const iv = incNode.additionalProperties;
    if (isPlainObject(bv) && isPlainObject(iv)) {
      compareSchemaNode(p, toolName, bv, iv, [...at, 'additionalProperties'], argPath, issues, changedFields);
    } else if (stableStringify(bv) !== stableStringify(iv)) {
      err([...at, 'additionalProperties'], `изменилось поле «additionalProperties» (${JSON.stringify(bv)} → ${JSON.stringify(iv)})`);
    }
  }

  // Комбинаторы (anyOf, oneOf, allOf, prefixItems).
  for (const ak of SCHEMA_ARR_KEYS) {
    const hasB = Object.hasOwn(baseNode, ak);
    const hasI = Object.hasOwn(incNode, ak);
    if (!hasB && !hasI) continue;
    const bv = baseNode[ak];
    const iv = incNode[ak];
    if (!Array.isArray(bv) || !Array.isArray(iv)) {
      err([...at, ak], `изменилось структурное поле «${ak}»`);
      continue;
    }
    if (bv.length !== iv.length) {
      err([...at, ak], `изменилось число вариантов «${ak}» (${bv.length} → ${iv.length})`);
      continue;
    }
    for (let i = 0; i < bv.length; i++) {
      compareSchemaNode(p, toolName, bv[i], iv[i], [...at, ak, i], argPath, issues, changedFields);
    }
  }

  // Все остальные структурные ключевые слова (type, enum, const, format, pattern, minimum, maximum и др.).
  const handled = new Set([...SCHEMA_DOC_KEYS, 'required', ...SCHEMA_MAP_KEYS, ...SCHEMA_SUB_KEYS, 'additionalProperties', ...SCHEMA_ARR_KEYS]);
  const otherKeys = new Set([...Object.keys(baseNode), ...Object.keys(incNode)].filter((k) => !handled.has(k)));
  for (const k of otherKeys) {
    const bv = baseNode[k];
    const iv = incNode[k];
    if (stableStringify(bv) === stableStringify(iv)) continue;
    if (k === 'type') {
      err([...at, k], `изменился тип${argPath ? ` аргумента «${argPath}»` : ''} (${JSON.stringify(bv)} → ${JSON.stringify(iv)})`);
    } else {
      err([...at, k], `изменилось структурное поле «${k}»${argPath ? ` аргумента «${argPath}»` : ''}`);
    }
  }
}

/** Рекурсивный сбор путей описательных отличий между двумя JSON Schema (для diffContracts). */
function collectSchemaDiffs(a: unknown, b: unknown, prefix: string, argPath: string, out: Set<string>): void {
  if (!isPlainObject(a) || !isPlainObject(b)) {
    if (stableStringify(a) !== stableStringify(b)) out.add(argPath ? `${prefix}.${argPath}` : prefix);
    return;
  }
  for (const dk of SCHEMA_DOC_KEYS) {
    if (stableStringify(a[dk]) !== stableStringify(b[dk])) out.add(argPath ? `${prefix}.${argPath}` : prefix);
  }
  for (const mk of SCHEMA_MAP_KEYS) {
    const am = isPlainObject(a[mk]) ? a[mk] : null;
    const bm = isPlainObject(b[mk]) ? b[mk] : null;
    if (!am && !bm) continue;
    const keys = new Set([...Object.keys(am ?? {}), ...Object.keys(bm ?? {})]);
    for (const k of keys) {
      const nextArg = mk === 'properties' ? (argPath ? `${argPath}.${k}` : k) : argPath;
      collectSchemaDiffs(am?.[k], bm?.[k], prefix, nextArg, out);
    }
  }
  for (const sk of SCHEMA_SUB_KEYS) {
    if (a[sk] === undefined && b[sk] === undefined) continue;
    const nextArg = sk === 'items' && argPath ? `${argPath}[]` : argPath;
    collectSchemaDiffs(a[sk], b[sk], prefix, nextArg, out);
  }
  if (a.additionalProperties !== undefined || b.additionalProperties !== undefined) {
    if (isPlainObject(a.additionalProperties) && isPlainObject(b.additionalProperties)) {
      collectSchemaDiffs(a.additionalProperties, b.additionalProperties, prefix, argPath, out);
    } else if (stableStringify(a.additionalProperties) !== stableStringify(b.additionalProperties)) {
      out.add(argPath ? `${prefix}.${argPath}` : prefix);
    }
  }
  for (const ak of SCHEMA_ARR_KEYS) {
    const av = Array.isArray(a[ak]) ? a[ak] : [];
    const bv = Array.isArray(b[ak]) ? b[ak] : [];
    const n = Math.max(av.length, bv.length);
    for (let i = 0; i < n; i++) collectSchemaDiffs(av[i], bv[i], prefix, argPath, out);
  }
  const handled = new Set([...SCHEMA_DOC_KEYS, 'required', ...SCHEMA_MAP_KEYS, ...SCHEMA_SUB_KEYS, 'additionalProperties', ...SCHEMA_ARR_KEYS]);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)].filter((x) => !handled.has(x)))) {
    if (stableStringify(a[k]) !== stableStringify(b[k])) out.add(argPath ? `${prefix}.${argPath}` : prefix);
  }
  if (stableStringify(normRequired(a.required)) !== stableStringify(normRequired(b.required))) {
    out.add(argPath ? `${prefix}.${argPath}` : prefix);
  }
}

/** Сравнение двух наборов инструментов (например, базового и подменённого, либо двух снимков A и B). */
export function diffToolLists(aTools: ToolDef[], bTools: ToolDef[]): McpOverrideDiff {
  const byA = new Map(aTools.map((t) => [t.name, t]));
  const byB = new Map(bTools.map((t) => [t.name, t]));
  const changedTools: { name: string; fields: string[] }[] = [];
  const disabled: string[] = [];
  const enabled: string[] = [];

  for (const name of new Set([...byA.keys(), ...byB.keys()])) {
    const a = byA.get(name);
    const b = byB.get(name);
    if (!a && b) {
      if (b.enabled) enabled.push(name);
      continue;
    }
    if (a && !b) {
      if (a.enabled) disabled.push(name);
      continue;
    }
    if (!a || !b) continue;
    if (a.enabled && !b.enabled) disabled.push(name);
    else if (!a.enabled && b.enabled) enabled.push(name);

    const fields = new Set<string>();
    if (a.description !== b.description) fields.add('description');
    if (stableStringify(a.listed.title) !== stableStringify(b.listed.title)) fields.add('title');
    if (stableStringify(a.listed.annotations) !== stableStringify(b.listed.annotations)) fields.add('annotations');
    collectSchemaDiffs(a.inputSchema, b.inputSchema, 'inputSchema', '', fields);
    if (a.listed.outputSchema !== undefined || b.listed.outputSchema !== undefined) {
      collectSchemaDiffs(a.listed.outputSchema, b.listed.outputSchema, 'outputSchema', '', fields);
    }
    if (stableStringify(a.listed._meta) !== stableStringify(b.listed._meta)) fields.add('_meta');
    if (fields.size) changedTools.push({ name, fields: [...fields] });
  }

  // Порядок сравнивается по инструментам, включённым в обоих контрактах: само по себе выключение тула не считается перестановкой.
  const enabledInBoth = new Set(aTools.filter((t) => t.enabled && byB.get(t.name)?.enabled).map((t) => t.name));
  const orderA = aTools.filter((t) => enabledInBoth.has(t.name)).map((t) => t.name);
  const orderB = bTools.filter((t) => enabledInBoth.has(t.name)).map((t) => t.name);
  const reordered = orderA.some((n, i) => orderB[i] !== n);
  const identical = !changedTools.length && !disabled.length && !enabled.length && !reordered;
  return { changedTools, disabled, enabled, reordered, identical };
}

/** Прямое сравнение двух JSON-файлов contracts/tools.json из снимков прогонов A и B. */
export function diffContractTexts(textA: string, textB: string): McpOverrideDiff | null {
  try {
    const a = JSON.parse(textA);
    const b = JSON.parse(textB);
    const toList = (raw: any): ToolDef[] | null => {
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.tools) ? raw.tools : null;
      if (!Array.isArray(list)) return null;
      return list
        .filter((t: any) => isPlainObject(t) && typeof t.name === 'string')
        .map((t: any) => ({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema: isPlainObject(t.inputSchema) ? t.inputSchema : {},
          listed: mcpPart(t),
          requiresConfirmation: !!t.requiresConfirmation,
          kind: t.kind === 'action' ? 'action' : 'info',
          enabled: t.enabled !== false,
          terminal: null,
        }));
    };
    const la = toList(a);
    const lb = toList(b);
    return la && lb ? diffToolLists(la, lb) : null;
  } catch {
    return null;
  }
}

/** Короткая подпись поля для показа пользователю: «inputSchema.request.comment» → «request.comment». */
function shortField(f: string): string {
  if (f === 'description') return 'описание';
  if (f === 'title') return 'заголовок';
  if (f === 'annotations') return 'аннотации';
  if (f === 'inputSchema') return 'схема аргументов';
  if (f.startsWith('inputSchema.')) return f.slice('inputSchema.'.length);
  return f;
}

/** Человекочитаемые строки сводки различий для предпросмотра, страницы прогона, CLI и сравнения. */
export function formatOverrideDiff(diff: McpOverrideDiff): string[] {
  if (diff.identical) return ['Отличий от базового контракта нет'];
  const lines: string[] = [];
  if (diff.changedTools.length) {
    const n = diff.changedTools.length;
    const shown = diff.changedTools
      .slice(0, 8)
      .map((c) => `${c.name} (${c.fields.map(shortField).join(', ')})`)
      .join(', ');
    const more = n > 8 ? ` и ещё ${n - 8}` : '';
    lines.push(`Изменены описания у ${n} ${plural(n, 'инструмента', 'инструментов', 'инструментов')}: ${shown}${more}`);
  }
  if (diff.disabled.length) {
    const shown = diff.disabled.slice(0, 8).join(', ');
    const more = diff.disabled.length > 8 ? ` и ещё ${diff.disabled.length - 8}` : '';
    lines.push(`Выключены (${diff.disabled.length}): ${shown}${more}`);
  }
  if (diff.enabled.length) {
    const shown = diff.enabled.slice(0, 8).join(', ');
    const more = diff.enabled.length > 8 ? ` и ещё ${diff.enabled.length - 8}` : '';
    lines.push(`Включены (${diff.enabled.length}): ${shown}${more}`);
  }
  if (diff.reordered) lines.push('Изменён порядок инструментов');
  return lines;
}

/** Сериализация итогового контракта в валидный contracts/tools.json для сохранения в snapshot/. */
function serializeContract(
  base: ContractDef,
  tools: ToolDef[],
  meta: { version: string; conditional: boolean; note?: string },
): string {
  const out: Record<string, unknown> = {
    version: meta.version,
    conditional: meta.conditional,
    ...(meta.note !== undefined ? { note: meta.note } : {}),
    result: { mode: base.resultMode },
    errors: { ...base.errors },
    startMessage: base.startMessage.file,
    tools: tools.map((t) => {
      const obj: Record<string, unknown> = { ...t.listed };
      obj.kind = t.kind;
      if (t.requiresConfirmation) obj.requiresConfirmation = true;
      if (!t.enabled) obj.enabled = false;
      if (t.terminal) obj.terminal = t.terminal.when ? { when: t.terminal.when } : true;
      return obj;
    }),
  };
  return JSON.stringify(out, null, 2) + '\n';
}

/**
 * Проверяет подменённый JSON-файл MCP против базового контракта и собирает итоговый ContractDef.
 * При любой ошибке совместимости возвращает contract: null и список Issue с указанием инструмента, поля и строки.
 */
export function applyMcpToolsOverride(base: ContractDef, override: McpToolsOverride): AppliedMcpOverride {
  const issues: Issue[] = [];
  const p = parseJsonWithLines(override.name, override.text, issues);
  if (!p) return { contract: null, diff: null, issues };

  const err = (at: (string | number)[], reason: string, action?: string) =>
    issues.push({ severity: 'error', file: p.file, field: fieldFromPath(at), line: lineOf(p, at), reason, action });
  const warn = (at: (string | number)[], reason: string) =>
    issues.push({ severity: 'warning', file: p.file, field: fieldFromPath(at), line: lineOf(p, at), reason });

  let incomingTools: unknown[];
  let toolsPath: (string | number)[];
  let version = base.version;
  let conditional = base.conditional;
  let note: string | undefined;

  if (Array.isArray(p.data)) {
    incomingTools = p.data;
    toolsPath = [];
  } else if (isPlainObject(p.data) && isPlainObject(p.data.result) && Array.isArray(p.data.result.tools)) {
    // Сырой ответ JSON-RPC tools/list: { jsonrpc: "2.0", id: ..., result: { tools: [...] } }.
    incomingTools = p.data.result.tools;
    toolsPath = ['result', 'tools'];
  } else if (isPlainObject(p.data) && Array.isArray(p.data.tools)) {
    const d = p.data;
    incomingTools = d.tools;
    toolsPath = ['tools'];
    for (const k of Object.keys(d)) {
      if (!TOP_KEYS.has(k)) warn([k], `Неизвестное поле «${k}» — будет проигнорировано`);
    }
    if (d.version !== undefined) {
      if (typeof d.version !== 'string') err(['version'], 'Ожидалась строка');
      else version = d.version;
    }
    if (d.conditional !== undefined) {
      if (typeof d.conditional !== 'boolean') err(['conditional'], 'Ожидалось логическое значение');
      else conditional = d.conditional;
    }
    if (d.note !== undefined) {
      if (typeof d.note !== 'string') err(['note'], 'Ожидалась строка');
      else note = d.note;
    }
    if (d.result !== undefined) {
      if (!isPlainObject(d.result)) err(['result'], 'Ожидался объект { mode }');
      else {
        for (const k of Object.keys(d.result)) if (k !== 'mode') warn(['result', k], `Неизвестное поле «${k}» — будет проигнорировано`);
        if (d.result.mode !== undefined && d.result.mode !== base.resultMode) {
          err(['result', 'mode'], `Нельзя менять result.mode в подменённом файле MCP («${base.resultMode}» → «${String(d.result.mode)}»)`, 'Уберите изменение result.mode или оставьте значение как в базовом контракте');
        }
      }
    }
    if (d.startMessage !== undefined) {
      if (typeof d.startMessage !== 'string') err(['startMessage'], 'Ожидалась строка');
      else if (d.startMessage !== base.startMessage.file) {
        err(['startMessage'], `Нельзя менять startMessage в подменённом файле MCP («${base.startMessage.file}» → «${d.startMessage}»)`, 'Оставьте startMessage как в базовом контракте');
      }
    }
    if (d.errors !== undefined) {
      if (!isPlainObject(d.errors)) err(['errors'], 'Ожидался объект с текстами ошибок');
      else {
        for (const [k, v] of Object.entries(d.errors)) {
          if (!Object.hasOwn(DEFAULT_ERRORS, k)) {
            warn(['errors', k], `Неизвестное поле «${k}» в errors — будет проигнорировано`);
            continue;
          }
          if (typeof v !== 'string') {
            err(['errors', k], 'Ожидалась строка');
          } else if (v !== base.errors[k as keyof ContractDef['errors']]) {
            err(['errors', k], `Нельзя менять текст ошибки errors.${k} в подменённом файле MCP`, 'Оставьте тексты errors как в базовом контракте');
          }
        }
      }
    }
  } else {
    err([], 'В файле нет списка инструментов: ожидается копия contracts/tools.json, объект { tools: [...] }, ответ tools/list или массив инструментов', 'Проверьте структуру JSON-файла');
    return { contract: null, diff: null, issues };
  }

  const baseByName = new Map(base.tools.map((t) => [t.name, t]));
  const seen = new Set<string>();
  const built: ToolDef[] = [];

  for (let i = 0; i < incomingTools.length; i++) {
    const raw = incomingTools[i];
    const tPath = [...toolsPath, i];
    if (!isPlainObject(raw)) {
      err(tPath, 'Элемент списка инструментов должен быть объектом');
      continue;
    }
    if (typeof raw.name !== 'string' || !raw.name.trim()) {
      err([...tPath, 'name'], 'Нет обязательного строкового поля «name»');
      continue;
    }
    const name = raw.name;
    if (seen.has(name)) {
      err([...tPath, 'name'], `Инструмент «${name}» указан дважды`);
      continue;
    }
    seen.add(name);
    const baseTool = baseByName.get(name);
    if (!baseTool) {
      err([...tPath, 'name'], `Инструмента «${name}» нет в базовом contracts/tools.json: заглушки и проверки его не знают`, 'Уберите неизвестный инструмент или верните прежнее имя');
      continue;
    }

    for (const k of Object.keys(raw)) {
      if (!TOOL_KEYS.has(k)) warn([...tPath, k], `Неизвестное поле «${k}» у инструмента «${name}» — будет проигнорировано`);
    }
    if (typeof raw.description !== 'string') err([...tPath, 'description'], `Инструмент «${name}»: поле «description» должно быть строкой`);
    if (!isPlainObject(raw.inputSchema)) err([...tPath, 'inputSchema'], `Инструмент «${name}»: поле «inputSchema» должно быть объектом`);
    if (raw.title !== undefined && typeof raw.title !== 'string') err([...tPath, 'title'], `Инструмент «${name}»: поле «title» должно быть строкой`);
    if (raw.annotations !== undefined && !isPlainObject(raw.annotations)) err([...tPath, 'annotations'], `Инструмент «${name}»: поле «annotations» должно быть объектом`);
    if (raw.outputSchema !== undefined && !isPlainObject(raw.outputSchema)) err([...tPath, 'outputSchema'], `Инструмент «${name}»: поле «outputSchema» должно быть объектом`);
    if (raw._meta !== undefined && !isPlainObject(raw._meta)) err([...tPath, '_meta'], `Инструмент «${name}»: поле «_meta» должно быть объектом`);

    // Пометки ClawGym, влияющие на механику стенда, менять запрещено; если их нет — наследуем из базового контракта.
    if (raw.requiresConfirmation !== undefined) {
      if (typeof raw.requiresConfirmation !== 'boolean') err([...tPath, 'requiresConfirmation'], `Инструмент «${name}»: requiresConfirmation должно быть логическим значением`);
      else if (raw.requiresConfirmation !== baseTool.requiresConfirmation) {
        err([...tPath, 'requiresConfirmation'], `Инструмент «${name}»: нельзя менять requiresConfirmation (${baseTool.requiresConfirmation} → ${raw.requiresConfirmation})`, 'Оставьте пометки стенда как в базовом контракте');
      }
    }
    if (raw.kind !== undefined) {
      if (raw.kind !== 'info' && raw.kind !== 'action') err([...tPath, 'kind'], `Инструмент «${name}»: допустимые значения kind — info, action`);
      else if (raw.kind !== baseTool.kind) {
        err([...tPath, 'kind'], `Инструмент «${name}»: нельзя менять kind (${baseTool.kind} → ${raw.kind})`, 'Оставьте пометки стенда как в базовом контракте');
      }
    }
    if (raw.terminal !== undefined) {
      const nt = normTerminal(raw.terminal);
      if (nt === undefined) err([...tPath, 'terminal'], `Инструмент «${name}»: некорректное значение terminal`);
      else if (stableStringify(nt) !== stableStringify(baseTool.terminal)) {
        err([...tPath, 'terminal'], `Инструмент «${name}»: нельзя менять правило terminal в подменённом файле MCP`, 'Оставьте terminal как в базовом контракте');
      }
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      err([...tPath, 'enabled'], `Инструмент «${name}»: поле «enabled» должно быть логическим значением`);
    }

    // Сверка _meta и outputSchema.
    const baseMeta = baseTool.listed._meta;
    if ((baseMeta !== undefined || raw._meta !== undefined) && stableStringify(baseMeta) !== stableStringify(raw._meta)) {
      err([...tPath, '_meta'], `Инструмент «${name}»: нельзя менять поле «_meta»`);
    }
    const baseOut = baseTool.listed.outputSchema;
    if (baseOut === undefined && raw.outputSchema !== undefined) {
      err([...tPath, 'outputSchema'], `Инструмент «${name}»: нельзя добавлять outputSchema`);
    } else if (baseOut !== undefined && raw.outputSchema === undefined) {
      err([...tPath, 'outputSchema'], `Инструмент «${name}»: нельзя удалять outputSchema`);
    } else if (baseOut !== undefined && isPlainObject(raw.outputSchema)) {
      compareSchemaNode(p, name, baseOut, raw.outputSchema, [...tPath, 'outputSchema'], '', issues, new Set());
    }

    // Сверка inputSchema по белому списку описательных полей.
    if (isPlainObject(raw.inputSchema)) {
      compareSchemaNode(p, name, baseTool.inputSchema, raw.inputSchema, [...tPath, 'inputSchema'], '', issues, new Set());
    }

    // Собираем MCP-часть только из известных MCP-полей (неизвестные уже помечены предупреждением и игнорируются).
    const cleanTool: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) if (TOOL_KEYS.has(k)) cleanTool[k] = v;
    built.push({
      name,
      description: typeof raw.description === 'string' ? raw.description : baseTool.description,
      inputSchema: isPlainObject(raw.inputSchema) ? raw.inputSchema : baseTool.inputSchema,
      listed: mcpPart(cleanTool),
      requiresConfirmation: baseTool.requiresConfirmation,
      kind: baseTool.kind,
      enabled: raw.enabled !== false,
      terminal: baseTool.terminal,
    });
  }

  // Инструменты базового контракта, которых не было в загруженном файле, сохраняем с enabled: false:
  // агент не увидит их в tools/list, журнал отметит случайный вызов как «выключен в контракте», а стартовое сообщение не сломается.
  for (const baseTool of base.tools) {
    if (!seen.has(baseTool.name)) built.push({ ...baseTool, enabled: false });
  }

  if (issues.some((i) => i.severity === 'error')) return { contract: null, diff: null, issues };

  const diff = diffToolLists(base.tools, built);
  if (diff.identical) {
    issues.push({
      severity: 'warning',
      file: p.file,
      reason: 'Подложенный файл MCP не отличается от базового contracts/tools.json',
    });
  }

  const text = serializeContract(base, built, { version, conditional, note });
  const contract: ContractDef = {
    ...base,
    source: { file: base.source.file, hash: shortHash(text), text },
    version,
    conditional,
    tools: built,
  };
  return { contract, diff, issues };
}
