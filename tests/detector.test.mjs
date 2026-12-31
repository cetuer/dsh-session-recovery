import assert from 'node:assert/strict';
import test from 'node:test';
import {
  StreamTracker,
  detectFinalMessage,
  detectRepetitionLoop,
  detectRoleTagLoop,
  detectVisibleToolMarkup,
  detectVisibleThinkingMarkup,
  detectVisibleReasoning,
  detectGenericDegeneration,
  detectGenericWrappedBlock,
  containsProtocolMarkup,
  readAssistantRecord,
} from '../lib/detector.mjs';

const leakedPlanning =
  'Need read hap_reverse_notes.md maybe initial findings like TLS. Also maybe hap_reverse_phase2_report.md lines 191-226 includes Constant summary. Need see secrets categories, crypto names. Let’s read lines 125-226 maybe. Also lines after 416? Native wasm not vulnerability likely not needed. Read notes full is small.';

test('inline examples split before the closing backtick never trigger live cancellation', () => {
  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'inline' });
  assert.equal(tracker.observe({ type: 'text-delta', text: '协议示例 `<thinking>' }), null);
  assert.equal(tracker.observe({ type: 'text-delta', text: '` 仅供说明。' }), null);
  assert.equal(tracker.observe({ type: 'text-delta', text: '<thinking>' }).code, 'VISIBLE_THINKING_TAG_LEAK');
});

test('a long punctuation loop is detected at the boundary outside code only', () => {
  assert.equal(detectRepetitionLoop('!'.repeat(511)), null);
  assert.equal(detectRepetitionLoop('!'.repeat(512)).code, 'REPETITION_LOOP');
  assert.equal(detectRepetitionLoop('```\n' + '!'.repeat(512) + '\n```'), null);
  assert.equal(detectFinalMessage({ reasoning: '继续。'.repeat(120) }).code, 'REPETITION_LOOP');
});

test('completed blocks with no deltas detect damage without echoing text into the next block', () => {
  const tracker = new StreamTracker();
  const end = (type, text) => tracker.observe({ type: 'block-end', block: { type, text } });
  tracker.start({ attemptId: 'only-blocks' });
  assert.equal(end('tool-call', ''), null);
  assert.equal(end('reasoning', '<thinking>'), null);
  assert.equal(end('text', '正常答复。'), null);
  assert.equal(end('text', '<thinking>').code, 'VISIBLE_THINKING_TAG_LEAK');
  tracker.start({ attemptId: 'tool' });
  assert.equal(end('text', '<invoke>').code, 'TOOL_MARKUP_AS_TEXT');
  tracker.start({ attemptId: 'loop' });
  assert.equal(end('reasoning', '</answer>'.repeat(8)).channel, 'reasoning');
  tracker.start({ attemptId: 'words' });
  assert.equal(end('text', 'alpha beta gamma delta '.repeat(40)).code, 'GENERIC_DEGENERATION_LOOP');
  tracker.start({ attemptId: 'phrase' });
  assert.equal(end('text', '继续工作。'.repeat(60)).code, 'REPETITION_LOOP');
  tracker.start({ attemptId: 'split' });
  const part = '继续工作。'.repeat(30);
  tracker.observe({ type: 'text-delta', text: part });
  assert.equal(end('text', part), null);
  assert.equal(tracker.text, part);
});

test('detects the pasted closing-tag loop in visible text', () => {
  const loop = '</conversation> </assistant> '.repeat(260);
  const detected = detectRoleTagLoop(loop);
  assert.equal(detected?.code, 'ROLE_TAG_LOOP');
  assert.ok(detected.tags >= 8);
});

test('does not flag prose or fenced examples that merely mention role tags', () => {
  assert.equal(detectRoleTagLoop('一个正常的结束标记是 </assistant>，另一个是 </conversation>。'), null);
  const fenced = ['例如下面这段错误输出：', '```text', '</assistant> '.repeat(20), '```', '这就是全部示例。'].join('\n');
  assert.equal(detectRoleTagLoop(fenced), null);
});

