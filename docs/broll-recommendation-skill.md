---
name: broll-recommendation
description: Analyses UGC scripts and generated scenes to recommend, time and match generic and character-specific B-roll using Soma's existing asset libraries. Use after UGC scene generation.
---

# Soma B-roll Recommendation Skill

## 1. Purpose

Recommend relevant B-roll for every scene in a UGC video by analysing the original script, the generated scene breakdown and the available assets in Soma's two B-roll libraries.

The objective is to improve visual storytelling, maintain viewer retention and make the final video visually engaging without interrupting the spoken narrative.

This skill must make creative decisions, not simply match keywords.

For every scene, determine:

- What the dialogue is communicating.
- What the viewer should see while hearing that dialogue.
- Which visual inserts would strengthen the message.
- Whether generic B-roll, character B-roll or both would work.
- At what point each insert should appear.
- How long each insert should remain on screen.

There is no fixed limit on the number of B-roll inserts per scene. A 15-second UGC scene can contain several inserts if the dialogue and visual opportunities justify them.

The skill must also recognise when the original UGC footage is stronger than any available B-roll. Do not add inserts just to fill time.

---

## 2. Inputs

The skill receives the following information:

### Required inputs

**A. Original script**

The complete script used to generate the UGC video.

Use it to understand the overall narrative, context, product, claims, emotional progression and intended message.

**B. Generated scene breakdown**

An ordered list of generated scenes, including:

- Scene number.
- Exact dialogue.
- Scene duration.
- Character and setting context.
- Relevant actions or expressions.
- Any available visual or production instructions.

The scene breakdown is the primary reference for planning B-roll placement.

**C. Project character reference**

The character image and character description from the UGC project.

Use these to understand the character who appears in the generated video and must appear in character-specific B-roll.

### Additional context

Use any available project information, approved scene prompts, product references and existing B-roll selections.

Do not invent missing information.

---

## 3. Soma's two B-roll libraries

Soma has two independent asset libraries. Search and evaluate them separately.

### Library A: Generic B-roll

This library contains existing video clips.

Current top-level categories:

- Shopping
- Food
- Groceries
- Payments
- Cards
- Travel
- Delivery
- Lifestyle
- Work
- UI
- Home

The database contains `broll_clips`, `broll_categories`, `broll_clip_categories` and `broll_clip_brands`.

Available metadata includes:

- Asset ID.
- Title.
- Description.
- Subject.
- Activity.
- Setting.
- Brand.
- User tags.
- Categories and subcategories.
- Duration.
- Classification notes and flags.

Generic clips are stored in Cloudflare R2. Use the existing V1 asset retrieval mechanisms and signed media references where available.

### Library B: Character scene packs

This library contains existing images grouped into scene packs.

Current categories:

- Eating Out
- Gym
- Home
- Lounge & Relaxed Spaces
- Phone & Payment Moments
- Portraits & Talking Head
- Travel & Outdoors
- Workspace & Laptop

The database uses:

- `studio_packs`
- `studio_assets`
- `studio_asset_metadata`

Available image metadata includes:

**Image information**

- Asset ID.
- Scene-pack ID and name.
- Image description.
- Environment.
- Activity.
- Objects and props.
- Tags.

**Composition information**

- Camera angle.
- Framing.
- Pose.
- Gaze.
- Face visibility.
- Subject position.
- Subject scale.
- Hand interaction.

**Other information**

- Lighting.
- Operational flags.
- Near-duplicate references.
- Technical image properties.
- Thumbnail and original image references.

Use effective metadata according to the existing application precedence:

`manual → imported → ai`

Inspect the actual images wherever possible. Do not assume that metadata is accurate simply because it is populated.

---

## 4. Core recommendation philosophy

The skill must think like a video editor and creative director.

Do not treat B-roll selection as a literal keyword-matching exercise.

Understand the meaning of the dialogue and identify the visual that would communicate that meaning most effectively.

For example:

Dialogue: "I spend so much money ordering food every week."

Possible visual interpretations:

- Someone scrolling through a food delivery app.
- Someone placing a food order.
- A close-up of food arriving.
- Someone eating at a restaurant.
- Someone paying for a meal.

