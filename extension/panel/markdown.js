// Rich Markdown rendering, syntax highlighting, and message DOM builders
// for the DSH in Chrome side panel.

const LTR_ISOLATE_RE = /(\b(?:https?:\/\/|www\.)[^\s<>"'`)\]]+|(?:\$|€|£|¥|USD|EUR|GBP|SAR)\s?\d[\d,.]*(?:\s?[kKmMbB])?|\d[\d,.]*(?:\s?%|\s?(?:px|em|rem|ms|s|KB|MB|GB|TB|fps|Hz|×))|\b\d+(?:\.\d+){1,3}\b|\b\d{4}-\d{2}-\d{2}\b|\b[A-Za-z][A-Za-z0-9]*(?:[-_./][A-Za-z0-9]+)+\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const INLINE_MARKDOWN_RE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|(https?:\/\/[^\s<>"'`)\]]+)/g;
const HEADING_RE = /^(#{1,4})[ \t]+(.+)$/;
const BULLET_ITEM_RE = /^[-*+][ \t]+(.*)$/;
const ORDERED_ITEM_RE = /^\d+\.[ \t]+(.*)$/;
const QUOTE_RE = /^>[ \t]?(.*)$/;
const HR_RE = /^(?:---+|___+|\*\*\*+)$/;

const SYNTAX_JS_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "export", "extends", "finally", "for", "from", "function", "if", "import", "in", "instanceof",
  "let", "new", "of", "return", "static", "super", "switch", "this", "throw", "try", "typeof", "var", "void",
  "while", "with", "yield", "interface", "type", "enum", "implements", "private", "public", "protected", "readonly",
]);
const SYNTAX_PY_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except",
  "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass",
  "raise", "return", "try", "while", "with", "yield", "None", "True", "False", "self",
]);
const SYNTAX_SH_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "do", "done", "while", "case", "esac", "in", "function", "export",
  "local", "return", "echo", "cd", "ls", "rm", "cp", "mv", "git", "npm", "pnpm", "node", "npx", "curl", "python",
]);
const SYNTAX_SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "DROP",
  "ALTER", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON", "GROUP", "BY", "ORDER", "ASC", "DESC", "LIMIT",
  "OFFSET", "AND", "OR", "NOT", "NULL", "IS", "AS", "DISTINCT", "COUNT", "SUM", "AVG", "MIN", "MAX", "HAVING",
]);
const SYNTAX_CONSTANTS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity", "True", "False", "None"]);

