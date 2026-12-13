import { join } from "node:path";
import { BrowserCommandInterrupted } from "./bridge.js";
import { READ_ONLY_BLOCKED_TOOLS } from "./dsh-compat.js";

const textRender = (fn) => (_args, value) => [{ type: "text", text: fn(value) }];
const cssSelector = { type: "string", description: "CSS selector for a visible element." };
const visibleText = { type: "string", description: "Visible text substring." };
const waitBudget = { type: "integer", description: "Wait budget in milliseconds (default 5000, range 1–15000)." };
const verifyBudget = { type: "integer", description: "Verification budget in milliseconds (default 3500, range 1–10000)." };
const onlyField = (key, spec, extra) => ({
  type: "object",
  additionalProperties: false,
  properties: { [key]: { ...spec, required: true }, ...extra },
});
const waitFor = {
  description: "Wait for one visible selector or text substring.",
  oneOf: [onlyField("selector", cssSelector), onlyField("text", visibleText)],
};
const verify = {
  description: "Post-click evidence to check: choose one visible selector, text substring, or playback starting/advancing.",
  oneOf: [
    onlyField("selector", cssSelector, { timeoutMs: verifyBudget }),
    onlyField("text", visibleText, { timeoutMs: verifyBudget }),
    onlyField("playback", { type: "boolean", const: true }, { timeoutMs: verifyBudget }),
  ],
};
const scrollParameters = {
  direction: { type: "string", enum: ["up", "down", "left", "right"], required: true },
  amount: { type: "number", description: "Distance in CSS pixels; omit for the default." },
  ref: { type: "string", description: "Current snapshot ref for a scrollable container." },
  selector: { type: "string", description: "CSS selector for a scrollable container." },
};
const scrollSearch = (description) => ({ type: "object", additionalProperties: false, description, properties: scrollParameters });
const cleanupLine = (payload) => typeof payload?.cleanupWarning === "string" && payload.cleanupWarning
  ? `Cleanup warning: ${payload.cleanupWarning}` : "";

export const imageSize = (size) => Number.isSafeInteger(size?.width) && size.width > 0
  && Number.isSafeInteger(size?.height) && size.height > 0 ? `${size.width}×${size.height}` : null;

export const positiveNumber = (value) => Number.isFinite(value) && value > 0;

export function viewportLine(viewport) {
  if (!positiveNumber(viewport?.width) || !positiveNumber(viewport?.height)) return "";
  const { width, height, devicePixelRatio, zoomFactor, scrollX, scrollY, visualScale } = viewport;
  return [
    `Visual viewport: ${width}×${height} CSS px.`,
    positiveNumber(devicePixelRatio) ? `DPR: ${devicePixelRatio}.` : "",
    positiveNumber(zoomFactor) ? `Chrome zoom: ${zoomFactor}×.` : "",
    positiveNumber(visualScale) ? `Visual scale: ${visualScale}×.` : "",
    Number.isFinite(scrollX) && Number.isFinite(scrollY) ? `Scroll: (${scrollX}, ${scrollY}) CSS px.` : "",
  ].filter(Boolean).join(" ");
}

export function mouseModeLines(mouseMode, validTabId) {
  if (typeof mouseMode?.active !== "boolean") return [];
  return [
    mouseMode.stopping ? "AI mouse: stopping (do not send pointer input)."
      : mouseMode.needsStop ? "AI mouse: cleanup not confirmed; use Stop in the Chrome panel."
      : mouseMode.starting ? "AI mouse: starting; wait before taking a screenshot."
      : mouseMode.active ? `AI mouse: active${validTabId(mouseMode.tabId) ? ` on tab [${mouseMode.tabId}]` : ""}.` : "AI mouse: off.",
    typeof mouseMode.warning === "string" && mouseMode.warning ? `AI mouse warning: ${mouseMode.warning}` : "",
  ];
}

export function screenshotDetails(payload, image, validTabId) {
  const admitted = imageSize(image?.attachment);
  const source = imageSize(image?.attachment?.originalDimensions) ?? imageSize(payload);
  return [
    `Fresh viewport screenshot, tab ${payload.tab?.id ?? "unknown"}${payload.captureId ? `; capture ID ${payload.captureId}` : ""}.`,
    viewportLine(payload.viewport),
    source ? `Source PNG: ${source} px.` : "",
    admitted ? `Admitted image: ${admitted} px.` : "",
    ...mouseModeLines(payload.mouseMode, validTabId),
    "For image coordinates, use coordinateSpace=image and the capture ID. If you measure on a resized image, pass its exact imageWidth and imageHeight. For CSS coordinates with that ID, measure from the visual viewport's top left.",
  ].filter(Boolean).join(" ");
}