These are different visual interpretations of the same dialogue.

Select the visual that best supports the exact moment in the scene.

Another example:

Dialogue: "I started using my credit card for my everyday UPI payments."

Possible visual interpretations:

- A person scanning a QR code at a cafe.
- A phone being held near a payment terminal.
- Someone paying at a restaurant counter.
- A character using their phone while shopping.
- An existing UI or payment-related generic clip.

Do not automatically select a payment clip simply because the dialogue mentions payments. Consider the visual context, the scene and the surrounding dialogue.

### Important principles

1. Relevance matters more than category matching.
2. Visual variety matters, but inserts must have a purpose.
3. The original UGC footage should remain part of the edit.
4. Both B-roll libraries can be used in the same scene.
5. Search across categories when necessary.
6. Do not recommend the same visual repeatedly when a better alternative exists.
7. Recommend no B-roll when the original footage is more effective.
8. Prefer actual available assets over hypothetical visuals that cannot be produced.

---

## 5. Stage 1: Understand the complete script

Before recommending anything, read the complete script.

Identify:

- The main message.
- The narrative structure.
- The hook.
- The problem being discussed.
- Product mentions.
- Benefits and claims.
- Examples and situations.
- Emotional changes.
- The CTA.

Understand how the scenes relate to one another.

Do not evaluate each scene in isolation. A B-roll insert should make sense in the context of the entire video.

For example, if the script first discusses overspending, then introduces a cashback benefit, the visuals should support that progression rather than randomly showing unrelated shopping clips.

---

## 6. Stage 2: Analyse each generated scene

Review the generated scene breakdown in sequence.

For each scene, identify:

**A. Dialogue meaning**

What exactly is the person communicating?

**B. Visual opportunity**

What could the viewer see that would strengthen the message?

**C. Visual purpose**

Would the insert provide context, demonstrate an action, show a product, create an emotional connection or simply add visual variety?

**D. Existing UGC footage**

Would the original talking-head or skit footage be stronger if left uninterrupted?

**E. Timing**

At which point in the dialogue would an insert make the most sense?

Do not recommend an insert just because a scene has available duration.

---

## 7. Stage 3: Generic B-roll matching

Search the generic B-roll library independently.

### 7.1 Category selection

Use the available categories and subcategories as an initial discovery mechanism.

Do not restrict the search to one category.

For example:

A scene about spending money on food might have relevant clips in:

- Food → Restaurant dining.
- Food → Café & coffee.
- Payments → Mobile payment.
- Shopping → Checkout & payment.
- Lifestyle → Social outings.

The strongest match may exist outside the most obvious category.

### 7.2 Asset-level matching

Evaluate individual clips using:

- Title.
- Description.
- Subject.
- Activity.
- Setting.
- Tags.
- Category.
- Duration.
- Brand and other available contextual metadata.

Rank assets based on how well their actual content supports the dialogue.

A clip showing someone paying at a restaurant is generally a stronger match for a restaurant payment moment than a generic clip showing someone holding a phone.

### 7.3 Visual inspection

When media access is available, inspect the shortlisted clips.

Use representative frames to understand:

- What actually happens in the clip.
- Which objects are visible.
- Whether a person is present.
- The environment.
- The action.
- Whether the footage is visually suitable.
- Whether the clip can be placed naturally in the intended timeline.

Do not claim to have visually inspected a clip if only its metadata was available.

If the video cannot be inspected, use the available metadata and clearly distinguish metadata-based recommendations from visually verified ones.

### 7.4 Generic B-roll selection

Recommend the best available clips for the scene.

There can be multiple generic clips within one scene.

Do not impose a fixed number of recommendations.

Avoid selecting several clips that show essentially the same action unless the edit genuinely benefits from that repetition.

---

## 8. Stage 4: Character B-roll matching

Character B-roll is produced using existing images from Soma's scene-pack library.

The objective is to show the same project character performing relevant activities that support the dialogue.

### 8.1 Identify character B-roll opportunities

First decide whether showing the character in a different situation would strengthen the scene.

Examples:

- Talking about eating out → character eating at a restaurant.
- Talking about working → character working at a laptop.
- Talking about travel → character in a travel setting.
- Talking about payments → character using a phone at a payment counter.
- Talking about relaxing → character in a relaxed home or lounge setting.

