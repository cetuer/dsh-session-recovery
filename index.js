import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamTracker, detectFinalMessage, readAssistantRecord } from './lib/detector.mjs';
import {
  buildSubagentFailureReport,
  replaceSubagentNotice,
} from './lib/handoff.mjs';
import { lastSettlement, repairTurn, recoveryPrompt } from './lib/repair.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = '0.6.0';
const DIAGNOSTIC_LOG = join(HERE, 'session-guard.log');
const SKILL_NAME = 'session-guard';
const SKILL_DESCRIPTION =
  'Safely stop corrupted model output, remove it from the active DSH conversation, and resume the same session with a clean continuation; also reports corrupted subagent settlements.';

export const DEFAULT_MAX_RECOVERIES = 3;

const TREE_LIST_TIMEOUT_MS = 3000;
const TREE_SETTLE_TIMEOUT_MS = 2500;
const AGENT_IDLE_TIMEOUT_MS = 5000;
const PRE_STEP_REPORT_WAIT_MS = 6000;

function skillBody() {
  const raw = readFileSync(join(HERE, 'skill', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  return raw.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
}

function isPrimarySession(session) {
  const header = session?.header ?? {};
  // The host treats `origin` as the authority for delegation. Ordinary
  // sessions may persist `delegationDepth: 0` and historical forks may carry
  // a parentSession, so neither field may be used to classify the session.
  if (header.origin === 'subagent' || header.origin === 'side') return false;
  return header.origin == null || header.origin === 'rewind';
}

function isSubagentSession(session) {
  return session?.header?.origin === 'subagent';
}

function sessionKind(session) {
  if (isSubagentSession(session)) return 'subagent';
  return isPrimarySession(session) ? 'primary' : 'ignored';
}

function lastTurnEnd(session) {
  const events = session.snapshotEvents?.() ?? [];
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index]?.type === 'turn/end') return events[index];
  }
  return null;
}