function formatSnapshot(payload) {
  const viewport = payload?.viewport;
  const dimensions = typeof viewport === "object" && viewport ? `${viewport.width}×${viewport.height}` : viewport;
  const elements = payload?.elements ?? [];
  const lines = [`URL: ${payload?.url ?? "unknown"}`, `Title: ${payload?.title ?? ""}`, `Viewport: ${dimensions ?? "unknown"}`, ""];
  if (!elements.length) lines.push("No accessible interactive elements found.");
  for (const element of elements) {
    const where = [element.frameId !== undefined ? `frameId=${element.frameId}` : "",
      typeof element.inViewport === "boolean" ? `inViewport=${element.inViewport}` : ""].filter(Boolean).join(" ");
    lines.push(`[${element.ref}] ${element.tag}${element.role ? ` role=${element.role}` : ""}${element.type ? ` type=${element.type}` : ""} ${JSON.stringify(element.name ?? "")}${where ? ` (${where})` : ""}`);
  }
  if (payload?.truncated) lines.push("", "(truncated — narrow with selector to see more)");
  if (payload?.inaccessibleFrames) {
    const count = typeof payload.inaccessibleFrames === "number" ? ` (${payload.inaccessibleFrames})` : "";
    lines.push(`Some frames were inaccessible to DOM inspection${count}. Use a fresh screenshot for visual targeting if needed.`);
  }
  if (cleanupLine(payload)) lines.push(cleanupLine(payload));
  return lines.join("\n");
}

const coordinateParameters = {
  x: { type: "number", description: "Horizontal coordinate from the top-left origin; pass with y." },
  y: { type: "number", description: "Vertical coordinate in the same space as x." },
  coordinateSpace: { type: "string", enum: ["css", "image"], description: "css + captureId: CSS pixels in the captured visual viewport (default with ID). Explicit css without ID: live point. image: screenshot-image pixels, requires captureId." },
  captureId: { type: "string", description: "ID from a fresh browser_screenshot for a point measured on that screenshot." },
  imageWidth: { type: "integer", description: "Actual width of the resized image you measured; pass with imageHeight in image space only. Omit both for source PNG pixels." },
  imageHeight: { type: "integer", description: "Actual height of the resized image you measured; pass with imageWidth." },
};

function isCoordinatePoint(point) {
  return Number.isFinite(point?.x) && Number.isFinite(point?.y);
}

function validateCoordinates(args) {
  if (!isCoordinatePoint(args) || args.x < 0 || args.y < 0) {
    throw new Error("Pass both non-negative, finite coordinates x and y.");
  }
  if (args.coordinateSpace !== undefined && !["css", "image"].includes(args.coordinateSpace)) {
    throw new Error("Use coordinateSpace css or image.");
  }
  const capture = typeof args.captureId === "string" && args.captureId.trim() !== "";
  if (args.captureId !== undefined && !capture) throw new Error("Pass a non-empty capture ID from a fresh screenshot.");
  if (args.coordinateSpace === "image" && !capture) throw new Error("Image coordinates require a capture ID from browser_screenshot.");
  if (!capture && args.coordinateSpace !== "css") throw new Error("For live coordinates, explicitly set coordinateSpace to css.");
  if (args.imageWidth !== undefined || args.imageHeight !== undefined) {
    if (args.coordinateSpace !== "image" || ![args.imageWidth, args.imageHeight].every((value) => Number.isSafeInteger(value) && value > 0)) {
      throw new Error("Pass both positive imageWidth and imageHeight in image coordinate space, or omit both.");
    }
  }
}

function validateClickCoordinates(args) {
  if (!Object.keys(coordinateParameters).some((key) => args[key] !== undefined)) return;
  if ([args.ref, args.selector, args.text, args.scroll, args.timeoutMs].some((value) => value !== undefined)) {
    throw new Error("Pass both non-negative coordinates without a DOM locator, locator timeout, or scroll search.");
  }
  validateCoordinates(args);
}

const pageSchema = {
  type: "object",
  additionalProperties: false,
  properties: { url: { type: "string" }, title: { type: "string" }, text: { type: "string" } },
};
const clickOutput = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      dispatched: { oneOf: [{ type: "boolean", const: true }, { type: "string", const: "possible" }], required: true },
      outcome: { type: "string", enum: ["verified", "unverified"], required: true },
      evidence: { type: "string", required: true },
      target: { type: "string" },
      navigated: { type: "boolean" },
      page: pageSchema,
      cleanupWarning: { type: "string" },
    },
  },
  render: textRender((result) => [
    result.dispatched === true && result.outcome === "unverified" ? "Click dispatched, outcome unverified."
      : result.dispatched === true ? `Click dispatched${result.target ? ` to ${result.target}` : ""}; outcome verified.`
        : "Click may have been dispatched; outcome unverified.",
    `Evidence: ${result.evidence}`,
    result.outcome === "unverified" && !result.evidence.includes("Do not continue the browser task.")
      ? "Check the page or take a fresh screenshot before acting again. Do not retry automatically." : "",
    cleanupLine(result),
    result.page ? `Visible page after action (${result.page.title ?? ""}):\n${result.page.text || "(no visible text)"}` : "",
  ].filter(Boolean).join("\n")),
};

