# Visual Reference Index

> **Audit date:** 2026-11-16  
> This file lists every route in the application and the screenshots that would be most useful for a designer or developer to capture before beginning work on a new feature.

---

## How to capture screenshots

1. Run `npm run dev` and sign in.
2. Use the browser's device toolbar at **1440×900** (desktop baseline).
3. Capture at **1× pixel density** for layout reference; **2×** (Retina) for typography detail.
4. Name each file `<route-slug>--<state>.png`, e.g. `video-projects--empty.png`.

---

## Route index

### `/login`

**Purpose:** Unauthenticated entry point.

| Screenshot | What to show |
|-----------|-------------|
| `login--default.png` | The centred card, brand name, two inputs, sign-in button |
| `login--error.png` | The `.alert .alert-error` block visible beneath the form |

---

### `/video-projects`

**Purpose:** Main project list. The most-visited page.

| Screenshot | What to show |
|-----------|-------------|
| `video-projects--populated.png` | Full list with ~5 projects, all 6 table columns visible |
| `video-projects--empty.png` | The `.empty-state` block (empty page copy + CTA button) |
| `video-projects--loading.png` | Skeleton shimmer rows |
| `video-projects--status-badges.png` | Close-up of the status pill column showing all status variants: `created`, `breakdown`, `generating`, `approving`, `compile_video`, `review`, `completed`, `failed` |
| `video-projects--delete-modal.png` | The delete confirmation modal centred over the page |

---

### `/video-projects/[id]` (Project detail)

**Purpose:** Per-project workspace with scene list and generation panels.

| Screenshot | What to show |
|-----------|-------------|
| `project-detail--overview.png` | The screen workspace grid (`252px 1fr`), context panel + scene panels |
| `project-detail--scene-nav.png` | Left `.scene-nav` sidebar with active and inactive scene items |
| `project-detail--stage-banner.png` | The `.stage-banner` or `.stage-banner-purple` info block |
| `project-detail--video-result.png` | A completed `.video-result` section with the video player |
| `project-detail--generating.png` | The `.pulse-dots` loading state inside a generation card |
| `project-detail--prompt-panel.png` | The `.action-well` prompt input area |

---

### `/broll`

**Purpose:** B-roll clip library with filtering.

| Screenshot | What to show |
|-----------|-------------|
| `broll--grid-populated.png` | The full page — header + filter bar + clip grid |
| `broll--clip-card-hover.png` | A single ClipCard with the video visible and duration chip |
| `broll--filter-bar.png` | Filter chips row: some active (purple), some inactive |
| `broll--category-dropdown-open.png` | CategoryMultiSelect dropdown open with checkboxes and search |
| `broll--empty.png` | No results state |
| `broll--tabs.png` | Segment control tab switcher close-up |

---

### `/studio`

**Purpose:** Studio project list (Character B-roll Studio).

| Screenshot | What to show |
|-----------|-------------|
| `studio--populated.png` | Grid of studio project cards |
| `studio--empty.png` | Empty state |
| `studio--project-card.png` | Close-up of one card: 54×72 character thumbnail, title, stats |

---

### `/studio/[projectId]` (Studio Project View)

**Purpose:** Per-project workspace with pack list, recommendations, and scene assignments.

| Screenshot | What to show |
|-----------|-------------|
| `studio-project--overview.png` | Full workspace: `.workspace-shell` with `.scene-nav` + main area |
| `studio-project--pack-section.png` | One pack section box (border-radius: 12, border: 1px solid #ECECE8) |
| `studio-project--recommendation-item.png` | A single recommendation row with checkbox, thumbnail, metadata |
| `studio-project--pack-chips.png` | The pill chips (border-radius: 999px) showing assigned packs on a clip |
| `studio-project--scene-nav.png` | The left scene navigator with `.scene-nav-item--active` highlighted |

---

### `/studio/repository`

**Purpose:** 3-panel fullscreen layout for the Scene Pack Repository.

| Screenshot | What to show |
|-----------|-------------|
| `repository--3panel.png` | Full width: PackSidebar (270px) + asset grid + empty detail panel |
| `repository--pack-sidebar.png` | PackSidebar close-up: active pack (bg #F5F3FF), new-pack dashed button |
| `repository--asset-grid.png` | AssetGrid with mixed analysis states (pending, completed, failed) |
| `repository--asset-selected.png` | An asset card with the 2px brand border active |
| `repository--asset-detail.png` | AssetDetail panel open: image, analysis status, metadata fields with provenance chips |
| `repository--provenance-chips.png` | Close-up of the three chip states: Edited (amber), AI (purple), Empty (grey) |
| `repository--new-pack-flow.png` | The new pack button clicked / modal if one exists |

---

### `/admin/dashboard`

**Purpose:** Admin analytics dashboard.

| Screenshot | What to show |
|-----------|-------------|
| `admin-dashboard--funnel.png` | The funnel step cards with their colour-coded status badges |
| `admin-dashboard--stats.png` | The numeric summary row |

---

### `/settings` (or `/admin/settings`)

**Purpose:** Application settings.

| Screenshot | What to show |
|-----------|-------------|
| `settings--default.png` | Settings page with form fields using `.form-group` / `.form-input` classes |

---

## Component-level close-ups to capture

These are cross-route UI elements whose detail is not visible at full-page zoom.

| Screenshot | What to show |
|-----------|-------------|
| `components--sidebar.png` | Sidebar at full height, all nav items |
| `components--sidebar-active.png` | Nav item with active state (bg #F0F0EC) |
| `components--buttons-all.png` | All `.btn` variants side by side: primary, secondary, ghost, danger, sm, icon |
| `components--badges.png` | `.badge-purple` and `.badge-gray` |
| `components--form-states.png` | Input default, focused (purple ring), disabled |
| `components--tabs.png` | `.tabs` with one `.tab.active` |
| `components--skeleton.png` | `.skeleton` shimmer animation (use a screenshot in the first frame) |
| `components--empty-state.png` | `.empty-state` block |
| `components--alert-error.png` | `.alert .alert-error` |
| `components--alert-success.png` | `.alert .alert-success` |
| `components--modal.png` | A confirmation modal (delete project dialog from `/video-projects`) |
| `components--feedback-modal.png` | FeedbackModal open with star rating row visible |
| `components--progress-bar.png` | `.progress-bar-wrap` + `.progress-bar-fill` at ~60% |

---

## Typography reference

A standalone typography specimen page does not exist in the app. The best place to observe the full type scale is:

- **Logo:** Sidebar — `soma` text
- **H1 / page title:** Video Projects page heading (`font: 700 30px/1.1`)
- **Card titles / section headings:** Studio project cards
- **Body copy:** Admin dashboard paragraph text
- **Small labels / muted text:** Table column headers, form hints, timestamps
- **Uppercase micro labels:** Some badge variants and nav labels
- **Font specimen (all weights):** Create a temporary `/typography` route or view the `@font-face` declarations in `src/app/globals.css:2–29` and render each `font-weight` (400/500/700/900) with a pangram.
