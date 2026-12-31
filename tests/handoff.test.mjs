import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HANDOFF_MARKER,
  SUBAGENT_FAILURE_MARKER,
  buildHandoff,
  buildSubagentFailureReport,
  replaceSubagentNotice,
} from '../lib/handoff.mjs';

const messages = [
  { role: 'system', content: [{ type: 'text', text: 'system secret' }] },
  { role: 'user', content: '<system-reminder>runtime noise</system-reminder>' },
  { role: 'user', content: [{ type: 'text', text: '请修复登录接口，并保留旧测试。' }] },
  {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'PRIVATE_REASONING_MUST_NOT_COPY' },
      { type: 'text', text: '我先检查登录实现和测试。' },
      { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"F:\\\\demo\\\\src\\\\auth.js"}' },
    ],
  },
  { role: 'tool', content: [{ type: 'text', text: 'tool output should not be copied wholesale' }] },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: '已定位到根因，并修改了校验分支；接下来应运行测试。' },
    ],
  },
  {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'SECOND_PRIVATE_REASONING_MUST_NOT_COPY' },
      { type: 'text', text: 'Need read secret_thought_file.md maybe. CORRUPTED_OUTPUT_MUST_NOT_COPY' },
    ],
  },
];

test('handoff is bounded, excludes the corrupted final answer and all reasoning blocks', () => {
  const handoff = buildHandoff({
    messages,
    sessionId: 'ses_parent',
    cwd: 'F:\\demo',
    agentPreset: 'build',
    detection: { code: 'VISIBLE_REASONING_LEAK' },
    recoveryNumber: 1,
    maxRecoveries: 2,
    maxChars: 9000,
  });
  assert.ok(handoff.startsWith(HANDOFF_MARKER));
  assert.match(handoff, /请修复登录接口，并保留旧测试/);
  assert.match(handoff, /已定位到根因/);
  assert.match(handoff, /F:\\demo\\src\\auth\.js/);
  assert.match(handoff, /read×1/);
  assert.match(handoff, /第 1 次 \/ 上限 2 次/);
  assert.doesNotMatch(handoff, /CORRUPTED_OUTPUT_MUST_NOT_COPY/);
  assert.doesNotMatch(handoff, /PRIVATE_REASONING_MUST_NOT_COPY/);
  assert.doesNotMatch(handoff, /system secret/);
  assert.doesNotMatch(handoff, /runtime noise/);
  assert.ok(handoff.length <= 9000);
});

test('handoff respects a tight character budget and records truncation', () => {
  const long = '很长的用户要求。'.repeat(1000);
  const handoff = buildHandoff({
    messages: [{ role: 'user', content: long }, { role: 'assistant', content: 'broken' }],
    detection: { code: 'ROLE_TAG_LOOP' },
    maxChars: 1600,
  });
  assert.ok(handoff.length <= 1600);
  assert.match(handoff, /被截断/);
  assert.match(handoff, /角色\/会话结束标签循环/);
});

test('a prior handoff is retained with a larger budget for chained recovery', () => {
  const previous = `${HANDOFF_MARKER}\n# 会话接力单\n${'关键背景。'.repeat(700)}`;
  const handoff = buildHandoff({
    messages: [{ role: 'user', content: previous }, { role: 'assistant', content: 'broken' }],
    detection: { code: 'REASONING_ONLY' },
    recoveryNumber: 2,
    maxRecoveries: 2,
    maxChars: 9000,
  });
  assert.match(handoff, /关键背景。/);
  assert.ok(handoff.length > 2500);
  assert.ok(handoff.length <= 9000);
});

test('empty history still produces an explicit request for clarification', () => {
  const handoff = buildHandoff({ messages: [], detection: { code: 'REASONING_ONLY' } });
  assert.match(handoff, /请先向用户确认目标/);
  assert.match(handoff, /没有可保留的有效可见答复/);
});