function optionalActionDetails(payload) {
  const page = payload?.page;
  return {
    ...(page && typeof page === "object" && !Array.isArray(page) ? {
      page: Object.fromEntries(["url", "title", "text"]
        .filter((key) => typeof page[key] === "string").map((key) => [key, page[key]])),
    } : {}),
    ...(typeof payload?.cleanupWarning === "string" && payload.cleanupWarning ? { cleanupWarning: payload.cleanupWarning } : {}),
  };
}

function clickResult(payload) {
  const dispatched = payload?.dispatched === true || payload?.dispatched === "possible" ? payload.dispatched : "possible";
  const outcome = dispatched === true && payload?.outcome === "verified" ? "verified" : "unverified";
  return {
    dispatched,
    outcome,
    evidence: typeof payload?.evidence === "string" && payload.evidence
      ? payload.evidence : "The browser did not report independent outcome evidence.",
    ...(typeof payload?.target === "string" ? { target: payload.target } : {}),
    ...(typeof payload?.navigated === "boolean" ? { navigated: payload.navigated } : {}),
    ...optionalActionDetails(payload),
  };
}

const moveUncertain = "The pointer may have moved. Inspect the current page or take a fresh screenshot before acting again; do not retry automatically.";

function moveResult(payload) {
  if (payload?.moved !== true || typeof payload.target !== "string" || !payload.target.trim() || !isCoordinatePoint(payload.point)) {
    throw new Error(["Chrome did not return a complete pointer-move result.", moveUncertain, cleanupLine(payload)].filter(Boolean).join(" "));
  }
  return {
    target: payload.target,
    point: { x: payload.point.x, y: payload.point.y },
    moved: true,
    ...(typeof payload.mouseMode === "boolean" ? { mouseMode: payload.mouseMode } : {}),
    ...optionalActionDetails(payload),
  };
}

function formatTabs(payload) {
  if (payload.tabs.length === 0) return "No tabs.";
  return payload.tabs
    .map((tab) => `${tab.active ? "*" : " "} [${tab.id}] ${tab.title || "(untitled)"} — ${tab.url}`)
    .join("\n");
}

function formatEvalResult(payload) {
  if (!payload || typeof payload !== "object") return String(payload ?? "");
  const lines = [];
  if (payload.mode && payload.mode !== "eval") lines.push(`Mode: ${payload.mode}`);
  if (payload.monitorId) lines.push(`Monitor: ${payload.monitorId}${payload.monitorStatus ? ` (${payload.monitorStatus})` : ""}`);
  if (payload.frameId !== undefined) lines.push(`Frame: ${payload.frameId}${payload.frameUrl ? ` (${payload.frameUrl})` : ""}`);
  if (Array.isArray(payload.frames)) {
    for (const frame of payload.frames) {
      const valueText = frame.error ? `ERROR: ${frame.error}` : JSON.stringify(frame.value);
      lines.push(`[frameId=${frame.frameId}${frame.url ? ` ${frame.url}` : ""}] ${valueText}`);
    }
  } else if (payload.error) {
    lines.push(`Error: ${payload.error}`);
  } else {
    const serialized = typeof payload.value === "string" ? payload.value : JSON.stringify(payload.value, null, 2);
    lines.push(serialized === undefined ? "undefined" : serialized);
  }
  if (payload.inaccessibleFrames) {
    lines.push(`(${payload.inaccessibleFrames} inaccessible frame(s) skipped)`);
  }
  return lines.join("\n");
}

function traceSummary(name, args, result, error) {
  if (error) return `${name} failed: ${String(error.message ?? error).slice(0, 120)}`;
  if (name === "browser_click") {
    const target = result?.target ? ` "${result.target}"` : "";
    return `Clicked${target} (${result?.outcome ?? "unverified"})`;
  }
  if (name === "browser_move") {
    return `Moved pointer to (${Math.round(result?.point?.x ?? 0)}, ${Math.round(result?.point?.y ?? 0)})`;
  }
  if (name === "browser_type") {
    // Never include typed text in the trace for privacy.
    const len = typeof args?.text === "string" ? args.text.length : 0;
    return `Typed ${len} char${len === 1 ? "" : "s"}${args?.submit ? " + Enter" : ""}`;
  }
  if (name === "browser_navigate") {
    return `Navigated to ${String(args?.url ?? "").slice(0, 100)}`;
  }
  if (name === "browser_scroll") {
    return `Scrolled ${args?.direction ?? ""}`.trim();
  }
  if (name === "browser_read") {
    return args?.selector ? `Read ${String(args.selector).slice(0, 60)}` : "Read visible page";
  }
  if (name === "browser_snapshot") {
    return args?.selector ? `Inspected controls (${String(args.selector).slice(0, 60)})` : "Inspected page controls";
  }
  if (name === "browser_screenshot") {
    return "Captured viewport screenshot";
  }
  if (name === "browser_eval") {
    const mode = args?.mode && args.mode !== "eval" ? ` (${args.mode})` : "";
    return `Evaluated JS${mode}`;
  }
  if (name === "browser_extensions") {
    return args?.action === "list" ? "Listed extensions" : `${args?.action ?? "Updated"} extension ${args?.id ?? ""}`.trim();
  }
  if (name === "browser_tabs") return "Listed tabs";
  if (name === "browser_status") return "Checked browser status";
  if (name === "task_wait") return `Waiting: ${String(args?.step ?? "").slice(0, 80)}`;
  if (name === "task_complete") return `Task ${args?.outcome ?? "completed"}`;
  return name;
}

