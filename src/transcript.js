const TERMINAL_STEP_STATES = new Set(['completed', 'failed', 'aborted', 'interrupted']);
const TERMINAL_TURN_STATES = new Set(['completed', 'failed', 'aborted', 'interrupted']);

export function serverProtocolVersion(message) {
  const version = Number(message?.payload?.protocol_version);
  return Number.isFinite(version) ? version : 1;
}

export function stepEventKey(payload, agentId = 'main') {
  const id = payload.stepId || payload.uuid || '';
  return id ? `${agentId}:${id}` : '';
}

function stepPayload(step) {
  return {
    usage: step.usage,
    model: step.model,
    modelAlias: step.modelAlias,
    stepId: step.stepId,
    turnId: step.turnId,
    ordinal: step.ordinal,
    state: step.state,
    finishReason: step.finishReason,
    llmTiming: step.llmTiming
  };
}

function messageSeq(message) {
  const raw = message?.seq ?? message?.payload?.seq;
  if (raw == null || raw === '') return null;
  const seq = Number(raw);
  return Number.isFinite(seq) ? seq : null;
}

function event(message, agentId, type, payload) {
  const seq = messageSeq(message);
  const rawWsSeq = message?.seq;
  const wsSeq = rawWsSeq != null && rawWsSeq !== '' && Number.isFinite(Number(rawWsSeq)) ? Number(rawWsSeq) : null;
  return {
    type,
    session_id: message.session_id,
    agent_id: agentId,
    timestamp: message.timestamp ?? message.event_created_at,
    ...(seq != null ? { seq } : {}),
    ...(wsSeq != null ? { wsSeq } : {}),
    payload,
    kcmTranscript: true
  };
}

function stepEvent(message, agentId, step) {
  if (!step || typeof step !== 'object') return null;
  if (step.state === 'running') return event(message, agentId, 'turn.step.started', stepPayload(step));
  if (!TERMINAL_STEP_STATES.has(step.state) || !step.usage) return null;
  return event(message, agentId, 'turn.step.completed', stepPayload(step));
}

function turnEvent(message, agentId, turn) {
  if (!turn || typeof turn !== 'object') return null;
  if (turn.state === 'running') return event(message, agentId, 'turn.started', { turnId: turn.turnId });
  if (!TERMINAL_TURN_STATES.has(turn.state)) return null;
  return event(message, agentId, 'turn.ended', {
    turnId: turn.turnId,
    state: turn.state,
    durationMs: turn.durationMs
  });
}

function resetEvents(message, payload) {
  const agentId = payload.agent_id || 'main';
  const events = [];
  for (const item of payload.snapshot?.items || []) {
    const steps = item.kind === 'turn' ? item.steps || [] : item.kind === 'step' ? [item] : [];
    for (const step of steps) {
      const converted = stepEvent(message, agentId, step);
      if (converted?.type === 'turn.step.completed') events.push(converted);
    }
  }
  return events;
}

export function transcriptEvents(message) {
  const payload = message?.payload;
  if (!payload || typeof payload !== 'object') return [];
  if (message.type === 'transcript.reset') return resetEvents(message, payload);
  if (message.type !== 'transcript.ops') return [];
  const agentId = payload.agent_id || 'main';
  const events = [];
  for (const op of payload.ops || []) {
    let converted = null;
    if (op.op === 'step.upsert') converted = stepEvent(message, agentId, op.step);
    else if (op.op === 'turn.upsert') converted = turnEvent(message, agentId, op.turn);
    if (converted) events.push(converted);
  }
  return events;
}

const PROTOCOL3_CACHE_LIMIT = 500;
const PROTOCOL3_TERMINAL_STEP_OUTCOMES = new Set([
  'completed', 'succeeded', 'failed', 'aborted', 'interrupted', 'error'
]);

function rememberBounded(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > PROTOCOL3_CACHE_LIMIT) map.delete(map.keys().next().value);
}

function protocol3StepKey(agentId, turnId, stepIndex) {
  return `${agentId}\0${turnId}\0${stepIndex}`;
}

