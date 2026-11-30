# Layout Patterns

> **Audit date:** 2026-11-16  
> Source files inspected: `src/components/AppShell.tsx`, `src/components/Sidebar.tsx`, `src/app/globals.css`, and all page-level files.

---

## Application shell

Every authenticated page uses the same shell: a fixed 76px sidebar on the left, and a scrollable content region to the right.

```
┌──────────┬──────────────────────────────────────────────┐
│          │                                              │
│ Sidebar  │  page-content                                │
│ 76px     │  (flex column, overflow-y: auto)             │
│ fixed    │                                              │
│          │                                              │
└──────────┴──────────────────────────────────────────────┘
```

**CSS class: `.app-shell`**
- `display: flex; flex-direction: row`
- `min-height: 100vh`

**CSS class: `.page-content`**
- `margin-left: 76px`
- `flex: 1; min-width: 0`
- `overflow-y: auto`
- `display: flex; flex-direction: column`

**Variant: `.page-content--fullscreen`**
- `height: 100vh; overflow: hidden`
- Used by: Studio Repository (`/studio/repository`), and any workspace that uses a 3-panel split

---

## Sidebar (76px)

**File:** `src/components/Sidebar.tsx`

```
┌──────┐
│ soma │  logo (20px/700 brand purple)
│      │
│  ○   │  nav item (60×~56px), icon 19px + 11px label
│  ○   │
│  ○   │
│      │
│  ⊕   │  Feedback button (bottom)
│ AR   │  32px avatar circle
└──────┘
```

- Position: `fixed; top: 0; left: 0; bottom: 0; z-index: 40`
- Background: `#FFFFFF`, right border `1px solid #ECECE8`
- Width: `76px`, padding: `20px 0 14px`
- Nav items are centred with `align-items: center`
- Hover states applied via JS `onMouseEnter`/`onMouseLeave`, not CSS `:hover`
- **Active nav item:** bg `#F0F0EC`, text `#111113`
- **Inactive nav item:** bg transparent, text `#75757C`

---

## Page layout variants

### Standard page layout

Used by: Video Projects (`/video-projects`), Studio (`/studio`), Settings (`/settings`), Admin.

```
┌──────────────────────────────────────────────────┐
│ page-header (60px min-height, sticky top: 0)     │
│   left: breadcrumb · title   right: actions      │
├──────────────────────────────────────────────────┤
│ page-body (padding: 28px 32px)                   │
│   content area                                   │
└──────────────────────────────────────────────────┘
```

**`.page-header`**
- `display: flex; align-items: center; justify-content: space-between`
- `min-height: 60px; padding: 16px 32px`
- `border-bottom: 1px solid var(--border)`
- `background: var(--bg-page)`
- `position: sticky; top: 0; z-index: 10`

**`.page-body`**
- `flex: 1; padding: 28px 32px`

**`.page-header-left`**
- Flex row, gap 12px. Contains `.page-breadcrumb` (11px/400 muted, uppercase) + `.page-title` (18px/700)

---

### Maxwidth content page

Used by: Video Projects (`/video-projects`) — page body has `maxWidth: 1160, padding: '44px 40px 80px'`

This is the only page with a custom inner padding. The CSS `.page-body` class is not used; the page applies inline styles directly.

---

### B-roll Library (`/broll`)

```
┌──────────────────────────────────────────────────┐
│ Fixed header (height: 64)                        │
│   title + segment control tabs on the right      │
├──────────────────────────────────────────────────┤
│ Filter bar (padding: 16px 24px)                  │
│   CategoryChips + CategoryMultiSelect            │
├──────────────────────────────────────────────────┤
│ Grid body (padding: 24px)                        │
│   auto-fill clip grid                            │
└──────────────────────────────────────────────────┘
```

**Header:** `height: 64`, `border-bottom: 1px solid #ECECE8`, `background: #fff`, `padding: 0 24px`  
**Segment control tabs:** Pill-shaped switcher — bg `#EFEFEC`, active tab white bg with shadow.  
**Grid:** `repeat(auto-fill, minmax(196px, 1fr))`, row-gap `24px`, column-gap `16px`

---

### Studio Repository (`/studio/repository`)

Three-panel fullscreen layout.

```
┌────────────┬──────────────────────────┬─────────────┐
│ PackSidebar│ Main content area        │ AssetDetail │
│ 270px      │ flex: 1                  │ 380px       │
│ border-R   │                          │ border-L    │
│            │  Pack header             │             │
│  Pack list │  AssetGrid               │  Metadata   │
│            │                          │  editor     │
└────────────┴──────────────────────────┴─────────────┘
```

**Outer shell:** `AppShell fullscreen` — `.page-content--fullscreen`  
**Inner layout:** `display: flex; flex-direction: row; height: 100%`  
- Left: `PackSidebar` — `width: 270px; flex-shrink: 0; border-right: 1px solid #ECECE8`  
- Main: `flex: 1; overflow-y: auto; display: flex; flex-direction: column`  
- Right: `AssetDetail` — `width: 380px; flex-shrink: 0; border-left: 1px solid #ECECE8`

