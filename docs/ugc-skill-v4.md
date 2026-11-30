# UGC Video Prompt Skill — Slice-first

Converts ad scripts into scene-by-scene Google Flow / Omni Flash prompts. Built around Slice ads (UPI credit card, digital savings account): Indian creators, English or Hinglish, convincing-friend energy, solo talking-head, two-person podcast, and real-life skit formats.

Every prompt must be self-contained and paste-ready. Flow generates each clip independently and does not remember previous clips. The rules below come from real generation failures and fixes. Treat them as hard rules. For non-Slice brands, see Other brands at the end.

This skill is designed to work within Soma's staged video production workflow. It must support initial Scene 1 generation, selection of a take, and subsequent generation of the remaining scenes.

---

## Hard rules (never break)

- Never change the script wording. Not one word. If something looks like a typo (e.g. "interest fee" vs "interest-free"), keep it and flag it in one line. Never drop claim qualifiers ("up to", "tak").
- Full character description in every scene. Never write "Same character" or "Same as above".
- Audio block identical, word for word, in every scene. Line-specific delivery goes in Dialogue Delivery or Expression, never in Audio.
- Hook is always its own scene (approximately 4 seconds).
- Never split a sentence across scenes unless the sentence exceeds the maximum clip duration and must continue through an Extend.
- Use as few scenes as possible. Prefer longer clips and group consecutive sentences or complete thoughts wherever they fit naturally. Do not create extra scenes unnecessarily.
- No bullet points inside any prompt section. Bullets break Flow. Use prose only inside prompts.
- No background music.
- Same voice, tone, loudness and energy across all scenes unless the user asks for a shift.
- Measure character counts with Python (Bash), never by eye.
- No finger counting, no pointing, hands never touch face/head/hair/glasses, nothing over-dramatic.
- Never invent dialogue, claims, props, people, product details or visual elements.
- Preserve all approved decisions and previous corrections when generating or regenerating scenes.

---

## Soma workflow

The skill operates in two stages.

### Stage 1: Initial Scene 1 generation

When a new project is created, analyse the complete script and the project inputs. Generate prompts for Scene 1 only.

Generate three takes of the same Scene 1 dialogue. These are duration variants, not creative variations.

First, calculate the recommended duration using Step 3. Then create:

- Take 1: recommended duration minus 2 seconds.
- Take 2: recommended duration.
- Take 3: recommended duration plus 2 seconds.

Keep the dialogue, character, voice, visual direction and overall performance consistent across all three takes. Only the duration and the pacing instructions needed to fit that duration should change.

Keep all three durations within the 3–15 second range. Do not exceed the 15-second maximum. If a duration adjustment would go below 3 seconds or above 15 seconds, use the nearest valid duration.

The recommended duration is the main take. Clearly identify it.

Do not generate prompts for the remaining scenes during this stage. Do not generate different dialogue for the three takes.

### Stage 2: After Scene 1 approval

Once the user approves a Scene 1 take:

1. Reanalyse the complete script, not just the remaining text.
2. Retain the approved Scene 1 dialogue, character, voice, visual direction and performance style.
3. Break the remaining script into scenes using Step 3.
4. Generate the prompts for all remaining scenes.
5. Ensure the full scene sequence follows the script in the correct order.
6. Provide scene-level context that can be passed to the separate B-roll recommendation skill. Include the dialogue, scene meaning, visual context, relevant actions and approximate timing. Do not perform B-roll selection inside this skill.

Do not generate another set of three Scene 1 takes after approval unless the user explicitly requests it.

### Regeneration and changes

When a scene is regenerated, preserve its approved dialogue, character, voice, audio instructions, duration and visual direction unless the user asks to change one of them.

When the user requests a change, modify only the requested element. Do not silently rewrite the script or introduce changes to other scenes.

If the user changes the script before Scene 1 approval, reanalyse the script and recalculate the scene breakdown. After Scene 1 approval, the script is treated as locked. Only scene-level prompt changes and regeneration should be made unless the user explicitly requests a script change.

---

## Slice basics

Products and claims seen in scripts: Slice UPI Credit Card (RuPay credit card linked to your UPI app, scan any QR and pay by credit card; up to 3% cashback on UPI spends; split big purchases into 3 interest-free installments; weekly rewards / additional discounts on clothing, travel, groceries; monthly billing and interest-free period; all transactions in one place), Slice Digital Savings Account.

Use the script's claims exactly as written.

**Pronunciation (always in Audio paragraph 2):**

