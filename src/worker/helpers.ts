/**
 * Video work that blocks a whole process (FFmpeg, speech checking) runs in helper processes of this same service, so prompts and clips never wait for it.
 * Only the main process holds the lock: a helper ends when the main process does.
 */
import { fork, type ChildProcess } from 'node:child_process';

export type HelperPart = 'build' | 'check' | 'clips';
const children = new Map<HelperPart, ChildProcess>();
let stopping = false;

/** Starts a helper and keeps it running. `beforeRestart` puts right what a helper that ended unexpectedly left behind. */
export function startHelper(part: HelperPart, beforeRestart: () => Promise<unknown> = async () => undefined): void {
  const child = fork(process.argv[1], [], { env: { ...process.env, WORKER_PART: part } });
  children.set(part, child);
  child.on('error', (err) => console.error(`[worker] ${part} helper:`, err.message));
  child.on('exit', (code, signal) => {
    if (stopping) return;
    console.error(`[worker] The ${part} helper ended (${signal ?? code}). Starting it again.`);
    const again = () => setTimeout(() => {
      if (stopping) return;
      beforeRestart().then(() => { if (!stopping) startHelper(part, beforeRestart); }, (err) => { console.error(`[worker] ${part} helper restart:`, (err as Error).message); again(); });
    }, 5_000);
    again();
  });
}

/** Ends the helpers at once. Called before the lock is released, so two workers never run the same work. */
export async function stopHelpers(): Promise<void> {
  stopping = true;
  await Promise.all([...children.values()].filter((c) => c.exitCode === null && c.signalCode === null).map((c) => new Promise<void>((done) => { c.once('exit', () => done()); c.kill('SIGKILL'); })));
}
