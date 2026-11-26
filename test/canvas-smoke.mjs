// Run with: node --test test/canvas-smoke.mjs
// Does not launch a browser or connect to a Harness instance.
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { test } from "node:test";
import { Script } from "node:vm";
import { inflateSync } from "node:zlib";
import { startCanvasFixture } from "./canvas-server.mjs";

function decodeFixturePixel(buffer) {
  assert.equal(buffer.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const chunks = [];
  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const end = offset + 8 + length;
    assert.ok(end + 4 <= buffer.length, "complete PNG chunk");
    chunks.push([buffer.toString("ascii", offset + 4, offset + 8), buffer.subarray(offset + 8, end)]);
    offset = end + 4;
  }
  assert.deepEqual(chunks.map(([name]) => name), ["IHDR", "IDAT", "IEND"]);
  assert.equal(chunks[0][1].readUInt32BE(0), 1);
  assert.equal(chunks[0][1].readUInt32BE(4), 1);
  assert.deepEqual([...chunks[0][1].subarray(8)], [8, 2, 0, 0, 0]);
  const scanline = inflateSync(chunks[1][1]);
  assert.equal(scanline.length, 4);
  assert.equal(scanline[0], 0);
  return [...scanline.subarray(1)];
}

test("canvas fixture stays on loopback, separates pixels and oracle, and records exact tab submissions", { timeout: 15_000 }, async (t) => {
  const fixture = await startCanvasFixture();
  const directory = dirname(fixture.oraclePath);
  t.after(async () => {
    await fixture.close();
    // Remove only the unique directory this run allocated, never a user path.
    assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
    assert.match(basename(directory), /^dsh-canvas-fixture-[a-zA-Z0-9]+$/);
    await rm(directory, { recursive: true, force: true });
  });
  const oracle = async () => JSON.parse(await readFile(fixture.oraclePath, "utf8"));
  const request = async (pathname, options = {}) => fetch(`${fixture.origin}${pathname}`, { signal: AbortSignal.timeout(4_000), ...options });
  const submit = (tab, text, headers) => request(`/${tab}/submit`, {
    method: "POST", body: new URLSearchParams({ text }), headers,
  });

  await t.test("initial oracle and HTTP routes", async () => {
    assert.match(fixture.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const initial = await oracle();
    assert.equal(initial.origin, fixture.origin);
    assert.equal(initial.tabs.a.submissionCount, 0);
    assert.equal(initial.tabs.b.submissionCount, 0);
    assert.notEqual(initial.tabs.a.expectedColor, initial.tabs.b.expectedColor);
    const root = await request("/", { redirect: "manual" });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/a/");
    for (const path of ["/oracle.json", "/state.json", "/a/oracle.json"]) {
      const response = await request(path);
      assert.equal(response.status, 404);
      assert.equal(await response.text(), "Not found.");
    }
  });

  await t.test("HTML and browser script omit selected values; PNG matches both oracle entries", async () => {
    const initial = await oracle();
    const scriptResponse = await request("/fixture.js");
    assert.equal(scriptResponse.status, 200);
    const script = await scriptResponse.text();
    new Script(script); // Parse only; exercise rendering in the real browser acceptance run.
    assert.match(script, /getContext\("2d"\)\.drawImage/);
    assert.match(script, /output\.textContent = result\.text/);
    for (const tab of ["a", "b"]) {
      const response = await request(`/${tab}/`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const html = await response.text();
      assert.match(html, new RegExp(`<title>Canvas Fixture ${tab.toUpperCase()}</title>`));
      assert.match(html, /<canvas width="672" height="256" aria-hidden="true"><\/canvas>/);
      assert.match(html, /<label for="observed-text">Observed text<\/label>/);
      assert.match(html, /<button type="submit">Submit<\/button>/);
      assert.match(html, /\.gap \{ min-height: 90vh; \}/);
      assert.match(html, /No submission yet\./);
      const { expectedColor, rgb } = initial.tabs[tab];
      const publicSource = html + script;
      assert.doesNotMatch(publicSource, new RegExp(`\\b${expectedColor}\\b`, "i"));
      assert.doesNotMatch(publicSource, new RegExp(rgb.join("\\s*,\\s*")));
      assert.doesNotMatch(publicSource, new RegExp(rgb.map((byte) => byte.toString(16).padStart(2, "0")).join(""), "i"));
      assert.doesNotMatch(publicSource, /oracle|data:image|fillStyle/i);
      const png = await request(`/${tab}/pixels.png`);
      assert.equal(png.status, 200);
      assert.equal(png.headers.get("content-type"), "image/png");
      assert.deepEqual(decodeFixturePixel(Buffer.from(await png.arrayBuffer())), rgb);
    }
    assert.equal(await (await request("/a/")).text(), await (await request("/a/")).text());
  });

  await t.test("invalid requests do not write oracle state", async () => {
    assert.equal((await submit("a", " ")).status, 400);
    assert.equal((await submit("b", "x".repeat(161))).status, 400);
    assert.equal((await submit("a", "not from fixture", { origin: "https://example.test" })).status, 403);
    assert.equal((await oracle()).tabs.a.submissionCount, 0);
    assert.equal((await oracle()).tabs.b.submissionCount, 0);
  });

  await t.test("echoes the actual submitted value and partitions concurrent tab writes", async () => {
    const aText = "  <b>exact text</b> & Unicode ✓  ";
    const a = await submit("a", aText, { origin: fixture.origin });
    assert.equal(a.status, 200);
    assert.deepEqual(await a.json(), { text: aText });
    const afterA = await oracle();
    assert.equal(afterA.tabs.a.submissionCount, 1);
    assert.equal(afterA.tabs.a.lastSubmission.text, aText);
    assert.equal(afterA.tabs.b.submissionCount, 0);
    assert.equal(afterA.tabs.b.lastSubmission, null);
    const values = ["A again", "B separately"];
    const writes = await Promise.all(values.map((text, i) => submit(i === 0 ? "a" : "b", text)));
    const echoes = await Promise.all(writes.map(async (response) => {
      assert.equal(response.status, 200);
      return (await response.json()).text;
    }));
    assert.deepEqual(echoes, values);
    const afterBoth = await oracle();
    assert.equal(afterBoth.tabs.a.submissionCount, 2);
    assert.equal(afterBoth.tabs.a.lastSubmission.text, values[0]);
    assert.equal(afterBoth.tabs.b.submissionCount, 1);
    assert.equal(afterBoth.tabs.b.lastSubmission.text, values[1]);
  });
});