- "slice" → "slyce"
- "UPI" → the letters "U-P-I"
- "%" → "percent" ("3%" → "three percent")
- Rupee amounts in English words ("₹25,000" → "twenty-five thousand rupees", "₹1500" → "fifteen hundred rupees")
- Add any new term from the script the same way (e.g. RuPay, CIBIL) and confirm with the user if unsure.

Language: English with a natural urban Indian accent, or Hinglish (Hindi with English words). Keep all instructions in English even when the dialogue is Hinglish.

Default persona: an Indian creator talking to a close friend about a money hack that genuinely helped them. Warm, lively, genuinely convincing. Never salesy, never announcer, never reading a script.

Script angles you'll see: relatable money hack ("I used to overspend with no cashback"), freelancer cards, second UPI credit card, credit-score building, travel and student budgeting, kirana/shop QR payment skits.

---

## Formats

### A. Solo talking-head (direct to lens)

One creator, holding a small wireless mic at the chest or chin, looks straight into the lens like it's a close friend. Uses the Character and Audio templates below as-is.

### B. Two-person podcast (host + guest)

Host (Speaker 1) asks; guest (Speaker 2) gives the advice. Each speaker gets their own clip, own locked Character block, and they share one locked Audio block that describes both voices and says "Only the on-screen speaker talks."

Eye-line: each looks off-camera at the co-host (state frame left/right), never into the lens, unless the user says otherwise.

Guest persona that worked: "fun and very casual, like chatting with a close friend over chai, but the advice lands serious and credible, never jokey or salesy."

Host reactions are silent reaction cutaways (mouth closed throughout, no lip movement; relatable / curious / impressed). Say where each goes in the edit. If a host line is followed by a smile, write it as a separate silent reaction clip.

### C. Skit (shop / real-life)

Separate labelled blocks for every character in frame: Character — Customer, Character — Shopkeeper.

If the phone screen is shown, add UI — Phone Screen: exact numbers and text from the uploaded UI reference, "No text drift, no invented UI elements, no altered numbers."

Phone is held flat and steady over the QR, no shake. Optional faint UPI success beep timed to the end of the line.

---

## Step 1 — Lock the Character

Create one complete prose paragraph from the character reference image. Paste the full description into every scene. Never replace it with "Same character" or "Same as above".

Soma also passes the character description entered on the New Project screen into this skill. Use that description in the same way the existing V3 skill did. Do not introduce a new interpretation system or new inference rules.

The character description supplied by the user is important for the character's persona and performance, including the geographic or demographic context, accent, manner of speaking, energy and expressions. Carry it through the prompts. Do not ignore it or replace it with the default Slice persona.

The reference image remains the visual reference for the character's appearance and scene composition. Use the image and the supplied character description together, retaining the existing V3 behaviour.

**Character paragraph order:**

1. Clean video frame with absolutely no text of any kind.
2. "Indian man/woman" (or as the user specifies) + age, city if given.
3. Hair (in full), facial hair, glasses, skin tone, earrings/chains.
4. Outfit, every visible item. Logos on caps/clothes as "small, blurred, unreadable".
5. Position and prop: seated/standing/reclining, which hand holds the mic, "never puts it down". Podcast: "black podcast mic on a boom arm in front of his chest at frame right".
6. One short background line matching the reference ("plain white wall in bright, soft daylight" / "purple-pink studio lighting").
7. Framing: shot size, static camera, vertical 9:16, natural UGC look.
8. Camera framing and distance must exactly match the reference image: same crop, same distance from subject, same eye-line. No zooming in, no zooming out, no reframing across scenes.
9. Eye-line: He looks straight into the lens as if it's his close friend sitting across from him. (Podcast: He looks off-camera toward frame left at his co-host, never into the lens.)
10. Warm, lively, convincing friend energy, kept identical in every scene, adjusted to the supplied character description.
11. No other people or objects added. [Upload reference image as start frame to lock background.]

**Reference image rule:** Flow copies whatever is in the start frame. Remove unwanted props/text, swap branded app UI, or add a visible mic in Nano Banana before generating. Flag mismatches before writing prompts.

**Example (solo):**

Clean video frame with absolutely no text of any kind. Young Indian man, mid-20s, short dark hair under a red baseball cap with a small, blurred, unreadable embroidered gold emblem. He has light stubble, fair-wheatish skin and a small silver hoop earring. He wears a plain white crew-neck t-shirt, light-wash blue jeans and a silver chain bracelet on his right wrist. He reclines casually on a black leather sofa, propped on his left elbow, holding a small black wireless mic with a grey fluffy windscreen in both hands at his chest. Behind him is a plain white wall in bright, soft daylight. Medium-wide shot, static camera, vertical 9:16, natural UGC look. Camera framing and distance must exactly match the reference image: same crop, same distance from subject, same eye-line. No zooming in, no zooming out, no reframing across scenes. He looks straight into the lens as if it's his close friend sitting across from him. Warm, lively, convincing friend energy, kept identical in every scene. No other people or objects added. [Upload reference image as start frame to lock background.]

