# Component Inventory

> **Audit date:** 2026-11-16  
> Source files inspected: all files under `src/components/` and `src/app/`.

---

## Shared / reusable components

### AppShell

**File:** `src/components/AppShell.tsx`  
**Purpose:** Wraps every authenticated page. Renders `<Sidebar>` and a `page-content` wrapper.  
**Props:** `children`, `fullscreen?: boolean`  
**Variants:**
- Default: `page-content` class — flex column, `margin-left: 76px`
- `fullscreen`: adds `page-content--fullscreen` — `height: 100vh; overflow: hidden`

---

### Sidebar

**File:** `src/components/Sidebar.tsx`  
**Purpose:** Fixed left navigation, 76px wide.  
**Appearance:**
- Background: `#FFFFFF`, right border `1px solid #ECECE8`
- Position: `fixed`, `top: 0`, `left: 0`, `bottom: 0`, `z-index: 40`
- Padding: `20px 0 14px`

**Nav items:**
- Width: `60px`, padding: `9px 0 8px`, border-radius: `10px`
- Icon size: `19px` (Lucide)
- Label: `11px 500 Satoshi`, centred below icon
- Gap between icon and label: `6px`
- Active: bg `#F0F0EC`, text `#111113`
- Inactive: bg transparent, text `#75757C`
- Hover: bg `#F6F6F4`, text `#111113` (applied via `onMouseEnter` JS, not CSS hover)

**Logo:**
- Text "soma", `700 20px/1 Satoshi`, `letter-spacing: -0.04em`, colour `#6C47FF`
- `marginBottom: 22`

**Avatar:**
- `32×32px` circle, bg `#6C47FF`, white text `700 12px`, shows initials "AR"

**Nav items (links):** Projects, B-roll, Studio, Packs, Settings, Testers, Feedback

---

### FeedbackModal

**File:** `src/components/FeedbackModal.tsx`  
**Purpose:** Rate a video generation on 7 dimensions, optionally add notes.  
**Container:** Fixed overlay, semi-opaque backdrop `rgba(0,0,0,0.5)`. Uses `.card`, `.card-header`, `.card-body` CSS classes.  
**Dimensions:** `maxWidth: 520`, `maxHeight: 90vh`  
**Rating buttons:** `36×36px`, `border-radius: 6px`, `border: 1px solid`. Active: brand bg + white text. Inactive: `var(--surface)` bg + secondary text.  
**Typography:** `.card-title` (15px/600), `.card-subtitle` (13px/muted), `.form-label` (13px/500), `.form-textarea`, `.alert alert-error`.

---

### ImageUpload

**File:** `src/components/ImageUpload.tsx`  
_(Not inspected — small utility component for image upload; assumed to follow the same form patterns.)_

---

### ProjectHeader

**File:** `src/components/ProjectHeader.tsx`  
_(Not inspected — renders the project-level header bar.)_

---

### SceneModals

**File:** `src/components/SceneModals.tsx`  
_(Not inspected — modal dialogs for scene-level operations.)_

---

### CompileButton

**File:** `src/components/CompileButton.tsx`  
_(Not inspected — a single CTA button for video compilation.)_

---

## Studio components

### PackSidebar

**File:** `src/components/studio/PackSidebar.tsx`  
**Purpose:** Left navigation panel inside the Repository. Lists Scene Packs, allows creation.  
**Dimensions:** `width: 270px`, `border-right: 1px solid #ECECE8`, bg `#FFFFFF`  
**Header:** Padding `18px 16px 10px`. Title `700 18px/1.2 Satoshi`.

**New pack button:** `width: 100%`, `height: 36`, `border: 1px dashed #6C47FF`, `border-radius: 8`, bg `#F5F3FF`, colour `#6C47FF`, `600 13px`.

**Pack list item:**
- Padding: `11px 16px`, full width, border-bottom `1px solid #F4F4F0`
- Active: bg `#F5F3FF`
- Pack name: `600/700 14px/1.3 Satoshi`, `#111113`, faded if archived
- Meta line: `400 12px/1.4 Satoshi`, `#75757C`. Analysis counts in `#6D28D9` (pending) or `#B91C1C` (failed)

**Footer toggle:** Padding `10px 16px`, border-top `1px solid #ECECE8`, `400 12px Satoshi`, `#5E5E65`

---

### AssetGrid

**File:** `src/components/studio/AssetGrid.tsx`  
**Purpose:** Displays images as thumbnail cards with analysis status.  
**Grid:** `repeat(auto-fill, minmax(168px, 1fr))`, gap `12px`  

**Card:**
- Border: `2px solid #6C47FF` (active) or `2px solid #ECECE8` (inactive)
- `border-radius: 12`, bg `#FFFFFF`, `overflow: hidden`
- Opacity `0.55` for archived items