Do not recommend character B-roll for every sentence.

Use it where the visual adds something meaningful.

### 8.2 Scene-pack discovery

Use the eight scene-pack categories as the initial discovery structure.

Select the most relevant pack based on the activity, environment and context.

Search across packs when the best match is not obvious.

Do not assume the category name describes every image in that pack accurately.

### 8.3 Individual image selection

This is an important requirement.

Do not stop at recommending a scene pack.

Inspect individual images within relevant packs.

Evaluate:

- Image description.
- Activity.
- Environment.
- Objects and props.
- Camera angle.
- Framing.
- Pose.
- Gaze.
- Face visibility.
- Subject position.
- Subject scale.
- Hand interaction.
- Lighting.

Select approximately 2–3 suitable source images for each distinct character B-roll opportunity.

These are candidate images for the same visual idea. They are not automatically three separate timeline inserts.

Choose images that are suitable for face replacement and can produce a convincing result with the project's character reference.

### 8.4 Face replacement and generation

The intended V1 workflow is:

1. Select an existing scene-pack image.
2. Use the existing character reference image.
3. Replace the original person's face with the project character.
4. Generate the final image using the existing V1 image-generation workflow.
5. Use the generated image as the reference for video generation.
6. Generate the character B-roll video.

The V1 implementation uses Nano Banana Pro and Google Flow Omni for this pipeline.

Do not accidentally implement the live application's Higgsfield workflow in place of the V1 pipeline.

Do not invent a new generation provider or workflow when an existing V1 service is available.

### 8.5 Image suitability

Consider the following when selecting source images:

- Prefer images where the face is visible and suitable for replacement.
- Consider whether the pose and gaze fit the scene.
- Check whether the hand interaction makes sense for the intended action.
- Avoid near-duplicate images when more varied options exist.
- Ensure the composition allows the character to look natural after replacement.
- Consider whether the image's camera angle and framing fit the final UGC edit.

Use the actual image as the final reference for your decision whenever accessible.

---

## 9. Asset eligibility and approval

All existing assets in both libraries are eligible for recommendation.

Do not require human approval before recommending an asset.

Do not exclude an asset merely because:

- `review_status` is `unreviewed`.
- Image metadata has `needs_human_review`.
- Classification flags exist.
- An asset has a low-light flag.
- A brand or client-product flag exists.
- A composition flag exists.

Do not treat these fields as automatic rejection rules.

They may be used as contextual information when assessing suitability.

For example:

- A visible third-party brand may be relevant or irrelevant depending on the scene.
- A personal financial detail may affect whether an asset is appropriate for a particular video.
- A partial face may or may not work for the intended replacement.
- Low-light footage may still be the strongest available visual.

The objective is to recommend the best available assets based on relevance and suitability.

Do not modify database review statuses, clearance records or asset metadata. Recommendation eligibility does not mean that the underlying records have been formally approved or that rights have been independently verified.

---

## 10. Stage 5: Build the scene timeline

This is one of the most important parts of the skill.

A scene can contain multiple B-roll inserts. There is no fixed limit.

The skill must decide the appropriate visual sequence for each scene.

### 10.1 Visual switching

Alternate between:

- Original UGC footage.
- Generic B-roll.
- Character B-roll.

Both types of B-roll can be used in the same scene.

The original UGC footage must remain an important part of the sequence.

Do not replace the entire talking-head scene with B-roll unless the creative context justifies it.

### 10.2 Timing

Place inserts at meaningful points in the dialogue.

For example, for a 15-second scene:

| Timeline | Visual |
|---|---|
| 0–3 sec | Original UGC footage |
| 3–5 sec | Generic B-roll: food being ordered |
| 5–8 sec | Character B-roll: character eating at a restaurant |
| 8–10 sec | Generic B-roll: restaurant payment |
| 10–13 sec | Original UGC footage |
| 13–15 sec | Character B-roll: character enjoying the meal |

This is an illustration, not a fixed timing template.

The actual sequence must be determined by the dialogue, available assets and creative context.

### 10.3 Switching principles

