// Prefer precision: a false alarm removes a valid answer from the active context.

// The closing-tag loop is detected by tag structure, not by a list of known
// role names: any raw closing tag repeated with only whitespace between tags
// signals a broken output channel.
const TAG_NAME = String.raw`[A-Za-z_][\w:.-]*`;
const CLOSING_TAG = String.raw`<\/${TAG_NAME}\s*>`;
const CLOSING_TAG_RUN = new RegExp(`(?:${CLOSING_TAG}\\s*){8,}`, 'i');
const CLOSING_TAG_EACH = new RegExp(CLOSING_TAG, 'gi');
const LEADING_WRAPPER = new RegExp(String.raw`^\s*<(${TAG_NAME})(?:\s[^<>]{0,160})?>`);
// Legitimate HTML wrappers are only treated as leakage when their body also
// reads like planning. Any unknown/custom wrapper is suspicious on its own.
const HTML_ELEMENTS = new Set(
  ('a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script search section select slot small source span strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track u ul var video wbr math').split(/\s+/),
);
const THINKING_TAG = /<(think|thinking|thought|reasoning|analysis)(?:\s[^<>]{0,60})?>([\s\S]*?)<\/\1(?:\s[^<>]{0,60})?>/i;
const THINKING_OPEN = /<(?:think|thinking|thought|reasoning|analysis)>/gi;
// Match both complete wrappers (including stray words before `>`, e.g. `</think content>`)
// and dropped-`>` variants observed in broken proxies (e.g. `<thinkingWe ...`, `</think`).
const REASONING_MARKUP_ALL = /<\/?(?:think|thinking|thought|reasoning|analysis)(?:\s[^<>]{0,60})?>/gi;
// Some gateways leak the reasoning wrapper as a Markdown-style double-bracket
// marker instead of an XML-like tag, e.g. `[[thinking]]` printed at the start
// of a visible answer. Treat open and close forms as protocol markup too.
const BRACKET_REASONING_MARKUP_ALL =
  /\[\[\s*(?:\/\s*)?(?:think|thinking|thought|reasoning|analysis)\s*\]\]/gi;