export function highlightCodeInto(codeEl, source, rawLang) {
  const lang = String(rawLang || "").toLowerCase().trim();
  const text = String(source ?? "");
  if (!text || text.length > 12_000 || typeof document?.createElement !== "function") {
    codeEl.textContent = text;
    return;
  }
  const isJson = lang === "json" || lang === "jsonc";
  const isPy = lang === "py" || lang === "python";
  const isSh = lang === "sh" || lang === "bash" || lang === "shell" || lang === "zsh" || lang === "powershell" || lang === "ps1" || lang === "pwsh";
  const isCss = lang === "css" || lang === "scss";
  const isHtml = lang === "html" || lang === "xml" || lang === "svg";
  const isSql = lang === "sql";
  const isJs = !lang || ["js", "javascript", "ts", "typescript", "jsx", "tsx", "mjs", "cjs", "java", "c", "cpp", "cs", "go", "rust", "rs", "php"].includes(lang);

  const kwSet = isPy ? SYNTAX_PY_KEYWORDS : isSh ? SYNTAX_SH_KEYWORDS : isSql ? SYNTAX_SQL_KEYWORDS : isJs ? SYNTAX_JS_KEYWORDS : null;
  const tok = (cls, str) => {
    const span = document.createElement("span");
    span.className = `tok-${cls}`;
    span.textContent = str;
    codeEl.append(span);
  };

  let pattern;
  if (isHtml) {
    pattern = /(<!--[\s\S]*?-->)|(<\/?[a-zA-Z][\w:-]*|\/>|>)|(\b[a-zA-Z_:][\w:.-]*(?=\s*=))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
  } else if (isCss) {
    pattern = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(--[a-zA-Z0-9_-]+)|(@[a-zA-Z-]+)|(#[0-9a-fA-F]{3,8}\b)|(\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|ms|s|deg|fr)?\b)|([a-zA-Z-]+(?=\s*:))/g;
  } else if (isJson) {
    pattern = /("(?:\\.|[^"\\])*"(?=\s*:))|("(?:\\.|[^"\\])*")|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
  } else if (isPy || isSh) {
    pattern = /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\$[A-Za-z_]\w*|\$\{[^}]+\})|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g;
  } else if (isSql) {
    pattern = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g;
  } else {
    pattern = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\b[A-Za-z_$][\w$]*(?=\s*\())|(\b[A-Za-z_$][\w$]*\b)/g;
  }

  let cursor = 0;
  for (const m of text.matchAll(pattern)) {
    const start = m.index ?? 0;
    if (start > cursor) codeEl.append(document.createTextNode(text.slice(cursor, start)));
    const full = m[0];
    if (isHtml) {
      if (m[1]) tok("comment", full);
      else if (m[2]) tok("keyword", full);
      else if (m[3]) tok("number", full);
      else if (m[4]) tok("string", full);
    } else if (isCss) {
      if (m[1]) tok("comment", full);
      else if (m[2]) tok("string", full);
      else if (m[3]) tok("number", full);
      else if (m[4]) tok("keyword", full);
      else if (m[5] || m[6]) tok("constant", full);
      else if (m[7]) tok("function", full);
    } else if (isJson) {
      if (m[1]) tok("number", full);
      else if (m[2]) tok("string", full);
      else if (m[3] || m[4]) tok("constant", full);
    } else if (isPy || isSh) {
      if (m[1]) tok("comment", full);
      else if (m[2]) tok("string", full);
      else if (m[3]) tok("number", full);
      else if (m[4]) tok("constant", full);
      else if (m[5]) {
        if (SYNTAX_CONSTANTS.has(full)) tok("constant", full);
        else if (kwSet?.has(full)) tok("keyword", full);
        else codeEl.append(document.createTextNode(full));
      }
    } else if (isSql) {
      if (m[1]) tok("comment", full);
      else if (m[2]) tok("string", full);
      else if (m[3]) tok("constant", full);
      else if (m[4]) {
        if (kwSet?.has(full.toUpperCase())) tok("keyword", full);
        else codeEl.append(document.createTextNode(full));
      }
    } else {
      if (m[1]) tok("comment", full);
      else if (m[2]) tok("string", full);
      else if (m[3]) tok("constant", full);
      else if (m[4]) {
        if (kwSet?.has(full)) tok("keyword", full);
        else tok("function", full);
      } else if (m[5]) {
        if (SYNTAX_CONSTANTS.has(full)) tok("constant", full);
        else if (kwSet?.has(full)) tok("keyword", full);
        else codeEl.append(document.createTextNode(full));
      }
    }
    cursor = start + full.length;
  }
  if (cursor < text.length) codeEl.append(document.createTextNode(text.slice(cursor)));
}

