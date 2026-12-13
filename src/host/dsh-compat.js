import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const CORDIS_ORIGINAL = Symbol.for("cordis.original");

/**
 * Load one of the Harness's own packages.
 *
 * A bundle linked in from outside the profile (this one lives in the user's
 * workspace) cannot resolve `@deepseek-ai/*` by walking up from its real path:
 * those packages ship inside the app bundle, not in the profile's
 * node_modules. Try the normal specifier first, then the installation that
 * this process is running from.
 */
export async function loadDshPackage(specifier) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const roots = [];
    const installDir = process.env.DSH_INSTALL_DIR?.trim();
    if (installDir !== undefined && installDir !== "") {
      roots.push(join(installDir, "node_modules"), dirname(dirname(installDir)));
    }
    const entry = process.argv[1];
    if (typeof entry === "string" && entry.includes("node_modules")) {
      roots.push(join(dirname(dirname(entry)), "node_modules"));
      roots.push(entry.slice(0, entry.indexOf("node_modules") + "node_modules".length));
    }
    for (const root of roots) {
      const candidate = join(root, ...specifier.split("/"), "lib", "index.js");
      try {
        return await import(pathToFileURL(candidate).href);
      } catch {
        // try the next root
      }
    }
    throw error;
  }
}

// DSH has no turn-scoped tool selector. The instance-local compatibility hooks
// below are effect-owned; they never modify a service prototype or change
// another agent's tool selection. Targets DSH 0.3: the removed
// `tools.resolve()`, `tools.selectExecutor()` and `NativeToolExecutor` are not
// used, and the guard, prompt waterfall and request filter replace them.
export function wrapServiceMethod(proxy, serviceLabel, methodName, wrap) {
  const service = proxy?.[CORDIS_ORIGINAL] ?? proxy;
  if (!service) {
    throw new Error(`DSH compatibility check failed: service "${serviceLabel}" is unavailable in this DSH build.`);
  }
  const previous = service[methodName];
  if (typeof previous !== "function") {
    throw new Error(`DSH compatibility check failed: ${serviceLabel}.${methodName}() is missing in this DSH build (expected function, got ${typeof previous}).`);
  }
  const own = Object.getOwnPropertyDescriptor(service, methodName);
  const replacement = wrap(previous);
  Object.defineProperty(service, methodName, { configurable: true, writable: true, value: replacement });
  return () => {
    if (service[methodName] !== replacement) return;
    if (own) Object.defineProperty(service, methodName, own);
    else Reflect.deleteProperty(service, methodName);
  };
}

export function sanitizeSchemaNode(node) {
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode);
  if (node === null || typeof node !== "object") return node;
  const out = {};
  const promotedRequired = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "required") {
      if (Array.isArray(value)) {
        const clean = value.filter((item) => typeof item === "string" && item.length > 0);
        if (clean.length > 0) out.required = [...new Set(clean)];
      }
      // Drop non-array `required` (e.g. stray `required: true`) so providers
      // never fail with "true is not of type array".
      continue;
    }
    if (key === "properties" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const props = {};
      for (const [propKey, propVal] of Object.entries(value)) {
        if (propVal !== null && typeof propVal === "object" && propVal.required === true) {
          promotedRequired.push(propKey);
        }
        props[propKey] = sanitizeSchemaNode(propVal);
      }
      out.properties = props;
      continue;
    }
    out[key] = sanitizeSchemaNode(value);
  }
  if (promotedRequired.length > 0) {
    out.required = [...new Set([...(out.required ?? []), ...promotedRequired])];
  }
  return out;
}

export function sanitizeToolDeclaration(tool) {
  if (!tool || typeof tool !== "object") return tool;
  return tool.parameters !== undefined
    ? { ...tool, parameters: sanitizeSchemaNode(tool.parameters) }
    : tool;
}

export const READ_ONLY_BLOCKED_TOOLS = new Set([
  "browser_click",
  "browser_move",
  "browser_type",
  "browser_navigate",
  "browser_eval",
  "browser_extensions",
]);

const keepRuntimeContext = ({ name }) => !name.startsWith("tool:") && name !== "subagent:identity";

/**
 * The history a panel request actually carries. Request dispatch and the
 * context-usage count both go through here so they cannot disagree.
 * Retained messages keep their identity; only a trimmed runtime context is new.
 */
