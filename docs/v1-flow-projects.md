# Google Flow project separation (investigated 27 November 2026)

**It cannot be fixed in our code with the documented API.**
- None of `POST /assets`, `/videos`, `/images`, `/videos/upscale`, `/videos/concatenate` takes a project or folder parameter, and there is no endpoint to create or select a project.
- Uploads and videos come back with a `projectId`; `GET /assets/projects/{email}` lists projects and marks the one "your useapi.net configuration currently writes to".
- So everything made through this account lands in that one project. That is why images are grouped together.
- Our code has no folder logic for Flow at all. Today's character images are made by Higgsfield, not Flow, and our own storage already separates them by project.

**Needed from you:** ask useapi.net whether the target project can be set per request or switched by API. Switching the account's project between requests would not be safe with projects generating at the same time. No existing project or asset was touched.
