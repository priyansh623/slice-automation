# Implementation Guide

> **Audience:** A developer or designer starting a new feature (e.g. Character B-roll Studio) who needs to match the existing visual language exactly.  
> **Audit date:** 2026-11-16

---

## 1. Where the design system lives

There is no design tool file. The entire design system is expressed in code:

| Source | Contents |
|--------|---------|
| `src/app/globals.css` | All CSS custom properties (tokens), utility classes, animations, scrollbar, fonts |
| `src/app/layout.tsx` | Root layout — imports globals.css, sets page title |
| `src/components/AppShell.tsx` | App shell wrapper |
| `src/components/Sidebar.tsx` | 76px fixed sidebar |
| `design-tokens.json` (this folder) | Machine-readable token values for design tools |

**Start by reading `src/app/globals.css` in full before writing a single line of UI code.** Most tokens and utility classes you need are already there.

---

## 2. Fonts

The font is **Satoshi**, self-hosted. It is loaded via `@font-face` in `globals.css` lines 2–29. No `next/font` API, no CDN.

```css
/* from globals.css */
@font-face {
  font-family: 'Satoshi';
  src: url('/fonts/satoshi-400.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}
/* … repeated for 500, 700, 900 */
```

Font files are at `public/fonts/satoshi-{400|500|700|900}.woff2`. They are already in the repo.

**To use Satoshi in new components:** `font-family: 'Satoshi', -apple-system, BlinkMacSystemFont, sans-serif`  
**Anti-aliasing:** `body { -webkit-font-smoothing: antialiased; }` — already applied globally.

---

## 3. Using CSS custom properties (tokens)

All token-backed values must reference CSS variables, not raw hex. The variables are on `:root` in `globals.css`.

```css
/* Correct */
background: var(--bg-page);
border: 1px solid var(--border);
color: var(--text-secondary);
border-radius: var(--radius-card);

/* Incorrect — raw hex that bypasses the token system */
background: #F6F6F4;
```

**Core tokens available on `:root`:**

| Variable | Value | Purpose |
|----------|-------|---------|
| `--brand` | `#6C47FF` | Purple brand accent |
| `--bg-page` | `#F6F6F4` | App background |
| `--surface` | `#FAFAF8` | Hover / row bg |
| `--border` | `#ECECE8` | Default border |
| `--text-primary` | `#111113` | Headings, strong text |
| `--text-secondary` | `#75757C` | Muted labels, hints |
| `--text-muted` | `#A3A3A9` | Placeholder text |
| `--radius-card` | `14px` | Card corner radius |
| `--radius-btn` | `9px` | Button corner radius |
| `--sidebar-w` | `76px` | Sidebar width |

---

## 4. Using utility classes

Before writing any inline styles or new CSS, check whether a utility class in `globals.css` already covers your need.

**Checklist for a new page or section:**

1. **Page shell** — wrap in `<AppShell>` (or `<AppShell fullscreen>` for a 3-panel layout).
2. **Page header** — use `<div className="page-header">` with `page-header-left` for breadcrumb + title.
3. **Page body** — use `<div className="page-body">` for the content area.
4. **Cards** — use `<div className="card">` + `<div className="card-header">` + `<div className="card-body">`.
5. **Buttons** — always `className="btn btn-primary"` (not inline styles for buttons).
6. **Forms** — use `.form-group`, `.form-label`, `.form-input`, `.form-hint`.
7. **Status badges** — use `.badge .badge-purple` or `.badge .badge-gray`.
8. **Loading** — use `.skeleton` (shimmer) or `.pulse-dots` / `.pulse-dot`.
9. **Empty states** — use `.empty-state`.
10. **Alerts** — use `.alert .alert-error` or `.alert .alert-success`.

**Example: a new page section**