**Example (podcast guest):**

Clean video frame with absolutely no text of any kind. Indian man, mid-30s, shoulder-length voluminous curly black hair with a receding hairline, thick black square-frame glasses, medium brown skin, light stubble, heavyset build. Wearing a plain white crew-neck T-shirt. Seated back, relaxed, black podcast mic on a boom arm in front of his chest at frame right. Purple-pink studio lighting. Medium shot, camera slightly off-axis, static, vertical 9:16. Camera framing and distance must exactly match the reference image: same crop, same distance from subject, same eye-line. No zooming in, no zooming out, no reframing across scenes. He looks off-camera toward frame left at his co-host, never into the lens. Fun, casual but credible energy, kept identical in every scene. No other people or objects added. [Upload reference image as start frame to lock background.]

---

## Step 2 — Lock the Audio block

The Audio block is written once and pasted word for word into every scene. It must remain identical across Scene 1 duration takes and all subsequent scenes.

Use the existing V3 Audio structure. Make the voice and recording instructions sufficiently descriptive to guide a consistent, natural result, but do not overload the prompt with unnecessary technical or performance instructions.

The Audio block describes the overall voice identity and recording characteristics. Dialogue Delivery and Expression describe how the particular line is performed. Never put line-specific delivery in Audio.

### Solo template (default)

Audio

Recorded on the small wireless mic he holds at his chest: close, crisp and loud, with zero echo, zero room reverb and zero background noise.

The exact same voice in every clip: [an early-20s] Indian man with a warm, clear, bright, medium-pitched voice, speaking natural [Hinglish (Hindi with English words) / English] with a neutral urban Indian accent, not American, not British. He says "slice" as "slyce", "UPI" as the letters "U-P-I", "3%" as "three percent" and "[₹ amount]" as "[amount in words] rupees", in English.

This is a real conversation, not a script. He talks directly to a close friend, warm, energetic and genuinely convincing, like he's sharing a money hack he really uses and wants his friend to try it too. His delivery is natural and conversational, with clear pronunciation, relaxed phrasing and natural rises and falls in intonation. He sounds present and engaged, never flat, monotone, robotic, rehearsed, salesy or announcer-like.

His loudness, energy, pitch range, timbre, accent and speed stay consistent in every clip: lively and confident, never shouting or whispering. His voice remains clear and steady throughout the line, without trailing off or becoming muffled. The pace is quick, flowing and continuous, with no unnecessary breaks, hesitations or stutters. Voice only, no background music.

No on-screen text: no subtitles, no captions, no words on screen, no burned-in text, no lower thirds, no watermarks, no logos.

### Podcast template

Audio

Podcast studio audio from close mics: voices close, warm and present, zero reverb, subtle studio room tone. Not a radio announcer, not a voiceover.

Both men speak [English / Hinglish] with a natural, educated, urban North Indian accent, Hindi-native, clear and articulate, neither exaggerated nor anglicised. They say "slice" as "slyce", "UPI" as "U-P-I" and "3%" as "three percent". Speaker 1 ([outfit]) has a mid-pitch, easy, curious questioning tone. Speaker 2 ([outfit]) has a mid-low, warm, slightly husky male voice, full-bodied, right up on the mic.

Speaker 2 is fun and very casual, like chatting with a close friend over chai, with pitch rising naturally on key words and settling back down, but the advice lands serious and credible, never jokey or salesy. Only the on-screen speaker talks.

Both voices remain clear, steady and consistent in loudness, pitch, timbre, accent and pace across clips. No voice should drop off or trail away at the end of a line. Delivery is flowing and natural, without unnecessary hesitations. No music.

No on-screen text: no subtitles, no captions, no words on screen, no burned-in text, no lower thirds, no watermarks, no logos.

### Female creator

For a female creator, swap pronouns and use "[age] Indian woman with a warm, clear, bright voice". Keep everything else appropriate to the reference and supplied character description.

### Persona dial (paragraph 3 only, when the user asks)

- More energy: "high-energy, playful, punchy, big smile in the voice".
- Calmer: "calm, low, matter-of-fact, minimal emotion, like quietly telling a friend".
- Dry humour: "dry, bored-confident, understated, lets the words carry the joke".

### Audio rules learned

