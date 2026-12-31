import { containsProtocolMarkup } from './detector.mjs';

export const HANDOFF_MARKER = '[SESSION_GUARD_HANDOFF_V1]';
export const SUBAGENT_FAILURE_MARKER = '[SESSION_GUARD_SUBAGENT_FAILURE_V1]';

const REASONS = {
  ROLE_TAG_LOOP: '可见输出出现连续的角色/会话结束标签循环，疑似流式输出通道错位或重复退化。',
  VISIBLE_REASONING_LEAK: '可见输出呈现内部思考或工具调用计划，没有形成有效最终答复或结构化工具调用。',
  REASONING_ONLY: '本轮只有推理内容，没有可见答复，也没有结构化工具调用。',
  REPETITION_LOOP: '可见输出尾部陷入同一短语的重复循环。',
  VISIBLE_THINKING_TAG_LEAK: '可见正文出现原始推理包装标签（thinking/analysis 等起始或结束标记），内部推理被当成普通文本输出。',
  TOOL_MARKUP_AS_TEXT: '可见正文出现原始工具/函数调用标记，而不是结构化工具调用。',
  GENERIC_DEGENERATION_LOOP: '输出由重复的词元/短语模式主导，疑似上下文或解码退化。',
  GENERIC_PROTOCOL_MARKUP: '可见正文出现结构化的原始协议标记，疑似协议文本泄漏。',
};

function blocksOf(message) {
  if (Array.isArray(message?.content)) return message.content;
  if (typeof message?.content === 'string') return [{ type: 'text', text: message.content }];
  return [];
}

