// End-to-end live verification inside real Chrome + real DSH in Chrome extension
// + real DSH Host CLI + local two-lesson (main frame + permitted iframe + open Shadow DOM) fixture.
//
// Usage on Windows:
//   $env:DSH_TEST_CLI="..." ; $env:DSH_TEST_PLAYWRIGHT="..." ; $env:DSH_TEST_CHROME="..." ; npm run test:long-task
// Or run directly (auto-detects local DSH CLI, Playwright, and Chromium if env vars are unset).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startLessonsServer } from "./lessons-fixture.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const localApp = process.env.LOCALAPPDATA ?? "";
const appData = process.env.APPDATA ?? "";

const DSH_TEST_CLI = process.env.DSH_TEST_CLI
  || join(localApp, "dsh-0.2.2-rc.5", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const DSH_TEST_PLAYWRIGHT = process.env.DSH_TEST_PLAYWRIGHT
  || join(appData, "npm", "node_modules", "rea-agents", "node_modules", "playwright-core");
const DSH_TEST_CHROME = process.env.DSH_TEST_CHROME
  || join(localApp, "ms-playwright", "chromium-1228", "chrome-win64", "chrome.exe");

for (const [label, target] of [["DSH_TEST_CLI", DSH_TEST_CLI], ["DSH_TEST_PLAYWRIGHT", DSH_TEST_PLAYWRIGHT], ["DSH_TEST_CHROME", DSH_TEST_CHROME]]) {
  assert(existsSync(target), `${label} not found at ${target}`);
}

const { chromium } = createRequire(import.meta.url)(DSH_TEST_PLAYWRIGHT);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(test, label, ms = 45_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const value = await test();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await wait(150);
  }
  throw new Error(`${label} did not settle${last ? `: ${last.message}` : ""}`);
}

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

const freePort = async () => {
  const s = createServer();
  const port = await listen(s);
  await new Promise((done) => s.close(done));
  return port;
};

function assertValidWireSchemas(tools) {
  const names = tools.map((t) => t.function?.name ?? t.name).sort();
  assert(names.length > 0, "Provider must receive web-mode tools");
  for (const forbidden of ["read", "write", "edit", "pwsh", "bash", "glob", "grep", "web_fetch", "web_search"]) {
    assert(!names.includes(forbidden), `Forbidden non-web tool leaked to provider: ${forbidden}`);
  }
  for (const requiredTool of ["browser_status", "browser_eval", "browser_click", "task_wait", "task_status", "task_complete"]) {
    assert(names.includes(requiredTool), `Missing expected web-mode tool: ${requiredTool}`);
  }
  const walk = (node, path) => {
    if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${path}[${i}]`)); return; }
    if (!node || typeof node !== "object") return;
    if (Object.hasOwn(node, "required")) {
      assert(Array.isArray(node.required), `Invalid schema at ${path}.required: ${JSON.stringify(node.required)} is not of type array`);
    }
    for (const [k, v] of Object.entries(node)) walk(v, `${path}.${k}`);
  };
  for (const tool of tools) {
    const fn = tool.function ?? tool;
    walk(fn.parameters, fn.name);
  }
  const evalFn = tools.map((t) => t.function ?? t).find((t) => t.name === "browser_eval");
  assert.deepEqual(evalFn.parameters.required, ["code"]);
  return names;
}

function sendCompletion(res, action, textReply, serial) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const chunk = (choices, usage) => res.write(`data: ${JSON.stringify({
    id: `live-task-${serial}`,
    object: "chat.completion.chunk",
    model: "task-verifier-model",
    created: Math.floor(Date.now() / 1000),
    choices,
    ...(usage ? { usage } : {}),
  })}\n\n`);
  chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
  if (action) {
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${serial}`, type: "function", function: {
      name: action[0],
      arguments: JSON.stringify(action[1]),
    } }] }, finish_reason: null }]);
    chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
  } else {
    chunk([{ index: 0, delta: { content: textReply || "Done." }, finish_reason: null }]);
    chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
  }
  chunk([], { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 });
  res.end("data: [DONE]\n\n");
}