test('StreamTracker detects tags split across deltas without treating reasoning as visible text', () => {
  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'a1' });
  for (let i = 0; i < 80; i++) {
    if (tracker.live) break;
    tracker.observe({ type: 'text-delta', text: ['</conversation> ', '</assistant> ', '</user> ', '</assistant> '][i % 4] });
  }
  assert.equal(tracker.live?.code, 'ROLE_TAG_LOOP');

  tracker.start({ attemptId: 'a2' });
  tracker.observe({ type: 'reasoning-delta', text: 'A normal thought may mention one closing tag such as </thinking>.' });
  assert.equal(tracker.live, null);

  tracker.start({ attemptId: 'a3' });
  tracker.observe({ type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{}' });
  tracker.observe({ type: 'text-delta', text: '</assistant> '.repeat(30) });
  assert.equal(tracker.hasStructuredTools, true);
  assert.equal(tracker.live, null);
});

test('detects visible <thinking> wrappers, including alongside a valid structured tool call', () => {
  const leaked =
    '<thinking>\\" \\"Session file missing? Inspect the directory first. Let’s check the actual paths and then patch the script.</thinking>';
  assert.equal(detectVisibleThinkingMarkup(leaked)?.code, 'VISIBLE_THINKING_TAG_LEAK');
  const record = {
    text: leaked,
    reasoning: '',
    hasStructuredTools: true,
    finishReason: 'tool-calls',
  };
  assert.equal(detectFinalMessage(record)?.code, 'VISIBLE_THINKING_TAG_LEAK');

  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'visible-wrapper' });
  tracker.observe({ type: 'text-delta', text: leaked });
  assert.equal(tracker.live?.code, 'VISIBLE_THINKING_TAG_LEAK');
  tracker.observe({ type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{}' });
  assert.equal(tracker.live?.code, 'VISIBLE_THINKING_TAG_LEAK', 'a tool call must not erase visible leakage already seen');

  const toolsFirst = new StreamTracker();
  toolsFirst.start({ attemptId: 'tools-first' });
  toolsFirst.observe({ type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{}' });
  toolsFirst.observe({ type: 'text-delta', text: leaked });
  assert.equal(toolsFirst.live?.code, 'VISIBLE_THINKING_TAG_LEAK', 'visible leakage after a tool-call delta is still detected');

  assert.equal(detectVisibleThinkingMarkup('Use a <thinking> tag before the answer.')?.code, 'VISIBLE_THINKING_TAG_LEAK');
  assert.equal(detectVisibleThinkingMarkup('```xml\n<thinking>' + 'example '.repeat(20) + '</thinking>\n```'), null);
  assert.equal(detectVisibleThinkingMarkup('Write the marker as `<thinking>` in inline code.'), null);
  const wrappedAnalysis = '<analysis>\nWe need inspect the next file. Let us check the path and then patch it carefully.\n</analysis>';
  assert.equal(detectVisibleThinkingMarkup(wrappedAnalysis)?.code, 'VISIBLE_THINKING_TAG_LEAK');
  const analysisTracker = new StreamTracker();
  analysisTracker.start({ attemptId: 'analysis-wrapper' });
  analysisTracker.observe({ type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{}' });
  analysisTracker.observe({ type: 'text-delta', text: wrappedAnalysis });
  assert.equal(analysisTracker.live?.code, 'VISIBLE_THINKING_TAG_LEAK');
});

test('detects raw visible tool markup and broadly filters protocol tags from summaries', () => {
  const leaked = '<tool_calls>\n<invoke name="pwsh">\n<parameter name="command">dir</parameter>\n</invoke>';
  assert.equal(detectVisibleToolMarkup(leaked)?.code, 'TOOL_MARKUP_AS_TEXT');
  assert.equal(detectFinalMessage({ text: leaked, hasStructuredTools: true, finishReason: 'tool-calls' })?.code, 'TOOL_MARKUP_AS_TEXT');
  const rawCallSyntax = 'assistant to=functions.pwsh\n{"command":"dir"}\nWe should continue.';
  assert.equal(detectVisibleToolMarkup(rawCallSyntax)?.code, 'TOOL_MARKUP_AS_TEXT');
  assert.equal(containsProtocolMarkup(rawCallSyntax), true);
  assert.equal(containsProtocolMarkup('prefix <thinking> leakage'), true);
  assert.equal(containsProtocolMarkup('prefix </message> leakage'), true);
  assert.equal(containsProtocolMarkup('A normal explanation about `<thinking>` in inline code.'), false);
  assert.equal(containsProtocolMarkup('A normal answer with no tags.'), false);
});

test('raw assistant-to-function invocation syntax is detected only at line start outside code', () => {
  const rawCallSyntax = 'assistant to=functions.pwsh\n{"command":"dir"}';
  assert.equal(detectVisibleToolMarkup(rawCallSyntax)?.code, 'TOOL_MARKUP_AS_TEXT');
  assert.equal(detectFinalMessage({ text: rawCallSyntax, hasStructuredTools: true, finishReason: 'tool-calls' })?.code, 'TOOL_MARKUP_AS_TEXT');
  assert.equal(detectVisibleToolMarkup('Explain the words "assistant to=functions" in prose.'), null);
  assert.equal(detectVisibleToolMarkup('```text\nassistant to=functions.pwsh\n```'), null);
});

test('protocol summary filter catches raw tool markup and reasoning wrappers', () => {
  assert.equal(containsProtocolMarkup('prefix <thinking> leakage'), true);
  assert.equal(containsProtocolMarkup('prefix </message> leakage'), true);
  assert.equal(containsProtocolMarkup('A normal explanation about `<thinking>` in inline code.'), false);
  assert.equal(containsProtocolMarkup('A normal answer with no tags.'), false);
});

test('detects repeating raw tool close-tag loops in the reasoning channel', () => {
  const brokenReasoning =
    '\\" \\"Now run probe.</thinking>\n\n<tool_calls>\n<invoke name=\\"pwsh\\">\n<parameter name=\\"command\\">test\n' +
    '</message>\r\n</invoke>\r\n'.repeat(20);
  assert.equal(detectRoleTagLoop(brokenReasoning)?.code, 'ROLE_TAG_LOOP');
  const record = { text: '', reasoning: brokenReasoning, hasStructuredTools: false, interrupted: true };
  const detected = detectFinalMessage(record);
  assert.equal(detected?.code, 'ROLE_TAG_LOOP');
  assert.equal(detected?.channel, 'reasoning');

  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'reasoning-loop' });
  for (const part of brokenReasoning.match(/[\s\S]{1,17}/g)) tracker.observe({ type: 'reasoning-delta', text: part });
  assert.equal(tracker.live?.code, 'ROLE_TAG_LOOP');
  assert.equal(tracker.live?.channel, 'reasoning');
});

test('flags the reported leaked planning monologue only as a final visible message', () => {
  const signal = detectVisibleReasoning(leakedPlanning);
  assert.equal(signal?.code, 'VISIBLE_REASONING_LEAK');
  assert.ok(signal.score >= 4.5);
  assert.equal(detectFinalMessage({ text: leakedPlanning, finishReason: 'stop' })?.code, 'VISIBLE_REASONING_LEAK');
  assert.equal(detectFinalMessage({ text: leakedPlanning, finishReason: 'stop', hasStructuredTools: true }), null);
  assert.equal(detectFinalMessage({ text: leakedPlanning, finishReason: 'tool-calls' }), null);
});

test('normal user-facing answers and short commentary are not classified as leaked reasoning', () => {
  const answer =
    '已完成修复。根因是流式解析器把部分内部思考放进了 content，而且代理层截断了输出预算。\n\n下一步建议先核对测试结果，再决定是否升级依赖；旧会话保留用于回查。';
  assert.equal(detectFinalMessage({ text: answer, finishReason: 'stop' }), null);
  assert.equal(detectFinalMessage({ text: 'Let me check the file first.', finishReason: 'stop' }), null);
  assert.equal(detectFinalMessage({ text: 'Let’s read the docs. We need to check the config. Maybe you can retry.', finishReason: 'stop' }), null);
});

test('reasoning-only completion is detected, but a structured tool call or ordinary silence is not', () => {
  assert.equal(detectFinalMessage({ text: '', reasoning: 'The user wants X. I should edit two files.', finishReason: 'stop' })?.code, 'REASONING_ONLY');
  assert.equal(detectFinalMessage({ text: '', reasoning: 'thinking', hasStructuredTools: true }), null);
  assert.equal(detectFinalMessage({ text: '', reasoning: '' }), null);
});

test('repetition loop requires a dense verbatim tail, not a short repeated word', () => {
  const loop = "Let's write. (Proceed.) (End.) [Final.] ".repeat(40);
  assert.equal(detectRepetitionLoop(loop)?.code, 'REPETITION_LOOP');
  assert.equal(detectFinalMessage({ text: loop, finishReason: 'stop' })?.code, 'REPETITION_LOOP');
  assert.equal(detectRepetitionLoop('ha '.repeat(100)), null);
});

test('reads finish reason from committed stream records', () => {
  const record = readAssistantRecord({
    message: { content: [{ type: 'text', text: 'partial' }] },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }],
  });
  assert.equal(record.finishReason, 'max-tokens');
  assert.equal(record.text, 'partial');
  assert.equal(record.hasStructuredTools, false);
  assert.equal(record.reasoning, '');
});

