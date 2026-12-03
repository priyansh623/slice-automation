/** The prompt skills kept in the database. Versions v1 to v3 belong to old projects and stay in code. */
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { skills } from '@/db/schema.pg';
import { getSkill, secondsFor, v4Seconds, type ClipLengths } from './index';

const OLD = ['v1', 'v2', 'v3'];

/** What every skill is told about the app. Kept out of the editable text, so an edit cannot break how the app reads an answer. */
const APP_RULES = `

---

## How the Soma app uses this skill
The app asks for one thing at a time. These rules win over anything above about workflow or answer format.
- Write only what is asked for: no split table, remarks, questions, typo flags, code fences or upload reminder.
- A scene prompt starts at the word Character and ends with the Audio section, with nothing before or after it.
- Clip lengths are measured by the app. When a target duration is given, write for exactly that length.
- The reference image is always attached as the start frame. Other scenes, takes and B-roll are handled by the app.`;

export interface ProjectSkill {
  text: string;
  /** Follows its own splitting rules and measured clip lengths (everything after v3). */
  managed: boolean;
  seconds: (dialogue: string) => number;
}

export async function loadSkill(key: string): Promise<ProjectSkill> {
  if (OLD.includes(key)) return { text: getSkill(key), managed: false, seconds: v4Seconds };
  const [row] = await db.select({ content: skills.content, lengths: skills.clipLengths }).from(skills).where(eq(skills.key, key)).limit(1);
  if (!row) return { text: getSkill(key) + APP_RULES, managed: true, seconds: v4Seconds };
  return { text: row.content + APP_RULES, managed: true, seconds: (dialogue) => secondsFor(dialogue, row.lengths as ClipLengths) };
}