export function appendProse(parent, text) {
  let cursor = 0;
  for (const match of text.matchAll(LTR_ISOLATE_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) parent.append(document.createTextNode(text.slice(cursor, start)));
    const token = document.createElement("span");
    token.className = "ltr-token";
    token.setAttribute?.("dir", "ltr");
    token.textContent = match[0];
    parent.append(token);
    cursor = start + match[0].length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function appendInlineMarkdown(parent, text, depth = 0) {
  let cursor = 0;
  for (const match of text.matchAll(INLINE_MARKDOWN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) appendProse(parent, text.slice(cursor, start));
    const [full, inlineCode, linkLabel, linkHref, strongText, strikeText, emText, bareUrl] = match;
    if (inlineCode !== undefined) {
      const code = document.createElement("code");
      code.setAttribute?.("dir", "ltr");
      code.textContent = inlineCode;
      parent.append(code);
    } else if (linkLabel !== undefined && linkHref !== undefined) {
      const link = document.createElement("a");
      link.href = linkHref;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      if (depth < 2) appendInlineMarkdown(link, linkLabel, depth + 1);
      else appendProse(link, linkLabel);
      parent.append(link);
    } else if (strongText !== undefined) {
      const strong = document.createElement("strong");
      if (depth < 2) appendInlineMarkdown(strong, strongText, depth + 1);
      else appendProse(strong, strongText);
      parent.append(strong);
    } else if (strikeText !== undefined) {
      const del = document.createElement("del");
      if (depth < 2) appendInlineMarkdown(del, strikeText, depth + 1);
      else appendProse(del, strikeText);
      parent.append(del);
    } else if (emText !== undefined) {
      const em = document.createElement("em");
      if (depth < 2) appendInlineMarkdown(em, emText, depth + 1);
      else appendProse(em, emText);
      parent.append(em);
    } else if (bareUrl !== undefined) {
      const cleanUrl = bareUrl.replace(/[.,;:!?]+$/, "");
      const trailing = bareUrl.slice(cleanUrl.length);
      const link = document.createElement("a");
      link.href = cleanUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.setAttribute?.("dir", "ltr");
      link.textContent = cleanUrl;
      parent.append(link);
      if (trailing) parent.append(document.createTextNode(trailing));
    } else {
      appendProse(parent, full);
    }
    cursor = start + full.length;
  }
  if (cursor < text.length) appendProse(parent, text.slice(cursor));
}

function appendMultilineText(parent, lines, rich) {
  if (lines.length <= 1) {
    const line = lines[0] ?? "";
    if (rich) appendInlineMarkdown(parent, line);
    else parent.append(document.createTextNode(line));
    return;
  }
  for (const line of lines) {
    const span = document.createElement("span");
    span.className = "message-line";
    span.setAttribute?.("dir", "auto");
    if (rich) appendInlineMarkdown(span, line);
    else span.append(document.createTextNode(line));
    parent.append(span);
  }
}

function splitTableCells(line) {
  let trimmed = line.trim();
  const hasLeadingPipe = trimmed.startsWith("|");
  const hasTrailingPipe = trimmed.endsWith("|") && !/(^|[^\\])\\\|$/.test(trimmed);
  if (!trimmed.includes("|")) return null;
  if (hasLeadingPipe) trimmed = trimmed.slice(1);
  if (hasTrailingPipe) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = "";
  let inCode = false;
  let sawInnerPipe = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && !inCode && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      sawInnerPipe = true;
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  if (cells.length >= 2) return cells;
  return (hasLeadingPipe || hasTrailingPipe || sawInnerPipe) && cells.length === 1 && cells[0] !== "" ? cells : null;
}

function tableAlignments(line, columnCount) {
  const cells = splitTableCells(line);
  if (!cells || cells.length !== columnCount) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : "");
  }
  return aligns;
}

function parseTableAt(lines, index) {
  if (index + 1 >= lines.length) return null;
  const headers = splitTableCells(lines[index]);
  if (!headers) return null;
  const aligns = tableAlignments(lines[index + 1], headers.length);
  if (!aligns) return null;
  const body = [];
  let next = index + 2;
  while (next < lines.length && lines[next].trim()) {
    const row = splitTableCells(lines[next]);
    if (!row) break;
    body.push(headers.map((_, col) => row[col] ?? ""));
    next += 1;
  }
  return { headers, aligns, body, next };
}

