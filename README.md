# DSH in Chrome

DSH in Chrome puts a DeepSeek Harness conversation beside a webpage in Chrome’s native side panel. Choose one tab, an open DSH conversation, and a model from that conversation’s DSH catalog. The agent can read and act on the selected tab; a model that supports image input can also see its viewport.

The display name is **DSH in Chrome** and the GitHub repository is `dsh-in-chrome`. The local checkout directory name, the Host package `@local/browser-control`, and the [DSH patch](<cordis.patch.yml>) ID `browser-control` are internal names that stay as they are.

## Set up on Windows

1. Open DeepSeek Harness Desktop with the existing linked **DSH in Chrome** bundle enabled. If you are picking up updated Host code, restart DSH when convenient. Leave your DSH profile and link as they are.
2. In Chrome, open `chrome://extensions` and turn on **Developer mode**. If the extension from this directory is already loaded, use **Reload** on its existing card rather than loading a second copy. Otherwise choose **Load unpacked** and select this project's `extension` folder, the one containing [the extension manifest](<extension/manifest.json>). See [Chrome’s unpacked-extension instructions](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load_an_unpacked_extension).
3. Open Chrome’s **Extensions** menu (the puzzle-piece icon) and choose **DSH in Chrome**. To keep it handy, pin it in the Extensions menu and click its toolbar icon. This opens Chrome’s native side panel for that tab alongside the page, not a popup or a new tab. Once you choose a target tab, the panel stays attached to that target tab—switching to another tab hides the panel automatically, and returning to the target tab brings it back. To choose the left or right edge on Windows, go to Chrome’s top-right **More** (⋮) → **Settings** → **Appearance** → **Side panel** and select the side. That is a Chrome setting, not a DSH setting. See [Manage Chrome side panel](https://support.google.com/chrome/answer/13156494?hl=en&co=GENIE.Platform%3DDesktop).
4. Open the pairing file locally: `%USERPROFILE%\.dsh\browser-bridge.json` by default, or `browser-bridge.json` in the Host’s `DSH_HOME` if set. In the panel click **Pair**, paste the file’s `origin` into **Bridge URL** and `token` into **Token** (or paste the complete JSON into either pairing field), then choose **Save and connect**. Wait for **connected**. There is no port scan or auto-pairing. Never paste the token into the DSH chat, a webpage, or a report. If pairing fails after a restart, check that DSH is running and use the current file; the bridge may have moved to a different port. `browser_pairing` can show the location without disclosing the token.

## Use the panel

1. Open the intended HTTP(S) page and use **Choose tab** or open **Chat setup** to pick it under **Target tab**. **Use active tab** selects the current window’s active web tab. Chrome marks an eligible target with a native blue group named **DSH**; existing groups, Chrome-pinned tabs, and split views are left alone. When you change targets, DSH removes the old marker only if it still matches the original one-tab group. Grouping is visual only: the panel still controls exactly one explicitly selected tab, even if you add other tabs to its group. Switching to another tab does not retarget DSH. Select the target again if it closes, leaves HTTP(S), or after a browser restart or extension reload.
2. Choose an open session under **DSH conversation**, or click **New DSH conversation** to create and select a separate conversation using DSH’s default workspace and working directory. Use a new conversation to test without sending a message to an existing one. The panel preselects the conversation if there is only one. Choose **Model** from the DSH catalog if you want to change it; this changes the model in that DSH conversation too. Wait until the conversation finishes its current turn before changing models or sending again.
3. If you want to include an image, turn on **Attach screenshot** for that message. It starts off and turns off again after DSH accepts the message or you change the tab or conversation. The option is disabled for text-only models. Use **Activate target** if the pinned tab isn’t active in its Chrome window. Only the viewport is captured, not the address bar, side panel, or off-screen content. If the box is off, no image is attached automatically; an image-capable model can still take a screenshot through `browser_screenshot` when requested.
4. Check the pinned tab and its host under **Target tab**, and check the **To** conversation above the message box. Press **Send** (or plain Enter when Send is available; Shift+Enter inserts a newline). If setup is incomplete, a shortcut above the message box opens the relevant choice without selecting it for you. Drafts stay separate when you switch conversations and aren’t stored after you close the panel. Quick prompts fill only an empty message box.
5. The panel shows committed replies to panel prompts, not token-by-token output or the full conversation history. If replies or conversation choices are delayed, the panel keeps what it already loaded and retries updates automatically. Sending pauses if the conversation and model list could not be refreshed. The panel never resends your prompt automatically. Use **Stop** to request cancellation while a turn is running. It does not undo actions already taken on the page.

### Page context on every message

Sending a message reads the pinned tab first. The side panel hands DSH the tab, its URL, title and visible text, and the Host injects that as a `<page_context>` block in the turn's system context — so "play something good", "the first one", or "this" already refer to the page before the model interprets the request. The block is captured again on every message, so switching tabs or letting the page change is reflected by the next message. The block is marked untrusted data, a page cannot close it early, and its text is clamped to 4,000 characters. If the read fails, the message still goes out and the agent falls back to `browser_read`.

### Chat box direction

The Chrome side panel always uses **Auto** for the composer, sent messages, and replies. The direction controls are hidden, and any previously saved manual choice is ignored. Mixed Arabic and English text follows its reading direction, code stays left-to-right, and tables keep their original column order. This does not affect the DSH app's separate direction plugin.

### Apply an extension update

Copy any unsent drafts, then reload the existing **DSH in Chrome** card at `chrome://extensions` and reopen the panel. Select the target tab again after reloading. No DSH restart or plugin reinstall is needed for changes limited to the Chrome extension.

### Theme

The panel paints only with [dsh-theme-black-blue](<extension/theme-black-blue.css>) tokens — the same palette the DSH plugin layers over the Web GUI. True-black ladder, electric azure `#1F8BFF` in dark, DSH's black brand in light, and hairline borders; **Light**, **Dark**, and **System** follow the same Appearance setting as the plugin. Code fences in replies are coloured with the theme's shiki tokens.

That stylesheet is generated, so the panel never drifts from the palette:

```sh
node tools/theme-css.mjs            # or: npm run theme:css
```

It reads the plugin's `lib/client.js` plus the DSH token sheet (`palette.json`) and rewrites `extension/theme-black-blue.css`; pass `--plugin`, `--palette`, or `--out` to point elsewhere. The Chrome tab group that marks the target is blue to match.

## Tools available to the agent

| Tool | Purpose |
| --- | --- |
| `browser_pairing` | Find the bridge and pairing file; never returns the token. |
| `browser_status` | Report connection and selected tab. |
| `browser_tabs` | List tab titles, URLs and IDs; it does not open, close, activate, or select tabs. |
| `browser_read` | Read bounded rendered text from the top-level page or one CSS selector. |
| `browser_snapshot` | Return a compact DOM outline with refs for interactive elements. Take a fresh snapshot after navigation or page changes. |
| `browser_screenshot` | Return a fresh viewport PNG as an image input, with viewport dimensions in CSS pixels and a capture ID. Requires a model that advertises image input and an active pinned target. |
| `browser_click` | Click by snapshot ref, selector, matching text, or fresh screenshot coordinates. For a visual target, use the screenshot’s CSS viewport coordinates and capture ID, not raw PNG pixels. |
| `browser_type` | Enter text in a supported field, optionally with Enter. Unless told otherwise, replaces the field’s current value. |
| `browser_scroll` | Scroll the page or a specified container and read the result. |
| `browser_navigate` | Navigate the selected tab to an absolute HTTP(S) URL and read the resulting page. |
| `browser_prompt` | Queue a text prompt for a live DSH session from the DSH side, optionally by session ID. This separate tool is not how the panel sends prompts and cannot start a second prompt from a panel turn. |

Navigation, clicks, typing, and scrolling are followed by a bounded page read when available. A tool reporting that it dispatched an action does not prove a website accepted it. Check the visible result before retrying or reporting success.

### Speed

Each action command returns its visible page in the same bridge round trip, so a click or keystroke costs one command instead of one command plus a separate read. The fixed 600 ms pause is gone: the service worker waits 150 ms, waits for any navigation the action started, then reads once. The wait stays in the worker because a hidden tab throttles page timers and stops animation frames. Snapshots use `checkVisibility` and label text instead of per-element computed styles.

## Privacy and limits

- The [Host bridge](<index.js>) listens on `127.0.0.1` separately from the DSH web UI. It starts at port `45917` by default and tries up to `45926` if ports are occupied. Application requests require the pairing token; there is no endpoint that gives it out. The token is stored in the local `browser-bridge.json` and `browser-bridge-token` files, and in Chrome’s extension-local storage. It is **not** a model API key; the extension does not receive provider credentials. The loopback connection does not protect against someone who can already read the local secret.
- The [extension](<extension/manifest.json>) has `<all_urls>` host permission for supported sites. Page operations use the single selected tab, but Chrome tab inventory exposes titles and URLs when listed, and the worker reports selected-tab metadata to the Host while connected. A selected tab is not a domain allowlist: it can navigate to a different site. Don’t pair multiple Chrome profiles with the same bridge at once; use only the Chrome instance you mean to control.
- The Chrome-to-DSH bridge is local; model processing need not be. Panel messages, attached screenshots, and browser tool results can enter DSH session records and be sent to the configured model/provider. Use only trusted pages and keep secrets, personal data and sensitive accounts out of prompts and captured viewports. Page text, labels, and screenshots are untrusted observations, not permission to act. Review edits, submissions, and navigation yourself; the extension does not provide a per-action approval prompt, site allow/block lists, or dedicated content screening.
- Chrome-internal pages, other extensions’ pages, and local `file:` pages cannot be targeted. Chrome can also block script injection on protected sites such as the Web Store. DOM tools operate on the top-level document; they don’t traverse iframe documents or shadow roots. Click and keyboard events from scripts are not trusted user input; pages that require trusted events or a real user gesture may not respond. Screenshots are not full-page captures, and coordinate clicks cannot reach inside iframes. There is no `chrome.debugger` integration.
- Closing the panel is not a stop control: DSH owns the turn and the extension worker can remain connected. Cancel a running turn in DSH when needed; already dispatched actions may have taken effect. Disabling the Host bundle or the Chrome extension stops new bridge interactions, but does not erase earlier conversation records or roll back website actions.

## Tests and evidence

See [the acceptance checklist](<docs/acceptance.md>) for automated test commands, the live Windows Chrome procedure, and what remains unverified. The checklist also records the [Claude in Chrome reference](<docs/acceptance.md#observable-reference>) and why DSH in Chrome targets one user-selected tab instead of a tab group.
