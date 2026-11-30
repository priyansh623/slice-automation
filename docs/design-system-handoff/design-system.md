# Soma Slice — Design System

> **Audit date:** 2026-11-16  
> **Source:** Inspected directly from `/src/app/globals.css`, `/src/components/`, and all page files.  
> All values are **verified** from source code unless marked _inferred_.

---

## 1. Typography

### Font family

The application uses a **single font family**: **Satoshi**, self-hosted as four `.woff2` weights.

```
--font: 'Satoshi', -apple-system, BlinkMacSystemFont, sans-serif;
```

**Font files:** `public/fonts/satoshi-400.woff2`, `satoshi-500.woff2`, `satoshi-700.woff2`, `satoshi-900.woff2`

**Loaded via:** `@font-face` declarations in `src/app/globals.css` (lines 2–29), applied to `body`, `button`, `input`, `textarea`, `select`.

**Available weights:** 400 (Regular), 500 (Medium), 700 (Bold), 900 (Black)

---

### Type scale

| Role | Size | Weight | Line height | Letter-spacing | Usage |
|------|------|--------|-------------|----------------|-------|
| Page H1 | 30px | 700 | 1.1 | -0.025em | Projects page title |
| Page H2 / Studio title | 24px | 700 | 1.3 | — | Studio section headings |
| Section heading (inline) | 22px | 700 | 1.3 | — | Pack name in repository |
| Card title / panel heading | 18px | 700 | 1.3 | — | Modal title, logo text |
| Table / section sub-title | 15px | 600 | 1.3 | — | Card title class |
| Body (default) | 14px | 400 | 1.5 | — | Base `body` size |
| Body medium | 14px | 500–700 | 1 | — | Buttons, row labels |
| Secondary body | 13px | 400–500 | 1.4–1.6 | — | Descriptions, hints |
| Small label | 12px | 400–600 | 1.3–1.5 | — | Meta text, timestamps |
| Micro / badge text | 11px | 500 | 1.5 | — | Status pill text |
| Uppercase label | 11px | 600 | 1 | 0.06em | Section nav headers, scene numbers |
| Nav icon label | 11px | 500 | 1 | — | Sidebar icon labels |

**Logo treatment:** `font: '700 20px/1 Satoshi'`, `letter-spacing: -0.04em`, colour `#6C47FF`.

**Heading letter-spacing:** Page H1 uses `-0.025em`; `.page-title` uses `-0.3px`; logo uses `-0.04em`. All other text uses no explicit letter-spacing.

**Body defaults:** `font-size: 14px`, `line-height: 1.5`, `-webkit-font-smoothing: antialiased`.

---

### Typography by application section

| Section | Characteristic |
|---------|---------------|
| Login page | Uses CSS class-based typography (`form-label`, `form-input`) |
| Projects list | Inline `font: '700 30px/1.1 Satoshi'` for the main heading; inline styles throughout |
| B-roll library | Inline styles only; no CSS classes except inherited globals |
| Studio / Repository | Mix of inline styles and `.btn` classes; inner section cards use inline `font` shorthand |
| Admin dashboard | Inline styles only |
| Screen workspace | CSS classes from globals.css (`.page-header`, `.page-title`, `.workspace-main`) |

**Inconsistency noted:** Some pages use the global CSS utility classes (`.page-title`, `.card`, `.btn`); others bypass them entirely with inline `style` props using identical values. The underlying values are consistent; the application of them is not uniform.

---

## 2. Colour system

All colours below are verified from `src/app/globals.css` (design token block, lines 32–62) and from inline usages in component files.

### Design tokens

```css
--brand:        #6C47FF   /* Primary purple */
--brand-light:  #EFEBFF   /* Tinted brand bg for active states */
--brand-hover:  #5A36E8   /* Darker brand for hover */

--bg-page:      #F6F6F4   /* App background (off-white warm) */
--bg-sidebar:   #FFFFFF
--bg-card:      #FFFFFF
--bg-input:     #FFFFFF
--bg-surface:   #FAFAF8   /* Slightly warm white for hover rows */

--border:         #ECECE8   /* Default card/component border */
--border-input:   #E4E4E0   /* Form input border */
--border-divider: #F0F0EE   /* Subtle section dividers */
--border-row:     #F3F3F1   /* Intra-table row dividers */

--text-primary:   #111113   /* Near-black, main text */
--text-secondary: #75757C   /* Medium grey, descriptions */
--text-muted:     #A3A3A9   /* Light grey, placeholder/disabled */
--text-brand:     #6C47FF   /* Purple text for brand links */

--shadow-card:     0 1px 2px rgba(0,0,0,0.04)
--shadow-dropdown: 0 8px 24px rgba(0,0,0,0.10)
```

### Extended colour values (from inline styles)

**Status / semantic colours:**