/** Only the plugin's own cancellation or a completed response permits a retry. */
function classifyTurnEnd(session, turn, reason, ownDetection) {
  if (ownDetection?.turn === turn) return ownDetection;
  if (reason !== 'completed' && reason !== 'max-tokens') return null;
  const event = lastSettlement(session, turn);
  return event?.type === 'assistant/message' ? detectFinalMessage(readAssistantRecord(event.data)) : null;
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

/** Bound an optional host operation without leaving a late rejection unhandled. */
function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

/** Read the live DSH setting on each decision. Standalone adapters pass a plain value. */
function recoveryLimit(setting) {
  const value = typeof setting?.get === 'function' ? setting.get() : setting;
  if (value === 'unlimited') return Number.POSITIVE_INFINITY;
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_MAX_RECOVERIES;
}

/** Install the guard once, including when the initial limit is zero. */
export function apply(ctx, config = {}) {
  const limit = () => recoveryLimit(config.maxRecoveries);
  const requestedChars = Number(config?.maxHandoffChars);
  const maxChars = Number.isFinite(requestedChars) && requestedChars >= 1600 ? Math.floor(requestedChars) : 9000;
  const diagnostics = config?.diagnostics !== false;
  function diagnostic(event, details = {}) {
    if (!diagnostics) return;
    try {
      appendFileSync(DIAGNOSTIC_LOG, `${new Date().toISOString()} ${event} ${JSON.stringify(details)}\n`);
    } catch {
      // Diagnostics must never affect recovery.
    }
  }
  function errorInfo(error) {
    return { message: error?.message ?? String(error), stack: error?.stack?.split('\n').slice(0, 5).join(' | ') };
  }
  function getService(name) {
    try {
      return (typeof ctx.get === 'function' ? ctx.get(name) : undefined) ?? ctx[name];
    } catch {
      return undefined;
    }
  }

  const trackers = new Map();
  const ownCancellation = new Map();
  const handledEnds = new WeakMap();
  const retries = new WeakMap();
  /** child session id -> latest failed turn, its ready promise, and safe report. */
  const childFailures = new Map();
  const sessions = getService('sessions');
  const agents = getService('agents');
  const subagents = getService('subagents');
  const workingDirectory = getService('workingDirectory');

  const skills = getService('skills');
  if (typeof skills?.register === 'function') {
    skills.register({
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      content: skillBody(),
      invocation: { modelInvocable: true, userInvocable: true },
      provider: SKILL_NAME,
      // SkillDefinition requires source at load time; registration itself
      // only checks the name/description/invocation and otherwise succeeds
      // until the first get(), which would fail with "source must be a string".
      source: 'runtime',
    });
  }
  diagnostic('apply', {
    version: PLUGIN_VERSION,
    sessions: typeof sessions?.get === 'function',
    agents: typeof agents?.get === 'function',
    subagents: typeof subagents?.listDescendants === 'function',
    skills: typeof skills?.register === 'function',
    maxRecoveries: Number.isFinite(limit()) ? limit() : 'unlimited',
    maxChars,
  });
  if (typeof sessions?.get !== 'function' || typeof agents?.get !== 'function') {
    console.warn('[session-guard] required DSH session services are unavailable in this context');
    return;
  }

  function trackerFor(sessionId) {
    let tracker = trackers.get(sessionId);
    if (!tracker) {
      tracker = new StreamTracker();
      trackers.set(sessionId, tracker);
    }
    return tracker;
  }

  function subagentFields(session) {
    const header = session?.header ?? {};
    const parentSession = header.parentSession ? sessions.get(header.parentSession) : undefined;
    let catalog;
    const parentEvents = parentSession?.snapshotEvents?.() ?? [];
    for (let index = parentEvents.length - 1; index >= 0; index--) {
      const event = parentEvents[index];
      if (event?.type === 'subagent/catalog' && event.data?.childId === session.id) {
        catalog = event.data;
        break;
      }
    }
    let descriptor;
    const ownEvents = session?.snapshotEvents?.() ?? [];
    for (let index = ownEvents.length - 1; index >= 0; index--) {
      const event = ownEvents[index];
      if (event?.type === 'subagent/descriptor' && event.data) {
        descriptor = event.data;
        break;
      }
    }
    return {
      name: typeof catalog?.name === 'string' ? catalog.name : '',
      label: typeof catalog?.label === 'string'
        ? catalog.label
        : typeof descriptor?.label === 'string' ? descriptor.label : '',
      mode: typeof catalog?.mode === 'string'
        ? catalog.mode
        : typeof descriptor?.mode === 'string' ? descriptor.mode : '',
    };
  }

  /** Stop descendants of a failed child only. A repaired primary keeps its active tasks. */
  async function isolateDescendants(session) {
    if (typeof subagents?.listDescendants !== 'function') {
      return {
        descendants: [],
        descendantDiscoveryError: '宿主未提供后代枚举接口，无法确认旧子会话是否仍在运行。',
      };
    }
    let entries;
    try {
      entries = await withTimeout(
        subagents.listDescendants(session.id),
        TREE_LIST_TIMEOUT_MS,
        'subagent descendant listing',
      );
    } catch (error) {
      diagnostic('tree-list-failed', { sessionId: session.id, error: errorInfo(error) });
      return {
        descendants: [],
        descendantDiscoveryError: `枚举后代失败：${errorInfo(error).message}`,
      };
    }
    if (!Array.isArray(entries)) entries = [];
    const requested = new Set();
    const cancelErrors = new Map();
    let stopIssue = '';
    for (const entry of entries) {
      if (entry?.kind !== 'child') continue;
      const live = agents.get(entry.id);
      if (!live) {
        if (entry.activity === 'running') {
          cancelErrors.set(entry.id, '未找到可用的 Agent 句柄，无法确认是否停止');
        }
        continue;
      }
      if (live.status === 'idle') continue;
      try {
        live.cancel({ kind: 'parent' });
        requested.add(entry.id);
      } catch (error) {
        const info = errorInfo(error);
        cancelErrors.set(entry.id, info.message);
        diagnostic('descendant-cancel-failed', { sessionId: entry.id, error: info });
      }
    }

    const stillRunning = [...new Set(entries.filter(entry => entry?.kind === 'child').map(entry => entry?.id))]
      .map(id => agents.get(id))
      .filter(agent => agent && agent.status !== 'idle');
    if (stillRunning.length > 0) {
      const waits = Promise.all(stillRunning.map(async agent => {
        try {
          await agent.whenIdle?.();
        } catch (error) {
          diagnostic('descendant-wait-failed', { sessionId: agent.id, error: errorInfo(error) });
          cancelErrors.set(
            agent.id,
            [cancelErrors.get(agent.id), `等待后代停止失败：${errorInfo(error).message}`].filter(Boolean).join('；'),
          );
        }
      }));
      try {
        await withTimeout(waits, TREE_SETTLE_TIMEOUT_MS, 'waiting for subagent descendants');
      } catch (error) {
        stopIssue = [stopIssue, `等待后代停止超时：${errorInfo(error).message}`].filter(Boolean).join('；');
        diagnostic('tree-settle-failed', { sessionId: session.id, error: errorInfo(error) });
      }
    }

    const descendants = entries.map(entry => {
      if (entry?.kind !== 'child') return { ...entry };
      const live = agents.get(entry.id);
      // `activity === 'running'` only means the catalog listed a resident
      // session. If no live Agent handle is available we cannot cancel it or
      // prove it stopped, so never report that as confirmed.
      const confirmedIdle = entry.activity !== 'running'
        || (live !== undefined && live.status === 'idle');
      return {
        ...entry,
        cancelRequested: requested.has(entry.id),
        confirmedIdle,
        ...cancelErrors.has(entry.id) ? { cancelError: cancelErrors.get(entry.id) } : {},
      };
    });
    return { descendants, descendantDiscoveryError: stopIssue };
  }

  /**
   * A corrupted child is never reopened as a top-level session. Record its
   * failure synchronously, isolate its own descendants asynchronously, then
   * let the parent's agent/pre-step waterfall replace the settlement notice
   * with this safe report before either message reaches the model or log.
   */
  function recordChildFailure(session, detection, turn) {
    const header = session.header ?? {};
    const parentSessionId = header.parentSession ?? '(unknown)';
    const fields = subagentFields(session);
    const liveAgent = typeof agents?.get === 'function' ? agents.get(session.id) : undefined;
    if (liveAgent && typeof subagents?.namesOf === 'function') {
      try {
        const names = subagents.namesOf(liveAgent);
        if (typeof names?.self === 'string' && names.self) fields.name = names.self;
      } catch {
        // The durable parent catalog remains the fallback identity.
      }
    }
    let cwd = header.cwd ?? '';
    if (!cwd) {
      try {
        cwd = workingDirectory?.get?.(session) ?? '';
      } catch {
        cwd = '';
      }
    }
    const record = {
      childId: session.id,
      parentSessionId,
      name: fields.name,
      label: fields.label,
      mode: fields.mode,
      delegationDepth: header.delegationDepth,
      cwd,
      agentPreset: header.agentPreset ?? '',
      detection,
      turn,
      report: '',
      ready: Promise.resolve(),
    };
    childFailures.set(session.id, record);
    diagnostic('child-detected', {
      sessionId: session.id,
      parentSessionId,
      turn,
      code: detection?.code,
      channel: detection?.channel ?? 'text',
    });

    record.ready = (async () => {
      let tree = { descendants: [], descendantDiscoveryError: '' };
      try {
        tree = await isolateDescendants(session);
      } catch (error) {
        tree.descendantDiscoveryError = `隔离后代时出现未预期错误：${errorInfo(error).message}`;
        diagnostic('child-isolate-failed', { sessionId: session.id, error: errorInfo(error) });
      }
      try {
        record.report = buildSubagentFailureReport({
          messages: session.deriveMessages(),
          childId: session.id,
          parentSessionId,
          cwd,
          agentPreset: header.agentPreset ?? '',
          label: record.label,
          name: record.name,
          mode: record.mode,
          delegationDepth: record.delegationDepth,
          detection,
          turn,
          maxChars,
          descendants: tree.descendants,
          descendantDiscoveryError: tree.descendantDiscoveryError,
        });
      } catch (error) {
        record.prepareError = errorInfo(error);
        diagnostic('child-report-failed', { sessionId: session.id, error: errorInfo(error) });
      } finally {
        diagnostic('child-report-ready', {
          sessionId: session.id,
          reportChars: record.report.length,
          descendantCount: tree.descendants.length,
          discoveryError: tree.descendantDiscoveryError || null,
        });
      }
    })();
  }

  /**
   * Reconstruct the latest child outcome from the durable Session. Settlement
   * notices are delivered asynchronously, so the parent's pre-step can run
   * after plugin reload or listener ordering without an in-memory failure
   * record; the child's own record remains authoritative in that case.
   */
  function latestChildOutcome(session) {
    const endpoint = lastTurnEnd(session);
    if (!endpoint) return null;
    const turn = endpoint.data?.turn;
    if (!Number.isInteger(turn)) return null;
    const reason = endpoint.data?.reason?.kind;
    const ownDetection = ownCancellation.get(session.id);
    return {
      turn,
      reason,
      detection: classifyTurnEnd(session, turn, reason, ownDetection) ?? null,
    };
  }

  ctx.on('agent/assistant-stream', payload => {
    if (limit() === 0) return;
    const agent = payload?.agent;
    const frame = payload?.frame;
    if (!agent?.id || !frame) return;
    const tracker = trackerFor(agent.id);
    if (frame.type === 'start') {
      tracker.start(frame);
      return;
    }
    if (frame.type !== 'chunk' || frame.attemptId !== tracker.attemptId) return;
    if (ownCancellation.has(agent.id)) return;
    const detected = tracker.observe(frame.chunk);
    if (!detected) return;
    const session = sessions.get(agent.id);
    const kind = sessionKind(session);
    if (!session || kind === 'ignored') return;

    // DSH preserves the first abort cause. A hook tag distinguishes our stop
    // from the user pressing Stop just before this chunk arrived.
    ownCancellation.set(agent.id, { ...detected, turn: tracker.turn });
    try {
      if (kind === 'subagent') agent.cancel({ kind: 'parent' });
      else agent.cancel({ kind: 'hook', reason: SKILL_NAME }, { keepInbox: true });
    } catch (error) {
      ownCancellation.delete(agent.id);
      diagnostic('cancel-failed', { sessionId: agent.id, kind, error: errorInfo(error) });
      console.warn('[session-guard] could not cancel looping stream:', error?.message ?? error);
    }
  });

  /**
   * The host claims the runtime notice into this step, then records the
   * returned decision. Replacing it here keeps the corrupt settlement text out
   * of both the parent transcript and the next model request.
   */
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (limit() === 0) return decision;
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
    const parentSessionId = payload?.agent?.id ?? '(unknown)';
    let changed = false;
    const messages = [];
    for (const message of decision.messages) {
      if (message?.source?.kind !== 'subagent-settled' || !message.source.senderSessionId) {
        messages.push(message);
        continue;
      }
      const childId = message.source.senderSessionId;
      let record = childFailures.get(childId);
      const childSession = sessions.get(childId);
      const latest = childSession && isSubagentSession(childSession)
        ? latestChildOutcome(childSession)
        : null;
      // Records are keyed by child id, while a continuable child can settle
      // more than once. A newer healthy turn must pass through untouched; a
      // newer faulty turn must replace the stale report rather than reusing it.
      if (record && latest && !latest.detection && Number.isInteger(record.turn) && latest.turn > record.turn) {
        childFailures.delete(childId);
        record = undefined;
      }
      if (latest?.detection && childSession
        && (!record || record.turn !== latest.turn || record.detection?.code !== latest.detection.code)) {
        recordChildFailure(childSession, latest.detection, latest.turn);
        record = childFailures.get(childId);
      }
      if (!record) {
        // Defense in depth for a settlement notice that predates this plugin's
        // record (for example after a reload). Only an actually suspicious
        // closing notice is replaced, and it never gets the raw text back.
        const fallbackDetection = detectFinalMessage({
          text: messageText(message),
          hasStructuredTools: false,
          finishReason: 'stop',
        });
        if (!fallbackDetection) {
          messages.push(message);
          continue;
        }
        record = {
          childId,
          parentSessionId,
          detection: fallbackDetection,
          turn: latest?.turn,
          report: '',
        };
        diagnostic('child-notice-fallback', {
          childId,
          parentSessionId,
          code: fallbackDetection.code,
        });
      }
      if (record.ready) {
        try {
          await withTimeout(record.ready, PRE_STEP_REPORT_WAIT_MS, 'waiting for child failure report');
        } catch (error) {
          diagnostic('child-report-wait-failed', { childId, error: errorInfo(error) });
        }
      }
      const replacement = replaceSubagentNotice(message, record);
      messages.push(replacement);
      changed = true;
      diagnostic('child-notice-replaced', {
        childId,
        parentSessionId,
        code: record.detection?.code,
        reportChars: messageText(replacement).length,
      });
    }
    return changed ? { ...decision, messages } : decision;
  });

  /**
   * Run on the first microtask after turn/end publication. DSH forbids a
   * reentrant append. At this boundary even a queued next turn has not built
   * its request yet. Wait for the old driver to retire before waking a new one.
   */
  async function recover(session, detection, endpoint) {
    const { id } = session;
    const { turn } = endpoint.data;
    const agent = agents.get(id);
    if (!agent || agent.session !== session || sessions.get(id) !== session) return;
    const superseded = () => session.snapshotEvents(endpoint.seq + 1).some(event => event.type === 'turn/start');
    if (superseded()) return;

    const used = retries.get(session) ?? 0;
    const settlement = lastSettlement(session, turn);
    const replacementSeq = repairTurn(session, settlement, detection, used >= limit());
    diagnostic('repaired', { sessionId: id, turn, replacementSeq, code: detection.code });

    // A normally finishing driver can already have decided its inbox is empty.
    // A followup during that gap stays parked. Never resume over a new turn.
    await withTimeout(agent.whenIdle(), AGENT_IDLE_TIMEOUT_MS, 'waiting for the previous turn');
    if (superseded() || agents.get(id) !== agent) return;

    // A cancelled driver needs an explicit wake to keep queued human input.
    if (agent.inbox.nextTurn.length || agent.inbox.nextStep.some(message => message.source.kind === 'user')) {
      agent.wake();
      diagnostic('recover-queued-input', { sessionId: id, turn });
      return;
    }

    // Settings may change while the previous driver is retiring.
    const maxRecoveries = limit();
    if (used >= maxRecoveries) {
      diagnostic('recover-skipped', { sessionId: id, turn, reason: 'cap', used, maxRecoveries });
      console.warn('[session-guard] automatic continuation limit reached', id);
      return;
    }
    agent.followup(recoveryPrompt());
    retries.set(session, used + 1);
    diagnostic('recover-resumed', { sessionId: id, turn, recoveryNumber: used + 1 });
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'user/message' && event.data.source.kind === 'user') {
      retries.delete(session);
      return;
    }
    if (event?.type !== 'turn/end') return;
    const kind = sessionKind(session);
    if (kind === 'ignored') return;
    if (event.seq <= (handledEnds.get(session) ?? -1)) return;
    handledEnds.set(session, event.seq);
    trackers.delete(session.id);
    const { turn, reason: end } = event.data;
    const reason = end.kind;
    const ownDetection = ownCancellation.get(session.id);
    ownCancellation.delete(session.id);
    // If the guard already stopped a damaged stream, finish isolating it even
    // when the user disabled the guard before turn/end. No retry at zero.
    if (limit() === 0 && !ownDetection) return;
    if (kind === 'primary' && reason === 'aborted') {
      if (end.reason?.kind !== 'hook' || end.reason.reason !== SKILL_NAME) return;
    }
    const detection = classifyTurnEnd(session, turn, reason, ownDetection);
    diagnostic('turn-end', {
      sessionId: session.id,
      kind,
      seq: event.seq,
      turn,
      reason,
      detected: detection?.code ?? null,
    });

    if (!detection) {
      if (kind === 'subagent') {
        const previous = childFailures.get(session.id);
        if (previous && previous.turn !== turn) {
          childFailures.delete(session.id);
          diagnostic('child-failure-cleared', { sessionId: session.id, turn, previousTurn: previous.turn });
        }
      }
      if (reason === 'completed') retries.delete(session);
      return;
    }
    diagnostic('detected', {
      sessionId: session.id,
      kind,
      turn,
      reason,
      code: detection.code,
      channel: detection.channel ?? 'text',
    });

    if (kind === 'subagent') {
      // A child is stopped and its closing notice replaced. Never create a
      // replacement top-level session for a delegated task.
      recordChildFailure(session, detection, turn);
      return;
    }
    queueMicrotask(() => {
      recover(session, detection, event).catch(error => {
        diagnostic('recover-failed', { sessionId: session.id, error: errorInfo(error) });
        console.warn('[session-guard] stopped automatic continuation:', error?.message ?? error);
      });
    });
  });
}

export const inject = ['sessions', 'agents'];
