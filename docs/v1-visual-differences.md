# V1 screens against the design ZIP (28 Nov, rechecked after the readiness phase)

Compared by rendering the build with sample data beside the prototype at 1440 x 900. The real app has not been run.
The 76px sidebar is in the build and not in the prototype, so everything sits slightly to the right and scales a little smaller or larger.

## Remaining differences

| Screen | Design | Build | Why |
|---|---|---|---|
| New project | Filled example, image shown | Empty form: "Add image", a hint under a disabled button | Real empty state; not drawn |
| Generating Scene 1 | Shimmer on the character image | Same idea, my own sizing; adds "You can leave this page" | Not compared side by side |
| Scene 1 | Header says "Prompt" only | Adds Prompt / Scene breakdown toggle | Your decision |
| Scene 1 | Opens on 6s | Opens on the recommended length | Behaviour |
| Producing | Percentages | Counts ("2 of 4"), "Not available yet" for Character rows | No real percentage; no provider |
| First cut | Four checklist lines | Two: no "Cuts and transitions", no "silence removed" | Not true yet |
| Make Changes | No play button on the cards | Play button on every card | Real video needs a control |
| Compare takes | "Faster-paced - 6s (shorter)" | "6s - prompt version 1" | The app does not know pacing |
| Edit prompt | Plain headings, no note | Shows the stored prompt text as is; adds "nothing is generated until you approve" | Real data; safety |
| Apply | No confirmation | Confirmation pop-up | Your decision |
| B-rolls | Changes entries have Undo | No Undo | Your decision |
| Add / Replace | Preview strip with labels under a thin bar, hint under it | Labelled blocks; hint sits in the empty preview | Not yet matched |
| Add / Replace | Clip names are short descriptions | Library titles | Real data |
| Upload | One click | Then choose a library category and save | Needed for the clip to be listed |
| Preparing | Four specific steps | Three general steps | The app does not report that detail |
| Updated | Progress ticks at exact scene joins | Ticks from planned scene lengths | Real joins are not returned |
| Export | Progress bar before "exported" | No bar | Approval exports the finished file at once |
| All | No error, loading or empty states | My own, in the design's colours | Not drawn |
| All | Desktop only | Desktop only | Same |

## Added after the first comparison
- A compact notification bar (not in the design) above the screen.
- After export, changed choices are named: "Changes made since then are not in it."
- Add/Replace pop-up (owner's change): tabs Recommended, Generic, Character; the Character tab is the reference repository. No "All" tab and no "Generate Character B-roll" button.
- Custom upload also accepts pictures, as the design says.

## Still incomplete (not visual)
- The app has not run end to end (no local database or sign-in).
- Character B-roll has no provider; its clips cannot be replaced or swapped.
- B-roll selection and silence-removal skills are missing.
- Video upload needs R2 (untested). Picture upload works with local storage. A library category must exist.
- Timeline edits save at once; "Make more changes" does not reverse them.
- The B-roll change list is remembered only in that browser tab.
- Migration 0038 has run only in the in-memory test database.