```tsx
<AppShell>
  <div className="page-header">
    <div className="page-header-left">
      <span className="page-breadcrumb">Studio</span>
      <h1 className="page-title">B-roll Studio</h1>
    </div>
    <button className="btn btn-primary">New project</button>
  </div>
  <div className="page-body">
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Projects</h2>
      </div>
      <div className="card-body">
        {/* content */}
      </div>
    </div>
  </div>
</AppShell>
```

---

## 5. When inline styles are acceptable

The existing codebase uses inline styles extensively for one-off values and for dimensions that vary per component (widths, heights, specific padding). This is established precedent in the codebase, so new components can follow the same approach. However:

- **Always use CSS variables for colours.** Never hardcode `#6C47FF` in an inline style; use `var(--brand)`.
- **Always use CSS variables for borders and radii.** `border: '1px solid var(--border)'`, `borderRadius: 'var(--radius-card)'`.
- **For repeated patterns** (a list of cards with identical box styles), extract the style object as a `const` above the component, as the existing `ProjectView.tsx` does with its `const box = { ... }` pattern.

**Common inline style patterns to follow:**

```tsx
// Section / info box
const box = {
  border: '1px solid #ECECE8',
  borderRadius: 12,
  background: '#fff',
  padding: '16px 18px',
  marginBottom: 16,
};

// A pill chip
const chip = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '0 10px',
  height: 24,
  borderRadius: 999,
  background: '#EFEBFF',
  color: '#6C47FF',
  font: '500 12px/1 Satoshi',
};
```

---

## 6. Colour usage rules

### Brand purple

- `#6C47FF` — interactive elements: active states, focus rings, primary buttons, links, brand text.
- `#EFEBFF` / `#F5F3FF` — light tints: active item backgrounds, chip backgrounds, pill bg.
- `#5A36E8` — hover state for the primary button (apply via CSS `:hover`).

### Neutrals

- `#111113` — primary text (headings, table values, filenames).
- `#75757C` — secondary text (labels, helper text, icons).
- `#A3A3A9` — muted text (placeholders, timestamps, disabled states).
- `#F6F6F4` — page background.
- `#FFFFFF` — component surfaces (cards, sidebar, inputs).
- `#FAFAF8` — slightly off-white for read-only fields and analysis panels.

### Status colours

| State | Background | Text |
|-------|-----------|------|
| Info / AI / pending | `#EDE9FE` | `#6D28D9` |
| Success / completed | `#DCFCE7` | `#16A34A` |
| Error / failed | `#FEE2E2` | `#B91C1C` |
| Warning / edited | `#FEF3C7` | `#92400E` |
| Neutral / skipped | `#F3F4F6` | `#6B7280` |

Do not invent new status colours. Reuse one of the five semantic buckets above.

---

## 7. Typography rules

**Font:** Satoshi only. Fallback stack: `-apple-system, BlinkMacSystemFont, sans-serif`.

**Shorthand format used in the codebase:** `font: 'weight size/lineHeight Satoshi'`  
Example: `font: '700 18px/1.3 Satoshi'`

**Type scale to follow:**

| Use | Spec |
|-----|------|
| Page H1 | `700 30px/1.1`, `letter-spacing: -0.025em` |
| Section heading | `700 22–24px/1.3` |
| Card title / section label | `600 15px` |
| Page title (header bar) | `700 18px`, `letter-spacing: -0.3px` |
| Body default | `400 14px/1.5` |
| Body medium | `500 14px` |
| Secondary / form labels | `500 13px` |
| Small labels | `500–600 12px` |
| Chip / badge text | `500 10–11px/1.5` |
| Nav label | `500 11px/1` |
| Logo | `700 20px/1`, `letter-spacing: -0.04em` |

**Letter spacing:** Only use negative letter-spacing on headings (`-0.025em` to `-0.04em`). Body and small text have no letter-spacing.

---

## 8. Spacing system

The app does not use a formal spacing scale (like 4px or 8px steps). Instead, it uses empirical values derived from visual judgement. The common values observed in the codebase are:

`4, 6, 8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 40, 44, 64` (px)

