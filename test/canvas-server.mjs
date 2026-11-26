// Test-only, dependency-free loopback fixture. Run with Node.js 20+.
import { randomInt } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

const COLORS = [
  ["red", [222, 31, 35]],
  ["blue", [30, 85, 223]],
  ["green", [22, 159, 67]],
  ["yellow", [255, 215, 35]],
  ["purple", [143, 49, 197]],
  ["orange", [244, 122, 20]],
];
const MAX_BODY_BYTES = 4096;
const MAX_TEXT_LENGTH = 160;

// Deliver only bitmap bytes, not a named color, style, or RGB/hex text in the
// page. The client draws this opaque single pixel across the swatch canvas.
function pngChunk(name, data) {
  const content = Buffer.concat([Buffer.from(name, "ascii"), data]);
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const size = Buffer.alloc(4);
  const trailer = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  trailer.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([size, content, trailer]);
}

function pixelPng(rgb) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.from([0, ...rgb]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function page(tab) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Canvas Fixture ${tab.toUpperCase()}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 17px/1.5 system-ui, sans-serif; color: #202020; background: #f7f7f7; }
  main { width: min(100% - 2rem, 42rem); margin-inline: auto; padding-block: 1rem; }
  h1, h2 { line-height: 1.15; }
  h1 { margin-block: .3rem; }
  canvas { display: block; width: 100%; height: clamp(7rem, 32vh, 17rem); border: 2px solid #303030; border-radius: .5rem; background: #dedede; }
  .gap { min-height: 90vh; }
  section { min-height: 90vh; }
  label { display: block; font-weight: 600; }
  input, button { padding: .5rem; font: inherit; }
  input { max-width: 100%; }
  output { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
<script defer src="/fixture.js"></script>
</head>
<body>
<main>
  <h1>Canvas Fixture ${tab.toUpperCase()}</h1>
  <p>The submit form is below this swatch.</p>
  <canvas width="672" height="256" aria-hidden="true"></canvas>
  <p id="swatch-status" role="status">Loading swatch…</p>
  <div class="gap" aria-hidden="true"></div>
  <section aria-labelledby="form-title">
    <h2 id="form-title">Submit an observation</h2>
    <form method="post" action="./submit">
      <label for="observed-text">Observed text</label>
      <input id="observed-text" name="text" type="text" aria-label="Observed text" maxlength="${MAX_TEXT_LENGTH}" autocomplete="off" required>
      <button type="submit">Submit</button>
    </form>
    <p>Submitted text: <output id="submitted-text" aria-live="polite">No submission yet.</output></p>
    <p id="submit-status" role="status"></p>
  </section>
</main>
</body>
</html>`;
}

const SCRIPT = `"use strict";
const canvas = document.querySelector("canvas");
const swatchStatus = document.getElementById("swatch-status");
const image = new Image();
image.onload = () => {
  canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
  swatchStatus.textContent = "Swatch ready.";
};
image.onerror = () => { swatchStatus.textContent = "Swatch failed to load."; };
image.src = "./pixels.png";

const form = document.querySelector("form");
const output = document.getElementById("submitted-text");
const submitStatus = document.getElementById("submit-status");
const button = form.querySelector("button");
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  submitStatus.textContent = "Submitting…";
  try {
    const body = new URLSearchParams(new FormData(form));
    const response = await fetch(form.action, { method: "POST", body });
    if (!response.ok) throw new Error("submission rejected");
    const result = await response.json();
    output.textContent = result.text;
    submitStatus.textContent = "Submission recorded.";
  } catch {
    submitStatus.textContent = "Submission failed.";
  } finally {
    button.disabled = false;
  }
});
`;

function send(response, status, type, body) {
  response.writeHead(status, { "Content-Type": type });
  response.end(body);
}

const plain = "text/plain; charset=utf-8";

export async function startCanvasFixture({ port = 0 } = {}) {
  const first = randomInt(COLORS.length);
  const second = (first + 1 + randomInt(COLORS.length - 1)) % COLORS.length;
  const tabs = Object.fromEntries(["a", "b"].map((tab, i) => {
    const [expectedColor, rgb] = COLORS[i === 0 ? first : second];
    return [tab, { expectedColor, rgb, submissionCount: 0, lastSubmission: null }];
  }));
  const pixels = Object.fromEntries(Object.entries(tabs).map(([tab, value]) => [tab, pixelPng(value.rgb)]));
  const directory = await mkdtemp(join(tmpdir(), "dsh-canvas-fixture-"));
  const oraclePath = join(directory, "oracle.json");
  const temporaryPath = join(directory, "oracle.next.json");
  let origin;
  let ready = false;
  let writes = Promise.resolve();
  const state = { version: 1, origin: null, startedAt: new Date().toISOString(), tabs };

  async function saveOracle() {
    await writeFile(temporaryPath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    await rename(temporaryPath, oraclePath);
  }

  async function record(tab, text) {
    const operation = writes.then(async () => {
      const entry = tabs[tab];
      const oldSubmission = entry.lastSubmission;
      entry.submissionCount++;
      entry.lastSubmission = { text, at: new Date().toISOString() };
      try {
        await saveOracle();
      } catch (error) {
        entry.submissionCount--;
        entry.lastSubmission = oldSubmission;
        throw error;
      }
    });
    writes = operation.catch(() => {});
    await operation;
  }

  async function handle(request, response) {
    if (!ready) return send(response, 503, plain, "Fixture starting.");
    if (request.headers.host !== new URL(origin).host) return send(response, 400, plain, "Invalid fixture host.");
    const path = request.url;
    if (request.method === "GET" && path === "/") {
      response.writeHead(302, { Location: "/a/" }).end();
      return;
    }
    if (request.method === "GET" && path === "/fixture.js") return send(response, 200, "text/javascript; charset=utf-8", SCRIPT);
    const match = /^\/([ab])\/(pixels\.png|submit)?$/.exec(path);
    if (!match) return send(response, 404, plain, "Not found.");
    const [, tab, resource] = match;
    if (!resource && request.method === "GET") return send(response, 200, "text/html; charset=utf-8", page(tab));
    if (resource === "pixels.png" && request.method === "GET") return send(response, 200, "image/png", pixels[tab]);
    if (resource !== "submit" || request.method !== "POST") return send(response, 405, plain, "Method not allowed.");
    if (request.headers.origin && request.headers.origin !== origin) return send(response, 403, plain, "Unexpected submission origin.");
    if (request.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
      return send(response, 415, plain, "Expected URL-encoded form.");
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) return send(response, 413, plain, "Form too large.");
      chunks.push(chunk);
    }
    const fields = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const values = fields.getAll("text");
    if (values.length !== 1 || !values[0].trim() || values[0].length > MAX_TEXT_LENGTH) {
      return send(response, 400, plain, "Enter one non-empty observation of up to 160 characters.");
    }
    const [text] = values;
    await record(tab, text);
    return send(response, 200, "application/json; charset=utf-8", JSON.stringify({ text }));
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000, keepAliveTimeout: 1_000 }, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    void handle(request, response).catch((error) => {
      console.error("Canvas fixture request failed:", error.message);
      if (!response.headersSent && !response.destroyed) send(response, 500, plain, "Fixture error.");
      else response.destroy();
    });
  });
  try {
    const listening = once(server, "listening");
    server.listen(port, "127.0.0.1");
    await listening;
    origin = `http://127.0.0.1:${server.address().port}`;
    state.origin = origin;
    await saveOracle();
    ready = true;
  } catch (error) {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    // This is the unique directory allocated by mkdtemp in this invocation.
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    origin,
    oraclePath,
    async close() {
      if (server.listening) await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      await writes;
    },
  };
}

async function runFromCommandLine(args) {
  if (args.includes("--help")) {
    console.log("Usage: node test/canvas-server.mjs [--port 0] [--seconds 900]");
    return;
  }
  const options = { port: 0, seconds: 900 };
  for (let index = 0; index < args.length; index += 2) {
    const arg = args[index];
    const value = args[index + 1];
    if (!/^\d+$/.test(value ?? "") || !["--port", "--seconds"].includes(arg)) {
      throw new Error("Expected --port 0..65535 or --seconds 1..3600 (see --help).");
    }
    options[arg.slice(2)] = Number(value);
  }
  if (options.port > 65535 || options.seconds < 1 || options.seconds > 3600) throw new Error("Port or lifetime out of range.");
  const fixture = await startCanvasFixture({ port: options.port });
  console.log(JSON.stringify({
    a: `${fixture.origin}/a/`, b: `${fixture.origin}/b/`, oraclePath: fixture.oraclePath, lifetimeSeconds: options.seconds,
  }));
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      process.removeListener("SIGINT", finish);
      process.removeListener("SIGTERM", finish);
      resolve();
    };
    const timer = setTimeout(finish, options.seconds * 1000);
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
  await fixture.close();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runFromCommandLine(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