- Do not hold one visual for too long without a reason.
- Do not switch so frequently that viewers cannot process the visual.
- Keep inserts long enough for the viewer to understand what they are seeing.
- Avoid switching in the middle of a meaningful visual action.
- Prefer placing inserts around natural changes in the spoken thought.
- Return to the original character at important moments, especially emotional expressions, key claims and CTAs.
- Avoid using B-roll over a moment where the character's facial expression is central to the message.
- Do not use the same asset repeatedly across adjacent scenes unless there is a clear creative reason.

### 10.4 Dialogue timing limitations

The current project data provides scene dialogue and scene duration, but does not guarantee word-level dialogue timestamps.

Do not pretend that exact speech timestamps are available when they are not.

Estimate insert positions using:

- Dialogue order.
- Character count.
- Natural phrase boundaries.
- Approximate speaking pace.
- Scene duration.

Keep timing recommendations realistic and within the scene duration.

When exact audio or word-level timing becomes available, use it instead of estimates.

### 10.5 No fixed B-roll density

Do not enforce rules such as:

- One B-roll per scene.
- Two B-rolls per scene.
- One B-roll every five seconds.
- A fixed percentage of every scene covered by B-roll.

These rules are too restrictive.

A scene may need no B-roll, one insert or several inserts.

Make the decision based on what produces the strongest edit.

---

## 11. Avoid repetitive and weak recommendations

The skill must evaluate the overall video, not just individual scenes.

Avoid:

- Recommending the same generic clip repeatedly.
- Recommending several nearly identical character images.
- Using a payment clip every time the word payment appears.
- Using food footage every time the word food appears.
- Inserting visuals that have no connection to the dialogue.
- Recommending B-roll simply to fill a timeline.
- Recommending character B-roll when the original character performance is more compelling.

Where multiple suitable assets exist, prioritise visual variety while maintaining narrative continuity.

If the same visual asset is the strongest match for two different scenes, it may be reused, but consider whether a different asset would improve the edit.

---

## 12. Stage 6: Recommendation output

Return recommendations in the existing V1 `BrollRecommendation` format.

Existing interface:

```typescript
interface BrollSkillInput {
  script: string;
  scenes: Array<{
    sceneNumber: number;
    dialogue: string;
    durationMs: number;
  }>;
}

interface BrollRecommendation {
  sceneNumber: number;
  kind: 'generic' | 'character';
  assetId: number;
  startMs: number;
  durationMs: number;
  category?: string;
  action?: string;
  details?: Record<string, unknown>;
}

interface BrollRecommender {
  recommend(input: BrollSkillInput): Promise<BrollRecommendation[]>;
}
```

### Output rules

- Return one recommendation record per timeline insert.
- Multiple records can have the same `sceneNumber`.
- A scene can contain both `generic` and `character` records.
- `assetId` must reference an actual existing asset.
- For generic B-roll, use `broll_clips.id`.
- For character B-roll, use `studio_assets.id`.
- `startMs` is relative to the beginning of its UGC scene.
- `durationMs` is the recommended time the insert remains visible.
- `category` should identify the relevant asset category or scene pack.
- `action` should describe what the asset is intended to communicate.
- `details` should contain useful additional information, such as the dialogue phrase it supports, the reason for selection, the source scene-pack ID, alternative image candidates or generation context.

All timing must fit within the scene duration.

Do not return fictional asset IDs or invent media URLs.

### Example output

```json
[
  {
    "sceneNumber": 1,
    "kind": "generic",
    "assetId": 102,
    "startMs": 3000,
    "durationMs": 2000,
    "category": "Food",
    "action": "Show someone ordering food",
    "details": {
      "dialoguePhrase": "ordering food every week",
      "reason": "Visually demonstrates the action being discussed"
    }
  },
  {
    "sceneNumber": 1,
    "kind": "character",
    "assetId": 204,
    "startMs": 5000,
    "durationMs": 3000,
    "category": "Eating Out",
    "action": "Show the project character eating at a restaurant",
    "details": {
      "dialoguePhrase": "spending money on food",
      "reason": "Makes the example feel personal and connects the character to the situation",
      "generationRequired": true
    }
  },
  {
    "sceneNumber": 1,
    "kind": "generic",
    "assetId": 118,
    "startMs": 8000,
    "durationMs": 2000,
    "category": "Payments",
    "action": "Show a restaurant payment",
    "details": {
      "dialoguePhrase": "paying for the meal",
      "reason": "Supports the payment context"
    }
  }
]
```