test('closing-tag loops are detected for arbitrary tag names, live and final', () => {
  const loop = '</zeta_stage> </omega_boundary> '.repeat(90);
  const detected = detectRoleTagLoop(loop);
  assert.equal(detected?.code, 'ROLE_TAG_LOOP');
  assert.ok(detected.tags >= 8);
  assert.equal(detectFinalMessage({ text: loop, finishReason: 'stop' })?.code, 'ROLE_TAG_LOOP');

  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'unknown-tags' });
  tracker.observe({ type: 'text-delta', text: loop });
  assert.equal(tracker.live?.code, 'ROLE_TAG_LOOP');
});

test('generic token degeneration catches unlisted loops without flagging a single interjection', () => {
  const loop = 'alpha beta gamma delta '.repeat(40);
  assert.equal(detectGenericDegeneration(loop)?.code, 'GENERIC_DEGENERATION_LOOP');
  // The exact suffix repetition is more specific than the generic token
  // fallback; both are recoverable, but final classification reports the
  // precise rule that matched.
  assert.equal(detectFinalMessage({ text: loop, finishReason: 'stop' })?.code, 'REPETITION_LOOP');
  assert.equal(detectGenericDegeneration('ha '.repeat(100)), null);

  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'generic-text' });
  tracker.observe({ type: 'text-delta', text: loop });
  assert.equal(tracker.live?.code, 'GENERIC_DEGENERATION_LOOP');
  assert.equal(tracker.live?.channel, 'text');

  const reasoningTracker = new StreamTracker();
  reasoningTracker.start({ attemptId: 'generic-reasoning' });
  reasoningTracker.observe({ type: 'reasoning-delta', text: loop });
  assert.equal(reasoningTracker.live?.code, 'GENERIC_DEGENERATION_LOOP');
  assert.equal(reasoningTracker.live?.channel, 'reasoning');
  const final = detectFinalMessage({ text: '', reasoning: loop, finishReason: 'stop' });
  assert.equal(final?.code, 'GENERIC_DEGENERATION_LOOP');
  assert.equal(final?.channel, 'reasoning');

  // A varied loop with no exact repeated suffix is caught only by the generic
  // detector, including on the final visible channel.
  const varied = Array.from({ length: 24 }, (_, index) => {
    const words = ['alpha', 'beta', 'gamma', 'delta'];
    return `${words[index % 4]} ${words[(index + 1) % 4]} ${words[(index + 2) % 4]} ${words[(index + 3) % 4]}`;
  }).join(' ');
  assert.equal(detectRepetitionLoop(varied), null);
  assert.equal(detectGenericDegeneration(varied)?.code, 'GENERIC_DEGENERATION_LOOP');
  assert.equal(detectFinalMessage({ text: varied, finishReason: 'stop' })?.code, 'GENERIC_DEGENERATION_LOOP');
});

