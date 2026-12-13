import { randomUUID } from "node:crypto";

export const COMMAND_TIMEOUT_MS = 25_000;
export const POLL_TIMEOUT_MS = 25_000;
export const CONNECTED_WINDOW_MS = 45_000;
export const CHAT_LIMIT = 200;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class BrowserCommandInterrupted extends Error {
  constructor(message, delivered) {
    super(message);
    this.delivered = delivered;
  }
}

export class Bridge {
  constructor() {
    this.queue = [];
    this.waiters = [];
    this.pending = new Map();
    this.nextId = 1;
    this.lastHelloAt = 0;
    this.hello = null;
    this.chatSeq = 0;
    this.chat = [];
    this.chatSeen = new Set();
    this.chatWaiters = [];
    this.traceSeq = 0;
    this.traces = [];
    // In-flight text for the turn being written now. Never part of history:
    // a settled assistant/message replaces it with the committed row.
    this.live = new Map();
    this.liveSeq = 0;
    this.sessionLiveSeq = new Map();
    this.eventCounts = new Map();
    this.catalogRevision = 1;
    this.tasksRevision = 1;
    this.sseClients = new Set();
    // Tabs being worked on right now, shown on the page by the extension.
    this.working = { revision: 0, tabs: [] };
  }

  setWorking(tabs) {
    if (JSON.stringify(tabs) === JSON.stringify(this.working.tabs)) return;
    this.working = { revision: this.working.revision + 1, tabs };
    // Answer polls that asked to hear about it, without waiting for a command.
    for (const waiter of [...this.waiters]) {
      if (!waiter.presence) continue;
      this.waiters = this.waiters.filter((entry) => entry !== waiter);
      waiter(null);
    }
  }

  get connected() {
    return Date.now() - this.lastHelloAt < CONNECTED_WINDOW_MS;
  }

  helloFrom(info) {
    const wasConnected = this.tabBound;
    const prevKey = JSON.stringify([this.hello?.targetTabId, this.hello?.targetState, this.hello?.tab?.url, this.hello?.tab?.active, this.hello?.version]);
    this.lastHelloAt = Date.now();
    this.hello = info ?? null;
    const nextKey = JSON.stringify([this.hello?.targetTabId, this.hello?.targetState, this.hello?.tab?.url, this.hello?.tab?.active, this.hello?.version]);
    if (wasConnected !== this.tabBound || prevKey !== nextKey) {
      this.emitSse("state", { connected: this.tabBound, catalogRevision: this.catalogRevision, tasksRevision: this.tasksRevision });
    }
  }

  get tabBound() {
    return this.connected && this.hello?.protocol === 2;
  }

  bumpCatalogRevision() {
    this.catalogRevision += 1;
    this.emitSse("catalog", { catalogRevision: this.catalogRevision });
  }

  bumpTasksRevision(sessionId) {
    this.tasksRevision += 1;
    this.emitSse("tasks", { sessionId: sessionId ?? null, tasksRevision: this.tasksRevision });
  }

  subscribeSse(res, sessionId = undefined) {
    const client = { res, sessionId };
    this.sseClients.add(client);
    return () => {
      this.sseClients.delete(client);
    };
  }

