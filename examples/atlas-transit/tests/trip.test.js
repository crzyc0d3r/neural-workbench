import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { planJourney } from '../src/trip.js';

test('a two-zone journey costs 550 cents', () => {
  assert.deepEqual(planJourney(2), { zones: 2, fareCents: 550 });
});

test('the planner rejects an unknown zone count', () => {
  assert.throws(() => planJourney(0), RangeError);
});