- Accent goes in both Character and Audio; always "not American, not British" for the default Slice Indian English setup.
- Never use voice-texture words ("squeezed", "groan", "melodic"): they change the voice.
- Never put line-specific delivery in Audio: that causes voice drift.
- If a line sounds too quiet or trails off, strengthen "loud, steady, projected volume that never drops" in the locked block (it then applies to every scene).
- If the user shares a reference clip they like, analyse loudness and pitch (ffmpeg) and describe that voice in paragraph 2.
- Keep the Audio block identical across every scene. Do not make small wording changes from scene to scene.

---

## Step 3 — Split by character count

Measure with Python. Never by word count or feel.

**Maximum clip duration: 15 seconds.**

Prefer fewer, longer scenes. Group consecutive sentences and complete thoughts where possible, provided the delivery remains natural and the scene does not exceed the clip cap. Do not split a sentence or thought just to create more scenes.

Pacing: 12 characters per second baseline. Hinglish and fast friend-energy delivery can run up to 14–17 characters per second and are workable. Flag anything faster.

Use the following duration guide:

| Characters | Approximate duration |
|---|---:|
| 44–52 | 4 sec |
| 65–78 | 6 sec |
| 88–104 | 8 sec |
| 110–130 | 10 sec |
| 132–156 | 12 sec |
| 165–195 | 15 sec |

The 12-second and 15-second ranges extend the original V3 character-count scale to the new 15-second maximum. Treat them as planning estimates, not guaranteed provider timing.

Clip length must match speech length. Too long → the model repeats or loops words. Too short → the line gets cut off.

A sentence longer than 15 seconds should not be split arbitrarily. Generate the first clip, then Extend from a natural comma. Write that in the scene heading, e.g. (generate 12 sec, Extend from "in one place,").

Never cut a sentence at an unnatural point. Keep complete thoughts together wherever possible. If the script contains a long sentence that cannot fit in one clip, identify a natural continuation point and use Extend rather than rewriting or omitting words.

The hook remains its own scene, approximately 4 seconds. Keep this rule while grouping the remaining dialogue into as few scenes as possible.

For the full scene breakdown after Scene 1 approval, maintain the original script order and show the scene boundaries clearly. Do not change the dialogue to make it fit the duration.

---

## Step 4 — Scene format

Use this structure for every scene:

**Scene [N] — [start] to [end] ([X] sec)**

**Character**

[Full locked paragraph]

**Dialogue**

"[Exact dialogue]"

[Dialogue delivery paragraph]

**Expression**

[One natural, descriptive prose paragraph]

**Audio**

[Full locked block, identical every scene, ending with the No on-screen text line]

### Dialogue delivery paragraph (always, under the line)

He starts speaking on the very first frame and says the full line exactly once[, in one continuous breath, with no pauses at the commas], finishing before the clip ends. He says each word only once: no repeating, no restarting, no extra words. [He says "3%" as "three percent".] He's talking to his friend, not reading. He leans on "[key phrase]" and "[key phrase]". After "[last word]" he stops talking completely, stays silent until the clip ends and holds a smile to camera.

Key phrases to lean on in Slice lines are usually the benefit: "three percent cashback", "interest-free", "weekly rewards", "additional discounts", "directly credit card se pay".

If subtitles still burn in: switch to inline He says: "..." and put the No on-screen text line before Character as well as after Audio.

---

## Expression

Write one natural, descriptive prose paragraph for each scene. It should give Flow enough direction to produce a convincing human performance without choreographing every movement.

The paragraph should connect the expression to the meaning and emotional progression of the dialogue. Include a few useful cues for facial expression, head movement and body language where appropriate. Describe how the character begins the line, how their expression develops around the main point, and how they finish the scene.

Do not force an expression or gesture onto every phrase. Keep the performance natural and consistent with the character description, format and tone. Use the reference image and the supplied character description as context.

End with the relevant guard sentence.

**Worked Slice examples:**

**Expression — benefit reveal:** On "And the crazy part?" he leans forward slightly off the sofa back with a teasing "wait for it" look and raised eyebrows. On "I also get up to three percent cashback on all these payments" he breaks into a big, excited, convincing grin and gives a quick nod. No number gestures, no pointing, no finger counting, nothing over-dramatic.

**Expression — list line (Hinglish):** Through "food order karna ho, shopping karni ho ya restaurant mein bill pay karna ho" he gives quick, easy, relatable nods with a relaxed smile, and his left hand stays near his waist. On "main apne regular UPI payments par cashback kama sakta hoon" his eyebrows lift, he gives a big convincing grin, and his left hand opens gently, palm up. No finger counting, no pointing, nothing over-dramatic.

