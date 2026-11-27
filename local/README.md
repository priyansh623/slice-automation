# Local test environment (nothing here reaches production or costs money)

Real: this repository's web app and worker, PostgreSQL 17 (data in `local/data/pg`, port 54329), FFmpeg.
Stand-ins (`stand-ins.mjs`, port 54321): sign-in, file storage, the video provider (test-card videos) and Claude (fixed answers).

Run, each in its own terminal, from the repository root (`.env.local` is a copy of `local/env`):

    bash local/setup.sh
    node local/stand-ins.mjs
    set -a; . ./.env.local; set +a; npx next dev --hostname 127.0.0.1 --port 3100
    set -a; . ./.env.local; set +a; npx tsx src/worker/index.ts

Open http://127.0.0.1:3100 and sign in with local@soma.test / local-test-only.
Stop the database: /opt/homebrew/opt/postgresql@17/bin/pg_ctl -D local/data/pg stop

Failure drills (stand-ins only): start the stand-ins and web app, stop any worker, then `node local/drills.mjs`.

Real providers: see `local/env.real.example`. Sign-in stays a stand-in. With real providers on, start the worker and web app the same way.

Not covered: real Supabase auth and storage, R2 (so B-roll upload cannot be tested), real video and model output.

## Connected to the existing Soma integrations
    SOMA_DB=soma_real bash local/setup.sh
    node local/connected.mjs verify                      # free, read-only
    node local/connected.mjs web                          # and, in another terminal:
    node local/connected.mjs worker
Paid requests are refused unless SOMA_MAX_PAID_REQUESTS / SOMA_MAX_MODEL_REQUESTS are given. Writes to R2 go under v1-local/ only.
