import assert from 'node:assert/strict';
import test from 'node:test';
import { lastSettlement, repairTurn } from '../lib/repair.mjs';

const leak = { code: 'VISIBLE_THINKING_TAG_LEAK' };

function fixture() {
  const damaged = {
    type: 'assistant/message', seq: 4, surfaceOp: 'append',
    data: {
      turn: 3, step: 2,
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '<thinking>PRIVATE_TEXT' },
          { type: 'tool-call', id: 'write', name: 'write', arguments: 'PRIVATE_ARGS' },
          { type: 'tool-call', id: 'read', name: 'read', arguments: '{}' },
        ],
      },
    },
  };
  const result = (seq, toolCallId, isError) => ({
    type: 'tool/result', seq, data: {
      turn: 3, step: 2,
      message: { role: 'tool', toolCallId, isError, content: [{ type: 'text', text: 'PRIVATE_RESULT' }] },
    },
  });
  const events = [
    { type: 'assistant/message', seq: 1, data: { turn: 3, step: 1 } },
    { type: 'tool/result', seq: 2, data: { turn: 3, step: 1 } },
    { type: 'step/start', seq: 3, data: { turn: 3, step: 2 } },
    damaged,
    { type: 'tool/call', seq: 5, data: { turn: 3, step: 2, callId: 'write' } },
    result(6, 'read', true), result(7, 'write', false),
    { type: 'step/end', seq: 8, data: { turn: 3, step: 2 } },
  ];
  const session = {
    surface: { nodes: [1, 2, 4, 6, 7] },
    snapshotEvents: () => events,
    append(type, data, opts) {
      const event = { type, data, ...opts, seq: 9 };
      events.push(event);
      this.surface.nodes = [1, 2, 9];
      return event;
    },
  };
  return { session, events, damaged };
}

test('only the broken step and its paired tool results are compacted, originals stay auditable', () => {
  const { session, events, damaged } = fixture();
  const before = structuredClone(events);
  assert.equal(lastSettlement(session, 3), damaged);
  assert.equal(repairTurn(session, damaged, leak), 9);
  assert.deepEqual(events.slice(0, -1), before);
  const replacement = events.at(-1);
  assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: 4, endSeq: 7 });
  assert.deepEqual(replacement.sourceEventSeqs, [4, 6, 7]);
  assert.equal(replacement.data.source.kind, 'session-guard');
  assert.match(replacement.data.content[0].text, /2 次工具调用，收到 2 条结果，其中 1 条报错/);
  assert.match(replacement.data.content[0].text, /先只读核对/);
  assert.doesNotMatch(JSON.stringify(replacement), /PRIVATE_/);
});

for (const [label, change] of [
  ['user input', event => { event.type = 'user/message'; }],
  ['other turn', event => { event.data.turn = 2; }],
  ['other step', event => { event.data.step = 1; }],
  ['different call', event => { event.data.message.toolCallId = 'unrelated'; }],
  ['duplicate result', event => { event.data.message.toolCallId = 'read'; }],
]) {
  test('never hide ' + label + ' along with the damaged message', () => {
    const { session, events, damaged } = fixture();
    change(events.at(-2));
    assert.throws(() => repairTurn(session, damaged, leak), /unrelated history/);
    assert.equal(events.length, 8);
  });
}

test('an uncommitted step never falls back to the previous valid assistant message', () => {
  const { session, events } = fixture();
  events.push({ type: 'step/start', seq: 9, data: { turn: 3, step: 3 } });
  assert.equal(lastSettlement(session, 3), null);
  assert.equal(lastSettlement(session, 4), null);
  repairTurn(session, null, leak);
  assert.equal(events.length, 9);
});

test('already compacted history cannot be replaced again', () => {
  const { session, damaged } = fixture();
  session.surface.nodes = [1, 2, 9];
  assert.throws(() => repairTurn(session, damaged, leak), /no longer active/);
});

for (const nodes of [[1, 2, 4, 9], [1, 2]]) {
  test('refuse continuation on unconfirmed repair ' + nodes.join(','), () => {
    const { session, damaged } = fixture();
    session.append = () => {
      session.surface.nodes = nodes;
      return { seq: 9 };
    };
    assert.throws(() => repairTurn(session, damaged, leak), /did not apply/);
  });
}