  emitSse(event, data, sessionId = undefined) {
    if (this.sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...this.sseClients]) {
      if (sessionId !== undefined && client.sessionId !== undefined && client.sessionId !== sessionId) continue;
      if (client.res.writableEnded || client.res.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.res.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  countEvent(type) {
    const key = typeof type === "string" && type !== "" ? type : "?";
    this.eventCounts.set(key, (this.eventCounts.get(key) ?? 0) + 1);
    if (this.eventCounts.size > 64) this.eventCounts.clear();
  }

  liveSeqFor(sessionId) {
    return sessionId === undefined ? this.liveSeq : (this.sessionLiveSeq.get(sessionId) ?? 0);
  }

  bumpSessionLiveSeq(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    this.sessionLiveSeq.set(sessionId, (this.sessionLiveSeq.get(sessionId) ?? 0) + 1);
    if (this.sessionLiveSeq.size > 256) this.sessionLiveSeq.delete(this.sessionLiveSeq.keys().next().value);
  }

  // Live rows are keyed so the panel can repaint one row instead of appending.
  writeLive(id, { sessionId, kind, text }) {
    const current = this.live.get(id);
    const next = { id, sessionId, kind, text, at: Date.now() };
    if (current && current.text === text && current.kind === kind) return;
    this.live.set(id, next);
    this.liveSeq += 1;
    this.bumpSessionLiveSeq(sessionId);
    this.wakeChatWaiters(sessionId);
    this.emitSse("live", { sessionId, liveSeq: this.liveSeqFor(sessionId), live: this.liveFor(sessionId) }, sessionId);
  }

  dropLive(id) {
    const existing = this.live.get(id);
    if (!existing) return;
    this.live.delete(id);
    this.liveSeq += 1;
    this.bumpSessionLiveSeq(existing.sessionId);
    this.wakeChatWaiters(existing.sessionId);
    this.emitSse("live", { sessionId: existing.sessionId, liveSeq: this.liveSeqFor(existing.sessionId), live: this.liveFor(existing.sessionId) }, existing.sessionId);
  }

  clearLive(sessionId) {
    const affected = new Set();
    for (const [id, row] of this.live) {
      if (sessionId === undefined || row.sessionId === sessionId) {
        this.live.delete(id);
        affected.add(row.sessionId);
      }
    }
    if (affected.size === 0) return;
    this.liveSeq += 1;
    for (const sid of affected) {
      this.bumpSessionLiveSeq(sid);
      this.emitSse("live", { sessionId: sid, liveSeq: this.liveSeqFor(sid), live: this.liveFor(sid) }, sid);
    }
    if (sessionId !== undefined) this.wakeChatWaiters(sessionId);
    else this.wakeChatWaiters();
  }

  liveFor(sessionId) {
    const rows = [];
    for (const row of this.live.values()) {
      if (sessionId === undefined || row.sessionId === sessionId) rows.push(row);
    }
    return rows;
  }

  wakeChatWaiters(sessionId) {
    const keep = [];
    const wake = [];
    for (const waiter of this.chatWaiters) {
      if (sessionId === undefined || waiter.sessionId === undefined || waiter.sessionId === sessionId) wake.push(waiter);
      else keep.push(waiter);
    }
    this.chatWaiters = keep;
    for (const waiter of wake) waiter(this.chatAfter(waiter.after, waiter.sessionId));
  }

  close() {
    for (const entry of this.pending.values()) entry.interrupt("DSH in Chrome reloaded; reconnect and review the page before retrying.");
    for (const wait of [...this.waiters]) wait(null);
    for (const wait of [...this.chatWaiters]) wait([]);
    for (const client of [...this.sseClients]) {
      try { client.res.end(); } catch { /* ignore */ }
    }
    this.sseClients.clear();
    this.waiters = [];
    this.chatWaiters = [];
    this.queue = [];
  }

  pushCommand(command) {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter(command);
    else this.queue.push(command);
  }

  takeCommand(timeoutMs = POLL_TIMEOUT_MS, presence = null) {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift());
    if (presence !== null && presence !== this.working.revision) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = (command) => {
        clearTimeout(timer);
        resolve(command);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((entry) => entry !== waiter);
        resolve(null);
      }, timeoutMs);
      waiter.presence = presence !== null;
      this.waiters.push(waiter);
    });
  }

  call(op, args = {}, options = {}) {
    if (!this.connected) {
      return Promise.reject(
        new Error(
          "DSH in Chrome is not connected. Open the Chrome side panel and pair it using the local pairing file (browser_pairing shows where).",
        ),
      );
    }
    const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
    const signal = options.signal;
    const id = `${this.nextId++}_${randomUUID()}`;
    const deadlineAt = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        this.queue = this.queue.filter((command) => command.id !== id);
        if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      };
      const entry = { resolve, reject, deadlineAt, delivered: false, owner: options.owner, finish, interrupt };
      function interrupt(message) {
        finish();
        reject(new BrowserCommandInterrupted(message, entry.delivered));
      }
      const timer = setTimeout(() => interrupt(`Browser command "${op}" timed out after ${timeoutMs} ms.`), timeoutMs);
      const onAbort = () => interrupt(signal.reason?.message ?? `Browser command "${op}" was cancelled.`);
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, entry);
      this.pushCommand({ id, op, args, deadlineAt });
    });
  }

  settle(id, ok, data, error) {
    const entry = this.pending.get(id);
    if (entry === undefined) return false;
    entry.finish();
    if (ok) entry.resolve(data);
    else entry.reject(new Error(typeof error === "string" && error !== "" ? error : "browser command failed"));
    return true;
  }

  pushChat(entry) {
    // A session event can reach the relay more than once (reloads, replays).
    // The log sequence number is the identity of the committed message.
    if (entry.eventSeq !== undefined && entry.eventSeq !== null) {
      const key = `${entry.sessionId ?? ""}:${entry.eventSeq}:${entry.kind ?? ""}`;
      if (this.chatSeen.has(key)) return null;
      this.chatSeen.add(key);
      if (this.chatSeen.size > 500) this.chatSeen.delete(this.chatSeen.values().next().value);
    }
    this.chatSeq += 1;
    const row = { seq: this.chatSeq, at: Date.now(), ...entry };
    this.chat.push(row);
    if (this.chat.length > CHAT_LIMIT) this.chat.shift();
    this.wakeChatWaiters(entry.sessionId);
    this.emitSse("chat", { sessionId: entry.sessionId, row, chatSeq: this.chatSeq }, entry.sessionId);
    return row;
  }

  chatAfter(after, sessionId) {
    return this.chat.filter((row) => row.seq > after && (sessionId === undefined || row.sessionId === sessionId));
  }

  pushToolTrace(entry) {
    this.traceSeq += 1;
    const row = { seq: this.traceSeq, at: Date.now(), ...entry };
    this.traces.push(row);
    if (this.traces.length > CHAT_LIMIT) this.traces.shift();
    this.wakeChatWaiters(entry.sessionId);
    this.emitSse("tool_trace", { sessionId: entry.sessionId, trace: row, traceSeq: this.traceSeq }, entry.sessionId);
    return row;
  }

  tracesAfter(after, sessionId) {
    return this.traces.filter((row) => row.seq > after && (sessionId === undefined || row.sessionId === sessionId));
  }

  waitChat(after, sessionId, signal, timeoutMs = POLL_TIMEOUT_MS, liveSeq = 0, traceAfter = null) {
    const immediate = this.chatAfter(after, sessionId);
    const hasNewTraces = traceAfter !== null && this.tracesAfter(traceAfter, sessionId).length > 0;
    if (immediate.length > 0 || hasNewTraces || this.liveSeqFor(sessionId) !== liveSeq || signal?.aborted) return Promise.resolve(immediate);
    return new Promise((resolve) => {
      const cancel = () => waiter([]);
      const waiter = (rows) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.chatWaiters = this.chatWaiters.filter((entry) => entry !== waiter);
        resolve(rows);
      };
      waiter.after = after;
      waiter.sessionId = sessionId;
      const timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      this.chatWaiters.push(waiter);
    });
  }
}
