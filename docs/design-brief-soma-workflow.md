# Soma Slice: product flow, for the UI/UX redesign

Paste this whole document into Claude Design. It describes what the app does today, screen by screen, with the rules the UI must respect. Where a screen is "existing, unchanged" the behaviour is described but the layout was not touched in recent work.

---

## 1. What the product does

Soma Slice makes short vertical videos (**9:16, 720 x 1280**) from a script.

1. A script is split into **scenes**. Each scene becomes one **Google Flow video clip** (a person speaking the line; the narration is inside the clip).
2. Optionally, **B-roll** is added over scenes: **Generic B-roll** (existing library clips) and **Character B-roll** (a still image where the project's own character replaces the person, then animated into a 5-second clip).
3. Everything is arranged on a **timeline** (Composition), then **compiled** into one finished video, which is reviewed and downloaded.

Users are the Soma content team (a handful of people sharing workspaces). They are not video editors. They want it to feel quick, obvious, and safe around anything that costs money.

### The one rule that shapes the whole UI
**Two steps cost real money. They must never start by accident.**
- Character image personalisation (Grok Imagine 2.0, one image).
- Character image to video (Kling 3.0 Standard, one 5-second video).
Nothing paid starts on opening, revisiting or navigating. Every paid action is a button the person presses, and "Generate all" shows a confirmation with counts first.

---

## 2. Visual language today

- Font: Satoshi (Inter as fallback in mockups). Primary purple `#6C47FF`, light purple fills `#EFEBFF` / `#F5F3FF`.
- Page background `#F6F6F3`, cards white with `#ECECE8` borders, radius 12 to 16.
- Type colours: Flow scenes = purple, Generic B-roll = blue `#3B82F6`, Character B-roll = orange `#C2410C`.
- Status colours: success green `#1F7A4D`, warning amber `#9A6B00`, danger red `#C0392B`.
- Left app sidebar (Projects, B-roll, Studio, Settings, Testers, Feedback) and a 64px project header on every project page.
- Icons: Lucide.

---

## 3. The project header and the seven steps (every project page)

Header, left to right: back arrow, project name, **seven-step stepper**, an action area.

`Script > Breakdown > B-roll > Scenes > Composition > Compile > Review`

- Completed steps show a check and are clickable. The active step is a filled purple number. Future steps are grey.
- Review has no page of its own until a compile exists.
- The action area is page-specific (for example "Continue to Composition" on Scenes, "Go to Compile" on Composition).

---

## 4. Screen by screen

### 4.1 Projects list / New project / Script (existing, unchanged)
- A project has: name, script, master character image, creator description, settings. The master character image is the face used in all Character B-roll.
- New project: enter details, then the script is analysed.

### 4.2 Breakdown (existing, unchanged layout)
- The script is split into scenes, each with its line of dialogue, durations and notes. The person can edit, add and delete scenes.
- **Approving the breakdown** is the gate to the next step. After approval, a project that has not started generating goes to B-roll; a project that already generated goes straight to Scenes.
- Deleted scenes can be restored from a "Deleted scenes" list.

### 4.3 B-roll (step 3, new): landing
Purpose: optionally choose supporting visuals for the script, **each tied to one scene**.
- Title "B-roll", subtitle "Optional. Add supporting visuals to your script, from either library or both."
- A three-step "how it works" strip: **1 Pick B-roll** (choose clips or images that match your script), **2 Choose its scene** (every B-roll plays during one scene of your script), **3 It lands on the timeline** (placed on that scene automatically; you can move it later).
- A summary line: "No B-roll chosen yet. You can skip this step." or "3 B-roll chosen across 2 scenes. Nothing is generated or charged yet."
- **Two big cards**: Add Generic B-roll, Add Character B-roll.
  - Empty: a collage of four sample items, "None selected", button "Browse and select".
  - Filled: the person's real picks fill the collage, each with a purple scene tag ("Scene 3"); the next free slot is a dashed "+ Add" tile; more than four shows "+N more"; the card gets a purple outline and an "Added to your video" badge; the count reads "1 clip across 1 scene"; the button reads "Review and change".
- "Continue to scenes" button (the step can be skipped entirely).

### 4.4 B-roll: Generic picker (library layout)
- Left rail: **the script, scene by scene**; click a scene to see what fits it; a badge shows how many are chosen for it.
- Main area: search box, **category chips** (the library's top-level categories; those that match the script are highlighted with a sparkle), a **"Recommended for your script"** row (matched on the words of the script using the library's own search; says why: "fits: coffee"), then all clips (filtered by category/search). Cards play on hover and show duration and tags.
- Ticking a card opens a **"Which scene is this for?"** dialog: a list of scenes with their dialogue (multi-select; scenes a clip likely fits are hinted, never preselected unless a scene is focused). Nothing is chosen for the person.
- Bottom tray: thumbnails of picks with a scene label and an x, Clear, and the main button ("Add 3 to project").
- A banner explains the focus: "Showing what fits Scene 3 ... Anything you tick will be pre-set to this scene."

### 4.5 B-roll: Character picker (Studio layout)
- Same left script rail and bottom tray.
- Main area: **Scene Pack** sections (a Scene Pack is a folder of still photos of a person in an environment). Packs the script points to come first with a **Recommended** badge (one model call, stored while the script is unchanged); then "Other packs". Each pack has a Select all.
- Tiles are 9:16 images with a checkbox, a code ("PAY-01"), and a status chip when relevant ("Analysing", "Needs review").
- Ticking opens the same scene dialog plus an optional text field: **"What should the character do?"** (used later to write the motion prompt).
- Images load per pack and show "Loading images..." while loading.

### 4.6 Scenes (step 4): the generation screen
Three-column layout: **left list**, **middle workspace**, **right preview**.

**Left list**
- Header "Scenes  3 of 5 approved" with a progress bar, **Generate all scenes** button, **+ Add scene**.
- Scene rows: number, "Scene 1", status chip (Approved / generating / etc.), delete icon.
- Below the scenes: a **Character B-roll** section (person icon, "0 of 2 ready"), a **Generate all B-roll (N)** button (opens a confirmation: "This starts N personalised images and M 5-second videos. Each one is a paid step. Images still wait for your approval before any video is made, and nothing is started twice."), then one row per Character image: thumbnail, "Scene 2 · Character", a one-line status, delete icon (with confirmation).
- Character row statuses: Not started, Starting, Making image, Waiting for the worker (queued for over 90 seconds), Needs approval, Make the video, Animating, Ready, Rejected, Image failed, Video failed, Needs a decision (outcome unknown).

**Flow scene workspace (middle + right)**
- Middle header: "Scene 1", Direction pill, prompt version pills (v1, v2), prev/next arrows. Tabs: **Prompt** and **Requests**.
- Prompt tab: "Write the video prompt" (Claude writes a detailed prompt), editable text, "Generate another video", duration pills (4s, 6s, 8s, 10s), a request-a-change input.
- Right: the generated video player ("Generation 1, Prompt v1"), a strip of earlier generations, and a bottom bar **Approve / Approved / Remove / next**.
- Scenes must each have an **approved** video before the person can continue.

**Character B-roll workspace (when a Character row is selected)**
Same shape as a scene: middle tabs **Image** and **Animation**, right preview, bottom bar.
- Not started: the Scene Pack image, the chosen action text, the button **Make the personalised image** (paid step: Grok Imagine 2.0).
- **Image tab**: two images side by side: **Original** and **With your character**. Right preview shows the personalised image. Bottom bar: **Approve** (only enabled once the image has actually loaded) and **Reject**; after approval: "Image approved" and Withdraw. Rejected or failed: **Make it again**.
- **Animation tab** (locked until the image is approved): an editable **motion prompt**, written automatically by Claude right after approval in Soma's house style (for example `Generate a video where the model is crying softly / no speaking / keep the camera static`). Buttons: Suggest again, Save prompt, **Make the 5-second video** (paid step: Kling 3.0 Standard). Status box: not started, queued, sending, making the video, ready, failed ("Try the video again").
- Right preview plays the finished 5-second clip when ready; bottom bar says "Ready for Composition".
- **Outcome unknown**: if the provider never confirmed a request, a warning appears and a two-step confirmation ("Generate again anyway (could be charged twice)" then "Yes, I accept a possible second charge"). Never retried automatically.
- Header action: **Continue to Composition** (opens when every Flow scene is approved; Character clips are not required and appear in Composition by themselves when ready).

### 4.6a Generation timing the UI must communicate
- Flow video: minutes. Character image: about a minute. Character video: a few minutes.
- Work happens on a background worker, so the UI polls and shows live status. A job can sit "Waiting for the worker" if the worker is down; nothing is charged in that state.

### 4.7 Composition (step 5)
Single full-screen view with **no scrolling**: a centred **9:16 preview** that takes the available height, a **transport bar**, and a **full-width timeline**.
- Transport bar: reset, play/pause, time `00:00.0 / 00:18.0`, a badge **"Auto-arranged from script"** (or "Auto-arranged, edited by you").
- Timeline: ruler with ticks and a red playhead running through all rows; **scene headers** with dashed dividers; lanes: **Generic B-roll** (with a "+" to add a library clip), **Character B-roll**, **Flow scenes** (frames of each scene, "Scene 1 · 6s"). Click the ruler or an empty area to move the playhead.
- B-roll blocks: coloured by type; a small dot shows auto-placed (dashed) vs edited by the person (solid). Drag to move, drag the right edge to change length.
- **Floating toolbar** above a selected clip: **Replace** (library clips only), **Remove**, **Scene** (a menu to move it to another scene). A failed library clip also shows Retry. Delete key removes.
- Notices (compact, at the top): Character videos still being made (with a link to Scenes), clips that did not fit inside their scene, clips whose scene was deleted, clips that need attention.
- Rules the UI must express: B-roll is **silent**; the Flow narration plays underneath; a library clip and a Character clip can overlap in time (different lanes) but two clips in the same lane cannot; a clip cannot run past the end of the video; a scene move keeps the clip in that scene.
- Auto-placement: clips appear automatically inside their chosen scene; the person's edits are never overwritten; removed clips do not come back.

### 4.8 Compile (step 6)
- A compile joins the approved Flow scenes with their narration into one video and draws the B-roll on top. It runs in the background (a few minutes), shows progress, and creates a numbered **version** (v1, v2...). Earlier versions are kept.
- It is blocked with a plain message if any scene is unapproved, any B-roll is still preparing or failed, or a clip sits on a deleted scene. Only one compile runs at a time.
- The timeline is **frozen** at the moment of compiling; later edits do not change a version already made.

### 4.9 Review (step 7)
- Plays the finished vertical video, shows the version, offers Download, and lets the person go back to fix a scene. Failed versions show a reason and a retry.

---

## 5. Concepts and vocabulary

- **Scene**: one Flow clip with its line of script. Order matters.
- **B-roll**: a silent overlay clip placed over a scene. Two kinds: **Generic** (library clip, ready to use) and **Character** (made from a Scene Pack image through two paid steps).
- **Pick**: a chosen item tied to a scene (the same item can be used in several scenes).
- **Auto / edited**: how a clip was placed. Auto clips can be re-arranged by the system; edited ones never are.
- **Version**: one compile result.

## 6. Data and relationships (so the UI makes sense)
- Project has many scenes; each scene has generations (Flow videos), one approved.
- Project has picks (Generic: clip + scene; Character: image + scene + action) saved as soon as chosen, with no cost.
- A Character pick becomes an item with an image step, an approval, a motion prompt and a video step.
- Overlays on the timeline are created from picks: library clips immediately, Character clips only when their video is ready.

## 7. Error, empty and waiting states to design for
- Empty: no B-roll chosen; no Character picks; no scenes; library empty; pack with no images.
- Loading: packs/images loading; recommendations loading ("Finding the Scene Packs your script points to"); clip being prepared.
- Waiting: queued for the worker; generating; compiling.
- Needs the person: image awaiting approval; outcome unknown; clip failed; scene deleted; no free place for a clip.
- Failure with next step: image failed (Make it again), video failed (Try again), compile failed (reason, retry).
- Disabled with a reason: Approve until the image has loaded; Make the video until approved and a prompt exists; Continue until scenes are approved; Generate all when nothing is waiting.

## 8. Known weak spots worth redesigning
1. The Scenes screen carries a lot (scene generation and two kinds of B-roll); statuses are text-heavy. A clearer pipeline view per Character item (Image > Approve > Animate) would help.
2. The Character row statuses are small one-liners; "Needs approval" and "Needs a decision" should stand out.
3. It is not obvious that Generate all is a paid action; the confirmation carries all of that.
4. Moving between B-roll (selection), Scenes (generation) and Composition (arrangement) is a long path; the same B-roll appears in three places. A consistent "B-roll item" visual (thumbnail, scene tag, status) across all three would make it feel like one thing.
5. Composition has no way to preview a Character clip's source image; the preview is an approximation of the final video (timing within a fraction of a second, quality slightly lower than the download).
6. Mobile is not a target; this is a desktop tool used at roughly 1280 x 720 and up.

## 9. Hard constraints for any redesign
- Keep **9:16** everywhere video appears.
- Keep the **seven-step header** and the idea that every step can be revisited.
- Paid steps stay behind an explicit press, with Generate all confirmed.
- Keep approval before video, and the two-step confirmation for "outcome unknown".
- Composition must fit one screen without scrolling.
- Keep Satoshi, the purple primary, and the type colours (purple Flow, blue Generic, orange Character).
