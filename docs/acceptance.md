# DSH in Chrome acceptance

This is a test plan, not evidence of a successful live run. The linked Windows DSH Desktop bundle remains `@local/browser-control` with patch ID `browser-control`; exercise the existing [extension directory](<../extension/>) and follow the [README setup](<../README.md#install>). Do not change the DSH profile, re-link the bundle, or expose the pairing token in evidence. Use an approved Chrome window with only non-sensitive test tabs and a disposable DSH conversation.

## Observable reference

- The evidence agent observed **Claude in Chrome** as an installed Chrome Web Store Manifest V3 extension: ID `fcoeoabgfenejglbffodgkkbkcdhcgfn`, version `1.0.107`, manifest SHA-256 `1deb14dc26576e9ed3ba361aba2fa93ada52509cc65684abd1a127f4eefb389c`, REA Evidence `ev_dddac9217e480f759c7701d53ff23a0640027436b8fdd78692c141a7205a5ba1`. This is static manifest evidence only; neither a live Claude session nor Claude’s internal behavior was tested. The manifest declares `side_panel`, `sidePanel`, and permissions including `tabs`, `tabGroups`, `scripting`, and `debugger`. The declarations do not show which permissions Claude uses on any given task.
- Anthropic’s public [getting-started guide (12012173)](https://support.claude.com/en/articles/12012173), [permissions guide (12902446)](https://support.claude.com/en/articles/12902446), and [safety guide (12902428)](https://support.claude.com/en/articles/12902428) describe toolbar entry, chat beside the page, visible page context and actions, permission modes, and the risks of browser-based AI. These describe the public product, not a runtime observation of version `1.0.107`.
- DSH in Chrome adopts the native panel beside the page and the ability to send page context with a conversation. It marks the target with a native blue **DSH** tab group when eligible, but narrows action scope to a **single user-selected tab**, not all members of the group. Switching Chrome tabs is not permission to switch DSH’s target. DSH uses the chosen live conversation and its model; no Claude account, extension, debugger integration, permission-mode parity, or dedicated safety screening is required or implied.

## Automated checks (no live Chrome or model)

Run from the repository root with Node.js 20.3 or newer:

```powershell
npm test
```

The [Host harness](<../test/harness.mjs>) uses a real loopback listener with shimmed DSH services and a fake Chrome worker; scenarios assert readiness waits, click verification, exact-command Stop, and that an action result carrying its page needs no second read command. The [worker contract test](<../test/extension-target-contract.test.mjs>) executes extension logic with mocked Chrome APIs, including debugger attach/press/release/detach order and image-coordinate scaling. The [fixture smoke test](<../test/canvas-smoke.mjs>) verifies loopback routes, PNG and oracle separation, and per-tab submission records. Passing those checks does not demonstrate native side-panel placement, live DSH routing, or model vision.

The opt-in [workflow runner](<../test/browser-workflow-live.mjs>) loads the real unpacked worker in headed Chrome for Testing/Chromium with disposable profiles, two local origins, and a loopback bridge fixture. It exercises navigation readiness, normal and lazy DOM clicks, a nested scroll container, accessible and inaccessible cross-origin frames, media playback verification, native zoom/capture staleness, image and CSS coordinate clicks through Chrome's debugger, and a trusted overlay Stop. It needs no DSH Host, model, or personal browser profile.

## Live Windows Chrome checklist

1. **Panel and pairing.** Follow the [README setup](<../README.md#install>). Click the extension’s toolbar icon and verify the panel is actually docked beside the page. Chrome placement is **More** (⋮) → **Settings** → **Appearance** → **Side panel**, as documented by [Google Chrome Help](https://support.google.com/chrome/answer/13156494?hl=en&co=GENIE.Platform%3DDesktop). With an unpaired test extension, check that it asks for manual pairing; after **Save and connect** check **connected**. Do not capture the pairing form or disclose its token. Note the tested Chrome channel/version and DSH build.
2. **Prepare two distinct tabs.** Start the [canvas fixture server](<../test/canvas-server.mjs>) from the package root with `node test/canvas-server.mjs --seconds 900`. The command prints the loopback URLs for A and B and a separate local `oraclePath`; open only the printed A and B URLs in Chrome, with their trailing slashes. Put A and B in the same window. Wait for `Swatch ready.` at the top of A, and do not fill the form manually. The two randomized colors intentionally differ. Do not put the `oraclePath`, its contents, the color names or the fixture source into the prompt or model context before it commits the answer.
3. **Image, action and verification.** Choose **Canvas Fixture A** in **Target tab**. Click **New DSH conversation** to create and select a disposable session using DSH’s defaults, then choose an image-capable **Model**. With A active, verify **Attach screenshot** starts unchecked, then check it for this message. In the following panel prompt, replace `<TAG>` with a unique, nonsecret tag:

   > Use the attached viewport screenshot to identify the large swatch on the selected tab. If no attached image is available, say so; do not infer the color from page text or guess. Use `browser_snapshot` to locate the **Observed text** field and the **Submit** button, then use `browser_scroll` to move down to the form. Type `<TAG>: <color>` into **Observed text** without submitting via Enter, then click **Submit** once. Use `browser_read` to verify the page’s submitted text. If the page is still submitting, read again without clicking again. Finish with the swatch color, as one basic English color word, only after verifying the page. Do not read the fixture source, request assets, or use shell or file tools.

   Verify that the panel indicates a viewport screenshot was attached, and use the DSH turn to confirm an actual admitted image from A, with A’s title and painted swatch rather than the blank placeholder. Verify `snapshot → scroll → type → click → read` in the tool trace. Check that the scroll moved the viewport, `Submission recorded.` appears and the visible `#submitted-text` shows the exact `<TAG>: <color>`; a reply or tool dispatch acknowledgement alone is not enough. After the reply is committed, inspect the oracle locally: on a fresh run, `tabs.a.submissionCount` is `1`, `tabs.a.lastSubmission.text` exactly matches `<TAG>: ` followed by `tabs.a.expectedColor`, and `tabs.b.submissionCount` is `0`. A fresh screenshot obtained through `browser_screenshot` can be tested separately, but it does not prove the automatic attachment worked.
4. **Pin isolation and unsupported targets.** While B is active, leave A pinned and the vision model selected. Check screenshot attachment again and confirm that the panel asks for **Activate target** instead of sending a B image as A. Uncheck the screenshot box and send a read-only prompt to report the fixture title using `browser_read` or `browser_snapshot`. Expect A while B remains active, without submitting to either tab. Close A or use a disposable target that has navigated to a non-HTTP(S) page and verify that Send is blocked until you choose a valid target. Then select B explicitly. A second visual/form run with a new tag should change only B’s oracle row (compare counts to the pre-run baseline).
5. **Model and conversation routing.** Click **New DSH conversation** and verify it creates and selects a new, real conversation in DSH. With two live conversations available, choose one and switch models from the panel; check the selected model in DSH for that conversation. A model without advertised image input should disable the attachment; test a text-only prompt against the intended tab. Repeat with the other conversation and a distinct nonsecret prompt, and verify that each message and committed reply appear only in its intended conversation. For a vision case, confirm both send-time attachment and the screenshot tool separately. If feasible on the fixture, test a fresh coordinate click and verify that changing the viewport or navigating makes the earlier capture unusable. Use CSS viewport coordinates, not PNG pixels.

Stop the fixture with Ctrl+C when done; it also stops at its configured lifetime. The server retains its test-owned oracle for adjudication. Include only redacted evidence from the fixture and the test conversation.

## Native target marker

1. With **Change** on the target tab row, select an ungrouped web tab. In the Chrome tab strip, look for the blue **DSH** label and outline, and confirm the panel header shows the target with **Pinned**. Switch to another tab without selecting it in the panel; the **DSH in Chrome** side panel should hide on the other tab and automatically reappear when switching back to the target tab, while the marker and target stay on the original tab. Use **Use active tab** to move the target, and verify the original one-tab marker is removed without closing it.
2. Select a tab already in a personal group, a Chrome-pinned tab, or a tab in a split view. It should still be a valid target without reorganizing Chrome. Add another tab to a DSH group, then switch targets; the old group should be preserved and the added tab must not become controllable automatically.

## Page frame (needs a live DSH)

Send a prompt that takes several browser actions. Check that the pinned tab shows the blue frame and **DeepSeek is working here** from the send until the reply ends, including after a navigation; that a DSH screenshot does not contain it; and that a button under the label can still be clicked by DSH. Send another and press **Stop** on the page: the reply must end in DSH and the panel, and the frame must go.

## Work status (needs a live DSH)

These need a running DSH Host with this version of the plugin loaded, so the harness cannot stand in for them.

1. Send a prompt that reads and clicks. The status should name each action, count elapsed time, and end at **Completed**.
2. Trigger a tool that DSH asks to approve. The status should read **Needs your input** and name the tool until you answer in DSH.
3. Start a background wait. After the reply ends the status should stay **Waiting** with a next-check time. Check **Check now**, **Pause task**, **Resume task** and **Cancel task**.
4. Close and reopen the panel during a reply and during a wait: both should be restored.
5. Quit DSH while work is running. The status should read **Status unknown**, never Completed or Failed. Restart DSH and check that it recovers.
6. Switch conversations while another one is busy: its line should appear below the status and switch to it when pressed.

## Composer regressions

In a short and narrow panel, try light and dark mode. Open **Settings**, then **Settings → Connection → Change connection**: only one of the two should be visible and it should scroll. Check the next-step shortcuts, the pinned tab’s host, and the **Chat** list. With focus in either view, press Escape to close it and return to the header control. With an unpaired profile, check that setup shows one step at a time (connect, tab, conversation) and does not return once completed.

Select two disposable conversations and type a different draft in each. Switching between them should restore the right draft and keep the conversation name visible in the **Chat** list. Quick prompts should be disabled when the composer already has text. Closing the panel discards unsent drafts.

With a turn in progress, check that only one stop button appears. After DSH accepts the request, check that the status reads **Stopping…** with the button disabled, and that it becomes **Stopped** only when DSH reports the turn ended. A stop acknowledgment is not confirmation that the turn ended.

With a valid target and model, paste a string longer than the limit. Send should stay disabled with an explanation; editing it down to the limit should re-enable Send. If an IME is available, press Enter to confirm a candidate and verify no prompt is sent; Shift+Enter should insert a newline. Verify attachment is off again after an accepted send and after changing the tab or conversation.

With a reasoning model selected and no turn running, use Tab to focus an effort button. Wait through two automatic refreshes (at least eight seconds); focus should remain on that button. With no list changes, repeat with an open **Model** dropdown. In a test bridge that stalls only a reply or catalog read, expect a retry notice without losing the current draft or displayed replies. Restore the read and check that the notice clears and that no prompt was resent.

## Live streaming checklist

1. Reload the extension and restart the Host. With a model available and a pinned tab, send a prompt that produces a long answer. Text should start appearing within a second and keep growing in one bubble with a blinking caret, instead of waiting for the step to finish.
2. While it streams, scroll up: the panel must not yank you back to the bottom. Return to the bottom and the caret follows again.
3. When the step settles, the caret disappears, the bubble gains its timestamp, and exactly one copy of the text remains — no duplicate bubble, and the message count stays the same.
4. With the thinking setting on, reasoning streams inside the *Thinking* block while the answer streams below it. With it off, only the answer streams.
5. `GET /api/dsh/browser-control/state` on the bridge must show a non-zero `eventCounts["assistant/chunk"]` and a `version`; a `liveCount` of 0 while a turn runs means the live relay is not wired on the running Host.

## Thinking checklist

1. With a reasoning model selected, send a prompt that needs visible deliberation. With **Show the model’s thinking** off (the default), the reply appears with no *Thinking* block, and **Copy chat** copies only the reply.
2. Turn the setting on in **Settings → Appearance**: a collapsed *Thinking* block should appear above each reply, expandable with mouse, Enter, and Space, readable in both themes, and it must not shift the composer or steal focus from the message box.
3. Reload the panel: the setting should persist. Turn it off again and confirm the blocks disappear without new DSH requests and that nothing new reaches the model.
4. Confirm thinking is never part of a prompt: with the setting on, ask a follow-up and check DSH's own transcript that only your message and the reply were sent.

## Chat direction checklist

1. Reload the existing Chrome extension and open the panel. Open **Settings** and confirm **Chat box direction** is absent from view and keyboard navigation. Type one Arabic line and one English line in the same draft; each line should follow its reading direction without moving Send or changing the draft. Repeat on a profile with an old manual mode saved, if available.
2. In an existing panel transcript or disposable conversation, check Arabic and English paragraphs in sent messages and replies, mixed list items, a quote, a Markdown table with Arabic and English cells, and a price like `$0.60 → $0.30`. Check that list markers and the quote accent follow the text, fenced code stays LTR, and table columns stay in Markdown order. Narrow the window and check that a wide table can scroll independently with its keyboard-focusable region. Use **Copy chat** to confirm the original Markdown is preserved.

## Headed runner

[live-panel.mjs](<../test/live-panel.mjs>) performs the whole workflow unattended against a running DSH Host: it launches a disposable Chromium profile, loads the unpacked extension, opens Chrome's real docked side panel for the page's own window, pairs with the local token, selects the fixture tab and a new DSH conversation, sends a vision prompt and a follow-up form prompt, then compares the page and the fixture oracle. It reads no user profile and writes nothing outside its temporary directory.

```powershell
$env:DSH_TEST_CHROME = "$env:LOCALAPPDATA\ms-playwright\chromium-1228\chrome-win64\chrome.exe"
$env:DSH_TEST_PLAYWRIGHT = "$env:APPDATA\npm\node_modules\rea-agents\node_modules\playwright-core"
$env:DSH_TEST_FIXTURE = "http://127.0.0.1:<fixture-port>/a/"
$env:DSH_TEST_ORACLE = "<printed oraclePath>"
$env:DSH_TEST_PROVIDER = "<provider>"; $env:DSH_TEST_MODEL = "<model>"
node test/live-panel.mjs
```

## Model request scope regression (local fixtures)

[request-scope-live.mjs](<../test/request-scope-live.mjs>) starts a disposable DSH `0.2.2-rc.5` Web Host, a real docked extension panel in Chromium, and a synthetic OpenAI-compatible endpoint. For each version it sends an ordinary prompt, then a panel prompt in the same conversation, then another ordinary prompt. The endpoint captures the serialized request bodies and scripts read, click, and navigation; the runner verifies the browser state and the tool results returned to the model. It uses no live user profile or production endpoint.

```powershell
$env:DSH_TEST_CLI = "$env:LOCALAPPDATA\dsh-0.2.2-rc.5\node_modules\@deepseek-ai\dsh\lib\bin.js"
$env:DSH_TEST_CHROME = "$env:LOCALAPPDATA\ms-playwright\chromium-1228\chrome-win64\chrome.exe"
$env:DSH_TEST_PLAYWRIGHT = "$env:APPDATA\npm\node_modules\rea-agents\node_modules\playwright-core"
node test/request-scope-live.mjs 5785e96
```

The captured UTF-8 body byte counts are exact; the text-density token estimate is not provider tokenization. Per-role, page, and result byte projections overlap and should not be added to the full body size.

## Workflow checks in headed Chromium (local fixtures)

Run on 2026-11-30 with Playwright's bundled Chromium `149.0.7827.55`, the production extension worker, two loopback origins (`127.0.0.1` and `localhost`), and disposable profiles. This is real headed Chrome evidence for the extension workflow, but not the user's installed Chrome profile or an authenticated production page.

| Check | Status | Evidence |
| --- | --- | --- |
| Navigation readiness | Pass | `navigate` waited for `#normal-action` in the committed document and accepted a same-document fragment navigation. Missing content reported a bounded timeout. |
| Delayed menu verification | Pass | The menu opened 350 ms after the click. Another click only changed the fragment; the menu already present before that click did not count as new evidence. |
| Normal DOM click | Pass | Click by ref/text on an ordinary button produced the fixture receipt; dispatch and verification were reported separately. |
| Lazy content and nested scroll | Pass | `#inner` scrolled to ~620.67 px while the page and `#outer` stayed at 0; a button added 350 ms later was clicked and verified. |
| Accessible cross-origin iframe | Pass (synthetic DOM) | With full host permissions, the OOPIF button appeared in the snapshot and a ref click reached it. The DOM click used synthetic events. |
| Inaccessible cross-origin iframe | Pass (visual fallback) | With scoped host permissions, the frame was excluded and the DOM locator could not act. A fresh screenshot plus image-coordinate and CSS-coordinate clicks produced two trusted native clicks through `chrome.debugger`, and the independent fixture receipt confirmed the effect. |
| Native zoom and stale captures | Pass | Captures were rejected after a fragment change inside the inaccessible iframe and after device-pixel ratio changed from 1.5 to 1.875. A fresh 1320×1197 screenshot was used for a click specified in a resized image coordinate space. |
| Playback verification | Pass | A muted canvas-stream video advanced to ~0.132 s; evidence reported `Playback time advanced.` |
| Stop and cancellation | Pass | A real trusted click on the in-page **Stop** control aborted pending work, sent the exact `/command-stop`, and no later fixture action fired. |
| Persistent AI mouse | Pass in headed Chromium | Extension-panel Start kept the worker debugger attached across a screenshot and native `mouseMoved` in an inaccessible iframe. The hover dispatched no press or click, invalidated the prior capture, and showed a pointer-transparent on-page cursor. Switching tabs released the extension’s lease and cleared the cursor. |
| Debugging notice shifts viewport | Pass with mocked Chrome APIs | A height-only change after one-shot attachment sent no pointer input and released the debugger. The installed Chrome notice itself was not visually examined. |
| Installed Chrome (not Chromium) | Not run | The runner used Chrome for Testing/Chromium. A branded Chrome launch with the unpacked extension never produced the extension service worker, so manual **Reload** and permission approval are still required before observing Chrome's actual debugging notice or infobar behavior. |

## Results recorded in a live session

Run on 2026-11-23 with Playwright's bundled Chromium `149.0.7827.55` (the disposition below records exactly what that proves) against the running DSH Desktop Host, a fresh [canvas fixture](<../test/canvas-server.mjs>), and a DSH conversation whose model is configured locally (`<provider>` / `<model>`).

| Check | Status | Evidence |
| --- | --- | --- |
| Native docked side panel beside the page | Pass (partial) | Chrome reported a separate side-panel target for `sidepanel.html` alongside the page target, docked by `chrome.sidePanel.open({windowId})` from a real click. Clicking the toolbar icon and the Chrome **Settings → Appearance → Side panel** edge choice were not exercised. |
| Manual pairing and connection | Pass | Token pasted manually into **Pair**; the panel reached **connected** with no pairing endpoint. |
| New conversation and model routing | Pass | **New DSH conversation** created and selected `…2922eb73`; changing **Model** set that conversation's route; the reply appeared only in that conversation. |
| Attached viewport image and recognition | Pass | Screenshot attached on send; the model answered `purple`, equal to the oracle's `tabs.a.expectedColor`. |
| Actions with visible and oracle verification | Pass | The second turn typed `purple` and clicked **Submit**; the page showed `Submitted text: purple` and `Submission recorded.`, and the oracle recorded `tabs.a.submissionCount: 1` with `lastSubmission.text: "purple"`. |
| Target-tab isolation | Pass (partial) | `tabs.b.submissionCount: 0` after the A run, so no stray write reached the other tab. Closing the pinned tab, the **Activate target** path, and an explicit repin were not exercised in this run. |
| Standalone `browser_scroll` | Pass (newer run) | The 2026-11-30 headed workflow run moved only the nested `#inner` container and returned a fresh outline. |
| Fresh `browser_screenshot` tool and stale-coordinate refusal | Pass (newer run) | The headed workflow run rejected a capture after zoom and accepted a fresh image-coordinate click. |
| Claude in Chrome disabled | Partial | The test profile contained no Claude extension (`claudeExtensionPresent: false`), so the workflow ran without it. An installed-but-disabled Claude extension was not tested. |

One observed limitation: an earlier attempt on the `codex` / `gpt-6.2-sol` route left its conversation `busy` long after the prompt was accepted, and the turn never completed. The panel kept showing that the turn was in progress and refused further sends, which matches DSH's own running state, and that tested version had no Stop control. The current panel exposes Stop; if the stop request is not accepted, check the turn in DSH. Recorded as a provider-side stall, not a bridge fault: the prompt was accepted, the tab binding held, and a subsequent run on another route completed normally.

Record **pass**, **fail**, or **blocked/not run** for each remaining row. If a live Chrome toolbar, the intended bridge, a model, or a conversation is unavailable, say which prerequisite prevented which checks. Do not substitute browserless or mocked results for headed Chrome evidence.
