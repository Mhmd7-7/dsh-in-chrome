// What a conversation is doing right now, taken only from DSH session events and
// the browser tools actually running. The panel renders this; it never guesses.

const MAX_TRACKED_SESSIONS = 256;
const CANCELLED_REASONS = new Set(["cancelled", "canceled", "aborted", "interrupted"]);

/** The one outcome rule shared by the transcript relay and the status area. */
export function turnOutcome(reason) {
  if (!reason?.error?.message && CANCELLED_REASONS.has(reason?.kind)) return { outcome: "cancelled", message: "" };
  if (reason?.kind && reason.kind !== "completed") {
    return { outcome: "failed", message: reason.error?.message ?? ("DSH did not finish this turn (" + reason.kind + ").") };
  }
  return { outcome: "completed", message: "" };
}

/** A short, non-sensitive object of a tool call. Typed text is never included. */
export function toolDetail(name, args) {
  if (name === "browser_click") return typeof args?.text === "string" ? args.text.trim().slice(0, 60) : "";
  if (name === "browser_navigate") {
    try {
      return new URL(args?.url).host;
    } catch {
      return "";
    }
  }
  return "";
}

export function createWorkTracker({ onChange = () => {}, now = Date.now } = {}) {
  const sessions = new Map();

  function entry(sessionId) {
    let found = sessions.get(sessionId);
    if (!found) {
      found = { startedAt: null, lastEventAt: null, phase: "thinking", tools: new Map(), approvals: new Map(), last: null };
      sessions.set(sessionId, found);
      if (sessions.size > MAX_TRACKED_SESSIONS) sessions.delete(sessions.keys().next().value);
    }
    return found;
  }

  function reset(state) {
    state.startedAt = null;
    state.phase = "thinking";
    state.tools.clear();
    state.approvals.clear();
  }

  function begin(sessionId) {
    const state = entry(sessionId);
    reset(state);
    state.startedAt = state.lastEventAt = now();
    state.last = null;
    onChange(sessionId);
  }

  function finish(sessionId, outcome, message = "") {
    const state = entry(sessionId);
    const startedAt = state.startedAt;
    reset(state);
    state.lastEventAt = now();
    state.last = { outcome, message: String(message).slice(0, 300), startedAt, at: now() };
    onChange(sessionId);
  }

  /** A prompt that DSH never accepted leaves no outcome behind. */
  function discard(sessionId) {
    reset(entry(sessionId));
    onChange(sessionId);
  }

  function setPhase(sessionId, state, phase) {
    if (state.phase === phase) return;
    state.phase = phase;
    onChange(sessionId);
  }

  function observe(sessionId, event) {
    if (typeof sessionId !== "string" || !sessionId || typeof event?.type !== "string") return;
    const type = event.type;
    if (type === "turn/end") {
      const { outcome, message } = turnOutcome(event.data?.reason);
      finish(sessionId, outcome, message);
      return;
    }
    const state = entry(sessionId);
    state.lastEventAt = now();
    if (type === "turn/start") {
      const startedAt = state.startedAt;
      reset(state);
      state.startedAt = startedAt ?? now();
      state.last = null;
      onChange(sessionId);
    } else if (type === "assistant/chunk") {
      const chunk = event.data?.chunk;
      const kind = String(chunk?.blockType ?? chunk?.type ?? "");
      if (kind.startsWith("reasoning")) setPhase(sessionId, state, "thinking");
      else if (kind.startsWith("text")) setPhase(sessionId, state, "writing");
    } else if (type === "assistant/message") {
      setPhase(sessionId, state, "thinking");
    } else if (type === "approval/asked" && event.data?.id !== undefined) {
      state.approvals.set(event.data.id, { toolName: String(event.data.toolName ?? ""), at: now() });
      onChange(sessionId);
    } else if (type === "approval/decided") {
      if (state.approvals.delete(event.data?.id)) onChange(sessionId);
    }
  }

  /** Returns the matching end() for one browser tool call. */
  function startTool(sessionId, name, detail = "") {
    const state = entry(sessionId);
    const key = Symbol(name);
    state.tools.set(key, { name, detail, startedAt: now() });
    state.lastEventAt = now();
    onChange(sessionId);
    return () => {
      if (!state.tools.delete(key)) return;
      state.lastEventAt = now();
      state.phase = "thinking";
      onChange(sessionId);
    };
  }

  function get(sessionId) {
    const state = sessions.get(sessionId);
    return {
      startedAt: state?.startedAt ?? null,
      lastEventAt: state?.lastEventAt ?? null,
      phase: state?.phase ?? "thinking",
      tool: state ? [...state.tools.values()].at(-1) ?? null : null,
      approval: state ? state.approvals.values().next().value ?? null : null,
      last: state?.last ?? null,
    };
  }

  return { begin, finish, discard, observe, startTool, get };
}

/**
 * The live turn of one conversation, or null. `admission` is a panel prompt DSH
 * has not accepted yet; `pending` is the panel or task turn it is running.
 */
export function describeTurn({ agent, admission, pending, info }) {
  const running = agent?.status === "running" || pending?.turn !== undefined;
  const queued = (agent?.inbox?.nextTurn?.length ?? 0) > 0;
  if (!admission && !pending && !running && !queued) return null;
  const phase = admission ? "preparing"
    : info.approval ? "approval"
      : info.tool ? "tool"
        : running ? info.phase : "queued";
  const owner = pending ?? admission;
  return {
    phase,
    origin: pending?.isTaskWakeup ? "task" : owner ? "panel" : "dsh",
    ...(owner?.requestId ? { requestId: owner.requestId } : {}),
    ...(pending?.taskId ? { taskId: pending.taskId } : {}),
    startedAt: info.startedAt,
    lastEventAt: info.lastEventAt,
    ...(info.tool ? { tool: { name: info.tool.name, detail: info.tool.detail } } : {}),
    ...(info.approval ? { approval: { toolName: info.approval.toolName, at: info.approval.at } } : {}),
  };
}