const LESSON1_CHECK_CODE = `(() => {
  const v = document.getElementById("lesson1Video");
  const check = (document.querySelector('[data-check="1"]')?.textContent || "").trim();
  const shadowRatio = dshQuery("#shadowRatio")?.textContent || "";
  if (check === "✓") {
    return { ready: true, summary: "Lesson 1 ✓ confirmed (shadow " + shadowRatio + ")", lesson1Completed: true, shadowRatio };
  }
  if (v && v.ended) {
    return { ready: false, statusText: "بانتظار حفظ التقدّم", summary: "Lesson 1 ended at " + v.currentTime.toFixed(2) + "s/" + (v.duration || 0).toFixed(2) + "s; awaiting ✓", ended: true };
  }
  return { ready: false, statusText: "الدرس 1 قيد التشغيل", summary: "Playing " + (v ? v.currentTime.toFixed(2) : "0") + "s/" + (v && v.duration ? v.duration.toFixed(2) : "?") + "s", paused: v?.paused, ended: v?.ended };
})()`;

const LESSON2_CHECK_CODE = `(() => {
  const check2 = (document.querySelector('[data-check="2"]')?.textContent || "").trim();
  const ratio = document.getElementById("progressRatio")?.textContent || "";
  const shadowRatio = dshQuery("#shadowRatio")?.textContent || "";
  const saving = window.__courseState?.savingLesson;
  if (check2 === "✓") {
    return { ready: true, summary: "Lesson 2 ✓ confirmed (" + ratio + ", shadow " + shadowRatio + ")", ratio, shadowRatio };
  }
  if (saving === 2) {
    return { ready: false, statusText: "بانتظار حفظ التقدّم", summary: "Lesson 2 ended in iframe; awaiting ✓ (" + ratio + ")" };
  }
  return { ready: false, statusText: "الدرس 2 قيد التشغيل داخل iframe", summary: "Lesson 2 in progress (" + ratio + ")" };
})()`;

const root = await mkdtemp(join(tmpdir(), "dsh-long-task-live-"));
const cwd = join(root, "workspace");
await mkdir(cwd, { recursive: true });
const lessons = await startLessonsServer({ port: 0, saveDelay1Ms: 2200, saveDelay2Ms: 1800 });

// Scripted deterministic model endpoint that captures every wire request & drives the real multi-step flow.
const wireCaptures = [];
let lesson2FrameId = null;
let capturedTaskId = null;
let modelStage = "init";

