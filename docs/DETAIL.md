# DSH in Chrome

DSH in Chrome opens a native Chrome side panel for a DeepSeek Harness conversation. Pair the existing unpacked extension with the local DSH Host, choose one HTTP(S) tab, then select a **DSH conversation** or click **New DSH conversation**. Use the conversation’s DSH model to read or interact with that tab. For a model that supports images, turn on **Attach screenshot** to include the pinned tab’s viewport.

On Windows, choose which edge the panel opens on in Chrome under **More** (⋮) → **Settings** → **Appearance** → **Side panel**. See [Google Chrome Help](https://support.google.com/chrome/answer/13156494?hl=en&co=GENIE.Platform%3DDesktop).

Actions are quick: a click, keystroke, scroll or navigation returns the visible page in the same bridge round trip instead of a second read command. Navigation and targeted scrolling can wait for a selector or text substring, and clicking can verify a selector, text, or advancing media playback separately from dispatch. `browser_eval` supports accessible iframes, open Shadow DOM helpers, and background monitors, while `task_wait`, `task_status`, and `task_complete` persist long-running browser tasks across checks with wait-interval controls, **Check now**, **Pause**, **Resume**, and **Cancel** in the panel. This version adds `webNavigation` and `debugger` permissions, so reload the unpacked extension and approve any Chrome prompt.

DOM clicking stays synthetic. Coordinate clicks and pointer moves use `chrome.debugger` on the pinned tab (kept attached while AI mouse is active on that tab and released when switching tabs, or detached right after a one-off action). Live action status and **Stop** appear in the side panel’s activity bar, while the page only shows the non-blocking AI cursor and click marker. The pinned tab must stay active in its Chrome window for navigation, scrolling, clicks, and screenshots; DSH never silently switches to another tab.

Treat webpage content as untrusted. Viewport images and page text used in a turn may be retained with the conversation and sent to the selected model provider. Use trusted, non-sensitive pages, and verify the outcome of any action before repeating it. The Chrome extension does not receive DSH provider credentials.

The repository is `dsh-in-chrome`; the package (`@local/browser-control`), patch ID (`browser-control`), and the local checkout directory name are unchanged. See the [README](<../README.md>) for installation, manual pairing, and limitations, and the [acceptance checklist](<acceptance.md>) for evidence and pending live checks.