| State | Background | Text | Border |
|-------|-----------|------|--------|
| Error / danger | `#FEF2F2` | `#DC2626` | `#FECACA` |
| Error deep | `#FEE2E2` | `#B91C1C` | — |
| Success | `#F0FDF4` | `#16A34A` | `#BBF7D0` |
| Success deep | `#DCFCE7` | `#16A34A` | — |
| Warning | `#FEF3C7` | `#92400E` | — |
| Warning amber | `#FEF9C3` | `#854D0E` | — |
| Info / purple (AI) | `#EDE9FE` | `#6D28D9` | — |
| Info blue | `#DBEAFE` | `#1E40AF` | — |

**Additional neutral greys (from inline styles):**

| Token | Value | Usage |
|-------|-------|-------|
| Subtle bg | `#EFEFEC` / `#F0F0EC` | Filter pill backgrounds, nav active state |
| Tag bg | `#E9E9E5` | Loading skeleton |
| Icon muted | `#9A9AA0` | Table header text |
| Body on card | `#5E5E65` | Secondary text in table rows |
| Body dark | `#3A3A3F` | Tags, body text in some cards |
| Owner avatar | `#3A3A3F` text on `#F0F0EC` bg | Initials badge |

**Deterministic project thumbnail colours** (rotating palette used in Projects list):
`#E8E3D8`, `#D8E3E8`, `#E3D8E8`, `#D8E8E3`, `#E8DDD8`, `#E3E8D8`

**Funnel step colours** (Admin dashboard):
- `created`: bg `#F0F0EC`, fg `#75757C`
- `breakdown`: bg `#FEF9C3`, fg `#854D0E`
- `generating`: bg `#EDE9FE`, fg `#5B21B6`
- `approving`: bg `#DBEAFE`, fg `#1E40AF`
- `compile`: bg `#FEF3C7`, fg `#92400E`
- `review`: bg `#DCFCE7`, fg `#14532D`

### Hover and interactive states

| Component | Default | Hover |
|-----------|---------|-------|
| `.btn-primary` | `#6C47FF` bg | `#5A36E8` bg |
| `.btn-secondary` | `#FFFFFF` bg | `#F6F6F4` bg |
| `.btn-ghost` | transparent bg | `#F6F6F4` bg, text to `#111113` |
| `.btn-danger` | `#FEF2F2` bg | `#FECACA` bg |
| Table row | transparent | `#FAFAF8` bg |
| Project card | default border | `--brand` border, elevated shadow |
| Scene card hover | default | `--brand` border, `rgba(108,71,255,0.10)` shadow |
| Filter chip (active) | `#6C47FF` bg, `#fff` text | — |
| Filter chip (inactive) | `#EFEFEC` bg | — |
| Sidebar nav (active) | `#F0F0EC` bg, `#111113` text | — |
| Sidebar nav (inactive) | transparent, `#75757C` text | — |
| Input focus | `#6C47FF` border, `0 0 0 3px rgba(108,71,255,0.1)` shadow | — |

---

## 3. Spacing and layout

### Application shell

| Property | Value | Source |
|----------|-------|--------|
| Sidebar width | **76px** (fixed) | `--sidebar-w: 76px` in globals.css; `width: 76` in Sidebar.tsx |
| Page content left margin | **76px** (matches sidebar) | `.page-content { margin-left: var(--sidebar-w) }` |
| Sidebar padding | `20px 0 14px` top/bottom, items centred | Sidebar.tsx inline |
| Sidebar z-index | `40` | Sidebar.tsx |

### Page header

