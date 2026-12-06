// Built-in Custom CSS presets for the DSH in Chrome side panel.

export const CUSTOM_CSS_PRESETS = Object.freeze({
  "black-orange": {
    label: "Black / Orange",
    css: `/* Black / orange panel theme */
html, body { background: #000000; }
body {
  color-scheme: dark;
  --bg: #000000;
  --surface: #000000;
  --surface-2: #0c0c0c;
  --surface-3: #171310;
  --inset: #080706;
  --fg: #f6f0e8;
  --fg-soft: #b9a897;
  --muted: #8c7c6b;
  --line: #2a1a0b;
  --line-strong: #ff8a0059;
  --accent: #ff8a00;
  --accent-soft: #ff8a0024;
  --accent-fill: #ff8a00;
  --accent-fill-hover: #ffa033;
  --on-fill: #140b00;
  --danger: #ff5f56;
  --danger-soft: #ff5f5624;
  --danger-fill: #ff5f56;
  --danger-fill-hover: #ff7a72;
  --on-danger: #140000;
  --warn: #ffa033;
  --warn-soft: #ffa03329;
  --ok: #4cc38a;
  --ok-soft: #4cc38a24;
  --code-bg: #0c0c0c;
  --code-inline: #ff8a001f;
  --note-bg: #ffa0331a;
  --table-head: #121110;
  --float-bg: #111111;
  --float-hover: #1c1c1c;
  --switch-off: #3a2a18;
  --switch-thumb: #ffa033;
  --scroll: #2a2118;
  --scroll-hover: #3d2f22;
}
:focus-visible { outline-color: #ff8a00; }
::selection { background: #ff8a003d; color: #fff; }`,
  },
  compact: {
    label: "Compact",
    css: `/* Compact high-density layout */
body { font-size: 12px; }
.bar { padding: 6px 10px; }
.log { padding: 8px 10px 14px; gap: 6px; }
.msg { padding: 7px 10px; line-height: 1.45; }
.composer { padding: 6px 8px 8px; }
.composer textarea { min-height: 32px; }`,
  },
  "high-contrast": {
    label: "High Contrast",
    css: `/* High contrast accessible dark theme */
html, body { background: #000000; }
body {
  color-scheme: dark;
  --bg: #000000;
  --surface: #000000;
  --surface-2: #0a0a0a;
  --surface-3: #181818;
  --inset: #050505;
  --fg: #ffffff;
  --fg-soft: #e2e8f0;
  --muted: #cbd5e1;
  --line: #64748b;
  --line-strong: #94a3b8;
  --accent: #38bdf8;
  --accent-soft: #38bdf833;
  --accent-fill: #38bdf8;
  --accent-fill-hover: #7dd3fc;
  --on-fill: #000000;
  --ok: #4ade80;
  --warn: #fbbf24;
  --danger: #f87171;
  --code-bg: #0a0a0a;
  --scroll: #64748b;
  --scroll-hover: #94a3b8;
}`,
  },
});