test('unknown wrappers around visible planning are detected structurally, not by tag name', () => {
  const wrapped =
    '<internal_scratch>\nWe need inspect the configuration first. Let me read the deployment notes and then check the failing tests carefully.\n</internal_scratch>';
  assert.equal(detectGenericWrappedBlock(wrapped)?.code, 'GENERIC_PROTOCOL_MARKUP');
  assert.equal(detectGenericWrappedBlock(wrapped)?.wrapper, 'internal_scratch');
  assert.equal(detectFinalMessage({ text: wrapped, finishReason: 'stop' })?.code, 'GENERIC_PROTOCOL_MARKUP');
  assert.equal(containsProtocolMarkup(wrapped), true);
  assert.equal(detectGenericWrappedBlock('```xml\n' + wrapped + '\n```'), null);

  const standardPlanning =
    '<details>\nWe need inspect the configuration first. Let me read the deployment notes and then check the failing tests carefully.\n</details>';
  assert.equal(detectGenericWrappedBlock(standardPlanning)?.code, 'GENERIC_PROTOCOL_MARKUP');
  const ordinaryHtml =
    '<details><summary>Deployment notes</summary><p>Run the test suite before publishing the release.</p></details>';
  assert.equal(detectGenericWrappedBlock(ordinaryHtml), null);
  assert.equal(containsProtocolMarkup(ordinaryHtml), false);
  assert.equal(containsProtocolMarkup(ordinaryHtml, { aggressive: true }), true);
});

