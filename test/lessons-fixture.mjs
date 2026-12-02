// Local two-lesson test server for DSH in Chrome long-running task verification.
// Lesson 1 plays in the main frame with an intentionally delayed ✓ checkmark + open Shadow DOM badge.
// Lesson 2 plays inside a permitted same-origin <iframe> with an intentionally delayed ✓ checkmark.
// Run standalone: node test/lessons-fixture.mjs [port]

import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL(".", import.meta.url));
const CLIP_PATH = join(DIR, "lesson-clip.webm");

export function ensureVideoClip() {
  if (existsSync(CLIP_PATH) && readFileSync(CLIP_PATH).length > 500) {
    return readFileSync(CLIP_PATH);
  }
  const candidates = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "ms-playwright", "ffmpeg-1011", "ffmpeg-win64.exe"),
    "ffmpeg",
  ].filter(Boolean);
  const w = 160, h = 90, fps = 10, frames = 22;
  const frame = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i += 1) {
    frame[i * 3] = 31;
    frame[i * 3 + 1] = 139;
    frame[i * 3 + 2] = 255;
  }
  const raw = Buffer.concat(Array.from({ length: frames }, () => frame));
  for (const bin of candidates) {
    const res = spawnSync(
      bin,
      ["-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", String(fps), "-i", "pipe:0", "-c:v", "libvpx", "-b:v", "40k", CLIP_PATH],
      { input: raw, windowsHide: true },
    );
    if (res.status === 0 && existsSync(CLIP_PATH)) {
      return readFileSync(CLIP_PATH);
    }
  }
  throw new Error("Could not generate test/lesson-clip.webm (ffmpeg unavailable).");
}

