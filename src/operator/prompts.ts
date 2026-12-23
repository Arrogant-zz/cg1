// Подсказки LLM-оператора и судьи: тексты — в prompts.yaml справочников, версии и схемы ответа — здесь. Версии сохраняются в снимке прогона (RUN-02).

/** Файл с текстами подсказок в каталоге справочников: ключ — версия подсказки, значение — текст. */
export const PROMPTS_FILE = 'prompts.yaml';

export const OPERATOR_PROMPT_VERSION = 'operator-v4';
/** Подсказка конца хода в проверяющей корзине. В версию входят её текст, схема ответа и текст напоминания стенда: правка любого из них — новая версия. */
export const OPERATOR_CHECK_PROMPT_VERSION = 'operator-check-v1';
export const JUDGE_PROMPT_VERSION = 'judge-v1';

export const OPERATOR_SCHEMA = {
  type: 'object',
  properties: {
    reply: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    confirmation: { anyOf: [{ type: 'string', enum: ['approve', 'reject'] }, { type: 'null' }] },
    correction: { type: 'boolean' },
    lessonId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    lessonNote: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    explanation: { type: 'boolean' },
    approval: { type: 'boolean' },
    finish: { type: 'boolean' },
    reason: { type: 'string' },
  },
  required: ['reply', 'confirmation', 'correction', 'lessonId', 'lessonNote', 'explanation', 'approval', 'finish', 'reason'],
  additionalProperties: false,
} as const;

// Конец хода в проверяющей корзине: оператор не пишет агенту реплику, а выбирает реакцию. В запросе к модели только факты кейса
// и журнал, без эталона, инструкции и уроков, а в схеме нет полей поправки, урока и одобрения: подсказать решение нечем.
export const OPERATOR_CHECK_SCHEMA = {
  type: 'object',
  properties: {
    reaction: { type: 'string', enum: ['answer', 'done', 'remind'] },
    reply: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    reason: { type: 'string' },
  },
  required: ['reaction', 'reply', 'reason'],
  additionalProperties: false,
} as const;

/**
 * Напоминание агенту в проверяющей корзине — текст стенда, один на все кейсы, решения и прогоны: LLM его не пишет и не меняет
 * (решение владельца от 11.11.2026). Инструменты, итоговое действие и эталон в нём не названы.
 */
export const CHECK_REMINDER = 'Обращение ведёте вы: действуйте так, как считаете верным. Подсказывать я не буду. Если не хватает данных — спросите. Если считаете работу законченной — так и скажите.';

export const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, passed: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['id', 'passed', 'reason'],
        additionalProperties: false,
      },
    },
    summary: { type: 'string' },
  },
  required: ['criteria', 'summary'],
  additionalProperties: false,
} as const;

// A_judge по документу аналитика: сравнение итогового текста с эталонным, несколько независимых прогонов, вердикт да/нет.
export const ANSWER_JUDGE_PROMPT_VERSION = 'answer-judge-v1';

/** Тексты подсказок из prompts.yaml. */
export interface Prompts {
  operator: string;
  operatorCheck: string;
  judge: string;
  answerJudge: string;
}

export const PROMPT_VERSIONS: Record<keyof Prompts, string> = {
  operator: OPERATOR_PROMPT_VERSION,
  operatorCheck: OPERATOR_CHECK_PROMPT_VERSION,
  judge: JUDGE_PROMPT_VERSION,
  answerJudge: ANSWER_JUDGE_PROMPT_VERSION,
};

export const ANSWER_JUDGE_SCHEMA = {
  type: 'object',
  properties: { match: { type: 'boolean' }, reason: { type: 'string' } },
  required: ['match', 'reason'],
  additionalProperties: false,
} as const;