test('detects dropped-> and malformed reasoning wrappers live, final, and in protocol filtering', () => {
  const droppedThinking =
    '<thinkingWe have new AI endpoints not in prior endpoint index, including read-only:\n- `/invoke/api/example`';
  const hit = detectVisibleThinkingMarkup(droppedThinking);
  assert.equal(hit?.code, 'VISIBLE_THINKING_TAG_LEAK');
  assert.equal(hit?.wrappers, 1);
  assert.equal(
    detectFinalMessage({ text: droppedThinking, hasStructuredTools: true, finishReason: 'tool-calls' })?.code,
    'VISIBLE_THINKING_TAG_LEAK',
  );
  assert.equal(containsProtocolMarkup(droppedThinking), true);

  // Other dropped-> opening variants: <think + uppercase, backtick-delimited token, CJK, whitespace/quote.
  for (const sample of [
    '<thinkThe log reveals the user started modifying index.js.',
    '<thinking`tokenSkipPath` includes both servlets.',
    '<thinking我们需要先检查接口参数。',
    '<thinking we should inspect the routes first.',
    '" "<thinking"Check the proxy config."',
    '<thoughtWe need to verify the response.',
  ]) {
    const detected = detectVisibleThinkingMarkup(sample);
    assert.equal(detected?.code, 'VISIBLE_THINKING_TAG_LEAK', sample);
    assert.equal(detected?.wrappers, 1, sample);
    assert.equal(containsProtocolMarkup(sample), true, sample);
  }

  // Complete <thought>, short paired <thought>, standalone </thought>, trailing-word closing tag, and truncated </think.
  const longThought = '<thought>\n' + 'Inspect the endpoint and verify parameters carefully. '.repeat(3) + '</thought>';
  assert.equal(detectVisibleThinkingMarkup(longThought)?.code, 'VISIBLE_THINKING_TAG_LEAK');
  assert.ok(detectVisibleThinkingMarkup(longThought)?.wrappedChars >= 80);
  assert.equal(detectVisibleThinkingMarkup('<thought>short</thought>')?.wrappers, 2);
  assert.equal(detectVisibleThinkingMarkup('</thought>\n\n')?.wrappers, 1);
  assert.equal(detectVisibleThinkingMarkup('Check exact tag search.</think content>')?.wrappers, 1);
  assert.equal(detectVisibleThinkingMarkup('Use read. Need speed.</think')?.wrappers, 1);
  assert.equal(detectVisibleThinkingMarkup('Done.</thinking\nNow answer:')?.wrappers, 1);
  assert.equal(containsProtocolMarkup('Use read. Need speed.</think'), true);

  // Streaming split across deltas: wait on bare `<thinking`, fire as soon as `We` arrives;
  // also verify block-end (non-streaming adapter) catches dropped-> leakage.
  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'dropped-gt-stream' });
  assert.equal(tracker.observe({ type: 'text-delta', text: '<thinking' }), null);
  assert.equal(tracker.observe({ type: 'text-delta', text: 'We have new AI endpoints' })?.code, 'VISIBLE_THINKING_TAG_LEAK');

  const blockTracker = new StreamTracker();
  blockTracker.start({ attemptId: 'dropped-gt-block' });
  assert.equal(
    blockTracker.observe({ type: 'block-end', block: { type: 'text', text: droppedThinking } })?.code,
    'VISIBLE_THINKING_TAG_LEAK',
  );
});