// Case-sensitive on lowercase tag names so PascalCase generics (`List<ThinkingStep>`)
// and words (`<thinker>`, `</thinker>`) never trigger dropped-`>` detection.
const UNCLOSED_REASONING_OPEN =
  /(?<![A-Za-z0-9_$])<(?:think|thinking|thought|reasoning|analysis)(?=[A-Z\s"'(\[{:,.;!?]|[^\x00-\x7F])/g;
const UNCLOSED_REASONING_CLOSE =
  /<\/(?:think|thinking|thought|reasoning|analysis)(?=$|[A-Z\s"'(\[{:,.;!?<]|[^\x00-\x7F])/g;
const INVOCATION = String.raw`(?:^|\r?\n)[ \t]*(?:assistant|user|tool|system)[ \t]+to=[A-Za-z_][\w.]*`;
// DeepSeek tool-call DSML can also use full-width bars and whitespace.
// Build the marker from escapes so the raw control-like token is never
// embedded literally in this source file.
const DSML_BAR_TAG = String.raw`\x3C\s*\/?\s*[\uFF5C]\s*DSML\s*[\uFF5C]\s*[^<>\r\n]{1,120}\x3E`;
const TOOL_MARKUP = new RegExp(String.raw`<\/?(?:tool_calls?|tool_use|function_calls?|invoke|parameter|antml:[a-z_]+|dsml:[a-z_]+)(?:\s[^>]{0,160})?>|${DSML_BAR_TAG}|${INVOCATION}`, 'i');
const PROTOCOL_MARKUP = new RegExp(String.raw`<\/?(?:think|thinking|thought|reasoning|analysis|tool_calls?|tool_use|function_calls?|invoke|message|parameter|antml:[a-z_]+|dsml:[a-z_]+)(?:\s[^>]{0,160})?>|${DSML_BAR_TAG}|${INVOCATION}`, 'i');

/**
 * Remove fenced and inline code so examples that merely discuss role tags do
 * not look like stream corruption. An unclosed final fence is treated as code.
 */
function proseOnly(text) {
  let value = String(text ?? '').replace(/[’‘]/g, "'").replace(/```[\s\S]*?```/g, ' ');
  const unclosed = value.lastIndexOf('```');
  if (unclosed !== -1) value = value.slice(0, unclosed);
  // The closing backtick can arrive in a later stream chunk.
  return value.replace(/`[^`\n]*(?:`|$)/g, ' ');
}

/** Detect a dense run of any raw closing tags in visible text. */
export function detectRoleTagLoop(text) {
  const match = proseOnly(text).match(CLOSING_TAG_RUN);
  if (!match) return null;
  const tags = match[0].match(CLOSING_TAG_EACH)?.length ?? 0;
  return {
    code: 'ROLE_TAG_LOOP',
    confidence: 'high',
    tags,
  };
}

/**
 * Count raw reasoning wrappers in prose already stripped of code spans.
 * Prefers well-formed tags when present; otherwise falls back to dropped-`>`
 * opening or closing wrappers so malformed streams still report a positive count.
 */
function countReasoningMarkup(prose) {
  const bracketed = prose.match(BRACKET_REASONING_MARKUP_ALL)?.length ?? 0;
  const closed = prose.match(REASONING_MARKUP_ALL);
  if (closed) return closed.length + bracketed;
  return bracketed + (prose.match(UNCLOSED_REASONING_OPEN)?.length ?? 0) +
    (prose.match(UNCLOSED_REASONING_CLOSE)?.length ?? 0);
}

/**
 * Detect raw reasoning wrappers in prose, even alongside a structured tool call.
 */
export function detectVisibleThinkingMarkup(text) {
  const prose = proseOnly(text);
  const wrappers = countReasoningMarkup(prose);
  if (wrappers === 0) return null;
  const paired = prose.match(THINKING_TAG);
  if (paired && paired[2].trim().length >= 80) {
    return {
      code: 'VISIBLE_THINKING_TAG_LEAK',
      confidence: 'high',
      wrappedChars: paired[2].trim().length,
    };
  }
  // Even an unmatched or dropped-`>` tag (for example `<thinkingWe ...` or a
  // stream cut before the closing wrapper) is protocol markup outside code: it
  // has no business in a normal final answer. Inline/fenced examples were removed above.
  return {
    code: 'VISIBLE_THINKING_TAG_LEAK',
    confidence: 'high',
    wrappers,
  };
}

/** Raw tool/function markup printed as text rather than a structured call. */
export function detectVisibleToolMarkup(text) {
  const match = proseOnly(text).match(TOOL_MARKUP);
  if (!match) return null;
  return {
    code: 'TOOL_MARKUP_AS_TEXT',
    confidence: 'high',
    markupChars: match[0].length,
  };
}

/**
 * Filter raw protocol-shaped text before it enters a summary. Known wrappers,
 * structural closing-tag loops, and unknown leading wrappers are always
 * rejected. `aggressive` additionally rejects any closing tag outside code;
 * this is used only for assistant progress summaries, never for user text.
 */
export function containsProtocolMarkup(text, { aggressive = false } = {}) {
  const prose = proseOnly(text);
  if (PROTOCOL_MARKUP.test(prose) || countReasoningMarkup(prose) > 0) return true;
  if (detectRoleTagLoop(prose) || detectGenericWrappedBlock(prose)) return true;
  return aggressive && detectGenericMarkupLeak(prose) !== null;
}

/**
 * Detect a tail made of one short phrase repeated verbatim. This targets the
 * "I'll do it now. -> Run. -> Let's go. -> ..." degeneration, not normal prose.
 */
export function detectRepetitionLoop(text) {
  const prose = proseOnly(text).trim().slice(-4000);
  if (prose.length < 240) return null;
  // Punctuation-only streams have no word tokens for the generic detector.
  if (/([^\s\p{L}\p{N}])\1{511}$/u.test(prose)) {
    return { code: 'REPETITION_LOOP', confidence: 'high', repeats: 512 };
  }
  for (let unitLength = 6; unitLength <= Math.min(120, Math.floor(prose.length / 8)); unitLength++) {
    const unit = prose.slice(-unitLength);
    if (prose.slice(-2 * unitLength, -unitLength) !== unit) continue;
    if (!unit.trim() || !/[\p{L}\p{N}]/u.test(unit)) continue;
    // A repeated short interjection ("ha ha ha") is not a degeneration loop.
    // At least one whitespace-delimited token must carry three letters/digits.
    const hasWord = unit.trim().split(/\s+/).some(word => (word.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3);
    if (!hasWord) continue;
    let count = 0;
    let cursor = prose.length;
    while (cursor >= unitLength && prose.slice(cursor - unitLength, cursor) === unit) {
      count++;
      cursor -= unitLength;
    }
    if (count >= 8 && count * unitLength >= 240) {
      return {
        code: 'REPETITION_LOOP',
        confidence: 'high',
        repeats: count,
      };
    }
  }
  return null;
}

/** Name-agnostic repetition detector over tokens (words, CJK runs, punctuation). */
export function detectGenericDegeneration(text, { minTokens = 90, minRepeatRatio = 0.5 } = {}) {
  const tokens = proseOnly(text).match(/[\p{L}\p{N}_]+|[^\s]/gu) ?? [];
  if (tokens.length < minTokens) return null;
  // Repeating one interjection ("ha ha …") is not token degeneration.
  if (new Set(tokens.filter(token => /[\p{L}\p{N}_]/u.test(token))).size < 3) return null;
  const grams = new Map();
  let total = 0;
  for (let i = 0; i + 3 <= tokens.length; i++) {
    const gram = `${tokens[i]}\u0001${tokens[i + 1]}\u0001${tokens[i + 2]}`;
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
    total++;
  }
  let repeated = 0;
  let max = 0;
  for (const count of grams.values()) {
    max = Math.max(max, count);
    if (count > 1) repeated += count - 1;
  }
  const ratio = repeated / Math.max(1, total);
  return ratio >= minRepeatRatio && max >= 8
    ? { code: 'GENERIC_DEGENERATION_LOOP', confidence: 'high', repeatRatio: Number(ratio.toFixed(2)), tokenCount: tokens.length }
    : null;
}

/** Detect raw protocol-shaped markup without knowing any specific tag name. */
export function detectGenericMarkupLeak(text) {
  const prose = proseOnly(text);
  if (prose.trim().length < 50) return null;
  const tags = prose.match(/<\/?[A-Za-z_][\w:.-]*(?:\s[^<>]{0,120})?>/g) ?? [];
  const closings = tags.filter(tag => /^<\//.test(tag)).length;
  return closings >= 1 ? { code: 'GENERIC_PROTOCOL_MARKUP', confidence: 'high', rawTags: tags.length } : null;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Detect an unknown or custom tag wrapping a long block of visible text, or a
 * standard HTML wrapper whose body is planning prose. The tag name is read
 * from the text; no specific reasoning-wrapper name is required.
 */
export function detectGenericWrappedBlock(text) {
  const prose = proseOnly(text).trim();
  if (prose.length < 80) return null;
  const leading = prose.match(LEADING_WRAPPER);
  if (!leading) return null;
  const name = leading[1];
  const closing = new RegExp(`</${escapeRegExp(name)}\\s*>`, 'gi');
  const close = [...prose.matchAll(closing)].at(-1);
  const inner = prose.slice(leading[0].length, close?.index ?? prose.length);
  if (inner.trim().length < 80) return null;
  const custom = !HTML_ELEMENTS.has(name.toLowerCase());
  if (!custom) {
    const planning = planningScore(inner);
    if (planning.intents < 1 || planning.score < 1.25) return null;
  }
  return {
    code: 'GENERIC_PROTOCOL_MARKUP',
    confidence: 'high',
    wrapper: name,
    wrappedChars: inner.trim().length,
  };
}

const PLANNING_MARKERS = [
  [/\blet'?s\s+(?:read|inspect|look|check|see|search|open|grep|examine|review|trace|test|run|find|verify|fix|edit|write|figure|think|continue|go|try)\b/gi, 2.0],
  [/\blet me\s+(?:read|check|see|look|inspect|search|open|think|trace|examine|verify|try|recall)\b/gi, 2.0],
  [/\b(?:I|we)\s+(?:need|should|must|might|may|have to|ought to|will|'ll)\s+(?:to\s+)?(?:read|inspect|look|check|see|search|open|grep|examine|review|trace|test|run|find|verify|figure|understand|confirm|know|remember|answer|respond|write|edit|fix|stop|continue|go|try)\b/gi, 1.5],
  [/\b(?:need|needs|necessary)\s+(?:to\s+)?(?:read|inspect|look|check|see|search|open|grep|examine|review|trace|test|run|find|verify|figure|understand|confirm|know)\b/gi, 1.25],
  [/\b(?:the\s+user|user)\s+(?:is\s+asking|asks|wants|said|says|asked|expects|probably|likely|needs)\b/gi, 1.5],
  [/\b(?:maybe|perhaps|probably|likely)\b/gi, 0.2],
  [/\b(?:I|we)\s+(?:think|guess|suspect|wonder|realize|see that|notice)\b/gi, 0.5],
];

/**
 * Lexical signal for chain-of-thought accidentally emitted as the final,
 * visible answer. The caller MUST already have ruled out structured tool calls
 * and an unfinished turn. Short commentary such as "Let me check." is not
 * enough: the detector needs several planning intents and a dense score.
 */
function planningScore(text) {
  const prose = proseOnly(text).replace(/\s+/g, ' ').trim();
  let score = 0;
  let intents = 0;
  const claimed = [];
  for (const [pattern, weight] of PLANNING_MARKERS) {
    let count = 0;
    for (const match of prose.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      // "We need to check" matches both the stronger first-person intent and
      // the generic need-to-check form. Count its strongest span only once.
      if (claimed.some(span => start < span.end && end > span.start)) continue;
      claimed.push({ start, end });
      count++;
    }
    score += count * weight;
    if (weight >= 1.25) intents += count;
  }
  return { score, intents };
}

export function detectVisibleReasoning(text) {
  const prose = proseOnly(text).trim();
  if (prose.length < 60) return null;
  const { score, intents } = planningScore(prose);
  if (intents >= 3 && score >= 4.5) {
    return {
      code: 'VISIBLE_REASONING_LEAK',
      confidence: 'high',
      score: Number(score.toFixed(2)),
      intents,
    };
  }
  return null;
}

function blocksOf(message) {
  if (Array.isArray(message?.content)) return message.content;
  if (typeof message?.content === 'string') return [{ type: 'text', text: message.content }];
  return [];
}

/** Read a committed assistant message into the small shape the detector uses. */
export function readAssistantRecord(record) {
  const message = record?.message ?? {};
  const blocks = blocksOf(message);
  let finishReason;
  for (const item of record?.stream ?? []) {
    if (item?.type === 'chunk' && item.chunk?.type === 'finish') {
      finishReason = item.chunk.reason?.kind;
    }
  }
  const hasStructuredTools =
    blocks.some(block => block?.type === 'tool-call') ||
    (Array.isArray(message.toolCalls) && message.toolCalls.length > 0);
  return {
    text: blocks.filter(block => block?.type === 'text').map(block => block.text ?? '').join(''),
    reasoning: blocks.filter(block => block?.type === 'reasoning').map(block => block.text ?? '').join(''),
    hasStructuredTools,
    finishReason,
    interrupted: record?.interrupted === true,
  };
}

/** Classify only a completed (or max-token-ended) assistant record. */
export function detectFinalMessage(record = {}) {
  const {
    text = '',
    reasoning = '',
    hasStructuredTools = false,
    finishReason,
    interrupted = false,
  } = record;
  // A structural closing-tag loop in the reasoning channel is already strong
  // evidence of a broken stream, even if another block contains tool calls.
  const reasoningLoop = detectRoleTagLoop(reasoning);
  if (reasoningLoop) return { ...reasoningLoop, phase: 'final', channel: 'reasoning' };

  const roleLoop = detectRoleTagLoop(text);
  if (roleLoop) return { ...roleLoop, phase: 'final' };

  // Raw <thinking>…</thinking> printed as normal text is visible reasoning
  // leakage even when a structured tool call in the same step did execute.
  const thinkingLeak = detectVisibleThinkingMarkup(text);
  if (thinkingLeak) return { ...thinkingLeak, phase: 'final' };

  const toolMarkupLeak = detectVisibleToolMarkup(text);
  if (toolMarkupLeak) return { ...toolMarkupLeak, phase: 'final' };

  // Generic fallbacks: no protocol wrapper or loop tag name is hard-coded.
  const wrappedLeak = detectGenericWrappedBlock(text);
  if (wrappedLeak) return { ...wrappedLeak, phase: 'final' };

  if (!text.trim()) {
    const reasoningDegeneration = detectGenericDegeneration(reasoning) ?? detectRepetitionLoop(reasoning);
    if (reasoningDegeneration) {
      return { ...reasoningDegeneration, phase: 'final', channel: 'reasoning' };
    }
  }

  if (!hasStructuredTools && finishReason !== 'tool-calls') {
    const repetition = detectRepetitionLoop(text);
    if (repetition) return { ...repetition, phase: 'final' };
  }

  const degeneration = detectGenericDegeneration(text);
  if (degeneration) return { ...degeneration, phase: 'final' };

  if (hasStructuredTools || finishReason === 'tool-calls') return null;

  if (!text.trim() && reasoning.trim().length > 0) {
    return { code: 'REASONING_ONLY', confidence: 'high', phase: 'final' };
  }
  if (interrupted) return null;

  const reasoningLeak = detectVisibleReasoning(text);
  if (reasoningLeak) return { ...reasoningLeak, phase: 'final' };
  return null;
}

/** Stateful, per-attempt accumulator for transient assistant stream frames. */
export class StreamTracker {
  constructor() {
    this.attemptId = undefined;
    this.turn = undefined;
    this.text = '';
    this.reasoning = '';
    this.reasoningLength = 0;
    this.hasStructuredTools = false;
    this.finishReason = undefined;
    this.live = null;
  }

  start(frame) {
    this.attemptId = frame?.attemptId;
    this.turn = frame?.turn;
    this.text = '';
    this.reasoning = '';
    this.reasoningLength = 0;
    this.hasStructuredTools = false;
    this.finishReason = undefined;
    this.live = null;
  }

  /** Feed one StreamChunk. Returns a live detection, or null. */
  observe(chunk) {
    if (!chunk || typeof chunk !== 'object') return this.live;
    // Some adapters supply a complete block without streaming its deltas.
    // Check the final block separately so a replay never doubles the buffer.
    if (chunk.type === 'block-end') {
      const block = chunk.block;
      if (block.type === 'text' || block.type === 'reasoning') {
        const text = block.text;
        const visible = block.type === 'text';
        const detected = visible
          ? detectVisibleThinkingMarkup(text) ?? detectVisibleToolMarkup(text) ?? detectGenericWrappedBlock(text)
          : null;
        const damage = detected ?? detectRoleTagLoop(text) ?? detectGenericDegeneration(text) ?? detectRepetitionLoop(text);
        if (damage) this.live = { ...damage, phase: 'live', channel: block.type };
      }
      return this.live;
    }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      // Keep enough suffix for tags split over many small deltas.
      this.text = (this.text + chunk.text).slice(-8192);
      if (!this.live) {
        // Ambiguous role-tag runs stay suppressed once a structured tool call
        // has started. Raw reasoning/tool markup does not: the adapter can
        // begin a tool call first and still misroute later prose as visible text.
        const detected =
          detectVisibleThinkingMarkup(this.text) ??
          detectVisibleToolMarkup(this.text) ??
          detectGenericWrappedBlock(this.text) ??
          (this.hasStructuredTools
            ? null
            : detectRoleTagLoop(this.text) ?? detectGenericDegeneration(this.text) ?? detectRepetitionLoop(this.text));
        if (detected) this.live = { ...detected, phase: 'live', channel: 'text' };
      }
    } else if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
      this.hasStructuredTools = true;
      // Tool calls do not absolve already-visible reasoning markup, but they do
      // suppress the more ambiguous role-tag-only heuristic for this attempt.
      if (this.live?.code === 'ROLE_TAG_LOOP') this.live = null;
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      this.reasoningLength += chunk.text.length;
      this.reasoning = (this.reasoning + chunk.text).slice(-8192);
      if (!this.live && !this.hasStructuredTools) {
        const detected = detectRoleTagLoop(this.reasoning) ?? detectGenericDegeneration(this.reasoning) ??
          detectRepetitionLoop(this.reasoning);
        if (detected) this.live = { ...detected, phase: 'live', channel: 'reasoning' };
      }
    } else if (chunk.type === 'finish') {
      this.finishReason = chunk.reason?.kind;
    }
    return this.live;
  }
}