const modelServer = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "task-verifier-model", object: "model" }] }));
    return;
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404); res.end(); return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const wireTools = assertValidWireSchemas(body.tools ?? []);
  const messages = body.messages ?? [];
  const lastMsg = messages.at(-1);
  const lastText = typeof lastMsg?.content === "string"
    ? lastMsg.content
    : Array.isArray(lastMsg?.content) ? lastMsg.content.map((p) => p.text ?? "").join("\n") : "";
  const serial = wireCaptures.length + 1;
  wireCaptures.push({ serial, stage: modelStage, toolCount: wireTools.length, tools: wireTools, lastRole: lastMsg?.role, lastSnippet: lastText.slice(0, 220) });

  // Inspect tool results from previous call when relevant
  if (lastMsg?.role === "tool") {
    const taskMatch = lastText.match(/Task (task_[0-9a-f]+)/);
    if (taskMatch) capturedTaskId = taskMatch[1];
    const frameMatch = lastText.match(/\[frameId=(\d+)\s+[^\]]*player-frame\.html[^\]]*\]/);
    if (frameMatch) lesson2FrameId = Number.parseInt(frameMatch[1], 10);
  }

  // Turn 1: initial user prompt -> status -> play Lesson 1 -> eval playback advances -> task_wait -> END turn
  if (modelStage === "init") {
    modelStage = "l1_click";
    return sendCompletion(res, ["browser_status", {}], null, serial);
  }
  if (modelStage === "l1_click") {
    modelStage = "l1_verify_eval";
    return sendCompletion(res, ["browser_click", { selector: "#playLesson1" }], null, serial);
  }
  if (modelStage === "l1_verify_eval") {
    modelStage = "l1_wait";
    return sendCompletion(res, ["browser_eval", {
      code: "await new Promise(r => setTimeout(r, 350)); const v = document.getElementById('lesson1Video'); return { currentTime: v.currentTime, duration: v.duration, paused: v.paused, ended: v.ended, shadowRatio: dshQuery('#shadowRatio')?.textContent };",
    }], null, serial);
  }
  if (modelStage === "l1_wait") {
    modelStage = "l1_end_turn";
    return sendCompletion(res, ["task_wait", {
      step: "Lesson 1.1 Vectors Intro",
      waitingFor: "نهاية الدرس 1 وظهور ✓",
      successCondition: "Lesson 1 checkmark ✓ recorded",
      lastVerified: "Lesson 1 playing and currentTime advancing",
      checkCode: LESSON1_CHECK_CODE,
      checkIntervalMs: 700,
      maxIntervalMs: 1400,
      backoffFactor: 1.4,
      timeoutMs: 60_000,
    }], null, serial);
  }
  if (modelStage === "l1_end_turn") {
    modelStage = "await_l1_wake";
    return sendCompletion(res, null, "Started Lesson 1 and entered background wait for ✓.", serial);
  }

  // Turn 2: woken by internal task event after Lesson 1 ✓ confirmed -> open Lesson 2 ONCE -> locate iframe -> play inside iframe -> task_wait -> END turn
  if (modelStage === "await_l1_wake") {
    assert(lastText.includes("browser_task_event") && lastText.includes("Lesson 1 ✓ confirmed"), `Expected Lesson 1 wakeup event, got: ${lastText.slice(0, 300)}`);
    modelStage = "l2_find_iframe";
    return sendCompletion(res, ["browser_click", { selector: "#openLesson2" }], null, serial);
  }
  if (modelStage === "l2_find_iframe") {
    modelStage = "l2_play_iframe";
    return sendCompletion(res, ["browser_eval", {
      allFrames: true,
      code: "({ href: location.href, hasIframeVideo: Boolean(document.getElementById('iframeLessonVideo')) })",
    }], null, serial);
  }
  if (modelStage === "l2_play_iframe") {
    assert(Number.isInteger(lesson2FrameId) && lesson2FrameId > 0, `Expected permitted iframe frameId > 0, got ${lesson2FrameId}`);
    modelStage = "l2_wait";
    return sendCompletion(res, ["browser_eval", {
      frameId: lesson2FrameId,
      code: "document.getElementById('playLesson2').click(); await new Promise(r => setTimeout(r, 350)); const v = document.getElementById('iframeLessonVideo'); return { frameHref: location.href, currentTime: v.currentTime, duration: v.duration, paused: v.paused, ended: v.ended };",
    }], null, serial);
  }
  if (modelStage === "l2_wait") {
    modelStage = "l2_end_turn";
    return sendCompletion(res, ["task_wait", {
      taskId: capturedTaskId,
      step: "Lesson 1.2 Dot Product (iframe)",
      waitingFor: "نهاية الدرس 2 وظهور ✓",
      successCondition: "Lesson 2 checkmark ✓ recorded and 2/2 complete",
      lastVerified: `Lesson 2 playing inside iframe (frameId=${lesson2FrameId})`,
      checkCode: LESSON2_CHECK_CODE,
      checkIntervalMs: 800,
      maxIntervalMs: 1600,
      backoffFactor: 1.4,
      timeoutMs: 60_000,
    }], null, serial);
  }
  if (modelStage === "l2_end_turn") {
    modelStage = "await_l2_wake";
    return sendCompletion(res, null, "Opened Lesson 2 inside iframe and entered background wait.", serial);
  }

  // Turn 3: woken after Pause + Resume check confirms Lesson 2 ✓ (2/2) -> task_complete!
  if (modelStage === "await_l2_wake") {
    if (lastText.includes("Lesson 2 ✓ confirmed")) {
      modelStage = "l2_done_reply";
      return sendCompletion(res, ["task_complete", {
        taskId: capturedTaskId,
        outcome: "completed",
        summary: "اكتمل الدرسان 1.1 و1.2 بنجاح (2/2 ✓).",
        lastVerified: "Lesson 1 ✓ and Lesson 2 ✓ (iframe + Shadow DOM 2/2)",
      }], null, serial);
    }
    // If resumed before ✓ finished saving, wait briefly and let it re-wake!
    modelStage = "l2_rewait_end";
    return sendCompletion(res, ["task_wait", {
      taskId: capturedTaskId,
      step: "Lesson 1.2 Dot Product (iframe)",
      waitingFor: "بانتظار حفظ التقدّم",
      successCondition: "Lesson 2 checkmark ✓ recorded and 2/2 complete",
      lastVerified: "Resumed check saw Lesson 2 still saving",
      checkCode: LESSON2_CHECK_CODE,
      checkIntervalMs: 600,
      maxIntervalMs: 1200,
      backoffFactor: 1.2,
      timeoutMs: 60_000,
    }], null, serial);
  }
  if (modelStage === "l2_rewait_end") {
    modelStage = "await_l2_wake";
    return sendCompletion(res, null, "Continuing wait for Lesson 2 ✓.", serial);
  }
  if (modelStage === "l2_done_reply") {
    modelStage = "reconcile_stage";
    return sendCompletion(res, null, "Completed both lessons (2/2 ✓).", serial);
  }

  // Second task: reconnect / service-worker-restart reconciliation check!
  if (modelStage === "reconcile_stage") {
    modelStage = "reconcile_wait_end";
    return sendCompletion(res, ["task_wait", {
      step: "Reconcile after disconnect & SW restart",
      waitingFor: "التحقق بعد عودة الاتصال",
      successCondition: "Page reports 2/2 without repeating Lesson 2 click",
      lastVerified: "Starting reconnect test",
      checkCode: LESSON2_CHECK_CODE,
      checkIntervalMs: 15_000,
      maxIntervalMs: 30_000,
      timeoutMs: 60_000,
    }], null, serial);
  }
  if (modelStage === "reconcile_wait_end") {
    modelStage = "reconcile_complete";
    return sendCompletion(res, null, "Waiting for reconnect test.", serial);
  }
  if (modelStage === "reconcile_complete") {
    modelStage = "reconcile_done";
    return sendCompletion(res, ["task_complete", {
      outcome: "completed",
      summary: "Reconciled live page state after reconnect & SW restart (openLesson2Clicks stayed 1).",
      lastVerified: "2/2 confirmed without duplicate clicks",
    }], null, serial);
  }
  return sendCompletion(res, null, "All verified.", serial);
});