| Property | Value |
|----------|-------|
| Height | **min-height: 60px** (can grow) |
| Padding | **16px 32px** (vertical horizontal) |
| Background | `--bg-card` (#FFFFFF) |
| Bottom border | `1px solid --border` |

### Page body

| Property | Value |
|----------|-------|
| Padding | **28px 32px** |
| `.page-body` class applies this | `src/app/globals.css:141` |

### Content max-widths

| Context | Max-width |
|---------|-----------|
| Projects list | `1160px` (with `margin: 0 auto; padding: 44px 40px 80px`) |
| Screen workspace | `1120px` |
| Login card | `380px` |
| Broll feedback form | `640px` |
| Upload modal | `480px` |
| Confirm delete modal | `380px` |

### Card system

| Property | Value |
|----------|-------|
| Card padding (body) | `20px 24px` |
| Card header padding | `20px 24px 16px` |
| Card title margin-bottom | — |
| Card subtitle margin-top | `2px` |

### Component spacing

| Component | Padding / Gap |
|-----------|---------------|
| Button (default) | `8px 14px` |
| Button (small) | `5px 10px` |
| Button icon | `7px` |
| Form input | `9px 12px` |
| Form group gap | `6px` |
| Form label to input | `6px` (via gap) |
| Badge | `3px 8px` |
| Alert | `12px 16px` |
| Tab | `10px 16px` |
| Scene nav item | `10px 16px` |
| Screen row | `16px 20px` |
| Gen card | `16px 20px` |
| Project card | `20px` |
| Empty state padding | `64px 32px` |

### Grids

| Grid | Column definition | Gap |
|------|-----------------|-----|
| Project cards | `repeat(auto-fill, minmax(300px, 1fr))` | `16px` |
| Studio project cards | `repeat(auto-fill, minmax(260px, 1fr))` | `14px` |
| Scene cards | `repeat(auto-fill, minmax(220px, 1fr))` | `12px` |
| Asset grid (images) | `repeat(auto-fill, minmax(168px, 1fr))` | `12px` |
| B-roll clip grid | `repeat(auto-fill, minmax(196px, 1fr))` | `24px 16px` |
| Screen workspace | `252px 1fr` | `24px` |
| Screen panels | `repeat(auto-fit, minmax(420px, 1fr))` | `16px` |
| Projects table | `minmax(0,2.4fr) minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,1.3fr) 20px 32px` | `20px` |

### Responsive breakpoints

Only one breakpoint is defined:

```css
@media (max-width: 680px) {
  .screen-workspace { grid-template-columns: 1fr; }
  .screen-context-panel { position: static; }
}
```

**No tablet or general mobile layout.** The sidebar does not collapse on small screens. The application is designed primarily for desktop use.

### Whitespace density

The layout is **spacious but not airy**. Cards have clear internal padding (20–24px). Between cards the gap is typically 12–16px. Page body has consistent 32px horizontal padding. The sidebar is intentionally narrow (76px, icon-only) to maximise content space.

---

## 4. Border radii

```css
--radius-card:  14px   /* Cards, table wrappers, modals */
--radius-btn:   9px    /* Buttons */
--radius-input: 8px    /* Inputs, textareas, selects */
```

Additional radii in use (from inline styles):

| Element | Radius |
|---------|--------|
| Screen rows, gen cards, scene cards | `10px` |
| Sidebar nav buttons | `10px` |
| Modals | `16px` |
| Badges / pills | `20px` or `999px` |
| Version badge | `4px` |
| Reorder button | `4px` |
| Dot status | `50%` |
| Filter dropdown | `10px` |
| Clip card | `14px` |
| Asset card | `12px` |
| Pack chip | `999px` |
| Studio project cards | `12px` |
| Inner section boxes (ProjectView) | `12px` |
| Stage banner icon | `9px` |
| Screen number badge | `8px` |
| Progress bar | `2px` |

---

## 5. Shadows

```css
--shadow-card:     0 1px 2px rgba(0,0,0,0.04)      /* Default card elevation */
--shadow-dropdown: 0 8px 24px rgba(0,0,0,0.10)     /* Dropdowns */
```

Additional shadow values in use:

| Element | Shadow |
|---------|--------|
| Project card hover | `0 4px 12px rgba(0,0,0,0.08)` |
| B-roll clip card hover | `0 4px 20px rgba(0,0,0,0.1)` |
| Modal / dialog | `0 16px 48px rgba(0,0,0,0.18)` |
| Active filter tab | `0 1px 4px rgba(0,0,0,0.08)` |
| Filter dropdown | `0 4px 16px rgba(0,0,0,0.1)` |
| Input focus ring | `0 0 0 3px rgba(108,71,255,0.1)` |
| Scene card hover | `0 2px 8px rgba(108,71,255,0.10)` |

Shadows are **very subtle**. The design relies primarily on **borders** to define surfaces, with shadows reserved for elevated elements (dropdowns, modals, hover states).

---

## 6. Animations and transitions

```css
/* Shimmer skeleton */
@keyframes shimmer {
  0%   { background-position: -200% 0; }
  100% { background-position: 200% 0; }
}
.skeleton { animation: shimmer 1.5s infinite; }

/* Generating pulse dots */
@keyframes pulse-dot {
  0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); }
  40%           { opacity: 1;   transform: scale(1); }
}
.pulse-dot { animation: pulse-dot 1.4s ease-in-out infinite; }
/* nth-child delays: 0.2s, 0.4s */

/* Row pulse (loading placeholder) */
@keyframes pulse {
  0%, 100% { opacity: 0.4; transform: scale(0.85); }
  50%       { opacity: 1;   transform: scale(1); }
}
/* Duration: 1.4s, ease-in-out, infinite */

/* Spinner */
@keyframes spin { to { transform: rotate(360deg); } }
```

Standard transition durations: `0.1s`, `0.12s`, `0.15s` (most common), `0.4s` (progress bar width).

---

## 7. Scrollbar

```css
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
::-webkit-scrollbar-thumb:hover { background: #C4C4CC; }
```

Thin (6px), nearly invisible by default, only visible on scroll with a rounded dark-grey thumb.

---

## 8. Icon system

**Library:** `lucide-react` (version `^1.68.0`).  
**Default size in sidebar:** `19px × 19px`.  
**Common sizes:** 13–16px in buttons and filter controls; 18–22px in empty states; 28px in empty B-roll state.

Icons used (verified from imports):

| Icon | Location |
|------|----------|
| `FolderOpen` | Sidebar → Projects |
| `LibraryBig` | Sidebar → B-roll; broll empty state |
| `Clapperboard` | Sidebar → Studio; Projects empty state |
| `Images` | Sidebar → Packs |
| `Settings2` | Sidebar → Settings |
| `LayoutDashboard` | Sidebar → Testers/Dashboard |
| `MessageSquare` | Sidebar → Feedback |
| `Plus` | New project button |
| `Search` | Search inputs |
| `ChevronRight` | Table row arrow |
| `ChevronDown` | Filter dropdowns |
| `Trash2` | Delete button |
| `X` | Clear filter chips, close modals |
| `Upload` | B-roll upload button |
| `Download` | Clip card download |
| `SlidersHorizontal` | More filters button |
| `RefreshCw` | Admin dashboard refresh |
| `AlertCircle`, `CheckCircle2`, `Clock`, `Circle` | Admin dashboard status icons |

No custom SVG icons are used anywhere in the application. No illustrations. No brand assets beyond the text-based `soma` logotype.

---

## 9. Visual language

**Overall aesthetic:** Minimal, clean, professional. The interface is **utility-first with restrained ornamentation**.

**Surfaces:**
- Backgrounds are warm off-white (`#F6F6F4`) against white cards.
- Cards use **borders** (`1px solid #ECECE8`) as the primary definition mechanism, not shadows.
- Shadows are present but very subtle (1–4px). The card shadow is nearly invisible at rest.

**Borders:**
- Used extensively throughout. Every card, input, table, modal has a visible border.
- The border colour hierarchy: `#ECECE8` (component) → `#E4E4E0` (input) → `#F0F0EE` (divider) → `#F3F3F1` (row).

**Colour emphasis:**
- The brand purple (`#6C47FF`) is used selectively: primary buttons, active nav items, active filters, focus rings, links, scene nav active indicator, progress bars, status pills.
- It never bleeds into large background areas; it is used for accents and affordances.

**Density:**
- The layout is **moderately spacious**. Rows have adequate vertical padding. Cards breathe.
- Table rows use 16px top/bottom padding; that makes rows comfortable rather than dense.
- The B-roll clip grid is denser (9:16 cards with minimal chrome) to show media.

**Navigation hierarchy:**
- Primary: icon-only fixed sidebar at 76px.
- Secondary: in-page tabs (B-roll: Library / Feedback).
- Tertiary: breadcrumb or back link (scene workspace, Studio project view).

**Button hierarchy:**
1. `.btn-primary` — solid purple, main actions
2. `.btn-secondary` — white with border, secondary/cancel
3. `.btn-ghost` — transparent, low-priority
4. `.btn-danger` — light red, destructive

**Empty states:** Consistently structured: icon (48px, in a rounded square container), heading, description text (capped at 320px wide), primary CTA button.

**Loading states:** Animated shimmer skeletons (Projects table) and `pulse` keyframe opacity animations. No spinners visible in the UI code (the `@keyframes spin` is defined but not referenced in any component file inspected).

**Media treatment:**
- Reference images use `object-fit: cover` with consistent aspect ratios (3:4 for character images, 9:16 for B-roll clips, 4:3 for Studio asset thumbnails).
- Video thumbnails are dark background (`#111113`) to give a cinema feel.

---

## 10. Identified inconsistencies

1. **CSS classes vs. inline styles:** About half the application uses the utility classes defined in `globals.css` (`.btn`, `.card`, `.form-input`, etc.). The other half — especially pages written later (B-roll, Studio) — uses inline `style` props with identical values. The values are consistent; the method is not.

2. **`--bg-surface` vs. inline `#FAFAF8`:** The token `--bg-surface: #FAFAF8` is defined but most components use the hex value inline (`onMouseEnter` table row hover).

3. **Badge padding:** The global `.badge` uses `3px 8px` / radius `20px`, but the status pills inline use `height: 22px; padding: 0 9px; border-radius: 999px` — functionally similar but not the same class.

4. **Input height:** The global `.form-input` uses `padding: 9px 12px` (no explicit height). Most inline inputs use a fixed `height: 36px` or `height: 38px` with `padding: 0 12px`.

5. **Font shorthand vs. individual properties:** New pages use the font shorthand (`font: '700 15px/1.3 Satoshi'`) heavily; older ones use CSS class + inherited font.