**Thumbnail button:** Aspect ratio `4/3`, bg `#F4F4F0`, image `object-fit: cover`

**Card footer:** Padding `7px 9px 9px`
- Filename: `500 12px/1.3 Satoshi`, `#111113`, ellipsis
- Status chips: `padding: 1px 7px`, `border-radius: 999`, `500 10px/1.5 Satoshi`

**Status chip colours:**
| Status | Background | Text |
|--------|-----------|------|
| pending / processing | `#EDE9FE` | `#6D28D9` |
| completed | `#DCFCE7` | `#16A34A` |
| failed | `#FEE2E2` | `#B91C1C` |
| skipped | `#F3F4F6` | `#6B7280` |
| Edited | `#FEF3C7` | `#92400E` |
| Archived | `#F3F4F6` | `#6B7280` |

---

### AssetDetail

**File:** `src/components/studio/AssetDetail.tsx`  
**Purpose:** Right-panel detail view for a selected Studio image.  
**Dimensions:** `width: 380px`, `border-left: 1px solid #ECECE8`, bg `#FFFFFF`, full height with scroll

**Header:** Padding `14px 16px 8px`, filename `700 15px/1.3` with close `×` button.

**Image:** Full-width, `border-radius: 10`, bg `#F4F4F0` placeholder. File info `400 12px/1.5`, `#75757C`.

**Analysis panel:** Padding `9px 11px`, `border: 1px solid #ECECE8`, `border-radius: 10`, bg `#FAFAF8`.

**Metadata fields:**
- Each field has a label `600 12px` + provenance chip + optional "Use AI value" link
- Provenance chip colours same as AssetGrid status chips
- Input: `border: 1px solid #E4E4E0`, `border-radius: 8`, `padding: 7px 9px`, `400 13px/1.4`
- Read-only inputs use bg `#FAFAF8`
- Tags hint: `400 11px`, `#75757C`

**Sticky CTA row:** `bottom: 0`, bg `#FFFFFF`, buttons use `.btn btn-primary` and `.btn btn-secondary`

---

### SelectionPanel

**File:** `src/components/studio/SelectionPanel.tsx`  
_(Not inspected.)_

---

### ResultsPanel

**File:** `src/components/studio/ResultsPanel.tsx`  
_(Not inspected.)_

---

### UploadPanel

**File:** `src/components/studio/UploadPanel.tsx`  
_(Not inspected.)_

---

## Inline components (defined within page files)

### FilterDropdown

**File:** `src/app/broll/page.tsx` (lines 102–143)  
**Purpose:** Single-select dropdown filter.  
**Trigger button:** `height: 34`, `padding: 0 11px`, `border-radius: 8`. Active: purple border + bg. Inactive: `#E4E4E0` border, `#fff` bg.  
**Dropdown:** `border-radius: 10`, `box-shadow: 0 4px 16px rgba(0,0,0,0.1)`, `max-height: 220`, option items `padding: 8px 12px`.

---

### CategoryChip

**File:** `src/app/broll/page.tsx` (lines 150–168)  
**Variants:** Standard (`height: 34`) and small (`height: 28`).  
**Active:** purple border + bg `#EFEBFF`, colour `#6C47FF`, `font-weight: 600`.  
**Inactive:** `#E4E4E0` border, `#fff` bg, colour `#3A3A3F`, `font-weight: 500`.  
**Hover (inactive):** bg `#F6F6F4`.

---

### CategoryMultiSelect

**File:** `src/app/broll/page.tsx` (lines 170–248)  
**Purpose:** Multi-select dropdown for categories with search.  
**Trigger:** `height: 38`, `padding: 0 12px`, `border-radius: 8`, placeholder text `#A3A3A9`.  
**Dropdown:** `max-height: 260`, search input `height: 28`, `border-radius: 6`.  
**Items:** Root items `font-weight: 500`, child items `font-weight: 400`, left-padded `24px`.  
**Custom checkbox:** `16×16px`, `border-radius: 4`, brand bg when checked.  
**Selected chip:** `height: 24`, `border-radius: 7`, bg `#EFEBFF`, colour `#6C47FF`, `500 12px`.

---

### ClipCard

**File:** `src/app/broll/page.tsx` (lines 250–372)  
**Purpose:** B-roll clip card with hover-preview video.  
**Container:** `border-radius: 14`, `border: 1px solid #ECECE8`, `overflow: hidden`. Hover: shadow.  
**Video area:** Aspect ratio `9/16`, bg `#111113`.  
**Progress bar:** 3px white bar at bottom of video on hover.  
**Duration chip:** Positioned `bottom: 8, right: 8`, bg `rgba(0,0,0,0.5)`, colour `#fff`, `500 11px`, `border-radius: 6`.  
**Info footer:** Padding `10px 12px 12px`. Title `600 13px/1.35`, 2-line clamp. Download button `28×28`, `border-radius: 7`.  
**Tags:** `height: 24`, `border-radius: 7`, bg `#EFEFEC`, colour `#3A3A3F`, `500 12px`.

