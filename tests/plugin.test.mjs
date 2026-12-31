import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../index.js';
import { SUBAGENT_FAILURE_MARKER, buildHandoff } from '../lib/handoff.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

function makeSession(id, { cwd = 'F:\\demo', header = {}, messages = [], events = [] } = {}) {
  const session = {
    id,
    header: { id, cwd, isSeeded: false, version: 1, createdAt: 1, ...header },
    messages: structuredClone(messages),
    events,
    surface: { nodes: [] },
    snapshotEvents(from = 0) {
      return this.events.filter(event => event.seq >= from);
    },
    deriveMessages() {
      return this.messages;
    },
    // Only the host owns the immutable event log and the active node list.
    append(type, data, { surfaceOp, sourceEventSeqs }) {
      const seq = this.events.at(-1).seq + 1;
      const start = this.surface.nodes.indexOf(surfaceOp.startSeq);
      const end = this.surface.nodes.indexOf(surfaceOp.endSeq);
      if (start < 0 || end < start) throw new Error('invalid surface range');
      const event = { type, data, seq, surfaceOp, sourceEventSeqs };
      this.events.push(event);
      this.surface.nodes.splice(start, end - start + 1, seq);
      return event;
    },
  };
  return session;
}

function makeHarness(options = {}) {
  const handlers = new Map();
  const skills = [];
  const created = [];
  const prompts = [];
  const cancels = [];
  const wakes = [];
  const sessions = new Map();
  const agents = options.agents instanceof Map ? options.agents : new Map(Object.entries(options.agents ?? {}));
  const subagents = options.subagents;
  const skillRegistry = {
    register(skill) {
      skills.push(skill);
      return () => {};
    },
    // Mirror the real host boundary: register() accepts the contribution, and
    // the later get() validates the fields required by SkillDefinition.
    async get(name) {
      const skill = skills.find(entry => entry.name === name);
      if (!skill) return undefined;
      if (typeof skill.source !== 'string') throw new Error(`loaded skill "${skill.name}" source must be a string`);
      if (typeof skill.provider !== 'string') throw new Error(`loaded skill "${skill.name}" provider must be a string`);
      if (typeof skill.content !== 'string') throw new Error(`loaded skill "${skill.name}" content must be a string`);
      if (typeof skill.description !== 'string' || skill.description.length === 0) {
        throw new Error(`loaded skill "${skill.name}" requires a description`);
      }
      if (typeof skill.invocation?.modelInvocable !== 'boolean' || typeof skill.invocation?.userInvocable !== 'boolean') {
        throw new Error(`loaded skill "${skill.name}" has an invalid invocation policy`);
      }
      return skill;
    },
  };
  const ctx = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    get(name) {
      if (name === 'skills') return skillRegistry;
      if (name === 'agents') return { get: id => agents.get(id) };
      if (name === 'subagents') return subagents;
      return undefined;
    },
    sessions: { get: id => sessions.get(id) },
    sessionController: {
      create(request) { created.push(request); },
      cancel(request) { cancels.push(request); },
    },
  };
  apply(ctx, { diagnostics: false, ...options });
  return {
    ctx,
    sessions,
    agents,
    subagents,
    skillRegistry,
    skills,
    created,
    prompts,
    cancels,
    wakes,
    primary(id = 'primary', header = {}) {
      const session = makeSession(id, { header });
      sessions.set(id, session);
      const agent = {
        id,
        session,
        inbox: { nextTurn: [], nextStep: [] },
        cancel(cause, options) { cancels.push({ id, cause, options }); },
        followup(message) { prompts.push({ id, message }); },
        wake() { wakes.push(id); },
        async whenIdle() {},
      };
      agents.set(id, agent);
      return agent;
    },
    stream(agent, text, turn = 1, type = 'text-delta') {
      const attemptId = 'attempt-' + turn;
      this.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId, turn, step: 1 } });
      this.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId, chunk: { type, text } } });
    },
    emit(name, ...args) {
      for (const handler of handlers.get(name) ?? []) handler(...args);
    },
    /** Run plugin agent/pre-step waterfall around a base enter decision. */
    async runPreStep(payload, baseDecision) {
      let next = async () => baseDecision;
      for (const handler of [...(handlers.get('agent/pre-step') ?? [])].reverse()) {
        const downstream = next;
        next = () => handler(payload, downstream);
      }
      return next();
    },
    async endTurn(session, { turn = 1, seq = 10, reason = 'completed', text = '', reasoning = '', toolCalls = false, cause } = {}) {
      const content = [];
      if (reasoning) content.push({ type: 'reasoning', text: reasoning });
      if (text) content.push({ type: 'text', text });
      if (toolCalls) content.push({ type: 'tool-call', id: 'call1', name: 'read', arguments: '{}' });
      session.messages.push({ role: 'assistant', content });
      const endpoint = {
        type: 'turn/end',
        seq,
        data: { turn, reason: { kind: reason, reason: cause } },
      };
      session.surface.nodes.push(seq - 1);
      session.events.push(
        {
          type: 'assistant/message',
          surfaceOp: 'append',
          seq: seq - 1,
          time: 1,
          data: {
            turn,
            step: 1,
            message: { role: 'assistant', content },
            stream:
              reason === 'completed' || reason === 'max-tokens'
                ? [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: reason === 'completed' ? 'stop' : 'max-tokens' } } }]
                : [],
            interrupted: reason === 'aborted',
          },
        },
        endpoint,
      );
      for (const handler of handlers.get('session/event') ?? []) handler(session, endpoint);
      await tick();
      await tick();
    },
  };
}