export function panelMessages(messages) {
  const runtime = messages.findLast((message) => message.source?.kind === "runtime-context");
  return messages.flatMap((message) => {
    const kind = message.source?.kind;
    if (message.role === "developer" || kind === "skill-catalog" || kind === "skill-invocation") return [];
    if (kind !== "runtime-context") return [message];
    if (message !== runtime) return [];
    const sections = message.source.sections;
    if (!Array.isArray(sections)) return [];
    const retained = sections.filter(keepRuntimeContext);
    if (retained.length === sections.length) return [message];
    if (retained.length === 0) return [];
    const text = retained.map((section) => section.text).join("\n\n").replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`);
    return [{
      ...message,
      source: { ...message.source, sections: retained },
      content: [
        { type: "text", text: `<system-reminder>\nCurrent runtime context:\n\n${text}\n</system-reminder>` },
      ],
    }];
  });
}

const toToolSchema = ({ name, description, parameters, deferLoading }) => ({
  name,
  description,
  parameters,
  ...(deferLoading === true ? { deferLoading } : {}),
});

/** The tool declarations a panel request sends. */
export function panelToolSchemas(definitions, readOnly) {
  return definitions
    .filter((definition) => !(readOnly && READ_ONLY_BLOCKED_TOOLS.has(definition.name)))
    .map((definition) => sanitizeToolDeclaration(toToolSchema(definition)));
}

/**
 * Confine panel turns to the Chrome tools and the panel's own instructions.
 *
 * DSH 0.3 routes tools through root registries and has no per-turn tool
 * selector, so the scope is applied at the three places a turn is observable:
 *
 * - `tools.guard()` refuses any call a panel turn may not make. The guard is
 *   the enforcement; a model that invents a tool name still cannot run it.
 * - the `system-prompt/assemble` waterfall replaces the sections that are
 *   admitted into the session with the panel's guidance and page context.
 * - the request itself carries only the permitted tool schemas and no
 *   developer-role tool updates.
 *
 * Every hook is effect-owned and keyed on the agent, so an agent that is not
 * running a panel turn is never touched.
 */
export function installPanelScope({ ctx, definitions, panelFor, panelById, panelGuidance, createSystemMessage }) {
  const eligibleNames = new Set(definitions.map((definition) => definition.name));
  const blockedFor = (panel, name) => panel?.readOnly === true && READ_ONLY_BLOCKED_TOOLS.has(name);
  const allowedFor = (panel) => definitions.filter((definition) => !blockedFor(panel, definition.name));

  const tools = ctx.tools;
  const prompt = ctx.systemPrompt;
  const panelSeries = new WeakSet();
  const chromeSections = (panel) => [
    {
      name: "dsh-in-chrome",
      text: panel?.readOnly
        ? `${panelGuidance}\nRead-only mode is active: inspect and summarize the page using read-only tools only; do not attempt to click, type, navigate, run JavaScript, or change extensions.`
        : panelGuidance,
      interpolate: false,
    },
    { name: "dsh-in-chrome-page", text: panel.context, interpolate: false },
  ];

  /** Names the agent's own registry offers right now, or null when that cannot be read. */
  const offeredNames = (panel) => {
    try {
      return new Set(tools.getAll(panel.agent).map((definition) => definition.name));
    } catch {
      return null;
    }
  };

  return ctx.effect(function* () {
    yield tools.guard((exec) => {
      const panel = panelFor(exec.agent);
      if (!panel) return undefined;
      if (!eligibleNames.has(exec.name)) return `Tool "${exec.name}" is not available in DSH in Chrome web mode.`;
      if (blockedFor(panel, exec.name)) return `Tool "${exec.name}" is disabled while Read-only mode is active in DSH in Chrome.`;
      return undefined;
    });
    yield ctx.on("system-prompt/assemble", async (assembly, context, next) => {
      const presentation = await next();
      const panel = panelFor(context?.scope ?? context?.agent);
      if (!panel) return presentation;
      return {
        ...presentation,
        sections: chromeSections(panel).map((section, index) => ({ ...section, order: index })),
        contexts: presentation.contexts.filter(keepRuntimeContext),
      };
    }, { prepend: true });
    yield wrapServiceMethod(prompt, "systemPrompt", "refreshContext", (refresh) => function (assembly, context) {
      const result = refresh.call(this, assembly, context);
      return panelFor(context?.scope ?? context?.agent) ? { ...result, contexts: result.contexts.filter(keepRuntimeContext) } : result;
    });
    yield wrapServiceMethod(ctx.llm, "llm", "adapterStream", (stream) => function (options, prepared) {
      const panel = panelById(options.sessionId);
      if (!panel || (options.purpose !== undefined && options.purpose !== "compaction")) {
        return stream.call(this, options, prepared);
      }
      const offered = offeredNames(panel);
      const schemas = allowedFor(panel)
        .filter((definition) => offered === null || offered.has(definition.name))
        .map((definition) => sanitizeToolDeclaration(toToolSchema(definition)));
      const allowed = new Map(schemas.map((tool) => [tool.name, tool]));
      const { toolHistory, ...request } = options;
      const messages = panelMessages(options.messages);
      const isCompaction = options.purpose === "compaction";
      return stream.call(this, {
        ...request,
        tools: isCompaction ? schemas : options.tools?.flatMap((tool) => allowed.has(tool.name) ? [allowed.get(tool.name)] : []),
        messages: isCompaction
          ? [createSystemMessage(chromeSections(panel).map((section) => section.text).join("\n\n")), ...messages.filter((message) => message.role !== "system")]
          : messages,
      }, prepared);
    });
    yield ctx.on("agent/pre-step", async ({ agent }, next) => {
      const panel = panelFor(agent);
      const decision = await next();
      if (decision.kind !== "enter") return decision;
      if (!panel) {
        return panelSeries.delete(agent) ? { ...decision, startsRequestSeries: true } : decision;
      }
      const startsRequestSeries = panel.startsRequestSeries || decision.startsRequestSeries;
      panel.startsRequestSeries = false;
      panelSeries.add(agent);
      return {
        ...decision,
        startsRequestSeries,
        messages: decision.messages.filter((message) => !["skill-catalog", "skill-invocation"].includes(message.source?.kind)),
      };
    }, { prepend: true });
  }, "browser-control: Chrome request scope");
}
