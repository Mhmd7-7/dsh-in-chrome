// One work status for the open conversation, derived only from confirmed facts:
// the Host's /work snapshot, its tasks, and the worker's running browser action.
// Pure: no DOM and no clock of its own.

/** Without a fresh snapshot for this long, active work is reported as unknown. */
export const STALE_AFTER_MS = 12_000;
/** Silence this long is mentioned, never treated as a failure. */
export const QUIET_AFTER_MS = 60_000;
/** A finished reply stays on screen this long unless dismissed or replaced. */
export const OUTCOME_TTL_MS = 600_000;

export const ACTIVE_TASK_STATUSES = ["running", "waiting", "waiting_for_tab"];
const OPEN_TASK_STATUSES = [...ACTIVE_TASK_STATUSES, "paused"];

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (value) => String(value).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}

/** The task the status area speaks for: the one most in need of attention. */
export function pickTask(tasks, { focusedId = "", dismissed = new Map() } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const focused = focusedId && list.find((task) => task.id === focusedId && OPEN_TASK_STATUSES.includes(task.status));
  if (focused) return focused;
  const rank = (task) => task.status === "paused" && task.waitingForCode === "needs_user" ? 0
    : OPEN_TASK_STATUSES.indexOf(task.status) + 1;
  const open = list.filter((task) => OPEN_TASK_STATUSES.includes(task.status)).sort((a, b) => rank(a) - rank(b));
  if (open.length) return open[0];
  const recent = list[0] ?? null;
  return recent && dismissed.get(recent.id) !== (recent.updatedAt ?? 0) ? recent : null;
}

export function taskWaitingText(t, task) {
  const byCode = ({
    waiting_for_tab: "waitingForTab",
    needs_user: "waitingForUser",
    turn_interrupted: "turnInterrupted",
    reconciling_restart: "reconcilingRestart",
  })[task?.waitingForCode];
  if (byCode) return t(byCode);
  if (task?.status === "waiting_for_tab") return task.waitingFor || t("waitingForTab");
  return task?.waitingFor || "";
}

/** The worker's own action label, in the panel's language. */
export function describeAction(t, action) {
  const status = typeof action?.status === "string" ? action.status : "";
  if (!status) return null;
  const named = status.match(/^Clicking “(.*)”…$/);
  if (named) return { text: t("actionClickingTarget", { target: named[1] }) };
  const waiting = status.match(/^Waiting for (.*?)…?$/);
  if (waiting) {
    const what = waiting[1];
    const key = /navigation to finish/.test(what) ? "actionWaitingLoad"
      : /requested content/.test(what) ? "actionWaitingContent"
        : /snapshot|DOM match|scroll target/.test(what) ? "actionWaitingElement" : "";
    return { waiting: true, text: key ? t(key) : status };
  }
  const key = ([
    [/^Opening page/, "actionOpening"], [/^Typing/, "actionTyping"], [/^Scrolling/, "actionScrolling"],
    [/^(Preparing click|Clicking)/, "actionClicking"], [/^Checking click/, "actionCheckingClick"],
    [/^Moving AI mouse/, "actionMoving"],
  ].find(([pattern]) => pattern.test(status)) ?? [])[1];
  return { text: key ? t(key) : status };
}

/** A tool the Host reports as running. Unknown tools get a neutral line. */
export function describeTool(t, tool) {
  if (!tool?.name) return null;
  const { name, detail } = tool;
  if (name === "browser_click") return { text: detail ? t("actionClickingTarget", { target: detail }) : t("actionClicking") };
  if (name === "browser_navigate") return { text: detail ? t("actionOpeningHost", { host: detail }) : t("actionOpening") };
  const key = ({
    browser_read: "actionReading", browser_snapshot: "actionInspecting", browser_screenshot: "actionScreenshot",
    browser_type: "actionTyping", browser_scroll: "actionScrolling", browser_move: "actionMoving",
    browser_eval: "actionScript", browser_extensions: "actionExtensions", browser_tabs: "actionTabs",
    browser_status: "actionTabStatus",
  })[name];
  return key ? { text: t(key) } : null;
}

const TITLES = {
  ready: "workReady", processing: "workWorking", action: "workBrowser", waiting: "workWaiting",
  input: "workInput", paused: "workPaused", stopping: "workStopping", completed: "workCompleted",
  failed: "workFailed", cancelled: "workCancelled", unknown: "workUnknown",
};

/**
 * Returns the view of the status area, or null when there is nothing to report
 * (not paired, or no conversation to report on).
 */