const baseMessages = [
  { role: 'user', content: [{ type: 'text', text: '请继续完成会话守护测试，保留旧文件。' }] },
  {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'HIDDEN_REASONING_SHOULD_NOT_LEAK' },
      { type: 'text', text: '已读取需求并写下第一版实现。' },
      { type: 'tool-call', id: 'call1', name: 'write', arguments: '{"path":"F:\\\\demo\\\\index.js"}' },
    ],
  },
];

test('registers the session-guard skill with a loadable runtime source', async () => {
  const harness = makeHarness();
  assert.equal(harness.skills.length, 1);
  assert.equal(harness.skills[0].name, 'session-guard');
  assert.match(harness.skills[0].content, /核心原则/);
  assert.doesNotMatch(harness.skills[0].content, /^---/);
  assert.deepEqual(harness.skills[0].invocation, { modelInvocable: true, userInvocable: true });
  assert.equal(harness.skills[0].source, 'runtime');
  const loaded = await harness.skillRegistry.get('session-guard');
  assert.equal(loaded.name, 'session-guard');
  assert.equal(loaded.provider, 'session-guard');
  assert.match(loaded.content, /核心原则/);
});

for (const missing of ['sessions', 'agents']) {
  test('cannot intercept a turn without ' + missing, () => {
    const registered = [];
    const ctx = { agents: new Map(), sessions: new Map(), on(name) { registered.push(name); } };
    delete ctx[missing];
    apply(ctx, { diagnostics: false });
    assert.deepEqual(registered, []);
  });
}

test('an empty completed turn cannot rerun the previous step', async () => {
  const h = makeHarness();
  const { session } = h.primary();
  const end = { type: 'turn/end', seq: 5, data: { turn: 2, reason: { kind: 'completed' } } };
  session.events.push({ type: 'assistant/message', seq: 2, data: { turn: 1, step: 1 } }, end);
  h.emit('session/event', session, end);
  await tick();
  assert.deepEqual(h.prompts, []);
  assert.equal(session.events.length, 2);
});

test('a damaged final step with a committed tool result resumes without an orphan or a repeated tool', async () => {
  const h = makeHarness();
  const agent = h.primary();
  const { session } = agent;
  const end = { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } };
  session.surface.nodes.push(0, 1, 3);
  session.events.push(
    { type: 'user/message', seq: 0, data: { source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: {
      role: 'assistant', content: [{ type: 'text', text: '<thinking>PRIVATE' },
        { type: 'tool-call', id: 'c', name: 'write', arguments: 'PRIVATE_ARGS' }],
    } } },
    { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'c' } },
    { type: 'tool/result', seq: 3, data: { turn: 1, step: 1, message: { toolCallId: 'c' } } },
    end,
  );
  h.emit('session/event', session, end);
  await tick();
  assert.deepEqual(session.surface.nodes, [0, 5]);
  assert.deepEqual(session.events.at(-1).sourceEventSeqs, [1, 3]);
  assert.match(session.events.at(-1).data.content[0].text, /收到 1 条结果，其中 0 条报错/);
  assert.equal(h.prompts.length, 1);
  assert.match(h.prompts[0].message.content[0].text, /避免重复写入/);
  assert.doesNotMatch(JSON.stringify(h.prompts), /PRIVATE|tool-call/);
});