const modelPort = await listen(modelServer);
const modelOrigin = `http://127.0.0.1:${modelPort}`;

const home = join(root, "dsh-home");
const bundle = join(home, "bundle");
await mkdir(bundle, { recursive: true });
await cp(join(repo, "extension"), join(bundle, "extension"), { recursive: true });
await copyFile(join(repo, "index.js"), join(bundle, "index.js"));
await copyFile(join(repo, "package.json"), join(bundle, "package.json"));
const cliPackage = fileURLToPath(new URL("../", pathToFileURL(DSH_TEST_CLI)));
await symlink(join(cliPackage, "node_modules"), join(bundle, "node_modules"), "junction");

const [webPort, bridgePort] = [await freePort(), await freePort()];
const overlay = join(home, "overlay.yml");
await writeFile(overlay, `- id: agent-default-model
  config: { provider: local-live-task, model: task-verifier-model }
- id: deepseek-account
  disabled: true
- id: llm-deepseek
  disabled: true
- id: session-title-llm
  disabled: true
- id: session-log-deepseek
  disabled: true
- id: plugin-package-inventory-deepseek
  disabled: true
- id: llm-pi-ai
  config:
    providers:
      local-live-task:
        api: openai-completions
        baseURL: ${modelOrigin}/v1
        apiKeyEnv: TASK_LIVE_KEY
        models:
          - id: task-verifier-model
            name: Local Task Verifier
            contextWindow: 65536
            maxTokens: 1024
- id: web-runtime
  config: { printUrl: false, openBrowser: false }
- insert:
    - id: browser-control
      name: ${JSON.stringify(pathToFileURL(join(bundle, "index.js")).href)}
      config: { port: ${bridgePort} }
`);