// 与官方调试 TPS 同口径：只用真实 stream_ms，不用项目时间戳估算流式耗时
function protocol3Timing(timing) {
  if (!timing) return undefined;
  return {
    llmFirstTokenLatencyMs: timing.first_token_ms ?? timing.server_first_token_ms,
    llmStreamDurationMs: timing.stream_ms,
    llmServerDecodeMs: timing.server_decode_ms
  };
}

export function createProtocol3Transcript() {
  const modelsByAgent = new Map();
  const timingByStep = new Map();
  const completedSteps = new Set();
  const itemTypes = new Map();
  const itemSteps = new Map();
  const agentIds = new Set(['main']);

  function noteAgent(agentId) {
    if (typeof agentId === 'string' && agentId) agentIds.add(agentId);
  }

  function noteTask(task) {
    noteAgent(task?.child_agent_id);
  }

  function noteItem(message, turnId, item) {
    if (!item || typeof item !== 'object' || item.type === 'model_context') return;
    const agentId = message.agent_id || 'main';
    if (item.item_id) {
      rememberBounded(itemTypes, protocol3StepKey(agentId, turnId, item.item_id), item.type);
      if (item.step_index != null) {
        rememberBounded(itemSteps, protocol3StepKey(agentId, turnId, item.item_id), item.step_index);
      }
    }
    if (item.step_index != null) {
      const stepKey = protocol3StepKey(agentId, turnId, item.step_index);
      if (item.debug?.timing) rememberBounded(timingByStep, stepKey, item.debug.timing);
    }
  }

  function noteTurn(message, turn) {
    for (const item of turn?.items || []) noteItem(message, turn.turn_id, item);
  }

  function protocol3StepEvent(message, turnId, step) {
    if (!step || typeof step !== 'object' || !step.usage) return null;
    if (!PROTOCOL3_TERMINAL_STEP_OUTCOMES.has(step.outcome)) return null;
    const agentId = message.agent_id || 'main';
    const key = protocol3StepKey(agentId, turnId, step.index);
    const timing = timingByStep.get(key);
    const converted = event(message, agentId, 'turn.step.completed', {
      usage: step.usage,
      model: modelsByAgent.get(agentId),
      stepId: `${turnId}.${step.index}`,
      turnId,
      ordinal: step.index,
      state: step.outcome,
      finishReason: step.finish_reason,
      llmTiming: protocol3Timing(timing)
    });
    if (completedSteps.size >= PROTOCOL3_CACHE_LIMIT) {
      completedSteps.delete(completedSteps.values().next().value);
    }
    completedSteps.add(key);
    return converted;
  }

  function timingBackfillEvent(message, agentId, turnId, stepIndex, timing) {
    if (stepIndex == null || !timing) return null;
    if (!completedSteps.has(protocol3StepKey(agentId, turnId, stepIndex))) return null;
    return event(message, agentId, 'turn.step.timing', {
      stepId: `${turnId}.${stepIndex}`,
      turnId,
      ordinal: stepIndex,
      llmTiming: protocol3Timing(timing)
    });
  }

  function protocol3TurnEvent(message, turn) {
    if (!turn || typeof turn !== 'object') return null;
    const agentId = message.agent_id || 'main';
    if (turn.status === 'running') {
      return event(message, agentId, 'turn.started', { turnId: turn.turn_id });
    }
    if (turn.status !== 'ended') return null;
    return event(message, agentId, 'turn.ended', {
      turnId: turn.turn_id,
      state: turn.outcome,
      durationMs: turn.duration_ms
    });
  }

  function protocol3TurnEvents(message, turn, includeSteps) {
    if (!turn || typeof turn !== 'object') return [];
    noteTurn(message, turn);
    const events = [];
    if (includeSteps) {
      for (const step of turn?.steps || []) {
        const converted = protocol3StepEvent(message, turn.turn_id, step);
        if (converted) events.push(converted);
      }
    }
    if (turn?.status === 'ended') {
      const converted = protocol3TurnEvent(message, turn);
      if (converted) events.push(converted);
    }
    return events;
  }

  function pruneTurn(agentId, turnId) {
    const prefix = `${agentId}\0${turnId}\0`;
    for (const key of timingByStep.keys()) {
      if (key.startsWith(prefix)) timingByStep.delete(key);
    }
    for (const key of completedSteps) {
      if (key.startsWith(prefix)) completedSteps.delete(key);
    }
    for (const key of itemTypes.keys()) {
      if (key.startsWith(prefix)) itemTypes.delete(key);
    }
    for (const key of itemSteps.keys()) {
      if (key.startsWith(prefix)) itemSteps.delete(key);
    }
  }

  function events(message) {
    if (!message || typeof message !== 'object') return [];
    const agentId = message.agent_id || 'main';
    if (message.type === 'agent') {
      if (typeof message.model === 'string' && message.model) {
        rememberBounded(modelsByAgent, agentId, message.model);
      }
      return [event(message, agentId, 'agent.status.updated', {
        status: message.status,
        model: message.model
      })];
    }
    if (message.type === 'task.list') {
      for (const task of message.tasks || []) noteTask(task);
      return [];
    }
    if (message.type === 'task') {
      noteTask(message);
      const childId = message.child_agent_id;
      if (!childId) return [];
      const type = message.status === 'running'
        ? 'subagent.started'
        : message.outcome === 'completed' ? 'subagent.completed' : 'subagent.failed';
      return [event(message, agentId, type, { subagentId: childId })];
    }
    if (message.type === 'turns') {
      return (message.turns || []).flatMap((turn) => protocol3TurnEvents(message, turn, true));
    }
    if (message.type === 'turn.updated') {
      const converted = protocol3StepEvent(message, message.turn_id, message.step);
      return converted ? [converted] : [];
    }
    if (message.type === 'turn.started') {
      noteTurn(message, message.turn);
      const converted = protocol3TurnEvent(message, message.turn);
      return converted ? [converted] : [];
    }
    if (message.type === 'turn.ended') {
      return protocol3TurnEvents(message, message.turn, true);
    }
    if (message.type === 'item.started' || message.type === 'item.ended') {
      noteItem(message, message.turn_id, message.item);
      const stepIndex = message.item?.type === 'model_context'
        ? undefined
        : (message.item?.step_index
          ?? itemSteps.get(protocol3StepKey(agentId, message.turn_id, message.item?.item_id)));
      const timingEvent = message.type === 'item.ended'
        ? timingBackfillEvent(message, agentId, message.turn_id, stepIndex, message.item?.debug?.timing)
        : null;
      if (message.item?.type !== 'tool_call') return timingEvent ? [timingEvent] : [];
      const converted = event(
        message,
        agentId,
        message.type === 'item.started' ? 'tool.call.started' : 'tool.result',
        {}
      );
      return timingEvent ? [converted, timingEvent] : [converted];
    }
    if (message.type === 'item.updated') {
      const turnId = message.turn_id;
      const itemId = message.item_id;
      if (turnId == null || !itemId || !message.set?.debug?.timing) return [];
      const stepIndex = itemSteps.get(protocol3StepKey(agentId, turnId, itemId));
      if (stepIndex != null) {
        rememberBounded(timingByStep, protocol3StepKey(agentId, turnId, stepIndex), message.set.debug.timing);
      }
      const timingEvent = timingBackfillEvent(message, agentId, turnId, stepIndex, message.set.debug.timing);
      return timingEvent ? [timingEvent] : [];
    }
    if (message.type === 'item.delta') {
      const itemType = itemTypes.get(protocol3StepKey(agentId, message.turn_id, message.item_id));
      if (itemType === 'reasoning') return [event(message, agentId, 'thinking.delta', {})];
      if (itemType === 'assistant_message') return [event(message, agentId, 'assistant.delta', {})];
      return [];
    }
    if (message.type === 'turns.removed') {
      for (const turnId of message.turn_ids || []) pruneTurn(agentId, turnId);
      return [];
    }
    if (message.type === 'session_event' && message.payload && typeof message.payload === 'object') {
      const seq = messageSeq(message);
      return [{
        ...message.payload,
        session_id: message.session_id || message.payload.session_id,
        timestamp: message.timestamp,
        ...(seq != null ? { seq } : {}),
        kcmTranscript: true
      }];
    }
    return [];
  }

  return { events, subscribedAgentIds: () => [...agentIds] };
}