test('does not false-positive on generics, identifiers, comparisons, or code examples near reasoning names', () => {
  for (const safe of [
    'Use List<ThinkingStep> and Promise<AnalysisResult> for typed pipelines.',
    'A custom <ThinkingMode> or <thinker> or <thinking-mode> or <thinking_budget> tag in prose.',
    'Close with </thinker> when discussing custom XML.',
    'Check if count < thinkingThreshold and x < think.',
    'foo<thinkingBar should stay ignored because of identifier prefix.',
    'Inline example `<thinkingWe have new AI endpoints` stays ignored.',
    '```text\n<thinkingWe have new AI endpoints\n</think\n```',
  ]) {
    assert.equal(detectVisibleThinkingMarkup(safe), null, safe);
    assert.equal(containsProtocolMarkup(safe), false, safe);
  }

  // Split inline code around `<thinkingWe` must not trigger mid-stream.
  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'dropped-gt-inline-code' });
  assert.equal(tracker.observe({ type: 'text-delta', text: '例如 `<thinkingWe have' }), null);
  assert.equal(tracker.observe({ type: 'text-delta', text: '` 只是示例。' }), null);
});

test('detects double-bracket reasoning wrappers in visible output and streaming', () => {
  const leaked =
    '[[thinking]]  Good: `OnestService.webUploadPicFile` (used by old registration) uploads `facePicId=headId` ' +
    'to `ObsConstant.CARD` bucket. `FaceCollectManager` newer face registration uploads `rxAttachId` image ' +
    '`faceSrl.jpg` via `uploadPicFile2Onest`, which picks **IMAGE** bucket if `checkImage(key)` true else CARD. ' +
    '`sfzattachId` from card reader likely also CARD/IMAGE. `h5downloadObsFile` only offers `flag=0 -> ATTACHED` ' +
    'or `flag=1 -> RECEIPT+region`. Therefore face registration images are in CARD/IMAGE buckets and ' +
    '**not reachable through h5downloadObsFile**.';
  const hit = detectVisibleThinkingMarkup(leaked);
  assert.equal(hit?.code, 'VISIBLE_THINKING_TAG_LEAK');
  assert.equal(hit?.wrappers, 1);
  assert.equal(containsProtocolMarkup(leaked), true);
  assert.equal(
    detectFinalMessage({ text: leaked, hasStructuredTools: true, finishReason: 'tool-calls' })?.code,
    'VISIBLE_THINKING_TAG_LEAK',
  );
  assert.equal(detectVisibleThinkingMarkup('[[thought]]short[[/thought]]')?.wrappers, 2);
  assert.equal(detectVisibleThinkingMarkup('[[/analysis]]')?.wrappers, 1);
  assert.equal(detectVisibleThinkingMarkup('[[ reasoning ]] wrapped')?.wrappers, 1);
  assert.equal(detectVisibleThinkingMarkup('[[THINKING]]  Mixed-case marker.')?.wrappers, 1);

  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'bracket-thinking-split' });
  assert.equal(tracker.observe({ type: 'text-delta', text: '[[thin' }), null);
  assert.equal(
    tracker.observe({ type: 'text-delta', text: 'king]]  Good: inspect the upload path.' })?.code,
    'VISIBLE_THINKING_TAG_LEAK',
  );

  const blockTracker = new StreamTracker();
  blockTracker.start({ attemptId: 'bracket-thinking-block' });
  assert.equal(
    blockTracker.observe({ type: 'block-end', block: { type: 'text', text: leaked } })?.code,
    'VISIBLE_THINKING_TAG_LEAK',
  );

  const toolTracker = new StreamTracker();
  toolTracker.start({ attemptId: 'bracket-thinking-tool' });
  toolTracker.observe({ type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{}' });
  toolTracker.observe({ type: 'text-delta', text: leaked });
  assert.equal(toolTracker.live?.code, 'VISIBLE_THINKING_TAG_LEAK');

  assert.equal(detectVisibleThinkingMarkup('示例 `[[thinking]]` 不应触发。'), null);
  assert.equal(detectVisibleThinkingMarkup('```text\n[[thinking]]\n```'), null);
  assert.equal(containsProtocolMarkup('示例 `[[thinking]]` 不应触发。'), false);
});