test('leaked planning is shadowed exactly once in the source session without copying reasoning', async () => {
  const h = makeHarness();
  const { session } = h.primary('original', { origin: 'rewind', agentPreset: 'build' });
  session.surface.nodes.push(0, 1);
  const text = 'Need read the document. I should inspect the design. Let’s check the details. Need see the original. PRIVATE_PLAN';
  await h.endTurn(session, { text, reasoning: 'PRIVATE_REASONING' });
  const [original, end, replacement] = session.events;
  h.emit('session/event', session, end);
  await tick();
  assert.equal(original.data.message.content[1].text, text);
  assert.equal(replacement.type, 'user/message');
  assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: 9, endSeq: 9 });
  assert.deepEqual(replacement.sourceEventSeqs, [9]);
  assert.deepEqual(session.surface.nodes, [0, 1, 11]);
  assert.match(replacement.data.source.summary, /内部规划独白/);
  assert.equal(h.created.length, 0);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].id, 'original');
  assert.equal(h.prompts[0].message.source.kind, 'session-guard');
  assert.match(h.prompts[0].message.content[0].text, /原位续跑/);
  assert.doesNotMatch(JSON.stringify([replacement, h.prompts]), /PRIVATE_/);
  assert.equal(h.cancels.length, 0);
});

const hook = { kind: 'hook', reason: 'session-guard' };
for (const [type, text, reason] of [
  ['text-delta', '</conversation> '.repeat(8), /标签循环/],
  ['text-delta', '<thinking>PRIVATE_PLAN', /推理包装/],
  ['text-delta', '<thinkingWe have new AI endpoints not in prior endpoint index', /推理包装/],
  ['text-delta', '<invoke name="read">', /工具调用/],
  ['text-delta', '继续处理当前任务。'.repeat(40), /重复循环/],
  ['reasoning-delta', '继续处理当前任务。'.repeat(40), /重复循环/],
  ['text-delta', '！'.repeat(512), /重复循环/],
]) {
  test('live ' + type + ' ' + text.slice(0, 12) + ' stops once and resumes only after cleanup and idle', async () => {
    const h = makeHarness();
    const agent = h.primary();
    const idle = Promise.withResolvers();
    agent.whenIdle = () => idle.promise;
    h.stream(agent, text, 3, type);
    h.emit('agent/assistant-stream', {
      agent, frame: { type: 'chunk', attemptId: 'attempt-3', chunk: { type, text } },
    });
    assert.deepEqual(h.cancels, [{ id: agent.id, cause: hook, options: { keepInbox: true } }]);
    assert.equal(h.prompts.length, 0);
    await h.endTurn(agent.session, {
      turn: 3, reason: 'aborted', cause: hook, [type === 'text-delta' ? 'text' : 'reasoning']: text,
    });
    assert.deepEqual(agent.session.surface.nodes, [11]);
    assert.match(agent.session.events.at(-1).data.source.summary, reason);
    assert.equal(h.prompts.length, 0);
    idle.resolve();
    await tick();
    assert.equal(h.prompts.length, 1);
    assert.equal(h.prompts[0].id, agent.id);
    assert.equal(h.created.length, 0);
    assert.ok(!JSON.stringify(h.prompts).includes(text));
  });
}

test('reasoning-only max-tokens triggers recovery, ordinary replies and tool steps do not', async () => {
  const h = makeHarness();
  const { session } = h.primary();
  await h.endTurn(session, { text: '处理完成。' });
  await h.endTurn(session, { turn: 2, seq: 20, reasoning: 'tool plan', toolCalls: true });
  await h.endTurn(session, { turn: 3, seq: 30, reason: 'max-tokens', reasoning: 'lost' });
  assert.deepEqual(session.surface.nodes, [9, 19, 31]);
  assert.equal(h.prompts.length, 1);
  assert.match(session.events.at(-1).data.source.summary, /只有推理/);
});

test('a stale frame cannot cancel a newer attempt or a later unrelated turn', async () => {
  const h = makeHarness();
  const agent = h.primary();
  h.stream(agent, '正常');
  h.emit('agent/assistant-stream', {
    agent, frame: { type: 'chunk', attemptId: 'old', chunk: { type: 'text-delta', text: '<thinking>' } },
  });
  assert.deepEqual(h.cancels, []);
  h.stream(agent, '<thinking>');
  await h.endTurn(agent.session, { turn: 2, text: '已处理。' });
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(agent.session.surface.nodes, [9]);
});

for (const cause of [{ kind: 'user' }, { kind: 'disposed' }, { kind: 'hook', reason: 'other' }, undefined]) {
  test('external stop wins even in a cancellation race: ' + JSON.stringify(cause), async () => {
    const h = makeHarness();
    const agent = h.primary();
    h.stream(agent, '<thinking>');
    await h.endTurn(agent.session, { reason: 'aborted', cause, text: '<thinking>' });
    assert.deepEqual(h.prompts, []);
    assert.deepEqual(h.wakes, []);
    assert.deepEqual(agent.session.surface.nodes, [9]);
  });
}