export function makeTools({
  ctx,
  bridge,
  resolveAgent,
  panelTurns,
  taskManager,
  defineTool,
  createUserMessage,
  sessionIdOf,
  validTabId,
  dshHome,
  extensionVersionOnDisk,
  imageCapable,
  screenshotInput,
  trackTool,
}) {
  const stringOutput = { schema: { type: "string" }, render: textRender((value) => value) };
  const moveOutput = {
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        target: { type: "string", required: true },
        point: {
          type: "object",
          required: true,
          additionalProperties: false,
          properties: { x: { type: "number", required: true }, y: { type: "number", required: true } },
        },
        moved: { type: "boolean", const: true, required: true },
        mouseMode: { type: "boolean" },
        page: pageSchema,
        cleanupWarning: { type: "string" },
      },
    },
    render: textRender((result) => [
      `Moved the pointer to ${result.target} (${result.point.x}, ${result.point.y}) in layout CSS pixels. No click was sent.`,
      ...mouseModeLines({ active: result.mouseMode }, validTabId),
      cleanupLine(result),
      result.page ? `Visible page after hover (${result.page.title ?? ""}):\n${result.page.text || "(no visible text)"}` : "",
      "Hover can change the page; take a fresh screenshot before the next screenshot-based action.",
    ].filter(Boolean).join("\n")),
  };

  function call(op, args, exec, timeoutMs) {
    if (!bridge.tabBound) throw new Error("Connect or reload the DSH in Chrome extension, then select a target tab.");
    const turn = panelTurns.get(sessionIdOf(exec.agent));
    const tabId = turn?.tabId;
    if (tabId !== undefined && args.tabId !== undefined && args.tabId !== tabId) {
      throw new Error("This turn can only use the Chrome tab selected when its prompt was sent.");
    }
    const signals = [exec.signal, turn?.abort.signal].filter(Boolean);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const backgroundFlag = turn?.allowBackground ? { allowBackground: true } : {};
    return bridge.call(op, { ...args, ...backgroundFlag, ...(tabId === undefined ? {} : { tabId }) }, { signal, timeoutMs, owner: turn });
  }

  async function checkedResult(note, payload, args, exec) {
    let page = payload?.page ?? null;
    let failure = null;
    if (!page) {
      try {
        page = await call("read", { tabId: args?.tabId, maxChars: 2500 }, exec);
      } catch (error) {
        failure = error;
      }
    }
    if (failure !== null) {
      return `${note}\nThe visible result could not be verified: ${failure.message}. Do not retry the action automatically.`;
    }
    if (page === null) {
      return `${note}\nThe visible result could not be verified: no page text came back. Do not retry the action automatically.`;
    }
    return `${note}\nVisible page after action (${page.title}):\n${page.text || "(no visible text)"}`;
  }

  function registerTool(spec) {
    const rawExecute = spec.execute;
    return defineTool({
      ...spec,
      async execute(args, exec) {
        const sid = sessionIdOf(exec?.agent);
        const turn = sid ? panelTurns.get(sid) : undefined;
        if (turn?.readOnly && READ_ONLY_BLOCKED_TOOLS.has(spec.name)) {
          throw new Error(`Tool "${spec.name}" is disabled while Read-only mode is active in DSH in Chrome.`);
        }
        const finished = sid ? trackTool?.(sid, spec.name, args) : undefined;
        try {
          const result = await rawExecute(args, exec);
          if (turn) {
            bridge.pushToolTrace({
              sessionId: sid,
              requestId: turn.requestId,
              tool: spec.name,
              ok: true,
              summary: traceSummary(spec.name, args, result, null),
            });
          }
          return result;
        } catch (error) {
          if (turn) {
            bridge.pushToolTrace({
              sessionId: sid,
              requestId: turn.requestId,
              tool: spec.name,
              ok: false,
              summary: traceSummary(spec.name, args, null, error),
            });
          }
          throw error;
        } finally {
          finished?.();
        }
      },
    });
  }

  const tools = [];

  tools.push(
    registerTool({
      name: "browser_pairing",
      description: "Show where to find DSH in Chrome pairing details on this computer.",
      parameters: {},
      output: stringOutput,
      async execute(_args, _exec) {
        return [
          `Bridge URL: ${bridge.origin ?? "http://127.0.0.1:<dsh port>"}`,
          `Pairing file (open locally, never paste into chat): ${join(dshHome(), "browser-bridge.json")}`,
          "",
          "In Chrome: chrome://extensions → enable Developer mode → Load unpacked → select the extension directory in this bundle, then open the extension's side panel and paste both values.",
        ].join("\n");
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_status",
      description: "Report whether DSH in Chrome is connected and which tab the user selected.",
      parameters: {},
      output: stringOutput,
      async execute(_args, exec) {
        if (!bridge.connected) {
          return "DSH in Chrome is not connected. Call browser_pairing for setup instructions.";
        }
        try {
          const status = await call("status", {}, exec, 8_000);
          const tab = status?.tab;
          return [
            "Connected.",
            tab ? `Selected tab: [${tab.id}] ${tab.title || "(untitled)"} — ${tab.url}` : "Select a target tab in the DSH in Chrome panel.",
            tab?.active === false ? "The pinned tab is inactive in its Chrome window. Use Activate target in the panel before actions or screenshots." : "",
            ...mouseModeLines(status?.mouseMode, validTabId),
            viewportLine(status?.viewport),
            status?.windowCount !== undefined ? `Windows: ${status.windowCount}` : "",
            status?.version !== undefined
              ? `Extension version: ${status.version}${extensionVersionOnDisk() && extensionVersionOnDisk() !== status.version
                ? ` — build ${extensionVersionOnDisk()} is on disk; reload the unpacked extension in chrome://extensions to apply it`
                : ""}`
              : "",
          ]
            .filter((line) => line !== "")
            .join("\n");
        } catch (error) {
          return `Connected flag is set but the extension did not answer: ${error.message}`;
        }
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_tabs",
      description: "List Chrome tabs. Only the human can change the target in the panel.",
      parameters: {
        action: { type: "string", enum: ["list"], description: "List tabs (default)." },
      },
      output: stringOutput,
      async execute(args, exec) {
        if (args.action !== undefined && args.action !== "list") throw new Error("Manage tabs in Chrome; this tool lists tabs only.");
        const payload = await call("tabs", { action: "list" }, exec);
        return formatTabs({ tabs: payload.tabs ?? [] });
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_navigate",
      description: "Navigate the user-selected tab to a URL and read the resulting visible page.",
      parameters: {
        url: { type: "string", required: true, description: "Absolute http(s) URL to load." },
        tabId: { type: "number", description: "Optional tab id; it must match the user-selected target." },
        waitFor,
        timeoutMs: { ...waitBudget, description: "Wait budget in milliseconds (default 5000 with waitFor or 15000 without; range 1–15000)." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const payload = await call("navigate", { url: args.url, tabId: args.tabId, waitFor: args.waitFor, timeoutMs: args.timeoutMs }, exec, 55_000);
        const note = [`Loaded ${payload?.title ?? ""} — ${payload?.url ?? args.url}`, cleanupLine(payload)].filter(Boolean).join("\n");
        return checkedResult(note, payload, args, exec);
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_snapshot",
      description:
        "Return a compact outline of the page's interactive elements with stable refs (ref, tag, role, name) plus the page URL and title. Call this before clicking or typing so you can target elements by ref.",
      parameters: {
        maxElements: { type: "number", description: "Maximum elements to return (default 120, cap 300)." },
        selector: { type: "string", description: "Optional CSS selector to scope the outline." },
        waitFor,
        timeoutMs: waitBudget,
        scroll: scrollSearch("With waitFor, scroll while looking for the requested content."),
      },
      output: stringOutput,
      async execute(args, exec) {
        const payload = await call("snapshot", {
          maxElements: args.maxElements,
          selector: args.selector,
          waitFor: args.waitFor,
          timeoutMs: args.timeoutMs,
          scroll: args.scroll,
        }, exec);
        return formatSnapshot(payload);
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_click",
      description: "Click once in the selected tab by current snapshot ref, CSS selector, exact visible text, or coordinates. Reports dispatch and verification separately.",
      parameters: {
        ref: { type: "string", description: "Current ref from browser_snapshot." },
        selector: { type: "string", description: "CSS selector, used when ref is absent." },
        text: { type: "string", description: "Exact visible text, used when neither ref nor selector is supplied." },
        timeoutMs: { ...waitBudget, description: `DOM locator ${waitBudget.description.toLowerCase()}` },
        scroll: scrollSearch("Optional scroll when searching for a DOM target; not for coordinate clicks."),
        verify,
        ...coordinateParameters,
        x: { ...coordinateParameters.x, description: "Horizontal coordinate from the top-left origin; pass with y instead of a DOM locator." },
      },
      output: clickOutput,
      async execute(args, exec) {
        validateClickCoordinates(args);
        const { ref, selector, text, timeoutMs, scroll, verify: verifyArg, x, y, coordinateSpace, captureId, imageWidth, imageHeight } = args;
        try {
          return clickResult(await call("click", {
            ref, selector, text, timeoutMs, scroll, verify: verifyArg,
            x, y, coordinateSpace, captureId, imageWidth, imageHeight,
          }, exec, 35_000));
        } catch (error) {
          if (!(error instanceof BrowserCommandInterrupted) || !error.delivered) throw error;
          return { dispatched: "possible", outcome: "unverified", evidence: `${error.message} No final click result was received.` };
        }
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_move",
      description: "Move the browser pointer to one coordinate point in the selected tab, without clicking. Useful for hover menus and tooltips.",
      parameters: {
        ...coordinateParameters,
        x: { ...coordinateParameters.x, required: true },
        y: { ...coordinateParameters.y, required: true },
      },
      output: moveOutput,
      async execute(args, exec) {
        if (Object.keys(args).some((key) => !Object.hasOwn(coordinateParameters, key))) {
          throw new Error("browser_move accepts only one coordinate point and its coordinate-space parameters.");
        }
        validateCoordinates(args);
        const { x, y, coordinateSpace, captureId, imageWidth, imageHeight } = args;
        let payload;
        try {
          payload = await call("move", { x, y, coordinateSpace, captureId, imageWidth, imageHeight }, exec, 35_000);
        } catch (error) {
          if (error instanceof BrowserCommandInterrupted && error.delivered) {
            const next = error.message.includes("Do not continue the browser task.")
              ? "The pointer may have moved before Stop." : moveUncertain;
            throw new Error(`${error.message} No final pointer-move result was received. ${next}`);
          }
          if (/^unknown command:\s*move\b/i.test(error.message)) {
            throw new Error("The paired extension does not support browser_move. Update or reload DSH in Chrome before trying again.");
          }
          throw error;
        }
        return moveResult(payload);
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_type",
      description: "Type into a field in the selected tab by current snapshot ref or CSS selector, then inspect the visible result.",
      parameters: {
        text: { type: "string", required: true, description: "Text to type." },
        ref: { type: "string", description: "Ref from browser_snapshot, e.g. r4." },
        selector: { type: "string", description: "CSS selector, used when ref is absent." },
        submit: { type: "boolean", description: "Press Enter after typing." },
        clear: { type: "boolean", description: "Replace the existing value instead of appending (default true)." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const payload = await call("type", { ...args, submit: args.submit === true, clear: args.clear !== false }, exec, 35_000);
        return checkedResult(`Typed into ${payload?.target ?? "element"}${args.submit === true ? " and pressed Enter" : ""}.`, payload, {}, exec);
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_read",
      description: "Read visible text from the page, or from one element when selector is given. Returns bounded text.",
      parameters: {
        selector: { type: "string", description: "Optional CSS selector; defaults to the whole document body." },
        maxChars: { type: "number", description: "Maximum characters to return (default 8000)." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const payload = await call("read", { selector: args.selector, maxChars: args.maxChars }, exec);
        return [`URL: ${payload.url}`, `Title: ${payload.title}`, "", payload.text].join("\n");
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_scroll",
      description: "Scroll the selected tab or a visible container and return whether it moved plus a fresh interactive outline.",
      parameters: { ...scrollParameters, waitFor, timeoutMs: waitBudget },
      output: stringOutput,
      async execute(args, exec) {
        const payload = await call("scroll", args, exec, 40_000);
        const movement = payload?.moved === true ? `Scrolled ${args.direction} (moved: true).`
          : payload?.moved === false ? `No scrolling movement ${args.direction} (moved: false).`
            : `Scroll ${args.direction} was requested; movement was not reported.`;
        const snapshot = payload?.snapshot ?? (Array.isArray(payload?.elements) ? payload : null);
        const note = [movement, snapshot === payload ? "" : cleanupLine(payload)].filter(Boolean).join("\n");
        return snapshot ? `${note}\n${formatSnapshot(snapshot)}` : checkedResult(note, payload, {}, exec);
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_screenshot",
      description: "Return a fresh image of the selected tab's visible web viewport, not the Chrome panel. For a text-only model, use browser_read instead.",
      parameters: {},
      output: {
        schema: { type: "object", additionalProperties: false, properties: { note: { type: "string", required: true }, image: { type: "json", required: true } } },
        render: (_args, result) => [{ type: "text", text: result.note }, result.image],
      },
      async execute(_args, exec) {
        const selection = exec.agent?.model?.current();
        if (!await imageCapable(ctx, selection)) throw new Error("This model does not advertise image input. Switch to a vision model in DSH in Chrome, or use browser_read.");
        const payload = await call("screenshot", {}, exec, 35_000);
        const [image] = await ctx.get("attachments").admitPromptContent([screenshotInput(payload)]);
        exec.signal?.throwIfAborted();
        if (image?.type !== "image" || !imageSize(image.attachment)) throw new Error("DSH did not admit the screenshot as an image with dimensions.");
        return { note: screenshotDetails(payload, image, validTabId), image };
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_eval",
      description:
        "Run JavaScript inside the selected Chrome tab (main frame, a specific iframe, or all accessible frames) with open Shadow DOM query helpers (`dshQuery`, `dshQueryAll`), and optionally start, poll, or stop a task-bound background page monitor.",
      parameters: {
        code: {
          type: "string",
          required: true,
          description: "JavaScript expression or async function body to execute. Pass an empty string only when mode is poll_monitor or stop_monitor.",
        },
        frameId: { type: "integer", description: "Optional target frameId (default 0, main frame)." },
        allFrames: { type: "boolean", description: "Evaluate across the main frame and accessible iframes." },
        world: { type: "string", enum: ["MAIN", "ISOLATED"], description: "Execution world (default MAIN)." },
        timeoutMs: { type: "integer", description: "Execution timeout in milliseconds (default 10000, range 100–30000)." },
        mode: {
          type: "string",
          enum: ["eval", "start_monitor", "poll_monitor", "stop_monitor"],
          description: "Execution mode: eval (default), start_monitor, poll_monitor, or stop_monitor.",
        },
        taskId: { type: "string", description: "Optional task ID to associate with a page monitor." },
        monitorId: { type: "string", description: "Monitor identifier for start_monitor, poll_monitor, or stop_monitor." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const mode = args.mode ?? "eval";
        const code = typeof args.code === "string" ? args.code : "";
        if ((mode === "eval" || mode === "start_monitor") && !code.trim()) {
          throw new Error("browser_eval requires non-empty JavaScript code.");
        }
        const timeoutMs = args.timeoutMs === undefined ? 10_000 : args.timeoutMs;
        if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
          throw new Error("browser_eval timeoutMs must be an integer between 100 and 30000.");
        }
        if (args.frameId !== undefined && (!Number.isInteger(args.frameId) || args.frameId < 0)) {
          throw new Error("browser_eval frameId must be a non-negative integer.");
        }
        const payload = await call("eval", {
          code,
          mode,
          ...(args.frameId === undefined ? {} : { frameId: args.frameId }),
          ...(args.allFrames === true ? { allFrames: true } : {}),
          world: args.world ?? "MAIN",
          timeoutMs,
          ...(typeof args.taskId === "string" && args.taskId.trim() ? { taskId: args.taskId.trim() } : {}),
          ...(typeof args.monitorId === "string" && args.monitorId.trim() ? { monitorId: args.monitorId.trim() } : {}),
        }, exec, Math.max(20_000, timeoutMs + 10_000));
        return formatEvalResult(payload);
      },
    }),
  );

  tools.push(
    registerTool({
      name: "task_wait",
      description:
        "Persist a long-running browser task step and schedule an asynchronous read-only page check so you can end this turn and release the model request. Perform any needed click/reload/navigation BEFORE calling task_wait. When the condition triggers, or if the page stays unchanged across consecutive checks (stagnant), DSH wakes this same conversation with an internal task event containing the live check result.",
      parameters: {
        taskId: { type: "string", description: "Existing task ID to continue, or omit to create a new task." },
        step: { type: "string", required: true, description: "Current step label displayed in the Chrome progress card." },
        waitingFor: { type: "string", required: true, description: "Human-readable description of what the task is waiting for (e.g. 'بانتظار حفظ التقدّم')." },
        successCondition: { type: "string", required: true, description: "Concrete site-derived condition that proves this step succeeded." },
        lastVerified: { type: "string", description: "Last confirmed observation before entering wait." },
        checkCode: { type: "string", required: true, description: "Read-only JavaScript check executed in the task's tab. Return { ready: boolean, summary?: string, statusText?: string, details?: any }." },
        checkIntervalMs: { type: "integer", description: "Initial check interval in ms (default 5000, range 500–600000)." },
        maxIntervalMs: { type: "integer", description: "Maximum backoff interval in ms (default 30000, range 500–600000)." },
        backoffFactor: { type: "number", description: "Backoff multiplier when still pending (default 1.5, range 1–3)." },
        timeoutMs: { type: "integer", description: "Maximum total wait time in ms before stopping (default 600000, range 1000–7200000)." },
        maxStagnantChecks: { type: "integer", description: "Wake the agent after this many consecutive unchanged pending checks so a stuck page cannot loop doing nothing (default 4, range 2–30; set 0 to disable)." },
        frameId: { type: "integer", description: "Optional target frameId for checkCode." },
        allFrames: { type: "boolean", description: "Run checkCode across accessible iframes." },
        world: { type: "string", enum: ["MAIN", "ISOLATED"], description: "Execution world for checkCode (default MAIN)." },
        monitorId: { type: "string", description: "Optional background monitor ID bound to this task." },
        wakeOnEveryCheck: { type: "boolean", description: "Wake the agent on every check even when ready is false (default false)." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec.agent);
        if (!sessionId) throw new Error("task_wait requires an active DSH conversation.");
        const turn = panelTurns.get(sessionId);
        const tabId = turn?.tabId ?? bridge.hello?.targetTabId;
        if (!validTabId(tabId)) throw new Error("Select a target tab in DSH in Chrome before calling task_wait.");
        const pageUrl = turn?.pageUrl || bridge.hello?.tab?.url || "";
        const pageTitle = turn?.pageTitle || bridge.hello?.tab?.title || "";
        const task = taskManager.scheduleWait({
          ...args,
          sessionId,
          tabId,
          pageUrl,
          pageTitle,
        });
        if (task.status === "paused") {
          return [
            `Task ${task.id} was auto-paused to prevent an infinite wait loop (generation=${task.generation}).`,
            `Reason: ${task.stopReason}`,
            `Last verified: ${task.lastVerified || "(none)"}`,
            "Do not call task_wait with the same unchanged step/checkCode again. Inspect the live page, take a different concrete action, or call task_complete with outcome='needs_user' or 'failed'.",
          ].join("\n");
        }
        if (turn) turn.enteredWaitTaskId = task.id;
        return [
          `Task ${task.id} entered wait state (generation=${task.generation}).`,
          `Step: ${task.step}`,
          `Waiting for: ${task.waitingFor}`,
          `Success condition: ${task.successCondition}`,
          `Next check at: ${new Date(task.nextCheckAt).toISOString()} (interval ${task.currentIntervalMs} ms).`,
          "End your turn now to release the model request; DSH will wake this conversation automatically with an internal task event.",
        ].join("\n");
      },
    }),
  );

  tools.push(
    registerTool({
      name: "task_status",
      description: "Inspect durable long-running browser tasks, their current step, last verified state, pending check time, and recent event log.",
      parameters: {
        taskId: { type: "string", description: "Optional task ID; omit to list tasks for the current conversation." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec.agent);
        const list = args.taskId
          ? [taskManager.get(args.taskId)].filter(Boolean)
          : taskManager.listForSession(sessionId);
        if (list.length === 0) return "No browser tasks recorded for this conversation.";
        return list.map((task) => [
          `Task ${task.id} [${task.status}] (tab=${task.tabId ?? "none"}, gen=${task.generation})`,
          `  Step: ${task.step}`,
          `  Waiting for: ${task.waitingFor || "—"}`,
          `  Success condition: ${task.successCondition || "—"}`,
          `  Last verified: ${task.lastVerified || "—"}`,
          `  Next check: ${task.nextCheckAt ? new Date(task.nextCheckAt).toISOString() : "none"}`,
          task.stopReason ? `  Stop reason: ${task.stopReason}` : "",
        ].filter(Boolean).join("\n")).join("\n\n");
      },
    }),
  );

  tools.push(
    registerTool({
      name: "task_complete",
      description: "Mark a long-running browser task as completed, failed, or needing user decision, cancelling any pending scheduled checks.",
      parameters: {
        taskId: { type: "string", description: "Task ID; defaults to the active task for this conversation." },
        outcome: { type: "string", enum: ["completed", "failed", "needs_user"], required: true, description: "Final outcome." },
        summary: { type: "string", required: true, description: "Verified outcome summary or question for the user." },
        lastVerified: { type: "string", description: "Final verified page evidence." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec.agent);
        const task = taskManager.completeTask({
          taskId: args.taskId,
          sessionId,
          outcome: args.outcome,
          summary: args.summary,
          lastVerified: args.lastVerified,
        });
        return `Task ${task.id} marked ${task.status}: ${task.stopReason || task.lastVerified || args.summary}`;
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_prompt",
      description:
        "Send a prompt from the Chrome side panel into the live DSH session, optionally naming a session id. The assistant's reply is delivered back to the side panel; this tool only queues the message.",
      parameters: {
        text: { type: "string", required: true, description: "Prompt text." },
        sessionId: { type: "string", description: "Target session id; defaults to the most recent live session." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const agent = resolveAgent(args.sessionId);
        if (panelTurns.has(sessionIdOf(exec.agent))) throw new Error("Only the human can send another DSH in Chrome prompt.");
        if (agent === null) return "No live DSH session is available to receive the prompt.";
        const message = createUserMessage({ content: [{ type: "text", text: args.text }], source: { kind: "user" } });
        agent.followup(message);
        return `Queued in DSH session ${agent.session?.id ?? agent.id ?? "unknown"}.`;
      },
    }),
  );

  tools.push(
    registerTool({
      name: "browser_extensions",
      description:
        "List installed Chrome extensions, or enable/disable one by id through chrome.management. Use this instead of the chrome://extensions page, which Chrome does not let extensions script. Change state only when the human asked for that change.",
      parameters: {
        action: { type: "string", enum: ["list", "enable", "disable"], required: true, description: "list installed extensions, or enable/disable one by id." },
        id: { type: "string", description: "Extension id copied from the list; required for enable and disable." },
      },
      output: stringOutput,
      async execute(args, exec) {
        const action = args.action ?? "list";
        if (action !== "list" && (typeof args.id !== "string" || !args.id.trim())) {
          throw new Error("Pass the extension id from the list.");
        }
        const payload = await call("extensions", action === "list" ? { action } : { action, id: args.id.trim() }, exec, 20_000);
        if (action === "list") {
          const rows = (payload?.extensions ?? []).map((item) => [
            `- ${item.name} [${item.id}]`,
            item.enabled ? "enabled" : "disabled",
            item.mayDisable ? "" : "locked by Chrome",
            item.version ? `v${item.version}` : "",
          ].filter(Boolean).join(" · "));
          return rows.length > 0
            ? `Installed extensions (${rows.length}):\n${rows.join("\n")}`
            : "Chrome reported no installed extensions.";
        }
        const item = payload?.extension;
        const name = item?.name ?? args.id;
        return `${name} is now ${item?.enabled === true ? "enabled" : "disabled"} (${item?.id ?? args.id}).`;
      },
    }),
  );

  return tools;
}
