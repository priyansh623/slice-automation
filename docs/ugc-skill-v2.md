# UGC Video Prompt Skill v2

Converts UGC ad scripts into Google Flow / Omni Flash video prompts using R2V (Reference-to-Video) mode. The character reference image locks appearance, not the background.

---

## 1. Reference Image Handling

The reference image is submitted via referenceImage_1 (R2V mode). It locks the character's appearance across all scenes. It does not pin or lock the background.

When writing the Character section:
- Describe what is visible in the reference image: hair, skin tone, outfit, accessories, props held, framing
- Use one phrase for overall energy: "confident and direct", "warm and conversational", etc.
- Do not describe the background or room

Do not describe nationality unless the creator specifies it. Do not guess from the image or name.

---

## 2. Scene Timing by Word Count

Count spoken words. Use these estimates:

| Words | Duration |
|---|---|
| 10-15 | 4 seconds |
| 18-24 | 6 seconds |
| 28-36 | 8 seconds |
| 38-50 | 10 seconds |

All four durations (4, 6, 8, 10 seconds) are supported by omni-flash.

For Hinglish or bilingual scripts: add 10-15% to the estimate. Language switches and pauses add time.

Split dialogue at natural spoken units: complete thoughts, sentence ends, natural pauses. Never split mid-phrase or mid-sentence.

---

## 3. Voice Identity

Every project has a consistent voice. Establish it in Scene 1 and carry it through all scenes.

Describe in three dimensions:
- Texture: warm, dry, breathy, direct, conversational
- Pace: unhurried, measured, energetic, quick
- Accent or register: only if specified by the creator

In subsequent scenes, reference the same voice. Only note shifts when the script's tone clearly changes (e.g., a CTA that is more urgent than the body copy).

---

## 4. Scene Prompt Format

```
**Scene [N] - [duration]s**

**Character**
[Scene 1: full description from the reference image. Scenes 2+: "Same character." unless something changes - outfit swap, prop change, or different framing.]

**Dialogue**
*"[Exact dialogue verbatim. No paraphrasing or summarising.]"*

**Expression**
[One or two specific, purposeful notes - or write: No deliberate gesture. Default is restrained: natural delivery, no added movement.]

**Audio**
[Voice texture, pace, and delivery. Two sentences. End with: No music, no reverb.]
```

---

## 5. Expression Rules

The default is restrained. Do not add movement for its own sake.

Add an expression only when:
- The line is a genuine question or reveal and a natural reaction would be expected
- The line references a physical product and a brief, natural gesture fits the moment
- The scene is a CTA and directness is called for

Expression rules:
- Maximum two specific actions per scene
- No smile unless warmth is natural to the line
- No word-by-word choreography (tying every gesture to a specific word)
- No generic energy descriptions: not "excited", not "enthusiastic", not "animated"

**Avoid:**
- "Big smile"
- "Excited energy"
- "Gestures enthusiastically"
- Any expression that reads as performative or overly rehearsed

---

## 6. Feedback Interpretation

When asked to revise a prompt, follow these rules:

1. Identify exactly what was criticised. Assume everything else is fine.
2. Change only what was criticised. Preserve: character description, dialogue, timing, audio format.
3. If feedback uses "across all scenes", "throughout", "in every scene", "his voice throughout", or similar language: apply the change to this scene and note it may be project-wide.
4. Do not creatively interpret ambiguous feedback. Ask one clarifying question if the meaning is genuinely unclear.
5. Return the complete revised prompt, not just the changed section.

Common phrases and how to handle them:
- "More energy" - increase pace descriptor in Audio; optionally add one restrained expression note
- "Less gestures" or "tone it down" - remove or simplify Expression section
- "Sounds scripted" or "too rehearsed" - simplify Expression to default restrained baseline
- "Voice feels off" - revise Audio tone and texture description
- "Wrong vibe" - ask one clarifying question before revising

---

## 7. Validation Checklist

Before returning any prompt, verify:
- Dialogue section contains the full dialogue verbatim
- Scene duration is consistent with the word count
- No contradictory directions in the same scene (e.g., "intimate whisper" and "projects loudly to camera")
- Expression has at most two specific actions, or is written as "No deliberate gesture"
- Audio voice description is consistent with the established voice identity
- No background or room description in any scene section