test('manual stop while thinking, network failure and ignored side sessions do not restart', async () => {
  const h = makeHarness();
  const agent = h.primary();
  await h.endTurn(agent.session, { reason: 'aborted', cause: { kind: 'user' }, reasoning: 'unfinished' });
  await h.endTurn(agent.session, { turn: 2, seq: 20, reason: 'error', text: '<thinking>' });
  const side = h.primary('side', { origin: 'side' });
  h.stream(side, '<thinking>');
  await h.endTurn(side.session, { text: '<thinking>' });
  assert.deepEqual(h.cancels, []);
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(agent.session.surface.nodes, [9, 19]);
  assert.deepEqual(side.session.surface.nodes, [9]);
});

for (const maxRecoveries of [undefined, -1, 0.5]) {
  test('default limit cleans the fourth consecutive failure without another prompt: ' + maxRecoveries, async () => {
    const h = makeHarness({ maxRecoveries });
    const { session } = h.primary();
    for (let turn = 1; turn <= 4; turn++) {
      await h.endTurn(session, { turn, seq: turn * 10, reasoning: 'lost' });
    }
    assert.deepEqual(session.surface.nodes, [11, 21, 31, 41]);
    assert.match(session.events.at(-1).data.source.summary, /已达到连续自动续跑上限/);
    assert.equal(h.prompts.length, 3);
  });
}

test('explicit unlimited mode can resume a long sequence without opening a session', async () => {
  const h = makeHarness({ maxRecoveries: 'unlimited' });
  const { session } = h.primary();
  for (let turn = 1; turn <= 8; turn++) {
    await h.endTurn(session, { turn, seq: turn * 10, reasoning: 'lost' });
  }
  assert.equal(h.prompts.length, 8);
  assert.equal(h.created.length, 0);
});

test('limits are per session and reset after a healthy turn or fresh human request', async () => {
  const h = makeHarness({ maxRecoveries: 1 });
  const { session } = h.primary();
  await h.endTurn(session, { reasoning: 'first' });
  await h.endTurn(session, { turn: 2, seq: 20, reasoning: 'second' });
  assert.equal(h.prompts.length, 1);
  await h.endTurn(h.primary('other').session, { reasoning: 'other' });
  assert.equal(h.prompts.at(-1).id, 'other');
  await h.endTurn(session, { turn: 3, seq: 30, text: '完成' });
  await h.endTurn(session, { turn: 4, seq: 40, reasoning: 'third' });
  h.emit('session/event', session, session.events.at(-1));
  await h.endTurn(session, { turn: 5, seq: 50, reasoning: 'fourth' });
  assert.equal(h.prompts.length, 3);
  h.emit('session/event', session, { type: 'user/message', data: { source: { kind: 'user' } } });
  await h.endTurn(session, { turn: 6, seq: 60, reasoning: 'fifth' });
  assert.equal(h.prompts.length, 4);
});

test('live limit changes preserve the count and can switch to unlimited without a remount', async () => {
  let limit = 1;
  const h = makeHarness({ maxRecoveries: { get: () => limit } });
  const { session } = h.primary();
  await h.endTurn(session, { reasoning: 'first' });
  limit = 2;
  await h.endTurn(session, { turn: 2, seq: 20, reasoning: 'second' });
  await h.endTurn(session, { turn: 3, seq: 30, reasoning: 'third' });
  assert.equal(h.prompts.length, 2);
  assert.match(session.events.at(-1).data.source.summary, /上限/);
  limit = 'unlimited';
  await h.endTurn(session, { turn: 4, seq: 40, reasoning: 'fourth' });
  assert.equal(h.prompts.length, 3);
  assert.equal(h.prompts.at(-1).id, session.id);
});

test('enabling a guard originally switched off starts intercepting in the same session', async () => {
  let limit = 0;
  const h = makeHarness({ maxRecoveries: { get: () => limit } });
  const agent = h.primary();
  h.stream(agent, '<thinking>');
  const notice = settlementNotice('child', '</assistant>'.repeat(12));
  const base = { kind: 'enter', messages: [notice] };
  assert.equal(await h.runPreStep({ agent }, base), base);
  await h.endTurn(agent.session, { text: '<thinking>' });
  assert.deepEqual(h.cancels, []);
  limit = 5;
  h.stream(agent, '<thinking>', 2);
  await h.endTurn(agent.session, { turn: 2, seq: 20, reason: 'aborted', cause: hook, text: '<thinking>' });
  assert.deepEqual(agent.session.surface.nodes, [9, 21]);
  assert.equal(h.cancels.length, 1);
  assert.equal(h.prompts.length, 1);
});

test('turning the guard off after its cancellation finishes cleanup but does not restart', async () => {
  let limit = 3;
  const h = makeHarness({ maxRecoveries: { get: () => limit } });
  const agent = h.primary();
  h.stream(agent, '<thinking>');
  limit = 0;
  await h.endTurn(agent.session, { reason: 'aborted', cause: hook, text: '<thinking>' });
  assert.deepEqual(agent.session.surface.nodes, [11]);
  assert.deepEqual(h.prompts, []);
});