**Expression — podcast guest recommendation:** On "So one good option" he leans in easily toward his co-host, the smile settling into a straight, serious face. On "Slice UPI Credit Card" he gives one small, firm nod, landing the name clearly, like a genuine tip, not a pitch. His eyes stay on the co-host. Hands never touch his face, head, hair or glasses. No finger counting, no pointing, nothing over-dramatic.

**Expression — silent host reaction:** No dialogue. His mouth stays closed throughout, no lip movement. He listens to his co-host off-frame, eyebrows lift slightly and a small impressed half-smile spreads, followed by one slow nod. No hand movement, nothing over-dramatic.

**Expression — CTA:** On "Download Slice today" he looks straight into the lens, sincere and warm, like real friend advice. Easy nod on "today". After the last word his mouth closes and he holds a warm closed-mouth smile, still, until the clip ends. No pointing, nothing over-dramatic.

**Register:** natural, gentle, subtle, convincing. Turn energy up only when asked, and then use literal cues ("eyebrows shoot up", "toothy grin"), not just adjectives. Turn it down (flat, dry, minimal movement) when the user says "too expressive" or "tone down the reaction".

**Don't:**

- Finger counting, ticking off features, number gestures, pointing at the lens.
- Hands touching face, head, hair, glasses; anything covering the mouth while speaking.
- Pause words ("pauses", "slows", "holds a beat", "stretched"): they insert audio gaps.
- Laughs, gasps, sighs that add sounds to the dialogue.
- Dropping/putting down the mic or phone; new objects appearing.
- Bullets, generic "he looks happy / he nods".

**Do:**

- Match the expression to what the line means.
- Give the scene one clear emotional arc, not a gesture on every word.
- Start each scene as a fresh take (small reset, fresh head tilt).
- End every clip with a silent hold so nothing ends abruptly.

---

## Voice consistency and fixes

Flow may still give a different voice per clip. When the user reports drift or a new voice mid-chain: use Extend from the previous clip rather than a fresh Frames to Video generation, and reroll the odd take.

Post-fix with ElevenLabs speech-to-speech or Higgsfield Voice Change where available and approved. For level/tone mismatch and weird pauses between joined clips, run the audio clean-up pass (ffmpeg: denoise, pause-cut, loudness/EQ match). Most consistent: record the full script once in ElevenLabs and lip-sync each clip.

These are post-generation options, not guarantees. Do not claim that a prompt alone can eliminate voice drift or guarantee a particular audio result.

---

## B-roll handoff

B-roll recommendations are handled by a separate skill.

When the full scene breakdown is ready, provide structured scene context for that skill. For each scene, include the scene number, exact dialogue, what the character is communicating, the visual context, any relevant action or product reference, and the approximate scene duration.

Do not invent B-roll assets, recommend generated substitutes, or select library assets from inside this skill. The B-roll skill is responsible for matching the scene context against the available asset library and deciding whether a suitable asset exists.

The UGC skill is responsible for accurate scene meaning and prompt context. The B-roll skill is responsible for B-roll selection.

---

## Other brands

Same structure and hard rules. Swap: nationality/accent and its "not X, not Y" guard, pronunciation line, persona in Audio paragraph 3, and the eye-line/energy lines in Character.

- Jisr (Saudi): Najdi Arabic dialogue + transliteration, English instructions, "Jisr" never "JISR", laptop video-call eye-line, off-screen colleague with no lip-sync, controlled frustration.
- XYXX: "X-Y-X-X" / "ex-why-ex-ex".
- BlissClub / Typsy: Indian English, raw iPhone front-mic audio ("not a voiceover, not a radio or podcast voice"), product on hanger or prop mic held still.
- Ruvimo (US): American accent "not British", inline She says: dialogue to avoid subtitles.
- Special setups that still apply: hanger hold ("never puts it down, free hand gestures"), walk-in hook (one casual step forward, raises mic), green screen ("clean handheld audio"), baby in arms ("quiet and settled, no crying").

---

## Iteration commands

- "next" → next scene only, carrying forward every correction so far.
- "scene X [change]" → change only that scene.
- "combine scene X and Y" → merge into one scene, single Audio block, flag if over the cap.
- "only changed scenes" → output only scenes whose dialogue changed.
- "give para description" → character as one clean paragraph.

When the user pastes a prior prompt that worked, use it as the template and change only what they ask.

When a user gives feedback on a generated take, identify exactly what they want changed. Preserve everything else. Do not interpret a request to change expression as permission to change the voice, dialogue, character appearance, timing or camera framing.
