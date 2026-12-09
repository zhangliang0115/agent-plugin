/**
 * Form-mode elicitation (MCP 2026-07-28 `client/elicitation`) mapped to a
 * host-neutral question list and back. The question shape matches what a
 * host question service accepts (id, question, detail, header, options,
 * multiSelect); the answer shape is `{ answers: [{ id, selected, custom? }] }`.
 * The first question always asks whether to provide the data at all, so the
 * user can decline. @module
 */

/** A form elicitation request (`elicitation/create` params, form mode). */
export interface ElicitRequestParams {
  readonly mode?: 'form';
  readonly message: string;
  readonly requestedSchema: {
    readonly type: 'object';
    readonly properties: Readonly<Record<string, PrimitiveSchema>>;
    readonly required?: readonly string[];
  };
}

/** One field of a requested schema: string, number, integer, boolean, or enum (single or multi). */
export interface PrimitiveSchema {
  readonly type?: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  readonly title?: string;
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly enumNames?: readonly string[];
  readonly oneOf?: readonly { const: string; title?: string }[];
  readonly items?: { readonly enum?: readonly string[]; readonly anyOf?: readonly { const: string; title?: string }[] };
  readonly default?: unknown;
  readonly format?: string;
  readonly minimum?: number;
  readonly maximum?: number;
}

/** `ElicitResult`: accept carries content; decline and cancel carry none. */
export type ElicitResult =
  | { action: 'accept'; content: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' };

export interface QuestionOption { label: string; description?: string }

export interface Question {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: QuestionOption[];
  multiSelect?: boolean;
}

export interface QuestionAnswer {
  answers: { id: string; selected: string[]; custom?: string }[];
}

/** Id of the leading question that asks whether to provide the data. */
export const ACTION_QUESTION_ID = '__mcp_action';
const ACCEPT = '提供';
const DECLINE = '拒绝';
const YES = '是';
const NO = '否';

/**
 * Build the question list for one form elicitation.
 * @param server - host-assigned server label, shown so the user knows who asks.
 * @param request - elicitation params.
 */
export function elicitationToQuestions(server: string, request: ElicitRequestParams): Question[] {
  const required = new Set(request.requestedSchema.required ?? []);
  const questions: Question[] = [{
    id: ACTION_QUESTION_ID,
    header: `MCP ${server}`,
    question: `MCP 服务器 ${server} 请求提供信息：${request.message}`,
    detail: '选「拒绝」则不提供任何内容。',
    options: [{ label: ACCEPT, description: '填写下面的字段并发送给服务器' }, { label: DECLINE, description: '不提供' }],
  }];
  for (const [key, schema] of Object.entries(request.requestedSchema.properties)) {
    const title = schema.title ?? key;
    const q: Question = {
      id: key,
      header: title,
      question: `${title}${required.has(key) ? '（必填）' : ''}`,
    };
    const detail = [schema.description, schema.format === undefined ? undefined : `格式：${schema.format}`, hint(schema)]
      .filter((s): s is string => s !== undefined && s !== '').join('；');
    if (detail !== '') q.detail = detail;
    const choices = choicesOf(schema);
    if (choices !== undefined) {
      q.options = choices.map((c) => ({ label: c.label }));
      if (schema.type === 'array') q.multiSelect = true;
    } else if (schema.type === 'boolean') {
      q.options = [{ label: YES }, { label: NO }];
    }
    questions.push(q);
  }
  return questions;
}

/**
 * Turn the user's answers into an `ElicitResult`. Fields left empty fall
 * back to the schema default; values that do not fit the field type are dropped.
 * @param request - the elicitation the questions were built from.
 * @param answer - answers keyed by question id.
 */
export function answersToElicitResult(request: ElicitRequestParams, answer: QuestionAnswer): ElicitResult {
  const byId = new Map(answer.answers.map((a) => [a.id, a]));
  const action = byId.get(ACTION_QUESTION_ID);
  if (action !== undefined && action.selected.includes(DECLINE)) return { action: 'decline' };
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const [key, schema] of Object.entries(request.requestedSchema.properties)) {
    const value = fieldValue(schema, byId.get(key));
    if (value !== undefined) content[key] = value;
    else if (schema.default !== undefined && isContentValue(schema.default)) content[key] = schema.default;
  }
  return { action: 'accept', content };
}

function fieldValue(schema: PrimitiveSchema, a: { selected: string[]; custom?: string } | undefined): string | number | boolean | string[] | undefined {
  if (a === undefined) return undefined;
  const custom = a.custom?.trim();
  const choices = choicesOf(schema);
  if (choices !== undefined) {
    const values = a.selected.map((label) => choices.find((c) => c.label === label)?.value).filter((v): v is string => v !== undefined);
    if (schema.type === 'array') return values.length > 0 ? values : undefined;
    if (values[0] !== undefined) return values[0];
    return custom !== undefined && choices.some((c) => c.value === custom) ? custom : undefined;
  }
  if (schema.type === 'boolean') {
    if (a.selected.includes(YES)) return true;
    if (a.selected.includes(NO)) return false;
    return undefined;
  }
  const text = custom ?? a.selected[0];
  if (text === undefined || text === '') return undefined;
  if (schema.type === 'number' || schema.type === 'integer') {
    const n = Number(text);
    if (!Number.isFinite(n) || (schema.type === 'integer' && !Number.isInteger(n))) return undefined;
    if (schema.minimum !== undefined && n < schema.minimum) return undefined;
    if (schema.maximum !== undefined && n > schema.maximum) return undefined;
    return n;
  }
  return text;
}

function choicesOf(schema: PrimitiveSchema): { label: string; value: string }[] | undefined {
  if (schema.enum !== undefined) return schema.enum.map((v, i) => ({ label: schema.enumNames?.[i] ?? v, value: v }));
  if (schema.oneOf !== undefined) return schema.oneOf.map((o) => ({ label: o.title ?? o.const, value: o.const }));
  if (schema.type === 'array' && schema.items?.enum !== undefined) return schema.items.enum.map((v) => ({ label: v, value: v }));
  if (schema.type === 'array' && schema.items?.anyOf !== undefined) return schema.items.anyOf.map((o) => ({ label: o.title ?? o.const, value: o.const }));
  return undefined;
}

function hint(schema: PrimitiveSchema): string | undefined {
  if (schema.type !== 'number' && schema.type !== 'integer') return undefined;
  const parts = [schema.type === 'integer' ? '整数' : '数字'];
  if (schema.minimum !== undefined) parts.push(`最小 ${schema.minimum}`);
  if (schema.maximum !== undefined) parts.push(`最大 ${schema.maximum}`);
  return parts.join('，');
}

function isContentValue(v: unknown): v is string | number | boolean | string[] {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
}
