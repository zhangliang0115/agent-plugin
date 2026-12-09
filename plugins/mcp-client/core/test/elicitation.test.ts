import { test } from 'node:test';
import assert from 'node:assert/strict';

import { answersToElicitResult, ACTION_QUESTION_ID, elicitationToQuestions } from '../src/elicitation.ts';

const request = {
  mode: 'form' as const,
  message: 'Please provide your details',
  requestedSchema: {
    type: 'object' as const,
    properties: {
      name: { type: 'string' as const, title: 'Name' },
      age: { type: 'integer' as const, minimum: 0 },
      color: { type: 'string' as const, enum: ['red', 'green'] },
      tier: { type: 'string' as const, oneOf: [{ const: 'p', title: 'Pro' }, { const: 'f', title: 'Free' }] },
      tags: { type: 'array' as const, items: { type: 'string' as const, enum: ['a', 'b'] } },
      agree: { type: 'boolean' as const, default: true },
    },
    required: ['name'],
  },
};

test('turns a form elicitation into an action question plus one question per field', () => {
  const questions = elicitationToQuestions('repl', request);
  assert.equal(questions[0]!.id, ACTION_QUESTION_ID);
  assert.match(questions[0]!.question, /repl/);
  assert.match(questions[0]!.question, /Please provide your details/);
  assert.deepEqual(questions.map((q) => q.id), [ACTION_QUESTION_ID, 'name', 'age', 'color', 'tier', 'tags', 'agree']);
  assert.equal(questions.find((q) => q.id === 'name')!.options, undefined);
  assert.deepEqual(questions.find((q) => q.id === 'color')!.options!.map((o) => o.label), ['red', 'green']);
  assert.deepEqual(questions.find((q) => q.id === 'tier')!.options!.map((o) => o.label), ['Pro', 'Free']);
  assert.equal(questions.find((q) => q.id === 'tags')!.multiSelect, true);
  assert.deepEqual(questions.find((q) => q.id === 'agree')!.options!.map((o) => o.label), ['是', '否']);
});

test('maps answers back to typed content with accept', () => {
  const result = answersToElicitResult(request, {
    answers: [
      { id: ACTION_QUESTION_ID, selected: ['提供'] },
      { id: 'name', selected: [], custom: 'Luca' },
      { id: 'age', selected: [], custom: '42' },
      { id: 'color', selected: ['green'] },
      { id: 'tier', selected: ['Pro'] },
      { id: 'tags', selected: ['a', 'b'] },
      { id: 'agree', selected: [] },
    ],
  });
  assert.deepEqual(result, {
    action: 'accept',
    content: { name: 'Luca', age: 42, color: 'green', tier: 'p', tags: ['a', 'b'], agree: true },
  });
});

test('maps the decline option to decline without content', () => {
  const result = answersToElicitResult(request, { answers: [{ id: ACTION_QUESTION_ID, selected: ['拒绝'] }] });
  assert.deepEqual(result, { action: 'decline' });
});

test('drops a number answer that does not parse', () => {
  const result = answersToElicitResult(request, {
    answers: [
      { id: ACTION_QUESTION_ID, selected: ['提供'] },
      { id: 'name', selected: [], custom: 'x' },
      { id: 'age', selected: [], custom: 'old' },
    ],
  });
  assert.equal(result.action, 'accept');
  assert.equal((result as { content: Record<string, unknown> }).content.age, undefined);
});