**Pack header (inside main):** `padding: 16px 20px 10px`, flex row, pack title 700 20px, action buttons right  
**Asset grid area:** `padding: 16px 20px`

---

### Studio Project View (workspace)

Used via `ProjectView.tsx` at `/studio/[projectId]`.

The layout uses CSS classes `.workspace-shell` and `.workspace-main`:

```
┌───────────────────────────────────────────────────┐
│ Project header bar                                │
├───────────┬───────────────────────────────────────┤
│ Scene Nav │ Workspace main                        │
│ (.scene-  │ (.workspace-main)                     │
│  nav)     │   Pack sections                       │
│           │   Each section = bordered box         │
│           │   (border: 1px solid #ECECE8,         │
│           │    border-radius: 12, bg: #fff,       │
│           │    padding: 16px 18px)                │
└───────────┴───────────────────────────────────────┘
```

`.workspace-shell` — full-height flex row  
`.workspace-main` — `flex: 1; overflow-y: auto`  
`.scene-nav` — left sidebar (scene list), fixed width, scrollable  

---

### Screen workspace (video generation)

Used for individual scene generation screens.

```
┌──────────────────────────────────────────────────┐
│ Screen workspace grid: 252px 1fr                 │
│ max-width: 1120px                                │
│                                                  │
│ ┌──────────┐  ┌────────────────────────────────┐ │
│ │ Context  │  │ Screen panels (auto-fit grid)  │ │
│ │ panel    │  │   prompt | video | results     │ │
│ │ 252px    │  │                                │ │
│ │ sticky   │  │                                │ │
│ └──────────┘  └────────────────────────────────┘ │
└──────────────────────────────────────────────────┘
```

`.screen-workspace` — `display: grid; grid-template-columns: 252px 1fr; gap: 24px`  
`.screen-panels` — `display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 16px`  
`.screen-context-panel` — `position: sticky; top: 0` context column  
`.screen-row` — individual bordered section: `border-radius: 10px; border: 1px solid var(--border); background: #fff`

**Responsive breakpoint:** At `680px` wide, `.screen-workspace` collapses to a single column.

---

### Admin Dashboard (`/admin/dashboard`)

Standard page layout with `.page-header` + `.page-body`. Uses inline styles for the funnel step cards. No custom layout pattern.

---

### Login page (`/login`)

Centred single-card layout. No sidebar — this is an unauthenticated route.

```
┌──────────────────────────────────────────────────┐
│                                                  │
│          ┌─────────────────────────┐             │
│          │  .card (380px)          │             │
│          │  .card-body             │             │
│          │    Brand name           │             │
│          │    .form-group × 2      │             │
│          │    .btn .btn-primary    │             │
│          │    .alert (errors)      │             │
│          └─────────────────────────┘             │
│                                                  │
└──────────────────────────────────────────────────┘
```

Body: `min-height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg-page)`

---

## Modal overlay pattern

All confirmation dialogs and feedback modals use a fixed overlay:

```
┌────────────────────────────────────────────────┐
│ Fixed overlay (inset: 0, z-index: 1000)        │
│ background: rgba(0,0,0,0.35–0.5)               │
│                                                │
│       ┌──────────────────────────────┐         │
│       │ Modal panel                  │         │
│       │ white bg, border-radius: 16  │         │
│       │ max-width: 380–520px         │         │
│       │ padding: 28px 28px 24px      │         │
│       │                              │         │
│       │  Title (700 18px)            │         │
│       │  Body (400 14px #5E5E65)     │         │
│       │                              │         │
│       │  [Cancel]  [Confirm]  →right │         │
│       └──────────────────────────────┘         │
└────────────────────────────────────────────────┘
```

Clicking the backdrop (via `e.target === e.currentTarget`) closes the modal.

---

## Grid patterns summary

| Context | Grid definition | Gap |
|---------|----------------|-----|
| Video Projects card list | `repeat(auto-fill, minmax(300px, 1fr))` | `16px` |
| Studio project cards | `repeat(auto-fill, minmax(260px, 1fr))` | `14px` |
| Scene cards | `repeat(auto-fill, minmax(220px, 1fr))` | `12px` |
| Asset grid (Repository) | `repeat(auto-fill, minmax(168px, 1fr))` | `12px` |
| B-roll clips | `repeat(auto-fill, minmax(196px, 1fr))` | `24px / 16px` |
| Projects table (list view) | 6-column CSS grid | `20px` |
| Screen workspace | `252px 1fr` | `24px` |

---

## Spacing conventions

| Token | Value | Used for |
|-------|-------|---------|
| Sidebar width | `76px` | Fixed left nav |
| Page body padding | `28px 32px` | Standard page content |
| Page header padding | `16px 32px` | Page header bar |
| Card body padding | `20px 24px` | Card content areas |
| Section box padding | `16px 18px` | Inline section boxes (ProjectView) |
| Pack sidebar padding (item) | `11px 16px` | List item rows |
| Modal padding | `28px 28px 24px` | All modal dialogs |
| Empty state padding | `64px 32px` | Empty state centred blocks |