test('polluted intermediate assistant prose is excluded while its tool/path metadata survives', () => {
  const polluted =
    '<thinking>\\" \\"The file is missing. Check the actual path first and then patch the script carefully.</thinking>';
  const truncatedLeak = '<thinking>\\" \\"Earlier leaked planning that was cut before a closing wrapper.';
  const droppedGtLeak = '<thinkingWe have new AI endpoints not in prior endpoint index, including read-only:';
  const handoff = buildHandoff({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '修复刷新脚本并验证。' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: polluted },
          { type: 'tool-call', id: 'c1', name: 'apply_patch', arguments: '{"path":"F:\\\\round9\\\\scripts\\\\refresh.py"}' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: truncatedLeak },
          { type: 'tool-call', id: 'c2', name: 'read', arguments: '{"path":"F:\\\\pojie\\\\round9\\\\scratch\\\\controllers.json"}' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: droppedGtLeak },
          { type: 'tool-call', id: 'c3', name: 'pwsh', arguments: '{"path":"F:\\\\pojie\\\\round11\\\\priv\\\\ai_frontend_usage.json"}' },
        ],
      },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden final failure' }] },
    ],
    sessionId: 'ses_mixed',
    cwd: 'F:\\pojie',
    detection: { code: 'ROLE_TAG_LOOP' },
  });
  assert.match(handoff, /修复刷新脚本并验证/);
  assert.match(handoff, /apply_patch×1/);
  assert.match(handoff, /read×1/);
  assert.match(handoff, /pwsh×1/);
  assert.match(handoff, /refresh\.py/);
  assert.match(handoff, /controllers\.json/);
  assert.match(handoff, /ai_frontend_usage\.json/);
  assert.doesNotMatch(handoff, /The file is missing/);
  assert.doesNotMatch(handoff, /Earlier leaked planning/);
  assert.doesNotMatch(handoff, /new AI endpoints/);
  assert.doesNotMatch(handoff, /<thinking/);
  assert.doesNotMatch(handoff, /hidden final failure/);
});

test('raw tool markup and generic message tags never enter the handoff prose', () => {
  const handoff = buildHandoff({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '保留有效证据并继续。' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '<tool_calls><invoke name="pwsh"><parameter name="command">dir</parameter></invoke>' },
          { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"dir"}' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: '已完成阶段性核对，证据路径已记录。' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }] },
    ],
    sessionId: 'ses_markup',
    detection: { code: 'TOOL_MARKUP_AS_TEXT' },
  });
  assert.match(handoff, /已完成阶段性核对/);
  assert.match(handoff, /pwsh×1/);
  assert.doesNotMatch(handoff, /<tool_calls>|<invoke|<parameter/);
});

test('raw assistant-to-function invocation syntax is excluded from handoff prose', () => {
  const handoff = buildHandoff({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '继续。' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'assistant to=functions.pwsh\n{"command":"dir"}\n' },
          { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"dir"}' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: '阶段结果已核验。' }] },
      // buildHandoff omits the latest assistant record as the failed turn.
      { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden final failure' }] },
    ],
    sessionId: 'ses_invocation',
    detection: { code: 'TOOL_MARKUP_AS_TEXT' },
  });
  assert.match(handoff, /阶段结果已核验/);
  assert.match(handoff, /pwsh×1/);
  assert.doesNotMatch(handoff, /assistant to=functions/);
});

