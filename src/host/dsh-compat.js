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

// DSH 0.2.2-rc.5 has no turn-scoped executor selector. A scoped setExecutor()
// is not reversible: its disposer leaves an unavailable selection in that
// scope. The instance-local compatibility hooks below are effect-owned; they
// never modify a service prototype or change another agent's tool selection.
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

export function installPanelScope({ ctx, native, definitions, panelFor, panelById, panelGuidance, createSystemMessage }) {
  const eligible = new Set(definitions);
  const eligibleNames = new Set(definitions.map((definition) => definition.name));
  const allowedForPanel = (panel, defs) => defs.filter((definition) => {
    if (!eligible.has(definition)) return false;
    if (panel?.readOnly && READ_ONLY_BLOCKED_TOOLS.has(definition.name)) return false;
    return true;
  });

  const makeScopedExecutor = (panel) => ({
    describe: (defs) => {
      const described = native.describe(allowedForPanel(panel, defs));
      return { ...described, schemas: described.schemas.map(sanitizeToolDeclaration) };
    },
    execute: (input) => {
      const disallowed = (input?.calls ?? []).find((call) => {
        if (!eligibleNames.has(call?.name)) return true;
        if (panel?.readOnly && READ_ONLY_BLOCKED_TOOLS.has(call?.name)) return true;
        return false;
      });
      if (disallowed) {
        const reason = panel?.readOnly && READ_ONLY_BLOCKED_TOOLS.has(disallowed.name)
          ? `Tool "${disallowed.name}" is disabled while Read-only mode is active in DSH in Chrome.`
          : `Tool "${disallowed.name}" is not available in DSH in Chrome web mode.`;
        return Promise.reject(new Error(reason));
      }
      return native.execute(input);
    },
  });

  const tools = ctx.tools;
  const prompt = ctx.systemPrompt;
  const ownedSteps = new WeakSet();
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
  const keepRuntimeContext = ({ name }) => !name.startsWith("tool:") && name !== "subagent:identity";

  return ctx.effect(function* () {
    const rawTools = tools?.[CORDIS_ORIGINAL] ?? tools;
    if (typeof rawTools?.get === "function") {
      yield wrapServiceMethod(tools, "tools", "get", (get) => function (name, scope, toolSet) {
        const panel = panelFor(scope);
        if (!panel) return get.call(this, name, scope, toolSet);
        if (!eligibleNames.has(name)) return undefined;
        if (panel.readOnly && READ_ONLY_BLOCKED_TOOLS.has(name)) return undefined;
        const definition = get.call(this, name, scope, toolSet);
        return definition && eligible.has(definition) ? definition : undefined;
      });
    }
    yield wrapServiceMethod(tools, "tools", "resolve", (resolve) => async function (context) {
      const panel = panelFor(context.agent);
      if (!panel) return resolve.call(this, context);
      const base = await resolve.call(this, context);
      const scoped = Object.freeze({
        view: (scope) => new Map([...base.view(scope)].filter(([, definition]) => {
          if (!eligible.has(definition)) return false;
          if (panel.readOnly && READ_ONLY_BLOCKED_TOOLS.has(definition.name)) return false;
          return true;
        })),
        dispose: () => base.dispose(),
      });
      ownedSteps.add(scoped);
      return scoped;
    });
    yield wrapServiceMethod(tools, "tools", "selectExecutor", (select) => function (scope) {
      const panel = panelFor(scope);
      return panel ? makeScopedExecutor(panel) : select.call(this, scope);
    });
    yield wrapServiceMethod(prompt, "systemPrompt", "assemble", (assemble) => async function (context) {
      const panel = panelFor(context?.agent);
      const assembly = await assemble.call(this, context);
      if (!panel || !ownedSteps.has(context.toolSet)) return assembly;
      const scopedExecutor = makeScopedExecutor(panel);
      const admitted = scopedExecutor.describe([...context.toolSet.view(context.agent).values()]).schemas;
      const byName = new Map(admitted.map((tool) => [tool.name, tool]));
      const ordered = [...new Set(assembly.tools.map((tool) => tool.name).filter((name) => byName.has(name)))];
      const selected = new Set([...ordered, ...byName.keys()]);
      return {
        ...assembly,
        tools: [...selected].map((name) => byName.get(name)),
        sections: chromeSections(panel),
        contexts: assembly.contexts.filter(keepRuntimeContext),
      };
    });
    yield wrapServiceMethod(prompt, "systemPrompt", "refreshContext", (refresh) => function (assembly, context) {
      const result = refresh.call(this, assembly, context);
      return panelFor(context?.agent) ? { ...result, contexts: result.contexts.filter(keepRuntimeContext) } : result;
    });
    yield wrapServiceMethod(ctx.llm, "llm", "adapterStream", (stream) => function (options, prepared) {
      const panel = panelById(options.sessionId);
      if (!panel || (options.purpose !== undefined && options.purpose !== "compaction")) {
        return stream.call(this, options, prepared);
      }
      const scopedExecutor = makeScopedExecutor(panel);
      const schemas = scopedExecutor.describe(tools.definitions(panel.agent).filter((definition) => eligible.has(definition))).schemas;
      const allowed = new Map(schemas.map((tool) => [tool.name, tool]));
      const { toolHistory, ...request } = options;
      const runtime = options.messages.findLast((message) => message.source?.kind === "runtime-context");
      const messages = options.messages.flatMap((message) => {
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
