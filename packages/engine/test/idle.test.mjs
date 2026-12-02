import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idleAction } from '../dist/team.js';

const MIN = 60_000;

test('waits before the nudge threshold', () => {
  assert.equal(idleAction(9 * MIN, false), 'wait');
});

test('nudges once at ten minutes', () => {
  assert.equal(idleAction(10 * MIN, false), 'nudge');
  assert.equal(idleAction(10 * MIN, true), 'wait');
});

test('fails at twenty minutes even after a nudge', () => {
  assert.equal(idleAction(20 * MIN, true), 'fail');
});