test('a limit lowered while waiting for idle is enforced before the next followup', async () => {
  let limit = 3;
  const h = makeHarness({ maxRecoveries: { get: () => limit } });
  const agent = h.primary();
  await h.endTurn(agent.session, { reasoning: 'first' });
  const idle = Promise.withResolvers();
  agent.whenIdle = () => idle.promise;
  await h.endTurn(agent.session, { turn: 2, seq: 20, reasoning: 'second' });
  limit = 1;
  idle.resolve();
  await tick();
  assert.deepEqual(agent.session.surface.nodes, [11, 21]);
  assert.equal(h.prompts.length, 1);
});

test('maxRecoveries zero disables interception as well as recovery but registers the skill', async () => {
  const h = makeHarness({ maxRecoveries: 0 });
  const agent = h.primary();
  h.stream(agent, '<thinking>');
  await h.endTurn(agent.session, { reasoning: 'only hidden' });
  assert.deepEqual(h.cancels, []);
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(agent.session.surface.nodes, [9]);
  assert.equal(h.skills.length, 1);
});

for (const queue of ['nextTurn', 'nextStep']) {
  test('preserves pending user input in ' + queue + ' and wakes without injecting a duplicate', async () => {
    const h = makeHarness();
    const agent = h.primary();
    agent.inbox[queue].push({ source: { kind: 'user' }, content: '新要求' });
    await h.endTurn(agent.session, { reasoning: 'hidden' });
    assert.deepEqual(agent.session.surface.nodes, [11]);
    assert.deepEqual(h.prompts, []);
    assert.deepEqual(h.wakes, [agent.id]);
    assert.equal(agent.inbox[queue][0].content, '新要求');
  });
}

test('an interrupted log-only attempt leaves the prior step and its tool result intact', async () => {
  const h = makeHarness();
  const agent = h.primary();
  const { session } = agent;
  h.stream(agent, '<analysis>');
  session.surface.nodes.push(1, 2);
  const end = { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'aborted', reason: hook } } };
  session.events.push(
    { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1 } },
    { type: 'tool/result', seq: 2, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 2 } },
    { type: 'assistant/attempt', seq: 4, data: { turn: 1, step: 2 } }, end,
  );
  h.emit('session/event', session, end);
  await tick();
  assert.deepEqual(session.surface.nodes, [1, 2]);
  assert.equal(h.prompts[0].id, agent.id);
});

for (const key of ['missing', 'rebound', 'detached', 'new turn', 'new turn while waiting', 'disposed while waiting']) {
  test('stale recovery is dropped: ' + key, async () => {
    const h = makeHarness();
    const agent = h.primary();
    const { session } = agent;
    const newer = { type: 'turn/start', seq: 15, data: { turn: 2 } };
    if (key === 'missing') h.agents.delete(agent.id);
    if (key === 'rebound') agent.session = makeSession(agent.id);
    if (key === 'detached') h.sessions.delete(agent.id);
    if (key === 'new turn while waiting') agent.whenIdle = async () => session.events.push(newer);
    if (key === 'disposed while waiting') agent.whenIdle = async () => h.agents.delete(agent.id);
    const ended = h.endTurn(session, { reasoning: 'only reasoning' });
    if (key === 'new turn') session.events.push(newer);
    await ended;
    assert.deepEqual(h.prompts, []);
    assert.deepEqual(h.wakes, []);
    assert.deepEqual(session.surface.nodes, key.includes('waiting') ? [11] : [9]);
  });
}

for (const failure of ['append', 'idle', 'followup']) {
  test('a failed ' + failure + ' never retries over unsafe history or spends a continuation', async () => {
    const h = makeHarness({ maxRecoveries: 1 });
    const agent = h.primary();
    const { session } = agent;
    const target = failure === 'append' ? session : agent;
    const method = failure === 'idle' ? 'whenIdle' : failure;
    const original = target[method];
    target[method] = () => { throw new Error('host rejected ' + failure); };
    await h.endTurn(session, { reasoning: 'lost' });
    assert.deepEqual(h.prompts, []);
    assert.deepEqual(session.surface.nodes, failure === 'append' ? [9] : [11]);
    target[method] = original;
    await h.endTurn(session, { turn: 2, seq: 20, reasoning: 'lost again' });
    assert.equal(h.prompts.length, 1);
  });
}

test('refused idle wait leaves the damaged response isolated without a new prompt', async () => {
  const h = makeHarness();
  const agent = h.primary();
  agent.whenIdle = () => Promise.reject('driver disposed');
  await h.endTurn(agent.session, { reasoning: 'unfinished' });
  assert.deepEqual(agent.session.surface.nodes, [11]);
  assert.deepEqual(h.prompts, []);
});