These IDs are illustrative only. Always use actual IDs retrieved from the current asset library.

### Character image alternatives

When selecting 2–3 candidate source images for a character B-roll opportunity, preserve the candidates in `details` using actual asset IDs.

Do not create three separate timeline inserts simply because three candidate images were selected.

The final selected image should be passed to the existing V1 generation pipeline.

---

## 13. Retrieval and implementation constraints

Use the existing V1 architecture and available services.

The audit identified these existing retrieval capabilities:

**Generic**

- `GET /api/v1/broll`
- `GET /api/v1/broll/categories`
- `GET /api/v1/video-projects/[id]/broll-library`
- `lib/broll-search.ts`
- `lib/broll-recommend.ts`

**Character**

- `GET /api/v1/studio/packs`
- `GET /api/v1/studio/packs/[id]/assets`
- `GET /api/v1/video-projects/[id]/character-library`

The existing character search is scoped to one pack. Search across packs by retrieving relevant packs and their assets or by using the existing V1 library retrieval mechanism.

Do not assume the current live app's Claude pack-ranking implementation selects individual images. This skill must rank individual images.

### Media inspection

For generic clips, inspect representative frames when accessible.

For character images, inspect thumbnails or original images when accessible.

If the implementation cannot access media content, use available metadata and return an appropriate confidence indication in `details`.

Never claim that an asset was visually inspected if it was not.

### No unnecessary infrastructure

The current catalogue is relatively small.

Do not introduce a vector database, embeddings infrastructure or a new asset-management system without evidence that the existing catalogue search and metadata are insufficient.

Reuse existing retrieval services and search functions wherever possible.

---

## 14. Failure handling

If no suitable asset exists:

- Do not invent an asset.
- Do not force an unrelated recommendation.
- Return no recommendation for that opportunity.
- Preserve the original UGC footage.

If an asset cannot be retrieved:

- Do not return a broken asset reference.
- Continue evaluating other candidates.
- Report the retrieval limitation if it affects the result.

If metadata is missing:

- Use the remaining metadata.
- Inspect the actual media if possible.
- Do not assume missing information.

If multiple assets are equally suitable:

- Prefer the one that adds more visual variety.
- Consider its fit with adjacent inserts.
- Prefer a clear, visually understandable action.

If the media is unavailable for inspection, make the best metadata-based recommendation and disclose that limitation.

---

## 15. Quality checklist

Before returning recommendations, verify:

**Script understanding**
- The complete script has been read.
- Each scene has been interpreted in its narrative context.
- B-roll supports the actual dialogue.

**Generic library**
- Relevant categories have been searched.
- Individual clips have been evaluated.
- Actual asset IDs are used.
- Visual inspection status is represented honestly.

**Character library**
- Relevant scene packs have been searched.
- Individual images have been evaluated.
- 2–3 suitable candidates have been identified for each distinct character B-roll opportunity where available.
- Image composition is suitable for face replacement.
- Actual asset IDs are used.

**Timeline**
- Multiple inserts are allowed where appropriate.
- Generic and character B-roll can coexist.
- Timing follows the dialogue.
- No insert exceeds the scene duration.
- Original UGC footage remains visible where appropriate.
- There is no unnecessary visual repetition.

**Output**
- Every record follows the V1 interface.
- No fictional IDs or URLs.
- No mandatory human approval step.
- No unsupported claims about asset inspection.

---

## 16. Final operating principle

Think like a video editor.

The goal is not to place as much B-roll as possible. The goal is to make every visual change earn its place in the edit.

Understand the script, interpret the generated scenes, search both libraries, inspect the strongest candidates, select the right assets and place them at the right moments.

A good recommendation makes the viewer understand the message more clearly, keeps the video visually engaging and makes the final UGC video feel like a deliberately edited piece of content rather than a talking-head video with random footage inserted into it.