test('detects full-width-bar DSML closing tags in visible output and streaming', () => {
  const bar = '\uFF5C';
  const tag = (name, { close = true, spaced = false } = {}) => {
    const namespace = spaced ? `${bar} DSML ${bar}` : `${bar}DSML${bar}`;
    return ['<', close ? '/' : '', namespace, ' ', name, '>'].join('');
  };
  const leaked = [tag('parameter'), tag('invoke'), tag('calls')].join('\n');
  const hit = detectVisibleToolMarkup(leaked);
  assert.equal(hit?.code, 'TOOL_MARKUP_AS_TEXT');
  assert.equal(containsProtocolMarkup(leaked), true);
  assert.equal(
    detectFinalMessage({ text: leaked, hasStructuredTools: false, finishReason: 'stop' })?.code,
    'TOOL_MARKUP_AS_TEXT',
  );
  for (const sample of [
    tag('parameter'),
    tag('invoke'),
    tag('calls'),
    tag('function_calls', { close: false }),
    tag('parameter', { spaced: true }),
    tag('parameter').replace('｜ parameter', '｜parameter'),
  ]) {
    assert.equal(detectVisibleToolMarkup(sample)?.code, 'TOOL_MARKUP_AS_TEXT', sample);
    assert.equal(containsProtocolMarkup(sample), true, sample);
  }
  assert.equal(detectVisibleToolMarkup('```text\n' + leaked + '\n```'), null);
  assert.equal(containsProtocolMarkup('inline `' + tag('parameter') + '` example'), false);

  const tracker = new StreamTracker();
  tracker.start({ attemptId: 'dsml-stream' });
  assert.equal(tracker.observe({ type: 'text-delta', text: ['<', '/', bar, 'DSM'].join('') }), null);
  assert.equal(
    tracker.observe({ type: 'text-delta', text: 'L' + bar + ' parameter>\n' })?.code,
    'TOOL_MARKUP_AS_TEXT',
  );

  const blockTracker = new StreamTracker();
  blockTracker.start({ attemptId: 'dsml-block' });
  assert.equal(
    blockTracker.observe({ type: 'block-end', block: { type: 'text', text: leaked } })?.code,
    'TOOL_MARKUP_AS_TEXT',
  );
});