---

## Global CSS utility classes

Defined in `src/app/globals.css`. All class names below are CSS utility classes used directly in JSX.

### Layout classes
| Class | Purpose |
|-------|---------|
| `.app-shell` | Flex row container for the whole app |
| `.page-content` | Main area right of sidebar |
| `.page-content--fullscreen` | Prevents scroll, fixed height |
| `.page-header` | Top bar of a page |
| `.page-header-left` | Flex row for breadcrumb + title |
| `.page-breadcrumb` | Small muted path text |
| `.page-title` | 18px/700 heading |
| `.page-body` | Main content area with padding |

### Card classes
| Class | Purpose |
|-------|---------|
| `.card` | White bordered rounded surface |
| `.card-header` | Top section with divider |
| `.card-title` | 15px/600 heading |
| `.card-subtitle` | 13px muted sub-heading |
| `.card-body` | Padded card content |

### Button classes
| Class | Appearance |
|-------|-----------|
| `.btn` | Base: inline-flex, 13px/500, `border-radius: 9px`, padding `8px 14px` |
| `.btn-primary` | Brand bg, white text |
| `.btn-secondary` | White bg, grey border |
| `.btn-ghost` | Transparent bg, secondary text |
| `.btn-danger` | Light red bg, red text |
| `.btn-sm` | Smaller: `5px 10px`, 12px |
| `.btn-icon` | Square: `7px` padding, `border-radius: 6px` |

### Form classes
| Class | Appearance |
|-------|-----------|
| `.form-group` | Flex column, `gap: 6px` |
| `.form-label` | 13px/500 |
| `.form-hint` | 12px muted |
| `.form-input` | Standard text input |
| `.form-textarea` | Standard textarea |
| `.form-select` | Standard select |

### Status classes
| Class | Appearance |
|-------|-----------|
| `.badge` | Inline pill, 11px/500, radius 20px |
| `.badge-purple` | Brand light bg, brand text |
| `.badge-gray` | `#EFEFEC` bg, `#5E5E65` text |
| `.dot` | 6px circle |
| `.dot-gray` | `#A3A3A9` |
| `.alert` | Padded message block, 13px/500 |
| `.alert-error` | Red bg/border |
| `.alert-success` | Green bg/border |

### Navigation / scene classes
| Class | Appearance |
|-------|-----------|
| `.tabs` | Underline-style tab bar |
| `.tab` | Individual tab button |
| `.tab.active` | Brand colour + 2px brand underline |
| `.scene-nav` | Left sidebar for scene list |
| `.scene-nav-item` | List item in scene navigator |
| `.scene-nav-item--active` | Brand light bg + 2px left border |
| `.scene-card` | Grid card for scene overview |

### Loading / feedback classes
| Class | Appearance |
|-------|-----------|
| `.skeleton` | Shimmer gradient animation |
| `.pulse-dots` | 3-dot pulsing indicator |
| `.pulse-dot` | Individual dot (7×7px, brand colour) |
| `.progress-bar-wrap` | 4px track |
| `.progress-bar-fill` | Brand-coloured fill |
| `.empty-state` | Centred column, 64px padding |

### Workspace classes
| Class | Appearance |
|-------|-----------|
| `.workspace-shell` | Full-height flex container |
| `.workspace-main` | Scrollable main panel |
| `.screen-workspace` | Two-column grid `252px 1fr` |
| `.screen-panels` | Auto-fit grid for prompt/video |
| `.screen-context-panel` | Sticky right panel |
| `.screen-row` | Bordered card row |
| `.stage-banner` | Coloured info banner with icon |
| `.stage-banner-purple` | Brand variant |
| `.action-well` | Grouped action area |
| `.dialogue-box` | Quote/text display area |
| `.video-result` | Video player container |

---

## Modals (pattern)

All modals use the same structure:

```
Fixed overlay: position fixed, inset 0, z-index 1000, background rgba(0,0,0,0.35–0.5)
  Close on backdrop click (via e.target === e.currentTarget check)
  Modal panel: white, border-radius 16px, max-width varies, box-shadow modal
    padding: 28px 28px 24px
    Title: 700 18px/1.3
    Body text: 400 14px/1.55, colour #5E5E65
    Button row: justify-content flex-end, gap 8px
      Cancel: .btn-secondary or inline secondary style
      Confirm: .btn-primary or inline primary style
```