Recommended new spacing values to stay consistent:
- **Between related items** (chip gap, button icon gap): 6–8px
- **Between form fields**: 12–16px
- **Card internal padding**: 16–24px
- **Page body horizontal padding**: 32px (`.page-body` default)
- **Section vertical margin**: 16–24px between top-level sections

---

## 9. Border radius reference

| Element | Radius |
|---------|--------|
| Cards, project cards | `14px` (use `var(--radius-card)`) |
| Studio asset cards, project-view boxes | `12px` |
| Modals, delete dialogs | `16px` |
| Buttons | `9px` (use `var(--radius-btn)`) |
| Inputs, dropdowns | `8px` |
| Tabs, segment controls | `10px` |
| Badges / pills | `999px` (fully round) |
| Chips with content | `7–8px` |
| Avatars | `50%` |

---

## 10. Shadows

Use shadows sparingly. The app uses them only for elevation (dropdowns, modals, hover cards).

| Use | Shadow |
|-----|--------|
| Card (default, light) | `0 1px 2px rgba(0,0,0,0.04)` |
| Card hover | `0 4px 12px rgba(0,0,0,0.08)` |
| Dropdown | `0 8px 24px rgba(0,0,0,0.10)` |
| Modal | `0 16px 48px rgba(0,0,0,0.18)` |
| Active segment-control tab | `0 1px 4px rgba(0,0,0,0.08)` |
| Input focus ring | `0 0 0 3px rgba(108,71,255,0.1)` |

---

## 11. Icons

Use `lucide-react` exclusively. Version is pinned to `^1.68.0` in `package.json`. Do not install a different icon library.

**Standard sizes:**
- Sidebar nav icons: `19px`
- Button icons (small): `13–14px`
- Button icons (standard): `16px`
- Empty state icons: `22–28px`

---

## 12. Layout structure for a new feature page

If the new feature is a standalone page within the app (not a modal or drawer):

1. Add the route under `src/app/<feature>/page.tsx`.
2. The default export wraps content in `<AppShell>` or `<AppShell fullscreen>`.
3. Use `className="page-header"` + `className="page-body"` for the standard layout.
4. If the feature needs a 3-panel layout (like the Repository), use the fullscreen shell and replicate the flex-row pattern from `src/app/studio/repository/page.tsx`.
5. Add a nav link in `src/components/Sidebar.tsx` following the existing pattern.

---

## 13. Hover and interactive states

The existing codebase applies some hover states via JS `onMouseEnter`/`onMouseLeave` (notably the Sidebar nav items) rather than CSS `:hover`. For new components, **use CSS `:hover` pseudo-class unless there is a specific reason not to.** The JS pattern in Sidebar is a legacy inconsistency.

Standard hover patterns:
- Button hover: brand hover `#5A36E8` (primary), lighten border (secondary)
- Row/card hover: bg `var(--surface)` (#FAFAF8)
- Chip hover (inactive): bg `#F6F6F4`
- Transition: `all 0.15s` on interactive elements

---

## 14. Inconsistencies to be aware of

The following known inconsistencies exist in the codebase. Work around them deliberately rather than introducing more:

1. **Inline styles vs. utility classes:** Many pages use inline `style` props with values identical to what utility classes in `globals.css` would provide (e.g. inline `border: '1px solid #ECECE8', borderRadius: 12` instead of `className="card"`). New code should prefer the utility classes.

2. **Hover via JS:** The Sidebar uses `onMouseEnter`/`onMouseLeave` for hover. New components should use CSS `:hover`.

3. **Hard-coded hex in inline styles:** Several components reference `#6C47FF` and `#ECECE8` directly in inline styles instead of `var(--brand)` and `var(--border)`. New code should use the CSS variables.

4. **Mixed border-radius values for cards:** Some cards use `border-radius: 12` and others use `var(--radius-card)` (14px). `var(--radius-card)` is the canonical value; use it unless the design clearly calls for a tighter radius.