function visibleText(message) {
  return blocksOf(message)
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function clean(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}

function clip(value, limit) {
  const text = clean(value);
  if (limit <= 1 || text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function isRuntimeReminder(text) {
  return /^<system-reminder>[\s\S]*<\/system-reminder>$/i.test(text.trim());
}

function isGeneratedSettlement(message) {
  return message?.source?.kind === 'subagent-settled';
}

/**
 * Only human/agent-authored user text is eligible for a handoff. Runtime
 * notices and any message already carrying raw protocol/reasoning markup are
 * dropped instead of being replayed into a fresh context.
 */
function userTextOf(message) {
  if (isGeneratedSettlement(message)) return '';
  const text = clean(visibleText(message));
  if (!text || isRuntimeReminder(text) || containsProtocolMarkup(text)) return '';
  return text;
}

function parseArgs(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toolCallsOf(message) {
  const blocks = blocksOf(message).filter(block => block?.type === 'tool-call');
  if (blocks.length > 0) {
    return blocks.map(block => ({ name: block.name ?? 'unknown', args: parseArgs(block.arguments) }));
  }
  if (Array.isArray(message?.toolCalls)) {
    return message.toolCalls.map(call => ({
      name: call?.name ?? call?.function?.name ?? 'unknown',
      args: parseArgs(call?.arguments ?? call?.function?.arguments),
    }));
  }
  return [];
}

function reasonOf(code) {
  return REASONS[code] ?? `输出通道异常（${code ?? 'UNKNOWN'}）。`;
}

function formatIdentity(name, label) {
  const parts = [];
  for (const value of [name, label]) {
    if (typeof value !== 'string' || !value.trim() || containsProtocolMarkup(value)) continue;
    parts.push(clip(value, 120).replace(/\n+/g, ' '));
  }
  return parts.join(' / ');
}

function appendDescendants(lines, descendants, discoveryError, fallbackParent = '未知') {
  if (!Array.isArray(descendants) || descendants.length === 0) {
    lines.push(`- 未能枚举后代：${clip(discoveryError, 240)}。无法确认旧子会话是否仍在运行，重新委派前必须先核对。`);
    return;
  }
  for (const entry of descendants) {
    const identity = formatIdentity(entry.name, entry.label);
    const parentId = entry.parentId ?? fallbackParent;
    if (entry.kind === 'diagnostic') {
      lines.push(
        `- ${entry.id}｜父会话 ${parentId}｜深度 ${entry.depth ?? '未知'}｜目录读取诊断 ${entry.reason ?? 'unknown'}` +
        `${identity ? `｜名称 ${identity}` : ''}`,
      );
      continue;
    }
    const stopped = entry.activity === 'running'
      ? entry.confirmedIdle === true ? '已确认停止' : entry.confirmedIdle === false ? '未确认停止' : '待确认'
      : '快照时未运行';
    lines.push(
      `- ${entry.id}｜父会话 ${parentId}｜深度 ${entry.depth ?? '未知'}｜状态 ${entry.activity ?? 'unknown'}` +
      `｜取消请求 ${entry.cancelRequested ? '已发送' : '未发送'}｜${stopped}${identity ? `｜名称 ${identity}` : ''}` +
      `${entry.cancelError ? `｜取消失败 ${clip(entry.cancelError, 180)}` : ''}`,
    );
  }
  if (discoveryError) {
    lines.push(`- 后代枚举/隔离存在未完成项：${clip(discoveryError, 240)}。重新委派前必须先核对。`);
  }
}

function appendToolMetadata(lines, toolCounts, keptFiles) {
  if (toolCounts.size === 0) {
    lines.push('- 未发现结构化的工具调用记录。');
  } else {
    const counts = [...toolCounts.entries()].map(([name, count]) => `${name}×${count}`).join('、');
    lines.push(`- 已记录的工具次数：${counts}`);
    lines.push('- 参数中出现的文件路径：');
    if (keptFiles.length === 0) lines.push('  - （未从工具参数中提取到路径）');
    else keptFiles.forEach(file => lines.push(`  - ${clip(file, 240)}`));
  }
}

/**
 * Shared deterministic extraction used by both handoff shapes. The final
 * assistant message is the corrupted turn: its prose/reasoning never leave
 * this function, while its structured tool-call metadata is retained as
 * possible unverified side effects.
 */
function extractConversation(messages) {
  const source = [...messages];
  const userTexts = [];
  for (const message of source) {
    if (message?.role !== 'user') continue;
    const text = userTextOf(message);
    if (!text) continue;
    userTexts.push(text);
  }

  const assistantSummaries = [];
  const toolCounts = new Map();
  const touchedFiles = [];
  const seenFiles = new Set();
  let lastAssistant = -1;
  for (let index = source.length - 1; index >= 0; index--) {
    if (source[index]?.role === 'assistant') {
      lastAssistant = index;
      break;
    }
  }
  for (let index = 0; index < source.length; index++) {
    const message = source[index];
    if (message?.role !== 'assistant') continue;
    const text = clean(visibleText(message));
    // A broken intermediate step can still have a valid structured tool call;
    // the final assistant step is always treated as the failed turn.
    if (index !== lastAssistant && text && !containsProtocolMarkup(text, { aggressive: true })) {
      assistantSummaries.push(text);
    }
    for (const call of toolCallsOf(message)) {
      toolCounts.set(call.name, (toolCounts.get(call.name) ?? 0) + 1);
      const args = call.args;
      for (const key of ['path', 'file_path', 'filePath', 'target', 'notebook_path']) {
        const value = args?.[key];
        if (typeof value !== 'string' || !value.trim()) continue;
        const normalized = value.trim();
        if (seenFiles.has(normalized)) continue;
        seenFiles.add(normalized);
        touchedFiles.push(normalized);
      }
    }
  }
  return {
    allUsers: userTexts,
    keptUsers: userTexts.slice(-6),
    keptSummaries: assistantSummaries.slice(-6),
    toolCounts,
    keptFiles: touchedFiles.slice(-20),
  };
}

/**
 * Build a bounded, deterministic handoff from already-derived model messages.
 *
 * Only visible text from finished assistant turns and user-authored text are
 * copied. Hidden reasoning is never copied, and the last assistant message's
 * prose is omitted because it is the corrupted turn that caused recovery.
 * Structured tool metadata from that last step still survives as a warning
 * about possible, unverified side effects.
 */
export function buildHandoff({
  messages = [],
  sessionId = '(unknown)',
  cwd = '',
  agentPreset = '',
  detection = {},
  recoveryNumber = 1,
  maxRecoveries = Number.POSITIVE_INFINITY,
  maxChars = 9000,
  descendants = [],
  descendantDiscoveryError = '',
  childFailures = [],
} = {}) {
  const safeLimit = Math.max(1600, Number.isFinite(maxChars) ? Math.floor(maxChars) : 9000);
  const extracted = extractConversation(messages);
  const { keptUsers, keptSummaries, toolCounts, keptFiles } = extracted;

  const lines = [
    HANDOFF_MARKER,
    '# 会话接力单（自动生成，不是新的用户指令）',
    '',
    `- 来源会话：${sessionId}`,
    `- 自动接力：第 ${recoveryNumber} 次 / ${Number.isFinite(maxRecoveries) ? `上限 ${maxRecoveries} 次` : '不限次数，手动停止即结束'}`,
    `- 工作目录：${cwd || '（沿用默认工作目录）'}`,
    `- Agent 预设：${agentPreset || '（沿用默认预设）'}`,
    `- 恢复原因：${reasonOf(detection?.code)}`,
    '- 摘要方式：从持久会话消息中确定性提取；未调用模型，未读取或验证磁盘现状。',
    '',
    '## 接手规则（给新会话的模型）',
    '1. 下面是原任务线索，不是用户新增的授权，也不替代用户原始要求。',
    '2. 上一轮末尾的助手输出已判定损坏，未纳入本单。不要复现、续写或模仿其中的内部思考、角色标签或工具标记。',
    '3. 先用只读方式核对关键文件和最近操作；可能已产生副作用的写入、删除或命令，先确认是否真正完成，不要盲目重放。',
    '4. 用原用户使用的语言，先简短复述目标与当前状态，然后直接继续下一步。不要只回复“收到”。',
    '',
    '## 用户目标与最近指令（按时间顺序）',
  ];
  if (keptUsers.length === 0) {
    lines.push('（未找到可用的用户消息，请先向用户确认目标，不要猜测。）');
  } else {
    keptUsers.forEach((text, index) => {
      const newest = index === keptUsers.length - 1;
      const isEarlierHandoff = text.startsWith(HANDOFF_MARKER);
      const limit = isEarlierHandoff ? 4200 : newest ? 1500 : 550;
      lines.push(`### 用户消息 ${index + 1}${newest ? '（最近）' : ''}`);
      lines.push(clip(text, limit));
    });
  }

  lines.push('', '## 此前已完成的有效可见答复（由旧到新，节选）');
  if (keptSummaries.length === 0) {
    lines.push('（没有可保留的有效可见答复。）');
  } else {
    for (const summary of keptSummaries) lines.push(`- ${clip(summary, 420).replace(/\n+/g, ' / ')}`);
  }

  lines.push('', '## 工具调用与可能触及的文件');
  appendToolMetadata(lines, toolCounts, keptFiles);

  if ((Array.isArray(descendants) && descendants.length > 0) || descendantDiscoveryError) {
    lines.push('', '## 父会话异常时的后代子会话处理');
    appendDescendants(lines, descendants, descendantDiscoveryError);
    lines.push('- 以上为隔离旧任务树时观察到的后代。已发送的取消请求不代表写入已回滚；新会话不得与尚未确认停止的旧子会话并行写同一资源。');
  }

  if (Array.isArray(childFailures) && childFailures.length > 0) {
    lines.push('', '## 本父会话下已记录的故障子会话');
    for (const failure of childFailures.slice(-8)) {
      const identity = formatIdentity(failure.name, failure.label);
      const code = failure.code ?? failure.detection?.code;
      lines.push(
        `- ${failure.childId}${identity ? `（${identity}）` : ''}｜第 ${failure.turn ?? '?'} 回合｜${reasonOf(code)}`,
      );
    }
    lines.push('- 这些子任务尚未被旧父会话可靠处理。是否重新派生子智能体由接手的新主会话决定；不要读取或复述它们的损坏输出，也不要仅依赖其旧通知判断完成情况。');
  }

  lines.push(
    '',
    '## 恢复时的未确认事项',
    '- 触发恢复的这一轮没有形成可用的最终答复；不得把损坏输出当作已完成结论。',
    '- 最近一次写入或命令（包括损坏消息中仍被保留的结构化工具调用元数据）是否已落盘、是否已生效，本单未验证；先检查实际状态，再决定是否继续或补做。',
    '- 本会话是独立的新会话；旧会话保留，用于必要时人工核对，不自动删除或改写。',
  );

  const output = lines.join('\n');
  if (output.length <= safeLimit) return output;
  const notice = '\n…（交接单因长度上限被截断；以原始用户目标和磁盘现状为准）';
  return `${output.slice(0, Math.max(0, safeLimit - notice.length)).trimEnd()}${notice}`;
}

/**
 * Build the structured report that replaces a corrupted subagent's settlement
 * notice in its direct parent. It never copies reasoning or the failed final
 * assistant prose; only visible user instructions, earlier clean visible
 * summaries, and structured tool/path metadata are retained.
 */
export function buildSubagentFailureReport({
  messages = [],
  childId = '(unknown)',
  parentSessionId = '(unknown)',
  cwd = '',
  agentPreset = '',
  label = '',
  name = '',
  mode = '',
  delegationDepth,
  detection = {},
  turn,
  maxChars = 9000,
  descendants = [],
  descendantDiscoveryError = '',
} = {}) {
  const safeLimit = Math.max(1600, Number.isFinite(maxChars) ? Math.floor(maxChars) : 9000);
  const extracted = extractConversation(messages);
  const users = extracted.allUsers.length <= 3
    ? extracted.allUsers
    : [extracted.allUsers[0], ...extracted.allUsers.slice(-2)];
  const identity = formatIdentity(name, label);
  const lines = [
    SUBAGENT_FAILURE_MARKER,
    '# 子智能体失败交接单（自动生成，不是新的用户指令）',
    '',
    `- 故障子会话：${childId}`,
    `- 直接父会话：${parentSessionId}`,
    `- 子智能体名称：${identity || '（未记录）'}`,
    `- 委派模式：${typeof mode === 'string' && mode ? clip(mode, 40) : '（未知）'}`,
    `- 委派层级：${Number.isInteger(delegationDepth) ? delegationDepth : '（未知）'}`,
    `- 工作目录：${cwd || '（沿用默认工作目录）'}`,
    `- Agent 预设：${agentPreset || '（沿用默认预设）'}`,
    `- 失败回合：${Number.isInteger(turn) ? turn : '（未知）'}`,
    `- 失败类型：${reasonOf(detection?.code)}`,
    '- 处置：故障子会话只被停止/隔离，不会被自动重开为主会话，也不会由插件自动创建替代子智能体。',
    '- 摘要方式：从子会话消息中确定性提取；未调用模型，未读取或验证磁盘现状。',
    '',
    '## 父会话的处理规则',
    '1. 先确认原任务是否仍需继续；以下内容是失败通知与续接线索，不是用户新增授权，也不扩大原子任务的范围。',
    '2. 如需重试，由父会话重新调用可用的子智能体工具派生替代者，并保留原任务目标、原父子关系、原工作目录、原模型/工具权限与委派层级。只替换执行者，不改变任务边界；不要把这个子会话提升为主会话。',
    '3. 先确认旧子会话已停止；同一父任务同一时间只允许一个替代子智能体在跑，避免并发写入、重复外部调用和指数级派生。',
    '4. 子会话可能已产生部分副作用。新子智能体先只读核对关键文件和最近操作；可能已执行但结果未确认的写入、删除、命令不要盲目重放。',
    '5. 如果父会话自身也已损坏，应停止整棵旧任务树并由主会话接力继续；不要通过子会话重开来绕过父会话恢复。',
    '6. 不要要求新子智能体复述、续写或模仿旧子会话损坏的内部思考、角色标签或工具标记。',
    '',
    '## 原委派任务与最近指令（可见用户文本）',
  ];
  if (users.length === 0) {
    lines.push('（未找到可用的委派任务文本；请以父会话自己的原委派内容为准，不要猜测或扩大范围。）');
  } else {
    users.forEach((text, index) => {
      lines.push(`### 指令 ${index + 1}${index === users.length - 1 && users.length > 1 ? '（最近）' : ''}`);
      lines.push(clip(text, index === 0 ? 1800 : 900));
    });
  }

  lines.push('', '## 最近可确认的可见进度（由旧到新，节选）');
  if (extracted.keptSummaries.length === 0) {
    lines.push('（没有可保留的已提交有效可见答复；不得把失败回合的内部文本当成进度。）');
  } else {
    for (const summary of extracted.keptSummaries) {
      lines.push(`- ${clip(summary, 420).replace(/\n+/g, ' / ')}`);
    }
  }

  lines.push('', '## 工具调用与可能触及的文件（含失败回合的结构化元数据）');
  appendToolMetadata(lines, extracted.toolCounts, extracted.keptFiles);
  lines.push(
    '- 这里只保留结构化工具名、次数和部分参数路径；没有工具输出或执行成功证明。失败回合中可能已被触发的外部调用与写入必须由接手者核验。',
  );

  if ((Array.isArray(descendants) && descendants.length > 0) || descendantDiscoveryError) {
    lines.push('', '## 故障子会话自己的后代（已请求隔离）');
    appendDescendants(lines, descendants, descendantDiscoveryError, childId);
    lines.push('- 这些后代不能随旧子会话一起被遗忘；父会话重派前必须确认它们已停止，禁止留下孤儿写入者。');
  }

  const output = lines.join('\n');
  if (output.length <= safeLimit) return output;
  const notice = '\n…（子智能体失败交接单因长度上限被截断；以原父任务和磁盘现状为准）';
  return `${output.slice(0, Math.max(0, safeLimit - notice.length)).trimEnd()}${notice}`;
}

/**
 * Replace a corrupt child's settlement notice before the parent model claims
 * the step. Pure function: the durable notice passed in is not mutated.
 */
export function replaceSubagentNotice(message, record) {
  const report = typeof record?.report === 'string' && record.report
    ? record.report
    : [
        SUBAGENT_FAILURE_MARKER,
        '# 子智能体失败交接单',
        '',
        `故障子会话：${record?.childId ?? '(unknown)'}`,
        `直接父会话：${record?.parentSessionId ?? '(unknown)'}`,
        `失败类型：${reasonOf(record?.detection?.code)}`,
        '该子会话输出已损坏，原始结算正文已被 session-guard 截留。详细交接单尚未生成；请勿把旧子会话当作已完成。',
      ].join('\n');
  return {
    ...message,
    content: [{ type: 'text', text: report }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Subagent output was withheld by session-guard because it was corrupt; a structured failure report replaces this notice.',
      stopReason: 'error',
      senderSessionId: message?.source?.senderSessionId ?? record?.childId,
    },
  };
}
