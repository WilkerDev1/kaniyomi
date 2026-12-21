/** Android cuts the network of an app in the background: that is not the sources' fault, and the work waits. */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { SETTLE_MS, TRY_AGAIN_MS, createConnection } from '../src/lib/connection.ts';
import { createSourceHealth } from '../src/lib/sourceHealth.ts';
import { createBatchQueue, failureOf, type Hold } from '../src/lib/migrationBatch.ts';

function setup(cuts = true) {
  const events: string[] = [];
  return { events, connection: createConnection({ cuts, announce: (e) => void events.push(e) }) };
}

test('a request nobody answers in the background is the cut, until the app is in view again', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { connection, events } = setup();
    assert.equal(connection.unanswered(), false, 'in view it is the site');
    connection.visibility(true);
    assert.equal(connection.isCut(), false, 'the network lasts a while after leaving');
    assert.equal(connection.unanswered(), true);
    assert.equal(connection.unanswered(), true);
    assert.equal(connection.isCut(), true);
    let back = false;
    const waiting = connection.whenBack().then(() => (back = true));
    connection.visibility(false);
    mock.timers.tick(SETTLE_MS - 1);
    await Promise.resolve();
    assert.equal(back, false, 'the network takes a moment to come back');
    assert.equal(connection.unanswered(), true);
    mock.timers.tick(1);
    await waiting;
    assert.equal(connection.isCut(), false);
    assert.deepEqual(events, ['offline', 'online']);
    assert.equal(connection.unanswered(), false);
  } finally {
    mock.timers.reset();
  }
});

test('what fails just after coming back is still the cut', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { connection, events } = setup();
    connection.visibility(true);
    connection.visibility(false);
    assert.equal(connection.unanswered(), true);
    mock.timers.tick(SETTLE_MS);
    assert.deepEqual(events, ['offline', 'online']);
  } finally {
    mock.timers.reset();
  }
});

test('while hidden it is tried again now and then: some phones leave the network on', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { connection, events } = setup();
    connection.visibility(true);
    connection.unanswered();
    mock.timers.tick(TRY_AGAIN_MS);
    assert.equal(connection.isCut(), false);
    connection.unanswered();
    assert.equal(connection.isCut(), true);
    assert.deepEqual(events, ['offline', 'online', 'offline']);
  } finally {
    mock.timers.reset();
  }
});

test('a computer keeps its network with the window hidden', () => {
  const { connection, events } = setup(false);
  connection.visibility(true);
  assert.equal(connection.unanswered(), false);
  assert.equal(connection.isCut(), false);
  assert.deepEqual(events, []);
});

test('the cut never counts for the health of a source', () => {
  const { connection } = setup();
  const health = createSourceHealth({ isOffline: connection.isCut, unanswered: connection.unanswered });
  health.setSources([{ id: 'a', name: 'A', baseUrl: 'https://a.test' }]);
  health.succeeded(health.begin('a'));
  connection.visibility(true);
  health.failed(health.begin('a'), new Error('error sending request for url (https://a.test/)'));
  health.applyEvent({ host: 'a.test', status: 'offline' } as never);
  assert.equal(health.health('a').status, 'online');
  connection.visibility(false); // no long timer left behind
});

test('a mass search stops at the cut, keeps every title and goes on when the app is back', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  try {
    const { connection } = setup();
    const ids = ['1', '2', '3', '4', '5'];
    const asked: string[] = [];
    const answered: string[] = [];
    const holds: Array<Hold | null> = [];
    const gaveUp: string[] = [];
    const source = { id: 'a', name: 'A' };
    const network = { up: true };
    const queue = createBatchQueue({
      concurrency: 2,
      holdOf: () => (connection.isCut() ? { reason: 'offline', until: null, names: [] } : null),
      run: async (id) => {
        asked.push(id);
        await Promise.resolve();
        if (!network.up) {
          const cut = connection.unanswered();
          const failure = failureOf(source, new TypeError('Kaniyomi fetch bridge returned HTTP 502'), { cooldownForSource: () => undefined }, cut);
          assert.equal(failure.kind, 'offline');
          return 'again';
        }
        answered.push(id);
        return 'answered';
      },
      onHold: (hold) => void holds.push(hold),
      onGiveUp: (left) => void gaveUp.push(...left),
    });
    connection.visibility(true);
    network.up = false;
    queue.add(ids);
    await settle();
    assert.equal(asked.length, 2, 'only the two that were being searched');
    assert.equal(holds.at(-1)?.reason, 'offline');
    connection.visibility(false);
    network.up = true;
    mock.timers.tick(SETTLE_MS);
    queue.wake(true); // the window's `online`
    await settle();
    assert.deepEqual([...answered].sort(), ids);
    assert.deepEqual(gaveUp, []);
  } finally {
    mock.timers.reset();
  }
});
