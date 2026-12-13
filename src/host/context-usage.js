// How full the active model's context window is for this conversation's next
// panel request, priced by the Harness's own token meter. The meter reads the
// durable surface, so summaries and pruned tool results are already reflected.
import { panelMessages } from "./dsh-compat.js";

/** The meter's own text density, used only where it exposes no pricing call. */
const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;
const ATTACHMENT_TYPES = new Set(["image", "file"]);

const textOf = (message) => (message?.content ?? [])
  .map((block) => (block?.type === "text" ? block.text : ""))
  .join("\n");

const messageOfEvent = (event) => (event.type === "user/message" ? event.data : event.data.message);

function toolTokens(schemas) {
  return schemas.length === 0 ? 0 : Math.ceil(JSON.stringify(schemas).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

const toolNames = (tools) => JSON.stringify((tools ?? []).map((tool) => tool.name).sort());

/**
 * @returns the active selection, its capacity and the tokens in use. A value
 * that cannot be determined is null, never zero.
 */
export async function measureContextUsage({ agent, llm, meter, toolSchemas, guidance }) {
  const current = agent.model?.current();
  if (!current?.provider || !current?.model) {
    return { selection: null, contextWindow: null, usedTokens: null };
  }
  const selection = { provider: current.provider, model: current.model };

  let contextWindow = null;
  try {
    const info = await llm.resolveModelInfo(selection.provider, selection.model);
    contextWindow = info?.context?.contextWindow ?? null;
  } catch {
    // Reported as an unavailable limit.
  }

  const unavailable = { selection, contextWindow, usedTokens: null };
  if (typeof meter?.measure !== "function") return unavailable;
  try {
    return { selection, contextWindow, ...count({ session: agent.session, meter, selection, schemas: toolSchemas(), guidance }) };
  } catch (error) {
    console.warn("[browser-control] context usage unavailable:", error?.message ?? error);
    return unavailable;
  }
}

function count({ session, meter, selection, schemas, guidance }) {
  const header = session.requestHeader?.();
  const sameRoute = header?.config?.provider === selection.provider && header?.config?.model === selection.model;
  // After a switch, reprice the history under the newly selected route.
  const measurement = header && !sameRoute
    ? meter.measure(session, { ...header, config: { ...header.config, ...selection } })
    : meter.measure(session);

  const nodes = measurement.nodes.map((node) => ({ node, event: session.eventAt(node.seq) }));
  const systems = nodes.filter(({ event }) => event.type === "system/message");
  const latestSystem = textOf(systems.findLast(({ node }) => node.tokens > 0)?.event.data.message);
  const panelSystem = latestSystem.includes(guidance.split("\n")[0]);
  const parts = { system: 0, tools: toolTokens(schemas), messages: 0, toolResults: 0, attachments: 0 };

  if (panelSystem) {
    parts.system = systems.reduce((total, { node }) => total + node.tokens, 0);
    const page = latestSystem.match(/<page_context\b[\s\S]*?<\/page_context>/)?.[0];
    if (page) {
      const pageTokens = Math.min(parts.system, Math.ceil(page.length / CHARS_PER_TOKEN));
      parts.system -= pageTokens;
      parts.attachments += pageTokens;
    }
  } else {
    // A new conversation, or one last driven from DSH itself: the panel's own
    // instructions replace whatever system prompt is there now.
    parts.system = meter.estimateMessage({ role: "system", content: [{ type: "text", text: guidance }] });
  }

  const priced = new Map(nodes
    .filter(({ event }) => event.type !== "system/message")
    .map(({ node, event }) => [messageOfEvent(event), { node, event }]));
  for (const message of panelMessages([...priced.keys()])) {
    const known = priced.get(message);
    const tokens = known ? known.node.tokens : meter.estimateMessage(message);
    if (message.source?.kind === "runtime-context") {
      parts.system += tokens;
    } else if (known?.event.type === "tool/result") {
      parts.toolResults += tokens;
    } else {
      const others = message.content.filter((block) => !ATTACHMENT_TYPES.has(block.type));
      const attached = others.length === message.content.length ? 0
        : Math.max(0, tokens - meter.estimateMessage({ ...message, content: others }));
      parts.attachments += attached;
      parts.messages += tokens - attached;
    }
  }

  const itemized = Object.values(parts).reduce((total, tokens) => total + tokens, 0);
  // The provider's own count applies only when the last request had this same
  // shape: same model, same panel instructions and same tools.
  const anchored = panelSystem && sameRoute && measurement.baseline.kind === "usage"
    && toolNames(header.tools) === toolNames(schemas);
  const usedTokens = anchored ? measurement.totalTokens : itemized;
  if (usedTokens > itemized) parts.other = usedTokens - itemized;

  return {
    usedTokens,
    source: anchored && measurement.surfaceDeltaTokens === 0 ? "provider" : "estimate",
    breakdown: parts,
    summarized: nodes.some(({ event }) => event.type !== "system/message" && event.surfaceOp !== "append"),
  };
}
