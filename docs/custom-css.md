# Custom panel CSS

**Settings → Preferences → Custom CSS** applies a stylesheet to the DSH in Chrome side panel only. It never touches the website you are driving, it saves to this Chrome profile, and it is shared by every panel window.

- Applies while you type; the save is debounced by 400 ms, with a live character counter up to 20,000 characters.
- Includes one-click presets (**Black / Orange**, **Compact**, **High Contrast**).
- CSS cannot run script: the text is inserted as a text node, so `</style>` inside the CSS stays inert.
- A rule can hide the panel's own controls, so a **CSS on** chip appears in the header while a stylesheet is active — click it to pause the stylesheet without deleting your code (you can re-enable it or clear it with Undo inside Settings).

## How the panel is themed

The panel paints only with custom properties declared in `extension/sidepanel.css` (`--surface`, `--fg`, `--accent`, `--line`, `--code-bg`, …). Override those and the whole UI follows; do not restyle every component by hand.

Declare them on `body`, not `:root`. The built-in light/dark blocks use `:root[data-theme="…"]`, which outranks a plain `:root` rule; properties set on `body` win by inheritance for everything inside it.

```css
html, body { background: #000; }
body { --surface: #000; --accent: #ff8a00; /* … */ }
```

## Black / orange example

`docs/themes/black-orange.css` is a complete starting point built from **main `#000000`**, **secondary `#FF8A00`**, **other `#FFA033`**. Paste its contents into the setting, or copy it first to tweak:

```sh
# Windows, from the repository root
notepad docs\themes\black-orange.css
```

| Token | Value | Role |
| --- | --- | --- |
| `--bg`, `--surface` | `#000000` | Panel canvas |
| `--surface-2` | `#0c0c0c` | Cards and rows |
| `--surface-3` | `#171310` | Hover wash |
| `--inset` | `#080706` | Inputs and wells |
| `--accent`, `--accent-fill` | `#ff8a00` | Links, focus, primary fill |
| `--accent-fill-hover` | `#ffa033` | Primary hover |
| `--line`, `--line-strong` | `#2a1a0b`, `#ff8a0059` | Hairlines |
| `--fg`, `--fg-soft`, `--muted` | `#f6f0e8`, `#b9a897`, `#8c7c6b` | Ink ladder |
| `--ok` | `#4cc38a` | Connected dot (kept green on purpose) |
| `--danger` | `#ff5f56` | Errors |
| `--warn` | `#ffa033` | Waiting states |

Swap `#ff8a00` for `#ffa033` if you want the softer orange on primary buttons too.