const keep = /^(Path|SystemRoot|windir|ComSpec|PATHEXT|SystemDrive|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
  DSH_HOME: home, DSH_AGENTS_HOME: join(home, "agents"), TASK_LIVE_KEY: "local-live-task-key", DSH_PERMISSION_MODE: "read-only",
});

const host = spawn(process.execPath, [
  DSH_TEST_CLI, "chrome-long-task-live", "--from-default-profile", "web", "--patch", overlay,
  "--no-open", "--host", "127.0.0.1", "--port", String(webPort),
], { cwd, env, windowsHide: true });

const exited = new Promise((done) => { host.on("exit", done); host.on("error", done); });
let hostLog = "";
for (const pipe of [host.stdout, host.stderr]) pipe.on("data", (part) => { hostLog = (hostLog + part).slice(-12_000); });

let context;
try {
  const bridge = JSON.parse(await until(async () => {
    if (host.exitCode !== null) throw new Error(`DSH Host exited ${host.exitCode}: ${hostLog}`);
    return readFile(join(home, "browser-bridge.json"), "utf8");
  }, "bridge pairing file", 90_000));

  const api = async (path, method = "GET", body = undefined) => {
    const res = await fetch(`${bridge.origin}/api/dsh/browser-control${path}`, {
      method,
      headers: { "x-dsh-token": bridge.token, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, body: await res.json() };
  };

  const extensionDir = join(bundle, "extension");
  context = await chromium.launchPersistentContext(join(home, "chrome"), {
    executablePath: DSH_TEST_CHROME,
    headless: false,
    env,
    viewport: null,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, "--no-first-run", "--window-size=1280,900"],
  });

  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15_000 });
  const extOrigin = worker.url().split("/").slice(0, 3).join("/");
  const panelUrl = `${extOrigin}/sidepanel.html`;

  const coursePage = context.pages()[0] ?? await context.newPage();
  await coursePage.goto(`${lessons.origin}/lessons`);

  async function openDockedPanel(forUrl) {
    const helper = await context.newPage();
    await helper.goto(panelUrl);
    await helper.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.sidePanel.setOptions({ path: "sidepanel.html", enabled: true });
      const btn = document.createElement("button");
      btn.textContent = "Open docked panel";
      btn.onclick = () => chrome.sidePanel.open({ windowId: tab.windowId }).then(() => { btn.dataset.opened = "true"; });
      document.body.prepend(btn);
    }, forUrl);
    const btn = helper.getByRole("button", { name: "Open docked panel" });
    await btn.click();
    await until(() => btn.getAttribute("data-opened"), "docked panel open");
    const cdp = await context.newCDPSession(coursePage);
    const helperCdp = await context.newCDPSession(helper);
    const { targetInfo: helperInfo } = await helperCdp.send("Target.getTargetInfo");
    const docked = await until(async () => (await cdp.send("Target.getTargets")).targetInfos.find((t) => t.url === panelUrl && t.targetId !== helperInfo.targetId), "docked side panel target");
    await helper.close();
    const { sessionId: cdpId } = await cdp.send("Target.attachToTarget", { targetId: docked.targetId, flatten: false });
    let seq = 0;
    const inflight = new Map();
    cdp.on("Target.receivedMessageFromTarget", ({ sessionId, message }) => {
      if (sessionId !== cdpId) return;
      const data = JSON.parse(message);
      inflight.get(data.id)?.(data);
    });
    const evalPanel = async (fn, arg = null) => {
      const id = ++seq;
      const p = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("panel eval timeout")), 5000);
        inflight.set(id, (v) => { clearTimeout(t); resolve(v); });
      });
      await cdp.send("Target.sendMessageToTarget", {
        sessionId: cdpId,
        message: JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `(${fn})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true } }),
      });
      const res = await p;
      assert(!res.error && !res.result?.exceptionDetails, `Panel eval failed: ${JSON.stringify(res)}`);
      return res.result.result.value;
    };
    const closePanel = async () => {
      await cdp.send("Target.sendMessageToTarget", {
        sessionId: cdpId,
        message: JSON.stringify({ id: ++seq, method: "Runtime.evaluate", params: { expression: "window.close()", returnByValue: true } }),
      }).catch(() => {});
      await wait(300);
    };
    return { evalPanel, closePanel, cdp };
  }

  // Open docked side panel, pair, pin course tab, create conversation
  let panel = await openDockedPanel(`${lessons.origin}/lessons`);
  await coursePage.bringToFront();
  await until(() => panel.evalPanel(() => Boolean(document.getElementById("save"))), "panel save button");
  await panel.evalPanel(({ origin, token }) => {
    document.getElementById("origin").value = origin;
    document.getElementById("token").value = token;
    document.getElementById("save").click();
  }, bridge);
  await until(() => panel.evalPanel(() => document.getElementById("statusText").textContent.toLowerCase() === "connected"), "panel connected");
  await until(() => panel.evalPanel(() => {
    const sel = document.getElementById("target");
    const opt = Array.from(sel.options).find((o) => o.textContent.includes("DSH Course Fixture"));
    if (!opt || opt.disabled || sel.disabled) return false;
    sel.value = opt.value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }), "pin course tab");
  await until(() => panel.evalPanel((url) => document.getElementById("targetStatus").title === url, `${lessons.origin}/lessons`), "course tab pinned");
  await until(() => panel.evalPanel(() => {
    const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent.trim() === "New DSH conversation");
    if (!btn || btn.disabled) return false;
    btn.click(); return true;
  }), "new conversation");
  const sessionId = await until(() => panel.evalPanel(() => document.getElementById("session").value), "session id");

  // Send ONE command to run both lessons in order!
  await until(() => panel.evalPanel(() => {
    const field = document.getElementById("input");
    field.value = "شغّل الدرس الأول ثم الثاني بالترتيب وتحقّق من ظهور ✓ بجانب كل درس.";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    const send = document.getElementById("send");
    if (send.disabled) return false;
    send.click(); return true;
  }), "send single prompt");

  // Wait until Lesson 1 enters wait state and releases turn!
  const l1Task = await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    const t = res.body.tasks?.[0];
    return t && t.status === "waiting" && t.step.includes("Lesson 1.1") ? t : null;
  }, "Lesson 1 wait entered");
  assert.ok(l1Task.id);

  // SCENARIO 1: Switch to another tab AND close the side panel!
  const otherTab = await context.newPage();
  await otherTab.goto(`${lessons.origin}/other-tab`);
  await otherTab.bringToFront();
  await panel.closePanel();

  // Wait for Lesson 1 delayed ✓ notice ("بانتظار حفظ التقدّم") to be observed in background while on /other-tab!
  await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    const t = res.body.tasks?.find((item) => item.id === l1Task.id);
    return t?.events?.some((e) => e.detail.includes("awaiting ✓")) || t?.waitingFor === "بانتظار حفظ التقدّم";
  }, "delayed checkmark observed in background tab", 25_000);

  // Confirm active tab is STILL /other-tab (user was never interrupted!)
  const activeTabUrl = await worker.evaluate(async () => {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return active?.url || "";
  });
  assert(activeTabUrl.includes("/other-tab"), `User active tab was interrupted: ${activeTabUrl}`);

  // Wait for Lesson 1 ✓ to wake agent and automatically open Lesson 2 inside iframe and enter Lesson 2 wait!
  const l2Task = await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    const t = res.body.tasks?.find((item) => item.id === l1Task.id);
    return t && t.status === "waiting" && t.step.includes("Lesson 1.2") ? t : null;
  }, "Lesson 2 iframe wait entered", 35_000);

  // Reopen the docked side panel while on /other-tab (or course tab) and verify real progress card!
  panel = await openDockedPanel(`${lessons.origin}/lessons`);
  await until(() => panel.evalPanel(() => !document.getElementById("taskCard").hidden), "reopened panel shows task card", 15_000);
  const cardSnapshot = await panel.evalPanel(() => ({
    step: document.getElementById("taskStep").textContent,
    waitingFor: document.getElementById("taskWaitingFor").textContent,
    lastVerified: document.getElementById("taskLastVerified").textContent,
    pauseVisible: !document.getElementById("taskPause").hidden,
  }));
  assert(cardSnapshot.step.includes("Lesson 1.2"), `Expected Lesson 1.2 in reopened panel card, got ${JSON.stringify(cardSnapshot)}`);
  assert.equal(cardSnapshot.pauseVisible, true);

  // SCENARIO 4: Click «إيقاف» (Pause) during waiting -> verify old generation executes ZERO steps -> then click «استئناف» (Resume)!
  const genBeforePause = l2Task.generation;
  await panel.evalPanel(() => document.getElementById("taskPause").click());
  await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    return res.body.tasks?.find((item) => item.id === l1Task.id)?.status === "paused";
  }, "task paused via side panel button");

  const staleAttempt = await api("/task-wake", "POST", { taskId: l1Task.id, reason: "alarm", generation: genBeforePause });
  assert.equal(staleAttempt.body.accepted, false, "Old alarm generation must execute no step after Pause");

  // Wait so Lesson 2 video finishes and ✓ gets recorded while paused, proving nothing ran while paused
  await wait(3500);
  const stillPaused = (await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`)).body.tasks.find((t) => t.id === l1Task.id);
  assert.equal(stillPaused.status, "paused", "Task must remain paused until user clicks Resume");

  // Click «استئناف» (Resume) -> must immediately inspect live page state and complete 2/2!
  await until(() => panel.evalPanel(() => !document.getElementById("taskResume").hidden), "Resume button visible");
  await panel.evalPanel(() => document.getElementById("taskResume").click());

  const completedTask = await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    const t = res.body.tasks?.find((item) => item.id === l1Task.id);
    return t?.status === "completed" ? t : null;
  }, "both lessons completed after Resume", 30_000);

  // Independently verify page & fixture state!
  const courseState = await coursePage.evaluate(() => ({
    ...window.__courseState,
    ratio: document.getElementById("progressRatio").textContent,
    shadowRatio: document.getElementById("shadowBadge").shadowRoot.getElementById("shadowRatio").textContent,
    check1: document.querySelector('[data-check="1"]').textContent,
    check2: document.querySelector('[data-check="2"]').textContent,
  }));
  assert.equal(courseState.lesson1Completed, true);
  assert.equal(courseState.lesson2Completed, true);
  assert.equal(courseState.openLesson2Clicks, 1, `Lesson 2 must be opened ONCE, got ${courseState.openLesson2Clicks}`);
  assert.equal(courseState.ratio, "2/2");
  assert.equal(courseState.shadowRatio, "2/2");

  // SCENARIO 3: Real Chrome close & reopen (full browser + service worker restart during waiting)
  // -> verifies "بانتظار التبويب" while tab isn't open yet, then auto-rebinds restored tab and reconciles!
  await until(() => panel.evalPanel(() => {
    const field = document.getElementById("input");
    field.value = "تابع مراقبة الصفحة وتحقق من الاكتمال.";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    const send = document.getElementById("send");
    if (send.disabled) return false;
    send.click(); return true;
  }), "send reconnect test prompt");

  const reconTask = await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    const t = res.body.tasks?.find((item) => item.id !== l1Task.id && item.status === "waiting");
    return t || null;
  }, "reconcile task entered wait");

  // Completely close Chrome (kills extension service worker + tabs + bridge connection!)
  await context.close();
  context = null;
  await wait(400);

  // Reopen Chrome with the SAME persistent profile -> extension restarts with workerRestarted: true!
  // Initially open only /other-tab (course tab not open yet) -> task enters "waiting_for_tab" ("بانتظار التبويب")!
  context = await chromium.launchPersistentContext(join(home, "chrome"), {
    executablePath: DSH_TEST_CHROME,
    headless: false,
    env,
    viewport: null,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, "--no-first-run", "--window-size=1280,900"],
  });
  const worker2 = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15_000 });
  const freshTab = context.pages()[0] ?? await context.newPage();
  await freshTab.goto(`${lessons.origin}/other-tab`);

  const waitingForTab = await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    const t = res.body.tasks?.find((item) => item.id === reconTask.id);
    return t?.status === "waiting_for_tab" ? t : null;
  }, "waiting_for_tab after Chrome restart", 25_000);
  assert.equal(waitingForTab.waitingFor, "بانتظار التبويب");

  // Now reopen the target course page -> extension matches the restored tab by URL, rebinds it, and reconciles!
  const restoredCourse = await context.newPage();
  await restoredCourse.goto(`${lessons.origin}/lessons`);
  await restoredCourse.evaluate(() => {
    window.__courseState.lesson1Completed = true;
    window.__courseState.lesson2Completed = true;
    document.querySelector('[data-check="1"]').textContent = "✓";
    document.querySelector('[data-check="2"]').textContent = "✓";
    document.getElementById("progressRatio").textContent = "2/2";
    document.getElementById("shadowBadge").update("2/2", "Restored 2/2 ✓");
  });
  await api("/task-wake", "POST", { taskId: reconTask.id, reason: "reconnect", generation: waitingForTab.generation });

  const reconciledDone = await until(async () => {
    const res = await api(`/tasks?sessionId=${encodeURIComponent(sessionId)}`);
    const t = res.body.tasks?.find((item) => item.id === reconTask.id);
    return t?.status === "completed" ? t : null;
  }, "task reconciled and completed after full Chrome restart", 30_000);

  const clicksAfterRecon = await restoredCourse.evaluate(() => window.__courseState.openLesson2Clicks);
  assert.equal(clicksAfterRecon, 0, "Reconciliation on restored page must not duplicate Lesson 2 click");
  assert.ok(worker2);

  console.log(JSON.stringify({
    ok: true,
    wireToolsVerified: wireCaptures[0].tools,
    totalModelRequests: wireCaptures.length,
    iframeFrameIdVerified: lesson2FrameId,
    courseState,
    reopenedPanelCard: cardSnapshot,
    activeTabUninterrupted: activeTabUrl,
    chromeRestartWaitingForTab: waitingForTab.waitingFor,
    chromeRestartReboundTabId: reconciledDone.tabId,
    mainTaskAuditExcerpt: completedTask.events,
    reconnectTaskAuditExcerpt: reconciledDone.events,
  }, null, 2));
} finally {
  await context?.close().catch(() => {});
  host.kill();
  await exited;
  await lessons.close();
  await new Promise((done) => modelServer.close(done));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
