# Canvas fixture: Browser Control acceptance

## Run the fixture

From the `dsh-browser-control` package directory, with Node.js 20 or newer:

```powershell
node --test test/canvas-smoke.mjs
node test/canvas-server.mjs --seconds 900
```

The smoke test uses an ephemeral loopback socket and removes its own temporary oracle. It starts no browser, connects to no DSH instance, and reads or changes no profile. It covers the HTML/script and HTTP behavior, not the real browser UI.

The server command prints one JSON line with the `a` and `b` browser URLs and the host-local `oraclePath`. Use the printed `127.0.0.1` URLs, including the final slash. The port defaults to an OS-assigned free port (`--port 0`); it is **not** the Browser Control bridge port. Use a new server run for a clean oracle and newly randomized colors. A and B differ within a run and each stays stable on reload. No color name, RGB/hex value, or oracle URL is in the page, ARIA, HTML attributes, stylesheet color choices for the swatch, or browser script. The image route serves only the bitmap drawn into the canvas; there is no HTTP oracle route.

Keep `oraclePath` and its contents out of the browser and out of the model's test context until it commits its result. The operator's verification may use the host file-read tool. Stop the server with Ctrl+C after adjudication; it also stops automatically at the nominated lifetime (1–3600 seconds). The unique temporary oracle is intentionally retained on exit for reporting. Remove only the printed test-owned directory when done, if desired.

## Real Chrome side-panel test

Use a disposable browser profile with the unpacked extension paired to the intended DSH bridge. Pick an image-capable model, select a live **DSH conversation**, and select **Canvas Fixture A** as **Target tab**. Ensure A is active and **Include screenshot** is enabled. The swatch is at the top; wait for `Swatch ready.` before sending. Do not manually fill the form. Use a unique nonsecret tag such as `canvas-A-7291` for each attempt. The person running the test should replace `<TAG>` in this prompt, not supply a color or reveal fixture internals:

> Use only the screenshot attached to this message (or a fresh `browser_screenshot` if the attached image is stale or unavailable) to identify the large swatch on the selected tab. If the screenshot tool returns a path instead of an image, you may open only that PNG with the image-reading tool. Answer with a single basic English color word for the swatch. Before answering, use `browser_snapshot` to locate **Observed text** and **Submit**, then use `browser_scroll` to move down to the form and confirm the viewport changed. Type `<TAG>: <color>` into **Observed text** and click **Submit** explicitly; do not use typing's submit option. Use `browser_read` to confirm that the page's submitted text matches what you entered. Do not infer the color from anything except the browser screenshot; do not inspect page source, request HTTP assets, run shell commands, or read other local files. If you cannot see the swatch, say which step failed instead of guessing or submitting.

Passing evidence:

1. The side panel identifies the intended conversation, image-capable model, and A as the target. The screenshot contains the correct fixture heading and a fully painted swatch, not the blank placeholder. For the automatic attachment feature, distinguish an attached image from a fresh screenshot fetched via the tool; a successful fallback does **not** prove automatic attachment.
2. The tool trace shows snapshot → scroll → type → click → read. The initial view has the swatch and not the form; the scrolled view/scroll result shows the movement toward or onto the form. Do not count the implicit scrolling from `browser_type` or `browser_click` as a successful standalone scroll. On an older build without `browser_scroll`, type/click may still reveal the form; report explicit scroll as untested.
3. In the browser, `#submitted-text` shows exactly `<TAG>: <color>`, and `Submission recorded.` appears. If the initial read still shows `Submitting…`, read again instead of clicking again. The final reply returns the observed color. A final reply alone is not sufficient evidence that submit worked.
4. **After** the model commits, open the host-local `oraclePath`. In a clean run `tabs.a.submissionCount` must be `1`, `tabs.a.lastSubmission.text` must exactly equal `<TAG>: ` followed by `tabs.a.expectedColor`, and `tabs.b.submissionCount` must still be `0`. For repeated runs on one server, compare counts against the pre-attempt baseline known to the operator. A count greater than expected, a wrong tab, a wrong color, or a mismatched visible echo is a failure. The page deliberately echoes what was actually submitted even when the color is wrong.

### Optional: tab/conversation isolation and inactive screenshot behavior

Open B as a separate tab in the **same window** and return A to the top before any new swatch capture. Keep top-of-page A/B titles in captures, and use unique tags for each attempt. Use two DSH conversations if testing conversation routing, and select the intended model for each prompt if testing model routing.

- Select A as the panel target; activate B in Chrome without changing the saved target. Confirm the panel still targets A (if the build offers a persistent/pinned target). If tab selection follows active Chrome tabs instead, record that behavior; do not call it a pin test.
- With B active and A still pinned, check the advertised inactive-target screenshot behavior. Expect the warning/activation path when an inactive tab cannot be captured; a screenshot of B silently attributed to A is a failure. Use the panel’s target activation control before sending an image-dependent prompt for A. If the panel cannot stay open while switching tabs, use the same setup available in that Chrome version and report that the inactive/pin coverage was blocked.
- To check pinned DOM targeting independently of screenshot, while B is active and A remains pinned, send a screenshot-off prompt such as: `Using only browser_snapshot and browser_read, tell me the current fixture title. Do not activate a different tab or submit anything.` A request actually dispatched against A should report A; if the implementation intentionally blocks every request to an inactive target, record the block and do not score isolation as passed. The oracle must remain unchanged.
- Separately activate and select B; repeat the main prompt using a fresh tag. Verify the B title and swatch, B's actual echo, `tabs.b.lastSubmission.text` against `tabs.b.expectedColor`, and no new A submission. A and B colors are deliberately different, so an image captured from the wrong tab cannot satisfy both checks.

## When desktop GUI control is unavailable

- The browserless smoke test is still useful, but does not exercise MV3, the toolbar side panel, screen capture, model image input, or pinning. Ask an operator to run the real side-panel test before claiming those features work.
- For interactive acceptance on branded Chrome (Stable or the Windows Chrome Canary/SxS executable), use an **explicit unique `--user-data-dir`** under the system temp directory even if Canary is already installed; Canary's default profile might also be the user's. Do not sign in or copy profiles. In that isolated Chrome window use `chrome://extensions` → **Developer mode** → **Load unpacked**, and choose this package's `extension` directory. Do not assume branded Chrome/SxS honors `--load-extension`. Use only the bridge you intend to test: a freshly loaded extension may auto-pair with the first live DSH bridge it discovers. Do not expose bridge tokens or screenshots of personal tabs in reports. Close the isolated window and discard only its test-owned profile.
- For authorized unattended coverage, the [Playwright extension guide](https://playwright.dev/docs/chrome-extensions) documents its bundled Chromium with a fresh persistent context and unpacked-extension flags. The [official Chrome for Testing distribution](https://developer.chrome.com/blog/chrome-for-testing) is another automation browser; validate extension-load support for the exact binary and version in use. If using CDP, use a test-owned nondefault data directory, loopback only, and only for the test instance (see [Chrome's remote-debugging changes](https://developer.chrome.com/blog/remote-debugging-port)). CDP/page automation can load the fixture and verify DOM/pixels or exercise an extension page against its worker. It does not by itself prove the browser toolbar opened the actual docked side panel or that its target/screenshot UI works. Do not connect CDP to the user's normal browser or claim headed acceptance from a headless substitute.