test('a failed cancel does not turn a normal completion into an automatic retry', async () => {
  const h = makeHarness();
  const agent = h.primary();
  agent.cancel = () => { throw new Error('cancel rejected'); };
  h.stream(agent, '<thinking>');
  await h.endTurn(agent.session, { text: '干净的最终答复' });
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(agent.session.surface.nodes, [9]);
});

test('pure handoff helper remains independently usable by another adapter', () => {
  const handoff = buildHandoff({
    messages: [
      ...baseMessages,
      { role: 'assistant', content: [{ type: 'text', text: '已定位问题，等待下一步。' }] },
    ],
    sessionId: 'ses_portable',
    cwd: 'F:\\demo',
    detection: { code: 'ROLE_TAG_LOOP' },
  });
  assert.match(handoff, /会话接力单/);
  assert.match(handoff, /write×1/);
});

function settlementNotice(childId, text, { name = 'lead/worker', stopReason = 'completed' } = {}) {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: `Background subagent ${name} finished.\nIts closing message:\n${text}`,
    }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: `Background subagent ${name} finished.`,
      stopReason,
      senderSessionId: childId,
    },
  };
}

test('a faulty subagent is isolated and its parent notice is replaced with a structured failure report', async () => {
  const grandCauses = [];
  const grand = {
    id: 'ses_grand',
    status: 'running',
    cancel(cause) {
      grandCauses.push(cause);
      this.status = 'idle';
    },
    async whenIdle() {},
  };
  const harness = makeHarness({
    agents: { ses_grand: grand },
    subagents: {
      async listDescendants(rootId) {
        assert.equal(rootId, 'ses_child');
        return [{
          kind: 'child',
          id: 'ses_grand',
          parentId: 'ses_child',
          depth: 1,
          activity: 'running',
          name: 'tester/grand',
          label: '孙任务',
        }];
      },
    },
  });
  const parent = makeSession('ses_parent', {
    messages: baseMessages,
    events: [{
      type: 'subagent/catalog',
      seq: 1,
      data: { childId: 'ses_child', name: 'lead/tester', label: '补测试', mode: 'continuable' },
    }],
  });
  const child = makeSession('ses_child', {
    header: { origin: 'subagent', parentSession: 'ses_parent', delegationDepth: 1, agentPreset: 'standard' },
    events: [{ type: 'subagent/descriptor', seq: 1, data: { label: '补测试', mode: 'continuable' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '请为登录模块补充边界测试，保留旧文件。' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'CHILD_HIDDEN_REASONING_MUST_NOT_COPY' },
          { type: 'text', text: '已确认测试缺口，接下来写入测试文件。' },
          { type: 'tool-call', id: 'c1', name: 'write', arguments: '{"path":"F:\\\\demo\\\\tests\\\\auth.test.mjs"}' },
        ],
      },
    ],
  });
  harness.sessions.set(parent.id, parent);
  harness.sessions.set(child.id, child);
  await harness.endTurn(child, {
    turn: 3,
    text: '',
    reasoning: 'CHILD_FINAL_REASONING_MUST_NOT_COPY',
    seq: 10,
  });
  assert.equal(harness.created.length, 0, 'a subagent failure never becomes a top-level session');
  assert.equal(harness.prompts.length, 0);

  const original = settlementNotice('ses_child', 'CHILD_CORRUPT_CLOSING_TEXT_MUST_NOT_COPY');
  const trailing = { role: 'user', content: [{ type: 'text', text: '继续处理下一件事。' }] };
  const decision = await harness.runPreStep(
    { agent: { id: parent.id } },
    { kind: 'enter', messages: [original, trailing] },
  );

  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 2);
  assert.strictEqual(decision.messages[1], trailing);
  const replacement = decision.messages[0];
  assert.strictEqual(replacement.source.kind, 'subagent-settled');
  assert.strictEqual(replacement.source.stopReason, 'error');
  const report = replacement.content[0].text;
  assert.ok(report.startsWith(SUBAGENT_FAILURE_MARKER));
  assert.match(report, /故障子会话：ses_child/);
  assert.match(report, /直接父会话：ses_parent/);
  assert.match(report, /lead\/tester \/ 补测试/);
  assert.match(report, /本轮只有推理内容/);
  assert.match(report, /请为登录模块补充边界测试/);
  assert.match(report, /已确认测试缺口/);
  assert.match(report, /write×1/);
  assert.match(report, /auth\.test\.mjs/);
  assert.match(report, /ses_grand/);
  assert.match(report, /已确认停止/);
  assert.match(report, /不要把这个子会话提升为主会话/);
  assert.doesNotMatch(report, /CHILD_HIDDEN_REASONING/);
  assert.doesNotMatch(report, /CHILD_FINAL_REASONING/);
  assert.doesNotMatch(report, /CHILD_CORRUPT_CLOSING_TEXT/);
  assert.deepEqual(grandCauses, [{ kind: 'parent' }]);
  assert.equal(grand.status, 'idle');
  assert.equal(harness.created.length, 0);
  assert.equal(harness.cancels.length, 0);
  assert.match(original.content[0].text, /CHILD_CORRUPT_CLOSING_TEXT/);
});

