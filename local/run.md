# Run Soma V1 on this Mac

Needs: PostgreSQL 17 (Homebrew), the Vercel CLI signed in, and the original app folder beside this one (its settings are read, never copied).
Sign-in details for the local app are in `docs/v1-readiness-report.md`.

Each in its own Terminal tab, from `~/Desktop/soma-v1`:

1. Database (once after a restart): `SOMA_DB=soma_real bash local/setup.sh`
2. Sign-in stand-in: `node local/stand-ins.mjs`
3. Web app: `SOMA_MAX_PAID_REQUESTS=0 SOMA_MAX_MODEL_REQUESTS=0 node local/connected.mjs web`
4. Worker, allowing 25 more paid and 15 more Claude requests:
   `SOMA_MAX_PAID_REQUESTS=$(($(wc -l < local/data/paid-requests.log)+25)) SOMA_MAX_MODEL_REQUESTS=$(($(wc -l < local/data/model-requests.log)+15)) node local/connected.mjs worker`

Open http://127.0.0.1:3100. The paid limits are totals counted in those two log files; they cap requests, not credits.
To spend nothing, start the worker with both limits at 0 (nothing new can be generated then). Stop with Ctrl+C.
Restart the worker after any code change.
