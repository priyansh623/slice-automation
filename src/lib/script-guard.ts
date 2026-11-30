/**
 * First import of every script under scripts/. Scripts open their own database, storage and provider connections, so they are refused unless the
 * shell already holds a safe development environment (values set before a script's own dotenv call cannot be replaced by it).
 */
import { assertSafeRuntime, installNetworkGuard } from './local-safety';

// Tests import some scripts' functions with fakes; nothing runs against a real service there.
if (!process.env.VITEST) {
  installNetworkGuard();
  assertSafeRuntime();
}