function mainPageHtml({ saveDelay1Ms, saveDelay2Ms }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>DSH Course Fixture — Two Short Lessons</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #0d1117; color: #e6edf3; }
    .layout { display: grid; grid-template-columns: 260px 1fr; gap: 20px; max-width: 960px; }
    .sidebar { border: 1px solid #30363d; border-radius: 10px; padding: 14px; background: #161b22; }
    .lesson-item { display: flex; justify-content: space-between; align-items: center; padding: 10px; margin-bottom: 8px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; width: 100%; cursor: pointer; text-align: left; }
    .lesson-item.active { border-color: #1f8bff; }
    .checkmark { color: #3fb950; font-weight: 700; min-width: 20px; text-align: center; }
    .stage { border: 1px solid #30363d; border-radius: 10px; padding: 16px; background: #161b22; }
    video { width: 320px; height: 180px; background: #000; border-radius: 8px; display: block; margin-bottom: 10px; }
    button.action { padding: 8px 14px; border-radius: 8px; border: 1px solid #1f8bff; background: #1f8bff; color: #fff; font-weight: 600; cursor: pointer; }
    iframe { width: 360px; height: 260px; border: 1px solid #30363d; border-radius: 8px; background: #0d1117; }
    .status-line { margin-top: 10px; font-size: 13px; color: #8b949e; }
  </style>
</head>
<body>
  <h1>Linear Algebra Mini-Course (<span id="progressRatio">0/2</span>)</h1>
  <lesson-progress-badge id="shadowBadge"></lesson-progress-badge>
  <div class="layout">
    <aside class="sidebar">
      <h3>Lessons</h3>
      <button id="openLesson1" class="lesson-item active" data-lesson="1" type="button">
        <span>1.1 Vectors Intro</span>
        <span class="checkmark" data-check="1"></span>
      </button>
      <button id="openLesson2" class="lesson-item" data-lesson="2" type="button">
        <span>1.2 Dot Product (iframe)</span>
        <span class="checkmark" data-check="2"></span>
      </button>
      <p id="saveNotice" class="status-line">Ready</p>
    </aside>
    <main class="stage">
      <section id="lesson1Panel">
        <h2>Lesson 1.1: Vectors Intro</h2>
        <video id="lesson1Video" src="/lesson-clip.webm" muted playsinline preload="auto" controls></video>
        <button id="playLesson1" class="action" type="button">Play Lesson 1</button>
        <p id="lesson1Status" class="status-line">Idle</p>
      </section>
      <section id="lesson2Panel" hidden>
        <h2>Lesson 1.2: Dot Product (Permitted Iframe Player)</h2>
        <iframe id="lesson2Frame" src="/player-frame.html?lesson=2" title="Lesson 2 Player"></iframe>
        <p id="lesson2Status" class="status-line">Waiting to start Lesson 2</p>
      </section>
    </main>
  </div>

  <script>
    class LessonProgressBadge extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: "open" });
        root.innerHTML = '<div id="shadowStatus" style="margin:8px 0 14px;padding:8px 12px;border-radius:8px;border:1px solid #30363d;background:#161b22;font-size:13px;">Shadow Progress: <strong id="shadowRatio">0/2</strong> · <span id="shadowDetail">Waiting</span></div>';
      }
      update(ratio, detail) {
        this.shadowRoot.getElementById("shadowRatio").textContent = ratio;
        this.shadowRoot.getElementById("shadowDetail").textContent = detail;
      }
    }
    customElements.define("lesson-progress-badge", LessonProgressBadge);

    const SAVE_DELAY_1 = ${saveDelay1Ms};
    const SAVE_DELAY_2 = ${saveDelay2Ms};
    const state = window.__courseState = {
      currentLesson: 1,
      lesson1Ended: false,
      lesson1Completed: false,
      lesson2Ended: false,
      lesson2Completed: false,
      openLesson2Clicks: 0,
      playLesson1Clicks: 0,
      savingLesson: null,
    };

    const report = (event, detail = {}) => {
      fetch("/api/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event, detail, at: Date.now() }),
      }).catch(() => {});
    };

    function refreshBadge(detail) {
      const done = (state.lesson1Completed ? 1 : 0) + (state.lesson2Completed ? 1 : 0);
      const ratio = done + "/2";
      document.getElementById("progressRatio").textContent = ratio;
      document.getElementById("shadowBadge").update(ratio, detail);
    }

    const v1 = document.getElementById("lesson1Video");
    document.getElementById("playLesson1").addEventListener("click", () => {
      state.playLesson1Clicks += 1;
      document.getElementById("lesson1Status").textContent = "Playing Lesson 1…";
      refreshBadge("Lesson 1 playing");
      report("play_lesson_1", { count: state.playLesson1Clicks });
      v1.currentTime = 0;
      v1.play().catch(() => {});
    });

    v1.addEventListener("ended", () => {
      if (state.lesson1Ended) return;
      state.lesson1Ended = true;
      state.savingLesson = 1;
      document.getElementById("lesson1Status").textContent = "Lesson 1 ended — saving progress…";
      document.getElementById("saveNotice").textContent = "Saving Lesson 1 progress…";
      refreshBadge("Saving Lesson 1 progress (delayed)");
      report("lesson_1_ended", { saveDelayMs: SAVE_DELAY_1 });
      setTimeout(() => {
        state.lesson1Completed = true;
        state.savingLesson = null;
        document.querySelector('[data-check="1"]').textContent = "✓";
        document.getElementById("lesson1Status").textContent = "Lesson 1 completed ✓";
        document.getElementById("saveNotice").textContent = "Lesson 1 saved ✓";
        refreshBadge("Lesson 1 saved ✓");
        report("lesson_1_checked");
      }, SAVE_DELAY_1);
    });

    document.getElementById("openLesson1").addEventListener("click", () => {
      state.currentLesson = 1;
      document.getElementById("lesson1Panel").hidden = false;
      document.getElementById("lesson2Panel").hidden = true;
      document.getElementById("openLesson1").classList.add("active");
      document.getElementById("openLesson2").classList.remove("active");
    });

    document.getElementById("openLesson2").addEventListener("click", () => {
      state.openLesson2Clicks += 1;
      state.currentLesson = 2;
      document.getElementById("lesson1Panel").hidden = true;
      document.getElementById("lesson2Panel").hidden = false;
      document.getElementById("openLesson1").classList.remove("active");
      document.getElementById("openLesson2").classList.add("active");
      document.getElementById("lesson2Status").textContent = "Lesson 2 opened";
      refreshBadge("Lesson 2 opened");
      report("open_lesson_2", { count: state.openLesson2Clicks });
    });

    window.addEventListener("message", (event) => {
      if (event.origin !== location.origin) return;
      if (event.data?.type === "lesson2-playing") {
        document.getElementById("lesson2Status").textContent = "Playing Lesson 2 inside iframe…";
        refreshBadge("Lesson 2 playing in iframe");
        report("play_lesson_2");
      }
      if (event.data?.type === "lesson2-ended" && !state.lesson2Ended) {
        state.lesson2Ended = true;
        state.savingLesson = 2;
        document.getElementById("lesson2Status").textContent = "Lesson 2 ended — saving progress…";
        document.getElementById("saveNotice").textContent = "Saving Lesson 2 progress…";
        refreshBadge("Saving Lesson 2 progress (delayed)");
        report("lesson_2_ended", { saveDelayMs: SAVE_DELAY_2 });
        setTimeout(() => {
          state.lesson2Completed = true;
          state.savingLesson = null;
          document.querySelector('[data-check="2"]').textContent = "✓";
          document.getElementById("lesson2Status").textContent = "Lesson 2 completed ✓";
          document.getElementById("saveNotice").textContent = "All lessons saved ✓ (2/2)";
          refreshBadge("All lessons completed ✓ (2/2)");
          report("lesson_2_checked");
        }, SAVE_DELAY_2);
      }
    });
  </script>
</body>
</html>`;
}

function iframePlayerHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Lesson 2 Iframe Player</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 12px; background: #0d1117; color: #e6edf3; }
    video { width: 300px; height: 168px; background: #000; border-radius: 6px; display: block; margin-bottom: 8px; }
    button { padding: 7px 12px; border-radius: 7px; border: 1px solid #1f8bff; background: #1f8bff; color: #fff; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <video id="iframeLessonVideo" src="/lesson-clip.webm" muted playsinline preload="auto" controls></video>
  <button id="playLesson2" type="button">Play Lesson 2</button>
  <span id="iframeStatus" style="margin-left:8px;font-size:12px;color:#8b949e;">Ready in iframe</span>
  <script>
    const v = document.getElementById("iframeLessonVideo");
    window.__iframePlayer = { playClicks: 0, ended: false };
    document.getElementById("playLesson2").addEventListener("click", () => {
      window.__iframePlayer.playClicks += 1;
      document.getElementById("iframeStatus").textContent = "Playing in iframe…";
      window.parent.postMessage({ type: "lesson2-playing" }, location.origin);
      v.currentTime = 0;
      v.play().catch(() => {});
    });
    v.addEventListener("ended", () => {
      window.__iframePlayer.ended = true;
      document.getElementById("iframeStatus").textContent = "Iframe video ended";
      window.parent.postMessage({ type: "lesson2-ended" }, location.origin);
    });
  </script>
</body>
</html>`;
}

export async function startLessonsServer({ port = 0, saveDelay1Ms = 1800, saveDelay2Ms = 1500 } = {}) {
  const clip = ensureVideoClip();
  const events = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/lesson-clip.webm") {
      res.writeHead(200, { "content-type": "video/webm", "content-length": clip.length, "cache-control": "no-store" });
      res.end(clip);
      return;
    }
    if (url.pathname === "/" || url.pathname === "/lessons") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(mainPageHtml({ saveDelay1Ms, saveDelay2Ms }));
      return;
    }
    if (url.pathname === "/player-frame.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(iframePlayerHtml());
      return;
    }
    if (url.pathname === "/other-tab") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><title>Other Work Tab</title><body style='font-family:sans-serif;padding:24px'><h1>User Working in Another Tab</h1><p>This tab should never be interrupted.</p></body>");
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/event") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      try { events.push(JSON.parse(raw)); } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/api/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, events }));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const boundPort = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server.address().port));
  });
  return {
    server,
    origin: `http://127.0.0.1:${boundPort}`,
    events,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2]) || 45990;
  const fixture = await startLessonsServer({ port });
  console.log(`Lessons fixture running at ${fixture.origin}/lessons`);
}
