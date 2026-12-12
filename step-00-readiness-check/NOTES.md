# Step 00: Readiness Check — Notes

This file records verified technical checks and my own answers to the seven readiness checks in the Step 00 README. Anything marked "Pending" is waiting for my answer and is not a completed result.

## Tool versions (verified)

| Tool | Version |
| --- | --- |
| `node` | v24.23.0 |
| `npm` | 11.21.3 |
| `git` | git version 2.56.1.windows.2 |
| `npx wrangler` | 4.171.0 |

Node.js requirement in the README is 24.22.1 or later; v24.23.0 meets it.

## Other verified technical checks

- **Environment variable (check 2):** `$env:STOCKROOM_ENV = "dev"` then `echo $env:STOCKROOM_ENV` printed `dev` in the same shell. Running the same `echo` in a new shell printed nothing, because the variable was set only for that one session.
- **HTTP and JSON (check 4):** `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` returned `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, and `"default_branch": "main"`.
- **`.gitignore` (check 6):** lines 11–13 exclude `.dev.vars` and `.dev.vars.*`, while keeping `.dev.vars.example` tracked with placeholders.
- **Fork and remotes (check 1):** `origin` is `https://github.com/Amnasahar-freelancer/learn-mcp.git` and `upstream` is `https://github.com/panaversity/learn-mcp.git`.

## Readiness results (my answers)

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | No — not yet; learning GitHub Desktop | None yet |
| 2. The terminal | Pending | Pending |
| 3. Reading TypeScript | Pending | Pending |
| 4. HTTP, JSON and APIs | Pending | Pending |
| 5. SQL basics | Pending | Pending |
| 6. Keeping secrets safe | Pending | Pending |
| 7. Working with Claude in a Claude project | Pending | Pending |

## Reflection

- What I learned: Pending
- What was hard and how I got past it: Pending
- What I will learn next on my own: Pending