export function deriveWork(input) {
  const {
    t, now, paired = false, connected = false, connectionLost = false, hasConversation = false,
    snapshot = null, stale = false, task = null, action = null,
    sendPending = false, capturing = false, failedSend = false, stopPending = false, awaitingStop = false,
    stopUnconfirmed = false, taskPending = "", awaitingReply = false, sessionBusy = false,
    creatingSession = false, switchingModel = false, dismissedOutcomeAt = 0,
  } = input;
  if (!paired) return null;

  const turn = snapshot?.turn ?? null;
  const taskOpen = Boolean(task && OPEN_TASK_STATUSES.includes(task.status));
  const taskActive = Boolean(task && ACTIVE_TASK_STATUSES.includes(task.status));
  // The snapshot is authoritative; the catalog's busy flag only fills its absence.
  const replying = Boolean(turn || (!snapshot && sessionBusy) || (awaitingReply && !snapshot?.last));
  const knownActive = replying || awaitingReply || taskActive;

  const view = (state, fields = {}) => ({
    state,
    title: t(TITLES[state]),
    detail: "",
    note: "",
    startedAt: null,
    activityAt: null,
    nextCheckAt: null,
    checkedAt: null,
    outcomeAt: 0,
    controls: {},
    animate: state === "processing" || state === "action",
    ...fields,
  });

  const taskControls = () => (!taskOpen && task?.status !== "failed") ? {} : {
    pause: taskActive,
    resume: ["paused", "failed", "waiting_for_tab"].includes(task.status),
    cancel: true,
    checkNow: task.status === "waiting" || task.status === "waiting_for_tab",
  };

  if (!connected) {
    if (knownActive) return view("unknown", { detail: t("workLostActive") });
    return connectionLost && hasConversation ? view("unknown", { detail: t("workLost") }) : null;
  }
  if (!hasConversation && !creatingSession && !action) return null;
  if (stale && knownActive) return view("unknown", { detail: t("workStale"), controls: { stop: replying } });

  if (stopPending || awaitingStop || taskPending === "cancel" || taskPending === "pause"
    || (task?.status === "cancelled" && turn?.taskId === task.id)) {
    return view("stopping", {
      detail: t("workStoppingDetail"),
      controls: { stop: !taskPending && replying },
    });
  }
  if (sendPending) return view("processing", { detail: t(capturing ? "actCapturing" : "actSending") });

  const ownTask = turn?.taskId && task?.id === turn.taskId ? task : null;
  const actionText = describeAction(t, action);

  if (replying || (awaitingReply && !snapshot?.last)) {
    const turnControls = ownTask ? { pause: true, cancel: true } : { stop: true };
    const base = {
      startedAt: turn?.startedAt ?? null,
      activityAt: turn?.lastEventAt ?? null,
      controls: turnControls,
      note: ownTask?.step ? t("workForTask", { step: ownTask.step }) : turn?.origin === "dsh" ? t("workFromDsh") : "",
    };
    if (stopUnconfirmed) return view("stopping", { ...base, title: t("workStopUnconfirmed"), detail: t("actStopUnconfirmed") });
    if (turn?.approval) {
      return view("input", { ...base, detail: t("workApprove", { tool: turn.approval.toolName || "?" }) });
    }
    const doing = actionText ?? describeTool(t, turn?.tool);
    if (doing?.waiting) return view("waiting", { ...base, detail: doing.text, animate: true });
    if (doing) return view("action", { ...base, detail: doing.text });
    if (turn?.phase === "queued") return view("waiting", { ...base, detail: t("workQueued"), animate: true });
    const key = turn?.phase === "preparing" ? "workPreparing"
      : turn?.phase === "writing" ? "workWriting"
        : turn?.phase === "thinking" ? "workThinking" : "actWaitingReply";
    return view("processing", { ...base, detail: t(key) });
  }

  // A browser action that no reply of this conversation owns.
  if (actionText) {
    return view(actionText.waiting ? "waiting" : "action", {
      detail: actionText.text,
      note: t("workActionElsewhere"),
      controls: { actionStop: true },
      animate: true,
    });
  }

  if (taskOpen) {
    const controls = taskControls();
    const checkedAt = task.lastCheckAt ?? null;
    if (task.status === "paused" && task.waitingForCode === "needs_user") {
      return view("input", { detail: task.stopReason || task.step, note: t("workInputHint"), controls });
    }
    if (task.status === "paused") {
      return view("paused", { detail: task.step, note: task.stopReason || "", controls });
    }
    if (task.status === "running") {
      return view("processing", { detail: task.step, checkedAt, controls });
    }
    const waitingFor = taskWaitingText(t, task);
    return view("waiting", {
      detail: waitingFor || task.step,
      nextCheckAt: task.nextCheckAt ?? null,
      checkedAt,
      controls,
    });
  }

  if (creatingSession) return view("processing", { detail: t("actCreatingSession") });
  if (switchingModel) return view("processing", { detail: t("actUpdatingModel") });
  if (failedSend) return view("failed", { title: t("workNotSent"), controls: { retry: true } });

  const last = snapshot?.last && snapshot.last.at !== dismissedOutcomeAt && now - snapshot.last.at < OUTCOME_TTL_MS
    ? snapshot.last : null;
  // A finished task outranks the reply that finished it, not a later reply.
  const finishedTask = task && !taskOpen && (!snapshot?.last || (task.updatedAt ?? 0) >= (snapshot.last.startedAt ?? snapshot.last.at))
    ? task : null;
  if (finishedTask) {
    const failed = finishedTask.status === "failed";
    return view(finishedTask.status, {
      detail: finishedTask.stopReason || finishedTask.lastVerified || finishedTask.step,
      note: finishedTask.status === "cancelled" ? t("workNotUndone") : t("workTaskLabel", { step: finishedTask.step }),
      controls: { dismissTask: true, resume: failed, cancel: false },
    });
  }
  if (last) {
    const state = last.outcome === "failed" ? "failed" : last.outcome === "cancelled" ? "cancelled" : "completed";
    return view(state, {
      detail: state === "completed" ? t("workReplyFinished") : last.message || "",
      note: state === "cancelled" ? t("workNotUndone") : "",
      outcomeAt: last.at,
      controls: { dismiss: true },
    });
  }
  return view("ready");
}

/** The small line under the detail: elapsed time, silence and the next check. */
export function workTimes(t, view, now) {
  const parts = [];
  if (view.nextCheckAt) {
    const left = view.nextCheckAt - now;
    parts.push(left > 0 ? t("workNextCheck", { time: formatDuration(left) }) : t("workChecking"));
  }
  if (view.checkedAt) parts.push(t("workLastChecked", { time: formatDuration(now - view.checkedAt) }));
  if (view.activityAt && now - view.activityAt >= QUIET_AFTER_MS) {
    parts.push(t("workQuiet", { time: formatDuration(now - view.activityAt) }));
  }
  return parts.join(" · ");
}
