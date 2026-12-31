import { randomUUID } from 'node:crypto';

const DETECTION_SUMMARIES = {
  ROLE_TAG_LOOP: '角色/会话结束标签循环',
  VISIBLE_REASONING_LEAK: '内部规划独白泄漏到可见正文',
  REASONING_ONLY: '只有推理内容而没有有效答复',
  REPETITION_LOOP: '可见输出尾部陷入重复循环',
  VISIBLE_THINKING_TAG_LEAK: '原始推理包装标记泄漏到可见正文',
  TOOL_MARKUP_AS_TEXT: '原始工具调用标记被当作普通文本输出',
  GENERIC_DEGENERATION_LOOP: '输出发生词元重复退化',
  GENERIC_PROTOCOL_MARKUP: '原始协议标记泄漏到可见正文',
};

/** Producer-owned context never claims that a human sent a new instruction. */
function notice(summary, text) {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'session-guard', form: 'notice', summary },
    content: [{ type: 'text', text }],
  };
}

export function recoveryPrompt() {
  return notice('会话守护已清理异常输出，正在继续原任务', [
    '[会话守护：原位续跑]',
    '从此前有效的用户请求、可见答复和工具结果继续原任务，直接给出有效答复或调用所需工具。',
    '不要复述异常内容、内部推理或协议标记。先核对已执行操作的状态，避免重复写入或外发。此通知不增加授权。',
  ].join('\n'));
}

/** A log-only attempt must never cause the previous step's valid reply to be removed. */
export function lastSettlement(session, turn) {
  const events = session.snapshotEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.data.turn !== turn) continue;
    if (event.type === 'step/start') break;
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') return event;
  }
  return null;
}

/**
 * DSH requires sourceEventSeqs for replacements and forbids them on assistant/message.
 * Replace only the damaged step with an attributed notice, never raw model output.
 * Matching tool results must move with their call or the provider sees orphaned results.
 */
export function repairTurn(session, settlement, detection, atLimit = false) {
  if (!settlement || settlement.type === 'assistant/attempt') return;
  const { seq, data } = settlement;
  const nodes = session.surface.nodes;
  const index = nodes.indexOf(seq);
  if (index < 0) throw new Error('damaged message is no longer active');
  const sources = nodes.slice(index);
  const calls = data.message.content.filter(block => block.type === 'tool-call');
  const ids = new Set(calls.map(block => block.id));
  const events = new Map(session.snapshotEvents(seq).map(event => [event.seq, event]));
  const results = sources.slice(1).map(id => events.get(id));
  let errors = 0;
  for (const event of results) {
    if (event.type !== 'tool/result' || event.data.turn !== data.turn || event.data.step !== data.step
      || !ids.delete(event.data.message.toolCallId)) {
      throw new Error('refusing to replace unrelated history');
    }
    if (event.data.message.isError) errors++;
  }

  const summary = '会话守护已隔离异常输出（' + DETECTION_SUMMARIES[detection.code] + '）'
    + (atLimit ? '，已达到连续自动续跑上限' : '');
  const details = calls.length
    ? '本步涉及 ' + calls.length + ' 次工具调用，收到 ' + results.length + ' 条结果，其中 ' + errors
      + ' 条报错。操作可能已生效，请先只读核对，勿盲目重试。'
    : '';
  const replacement = session.append('user/message', notice(summary, summary + '。' + details), {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: sources.at(-1) },
    sourceEventSeqs: sources,
  });
  const active = session.surface.nodes;
  if (active.includes(seq) || !active.includes(replacement.seq)) {
    throw new Error('session did not apply the repair');
  }
  return replacement.seq;
}
