import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TeamEngine } from '../dist/team.js';

function engineWith(stopResult) {
  const engine = Object.create(TeamEngine.prototype);
  let starts = 0;
  engine.herdr = { stopAgent: async () => stopResult };
  engine.saveState = () => {};
  engine.log = () => {};
  engine.startAgentWithRetry = async () => { starts += 1; };
  return { engine, starts: () => starts };
}

test('recycles a stuck agent once and resets delivery failures', async () => {
  const { engine, starts } = engineWith('exited');
  const run = { agentName: 'agent', paneId: 'pane', promptFailures: 1 };
  const ok = await engine.recycleAgent('KEY', run, { agentKind: 'omp' });
  assert.equal(ok, true);
  assert.equal(starts(), 1);
  assert.equal(run.promptRecycled, true);
  assert.equal(run.promptFailures, 0);
});

test('does not start a replacement when the agent will not exit', async () => {
  const { engine, starts } = engineWith('is still running');
  const run = { agentName: 'agent', paneId: 'pane', promptFailures: 1 };
  const ok = await engine.recycleAgent('KEY', run, { agentKind: 'omp' });
  assert.equal(ok, false);
  assert.equal(starts(), 0);
  assert.equal(run.promptRecycled, true);
});

test('never recycles the same run twice', async () => {
  const { engine, starts } = engineWith('exited');
  const run = { agentName: 'agent', paneId: 'pane', promptRecycled: true };
  const ok = await engine.recycleAgent('KEY', run, { agentKind: 'omp' });
  assert.equal(ok, false);
  assert.equal(starts(), 0);
});