test('subagent failure report keeps task clues and marks unfinished descendants without leaking corrupt output', () => {
  const report = buildSubagentFailureReport({
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'SYSTEM_SECRET_MUST_NOT_COPY' }] },
      { role: 'user', content: [{ type: 'text', text: '请为子任务补充回归测试，并保留旧文件。' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'CHILD_HIDDEN_REASONING_MUST_NOT_COPY' },
          { type: 'text', text: '已确认测试缺口，接下来补写两个用例。' },
          { type: 'tool-call', id: 'c1', name: 'write', arguments: '{"path":"F:\\\\pojie\\\\tests\\\\extra.test.mjs"}' },
        ],
      },
      { role: 'tool', content: [{ type: 'text', text: 'tool output must not be copied wholesale' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'CHILD_FINAL_REASONING_MUST_NOT_COPY' },
          { type: 'text', text: 'CHILD_CORRUPT_FINAL_PROSE_MUST_NOT_COPY alpha beta gamma '.repeat(30) },
        ],
      },
    ],
    childId: 'ses_child',
    parentSessionId: 'ses_parent',
    cwd: 'F:\\pojie',
    agentPreset: 'standard',
    label: '补测试',
    name: 'lead/tester',
    mode: 'continuable',
    delegationDepth: 1,
    detection: { code: 'GENERIC_DEGENERATION_LOOP' },
    turn: 3,
    maxChars: 9000,
    descendants: [
      {
        kind: 'child',
        id: 'ses_grand',
        parentId: 'ses_child',
        depth: 2,
        activity: 'running',
        name: 'grand',
        label: '孙任务',
        cancelRequested: true,
        confirmedIdle: false,
      },
      { kind: 'diagnostic', id: 'ses_lost', parentId: 'ses_child', depth: 2, reason: 'unavailable' },
    ],
    descendantDiscoveryError: '等待后代停止超时',
  });

  assert.ok(report.startsWith(SUBAGENT_FAILURE_MARKER));
  assert.match(report, /故障子会话：ses_child/);
  assert.match(report, /直接父会话：ses_parent/);
  assert.match(report, /lead\/tester \/ 补测试/);
  assert.match(report, /委派模式：continuable/);
  assert.match(report, /委派层级：1/);
  assert.match(report, /失败回合：3/);
  assert.match(report, /重复的词元\/短语模式主导/);
  assert.match(report, /请为子任务补充回归测试/);
  assert.match(report, /已确认测试缺口/);
  assert.match(report, /write×1/);
  assert.match(report, /extra\.test\.mjs/);
  assert.match(report, /ses_grand/);
  assert.match(report, /未确认停止/);
  assert.match(report, /ses_lost/);
  assert.match(report, /目录读取诊断 unavailable/);
  assert.match(report, /等待后代停止超时/);
  assert.match(report, /不要把这个子会话提升为主会话/);
  assert.match(report, /由父会话重新调用可用的子智能体工具/);
  assert.doesNotMatch(report, /SYSTEM_SECRET_MUST_NOT_COPY/);
  assert.doesNotMatch(report, /CHILD_HIDDEN_REASONING/);
  assert.doesNotMatch(report, /CHILD_FINAL_REASONING/);
  assert.doesNotMatch(report, /CHILD_CORRUPT_FINAL_PROSE/);
  assert.doesNotMatch(report, /tool output must not be copied wholesale/);
  assert.ok(report.length <= 9000);
});

test('replacement settlement notice is pure and never falls back to corrupt notice prose', () => {
  const message = {
    role: 'user',
    content: [{ type: 'text', text: 'Background subagent lead/tester finished. RAW_CORRUPT_NOTICE_SECRET' }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent lead/tester finished.',
      stopReason: 'completed',
      senderSessionId: 'ses_child',
    },
  };
  const original = structuredClone(message);
  const fallback = replaceSubagentNotice(message, {
    childId: 'ses_child',
    parentSessionId: 'ses_parent',
    detection: { code: 'GENERIC_PROTOCOL_MARKUP' },
  });
  assert.deepEqual(message, original);
  assert.ok(fallback.content[0].text.startsWith(SUBAGENT_FAILURE_MARKER));
  assert.match(fallback.content[0].text, /GENERIC_PROTOCOL_MARKUP|结构化/);
  assert.match(fallback.content[0].text, /ses_child/);
  assert.match(fallback.content[0].text, /ses_parent/);
  assert.doesNotMatch(fallback.content[0].text, /RAW_CORRUPT_NOTICE_SECRET/);
  assert.equal(fallback.source.kind, 'subagent-settled');
  assert.equal(fallback.source.form, 'notice');
  assert.equal(fallback.source.stopReason, 'error');
  assert.equal(fallback.source.senderSessionId, 'ses_child');

  const report = `${SUBAGENT_FAILURE_MARKER}\n# 子智能体失败交接单\n安全报告`;
  const withReport = replaceSubagentNotice(message, { report, childId: 'ses_child' });
  assert.equal(withReport.content[0].text, report);
  assert.deepEqual(message, original);
});