function renderTableBlock(tableData) {
  const scroll = document.createElement("div");
  scroll.className = "message-table-scroll";
  scroll.tabIndex = 0;
  const table = document.createElement("table");
  table.className = "message-table";
  table.setAttribute?.("dir", "ltr");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (let i = 0; i < tableData.headers.length; i += 1) {
    const th = document.createElement("th");
    if (tableData.aligns[i]) th.setAttribute?.("data-align", tableData.aligns[i]);
    const cell = document.createElement("div");
    cell.className = "message-cell";
    cell.setAttribute?.("dir", "auto");
    appendInlineMarkdown(cell, tableData.headers[i]);
    th.append(cell);
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = document.createElement("tbody");
  for (const row of tableData.body) {
    const tr = document.createElement("tr");
    for (let i = 0; i < row.length; i += 1) {
      const td = document.createElement("td");
      if (tableData.aligns[i]) td.setAttribute?.("data-align", tableData.aligns[i]);
      const cell = document.createElement("div");
      cell.className = "message-cell";
      cell.setAttribute?.("dir", "auto");
      appendInlineMarkdown(cell, row[i]);
      td.append(cell);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  scroll.append(table);
  return scroll;
}

function isBlockStarter(lines, index) {
  const trimmed = lines[index].trim();
  return !trimmed
    || HEADING_RE.test(trimmed)
    || HR_RE.test(trimmed)
    || BULLET_ITEM_RE.test(trimmed)
    || ORDERED_ITEM_RE.test(trimmed)
    || QUOTE_RE.test(trimmed)
    || Boolean(parseTableAt(lines, index));
}

function appendMarkdownProse(parent, text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) { i += 1; continue; }
    const heading = trimmed.match(HEADING_RE);
    if (heading) {
      const level = heading[1].length;
      const el = document.createElement(level === 1 ? "h1" : level === 2 ? "h2" : level === 3 ? "h3" : "h4");
      el.setAttribute?.("dir", "auto");
      appendInlineMarkdown(el, heading[2].trim());
      parent.append(el);
      i += 1;
      continue;
    }
    if (HR_RE.test(trimmed)) {
      parent.append(document.createElement("hr"));
      i += 1;
      continue;
    }
    const table = parseTableAt(lines, i);
    if (table) {
      parent.append(renderTableBlock(table));
      i = table.next;
      continue;
    }
    if (QUOTE_RE.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && QUOTE_RE.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(QUOTE_RE, "$1"));
        i += 1;
      }
      const quote = document.createElement("blockquote");
      quote.setAttribute?.("dir", "auto");
      appendMultilineText(quote, quoteLines, true);
      parent.append(quote);
      continue;
    }
    const ordered = ORDERED_ITEM_RE.test(trimmed);
    if (ordered || BULLET_ITEM_RE.test(trimmed)) {
      const itemRe = ordered ? ORDERED_ITEM_RE : BULLET_ITEM_RE;
      const list = document.createElement(ordered ? "ol" : "ul");
      while (i < lines.length && itemRe.test(lines[i].trim())) {
        const item = document.createElement("li");
        item.setAttribute?.("dir", "auto");
        appendInlineMarkdown(item, lines[i].trim().replace(itemRe, "$1"));
        list.append(item);
        i += 1;
      }
      parent.append(list);
      continue;
    }
    const paragraphLines = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paragraphLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    p.setAttribute?.("dir", "auto");
    appendMultilineText(p, paragraphLines, true);
    parent.append(p);
  }
}

export function splitCodeFences(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const segments = [];
  let proseLines = [];
  let i = 0;

  const flushProse = () => {
    if (proseLines.length > 0) {
      segments.push({ type: "text", content: proseLines.join("\n") });
      proseLines = [];
    }
  };

  while (i < lines.length) {
    const openMatch = lines[i].match(/^[ \t]*(`{3,})([^\n`]*)$/);
    if (!openMatch) {
      proseLines.push(lines[i]);
      i += 1;
      continue;
    }
    flushProse();
    const fence = openMatch[1];
    const language = openMatch[2].trim().split(/\s+/)[0]?.toLowerCase() || "";
    const codeLines = [];
    i += 1;
    const closeRe = new RegExp("^[ \\t]*`{" + fence.length + ",}[ \\t]*$");
    let closed = false;
    while (i < lines.length) {
      if (closeRe.test(lines[i])) {
        closed = true;
        i += 1;
        break;
      }
      codeLines.push(lines[i]);
      i += 1;
    }
    segments.push({ type: "code", language, content: codeLines.join("\n"), closed });
  }
  flushProse();
  return segments;
}

export function renderRichMessage(parent, text, { copyLabel = "Copy", copiedLabel = "Copied", flashCopy } = {}) {
  for (const segment of splitCodeFences(text)) {
    if (segment.type === "text") {
      appendMarkdownProse(parent, segment.content);
      continue;
    }
    const codeText = String(segment.content ?? "").replace(/\n$/, "");
    const lang = segment.language || "";
    const pre = document.createElement("pre");
    pre.setAttribute?.("dir", "ltr");
    const code = document.createElement("code");
    code.setAttribute?.("dir", "ltr");
    highlightCodeInto(code, codeText, lang);
    pre.append(code);
    if (lang) {
      const langBadge = document.createElement("span");
      langBadge.className = "code-lang";
      langBadge.textContent = lang;
      pre.append(langBadge);
    }
    if (codeText && flashCopy) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-copy";
      copyBtn.textContent = copyLabel;
      copyBtn.title = "Copy code";
      copyBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        flashCopy(copyBtn, codeText, copyLabel, copiedLabel);
      });
      pre.append(copyBtn);
    }
    parent.append(pre);
  }
}

export function renderPlainMessage(parent, text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!normalized) return;
  const block = document.createElement("div");
  block.className = "message-text";
  block.setAttribute?.("dir", "auto");
  appendMultilineText(block, normalized.split("\n"), false);
  parent.append(block);
}