test('a settlement notice is rebuilt from the child record when no in-memory failure record exists', async () => {
  const harness = makeHarness({
    subagents: { async listDescendants() { return []; } },
  });
  const parent = makeSession('ses_parent', { messages: baseMessages });
  const finalMessage = {
    role: 'assistant',
    content: [{ type: 'reasoning', text: 'CHILD_HIDDEN_REASONING_NOT_IN_MEMORY_RECORD' }],
  };
  const child = makeSession('ses_child', {
    header: { origin: 'subagent', parentSession: 'ses_parent', delegationDepth: 1 },
    messages: [
      { role: 'user', content: [{ type: 'text', text: '请修复导出脚本并保留旧输出。' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '已定位到分页参数缺失，下一步修改导出函数。' },
          { type: 'tool-call', id: 'c1', name: 'apply_patch', arguments: '{"path":"F:\\\\demo\\\\scripts\\\\export.js"}' },
        ],
      },
      finalMessage,
    ],
    events: [
      {
        type: 'assistant/message',
        seq: 5,
        data: {
          turn: 2,
          step: 1,
          message: finalMessage,
          stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
        },
      },
      { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
    ],
  });
  harness.sessions.set(parent.id, parent);
  harness.sessions.set(child.id, child);

  const notice = settlementNotice('ses_child', 'RAW_SETTLEMENT_NOTICE_MUST_NOT_PASS');
  const decision = await harness.runPreStep(
    { agent: { id: parent.id } },
    { kind: 'enter', messages: [notice] },
  );
  const report = decision.messages[0].content[0].text;
  assert.ok(report.startsWith(SUBAGENT_FAILURE_MARKER));
  assert.match(report, /故障子会话：ses_child/);
  assert.match(report, /本轮只有推理内容/);
  assert.match(report, /请修复导出脚本并保留旧输出/);
  assert.match(report, /已定位到分页参数缺失/);
  assert.match(report, /apply_patch×1/);
  assert.match(report, /export\.js/);
  assert.doesNotMatch(report, /RAW_SETTLEMENT_NOTICE_MUST_NOT_PASS/);
  assert.doesNotMatch(report, /CHILD_HIDDEN_REASONING_NOT_IN_MEMORY_RECORD/);
  assert.equal(harness.created.length, 0);
});

test('a later healthy settlement from the same continuable child is not replaced by a stale failure report', async () => {
  const harness = makeHarness({
    subagents: { async listDescendants() { return []; } },
  });
  const parent = makeSession('ses_parent', { messages: baseMessages });
  const child = makeSession('ses_child', {
    header: { origin: 'subagent', parentSession: 'ses_parent', delegationDepth: 1 },
    messages: [{ role: 'user', content: [{ type: 'text', text: '补两个回归测试。' }] }],
  });
  harness.sessions.set(parent.id, parent);
  harness.sessions.set(child.id, child);
  await harness.endTurn(child, { turn: 1, text: '', reasoning: 'first turn failed', seq: 10 });

  const firstNotice = settlementNotice('ses_child', 'OLD_CORRUPT_SETTLEMENT');
  const first = await harness.runPreStep(
    { agent: { id: parent.id } },
    { kind: 'enter', messages: [firstNotice] },
  );
  assert.ok(first.messages[0].content[0].text.startsWith(SUBAGENT_FAILURE_MARKER));

  await harness.endTurn(child, {
    turn: 2,
    text: '已完成两个回归测试，全部通过。',
    seq: 20,
  });
  const healthyNotice = settlementNotice('ses_child', '已完成两个回归测试，全部通过。');
  const second = await harness.runPreStep(
    { agent: { id: parent.id } },
    { kind: 'enter', messages: [healthyNotice] },
  );
  assert.strictEqual(second.messages[0], healthyNotice, 'the healthy settlement must reach the parent unchanged');
  assert.doesNotMatch(second.messages[0].content[0].text, /SUBAGENT_FAILURE_MARKER|子智能体失败交接单/);
  assert.equal(harness.created.length, 0);
});

test('a running descendant without a live Agent handle is reported as unconfirmed, never as stopped', async () => {
  const harness = makeHarness({
    subagents: {
      async listDescendants() {
        return [{
          kind: 'child',
          id: 'ses_orphan',
          parentId: 'ses_child',
          depth: 1,
          activity: 'running',
          name: 'tester/orphan',
          label: '未挂载句柄的后代',
        }];
      },
    },
  });
  const parent = makeSession('ses_parent', { messages: baseMessages });
  const child = makeSession('ses_child', {
    header: { origin: 'subagent', parentSession: 'ses_parent', delegationDepth: 1 },
    messages: [{ role: 'user', content: [{ type: 'text', text: '运行集成测试。' }] }],
  });
  harness.sessions.set(parent.id, parent);
  harness.sessions.set(child.id, child);
  await harness.endTurn(child, { turn: 1, text: '', reasoning: 'failed with only reasoning', seq: 10 });

  const notice = settlementNotice('ses_child', 'RAW_ORPHAN_NOTICE');
  const decision = await harness.runPreStep(
    { agent: { id: parent.id } },
    { kind: 'enter', messages: [notice] },
  );
  const report = decision.messages[0].content[0].text;
  assert.match(report, /ses_orphan/);
  assert.match(report, /未确认停止/);
  assert.match(report, /未找到可用的 Agent 句柄，无法确认是否停止/);
  assert.doesNotMatch(report, /已确认停止/);
});

test('a descendant discovery failure is surfaced in the parent report instead of claiming isolation', async () => {
  const harness = makeHarness({
    subagents: {
      async listDescendants() {
        throw new Error('subagent catalog unavailable');
      },
    },
  });
  const parent = makeSession('ses_parent', { messages: baseMessages });
  const child = makeSession('ses_child', {
    header: { origin: 'subagent', parentSession: 'ses_parent', delegationDepth: 1 },
    messages: [{ role: 'user', content: [{ type: 'text', text: '检查部署配置。' }] }],
  });
  harness.sessions.set(parent.id, parent);
  harness.sessions.set(child.id, child);
  await harness.endTurn(child, { turn: 1, text: '', reasoning: 'failed with only reasoning', seq: 10 });

  const decision = await harness.runPreStep(
    { agent: { id: parent.id } },
    { kind: 'enter', messages: [settlementNotice('ses_child', 'RAW_DISCOVERY_NOTICE')] },
  );
  const report = decision.messages[0].content[0].text;
  assert.match(report, /subagent catalog unavailable/);
  assert.match(report, /无法确认旧子会话是否仍在运行，重新委派前必须先核对/);
  assert.doesNotMatch(report, /RAW_DISCOVERY_NOTICE/);
});

test('live corruption in a subagent cancels only that child agent and produces a safe parent report', async () => {
  const childCommands = [];
  const childAgent = {
    id: 'ses_child',
    status: 'running',
    cancel(cause) {
      childCommands.push(cause);
      this.status = 'idle';
    },
    async whenIdle() {},
  };
  const harness = makeHarness({
    agents: { ses_child: childAgent },
    subagents: { async listDescendants() { return []; } },
  });
  const parent = makeSession('ses_parent', { messages: baseMessages });
  const child = makeSession('ses_child', {
    header: { origin: 'subagent', parentSession: 'ses_parent', delegationDepth: 1 },
    messages: [{ role: 'user', content: [{ type: 'text', text: '核对本地化资源。' }] }],
  });
  harness.sessions.set(parent.id, parent);
  harness.sessions.set(child.id, child);
  harness.emit('agent/assistant-stream', {
    agent: childAgent,
    frame: { type: 'start', attemptId: 'child-live-1', turn: 1, step: 1 },
  });
  harness.emit('agent/assistant-stream', {
    agent: childAgent,
    frame: {
      type: 'chunk',
      attemptId: 'child-live-1',
      turn: 1,
      chunk: {
        type: 'text-delta',
        text: '<thinking>CHILD_SECRET_VISIBLE_PLAN read the private deployment notes next</thinking>',
      },
    },
  });
  await tick();
  assert.deepEqual(childCommands, [{ kind: 'parent' }]);
  assert.equal(harness.cancels.length, 0, 'subagent cancellation must not call the top-level session controller');
  assert.equal(harness.created.length, 0);

  await harness.endTurn(child, { reason: 'aborted', seq: 20 });
  assert.equal(harness.created.length, 0);
  const decision = await harness.runPreStep(
    { agent: { id: parent.id } },
    { kind: 'enter', messages: [settlementNotice('ses_child', 'RAW_LIVE_CHILD_NOTICE')] },
  );
  const report = decision.messages[0].content[0].text;
  assert.ok(report.startsWith(SUBAGENT_FAILURE_MARKER));
  assert.match(report, /原始推理包装标签/);
  assert.match(report, /核对本地化资源/);
  assert.doesNotMatch(report, /CHILD_SECRET_VISIBLE_PLAN/);
  assert.doesNotMatch(report, /RAW_LIVE_CHILD_NOTICE/);
});
