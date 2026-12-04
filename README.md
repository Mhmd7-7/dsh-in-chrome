# DSH in Chrome

Open a DeepSeek Harness (DSH) conversation beside a Chrome tab you choose. When you send a message from the side panel, DSH reads that tab’s title, URL, and visible text. Ask “What does this page say about returns?” without copying the page into chat, or ask DSH to find and open the return policy on the same tab.

## Connect Chrome to DSH

You need Chrome 118 or newer and a running DSH Desktop or `dsh web` session. The local connection has been tested on Windows 10 and 11. Setup has two parts: a bundle for DSH and an unpacked extension for Chrome.

1. **Register the bundle.** From PowerShell, run the following command with the full path to your local copy of this repository. Use `desktop` instead of `web` if you use DSH Desktop. Restart DSH afterward.

   ```powershell
   dsh plugin --profile web add "C:\path\to\dsh-in-chrome"
   ```

2. **Load the extension.** Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose the repository’s `extension` folder, not the repository root.
3. **Pair the panel.** Open **DSH in Chrome** from Chrome’s extensions menu. Go to **Settings → Connection → Configure**. Paste the contents of `%USERPROFILE%\.dsh\browser-bridge.json` into the token field and select **Save and connect**. This file contains a secret; don’t paste it into a chat or an issue.
4. **Try a read-only request.** Open an ordinary web page, choose it under **Target tab**, and select a conversation and model. Ask: “List the headings on this page.” Switching Chrome tabs doesn’t change the target; select a new target in the panel when you want to work elsewhere.

## Working with a page

| Try asking | What to expect |
| --- | --- |
| “Find the refund deadline and quote the sentence.” | DSH can read and search visible text without a screenshot. |
| “Open the shipping section and tell me what changed.” | DSH can click, scroll, and check the resulting page. Keep the target tab active for interactive actions. |
| “Let me know when the export is ready.” | For a background wait, the task card shows what DSH is checking. You can change the interval, check now, pause, or cancel. |

The activity bar shows the current browser action. Use **Stop** there to interrupt it; closing the panel is not a stop command, and neither action undoes a click or submission. For a visual question, choose a model that accepts images. Screenshots cover the page viewport, not Chrome’s menus or your desktop.

## Privacy and permissions

Chrome connects to DSH over a local loopback bridge, but **your configured model provider can receive page text, URLs, screenshots, and tool results**. Use a non-sensitive tab. The extension can list other tabs’ titles and URLs; page actions target the tab you select. That tab can navigate to another site, so selecting it is not a domain restriction.

Chrome may show a debugging notice while the AI pointer is active. If you cancel it in Chrome, select the target again to re-enable pointer control. Chrome’s internal pages and `file:` URLs are not supported. Review requests that send forms or change account settings: the panel does not ask for separate approval before each action.

## Troubleshooting

- **Panel says disconnected:** Check that DSH is running under the profile where you added the bundle. Pair again using the current pairing file rather than an old copy; the local port can change.
- **Page changed before a click:** Ask DSH to inspect the page again. A reference from an earlier snapshot may no longer point to the same element.
- **Changes aren’t showing after an update:** Restart DSH for host changes. For extension changes, select **Reload** on the extension’s card in `chrome://extensions` and reopen the panel.

## Development

Run `npm test` from the repository root with Node.js 20.3 or newer. The default suite checks the host and extension without a live model or Chrome session. See the [implementation notes](docs/DETAIL.md) and [acceptance checklist](docs/acceptance.md) for more detail.
