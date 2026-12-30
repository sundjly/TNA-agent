# Tenant isolation review

[简体中文](isolation-review.md) · English

**Customers who don't trust each other must not share a server.** Local agents and acceptance commands run as the service's own system user and can read the whole database directly. Isolation in the API doesn't stop them.

Teams inside one company that trust each other and only want their data kept apart can share a server. For a public hosted service, finish [the list below](#required-before-hosted-multi-tenancy) first.

Apart from that, isolation in the API and storage layers holds up: the 6 problems found in the review are fixed, and guard tests fail when a new route or table misses isolation. This is a code review done by an agent in December 2026, not a third-party penetration test.

## Scope and threat model

The review covers TNA (`src/tna`) with several tenants in one deployment. The gateway (`src/gateway` and related directories) is out of scope.

There are four attackers, each with a legitimate identity:

- a user of **another tenant** on the same server, including that tenant's administrator;
- a person in the **same tenant** without access to a project;
- an **access token** acting on someone's behalf (including MCP clients);
- the credential of a **connected machine** (`tna runner`).

The requirement: asking with someone else's id gets the same answer as an id that doesn't exist, with no difference in body, counts or errors.

## What was fixed

| No. | Severity | Problem | Fixed in | Guard |
|---|---|---|---|---|
| F1 | Medium | Another tenant's connected machines showed up in `GET /me` and in the drafting prompt, with machine name, agents, models and online state, and could be picked as the executor. The run was refused at start, so no prompt or code got out, but the refusal named the machine | `agents(tenantId)` in `src/tna/orchestrator/context.ts`, `src/tna/agents/runner-hub.ts` | `tests/tna-isolation-api.test.ts` |
| F2 | Low | "Slots in use" in the cockpit and in observability counted every tenant's runs | `usedSlots` in `src/tna/orchestrator/context.ts` | Same |
| F3 | Low | Any tenant's administrator could see call counts and latency for the whole service in observability | `src/tna/api/routes-trace.ts` | Same |
| F4 | Medium | After the same browser or phone signed in to another tenant, it kept receiving the old tenant's notifications, with task titles when `includeTitle` is on | `src/tna/push/service.ts`, `src/tna/devices/store.ts` | Same, and `tests/tna-devices.test.ts` |
| F5 | Low | There was one list of outgoing webhook hosts for the whole deployment; every tenant's administrator could see it and send to it | `src/tna/enterprise/outbound.ts`, new setting `outbound.tenantHosts` | Same, and `tests/tna-server-config.test.ts` |
| F6 | Low | When a connected machine asked about another tenant's run id during the grace period after a restart, the answer showed whether that run was active | `src/tna/agents/runner-hub.ts` | `tests/tna-isolation-api.test.ts` |

F6 was found by the guard once it was written; reading the code had missed it. The guards for F1, F2, F3 and F6 were first run against the unfixed code and failed. For F4 and F5, the fix was taken out afterwards to confirm the tests fail, then put back. After that, every condition in these 6 fixes was broken one at a time, and a test failed each time.

F5 doesn't change your configuration: hosts in `outbound.hosts` are still open to every tenant. Move the ones meant for a single team into `outbound.tenantHosts`.

## Findings by item

| Item | Conclusion | Evidence | Guard |
|---|---|---|---|
| Every table has a tenant, and unique constraints include it | Holds | 83 of 86 tables have `tenant_id`; the other 3 hold no tenant content | `tests/tna-isolation-sql.test.ts` |
| Every statement is limited to a tenant | Holds | 380 statements touch tenant tables; 30 are exempt, each with a reason | `tests/tna-isolation-sql.test.ts` |
| Fetching by id | Holds | 94 routes with parameters, each called with a real id and a made-up one, give the same answer | `tests/tna-isolation-api.test.ts` |
| Lists, search, metrics, inbox, export | Fixed (F1–F3) | Tenant B alone first, then tenant A added: B's 52 read routes (all but the event stream) don't change by a character | `tests/tna-isolation-api.test.ts` |
| Event stream, MCP, outgoing webhooks | Holds | One case each: when something happens in A, B doesn't receive it | `tests/tna-isolation-api.test.ts` |
| Incoming webhooks | Holds | Tenant and project come from the configuration; what the request says doesn't count | `tests/tna-api-triggers.test.ts` |
| Sign-in and identity | Holds | The tenant is derived from verified user groups (`tenantOf` in `src/tna/main.ts`). If someone's groups map to several tenants, the first by group name is used | `tests/tna-enterprise-oidc.test.ts` |
| Tokens denied by default | Holds | For the 140 routes not listed in `TOKEN_ROUTES`, a token always gets 403; a runner credential only reaches `/runners/*` | `tests/tna-isolation-api.test.ts` |
| Only a person can grant autonomy | Holds | `src/tna/review/autonomy.ts` | `tests/tna-review-autonomy.test.ts` |
| Project visibility within a tenant | Holds | The same routes, called again by a colleague without access | `tests/tna-isolation-api.test.ts` |
| Planted-defect detection rate | Holds | Personal figures go only to that person; no total with fewer than 3 participants | `tests/tna-enterprise-metrics.test.ts` |
| Context compilation, skills, recalls | Holds | Entries are filtered by tenant, scope and visibility before compilation (`permissionBlock`); skills and recalls are fetched by tenant | `tests/tna-memory-compiler.test.ts` |
| Idempotency keys, side-effect ledger, audit chain | Holds | Keys include the tenant and the person; each tenant has its own audit chain | `tests/tna-enterprise-api.test.ts` |
| Local execution and acceptance commands | **Not solved** | They share the service's system user; see the section on hosting | None |
| Tenants using up each other's resources | **Not solved** | Slots, connections and more are shared; see the section on hosting | None |

A few things can be noticed but were judged acceptable:

- `gseq` on events is numbered across the deployment, so the gaps between your own events give a rough idea of how busy others are.
- Short names of connected machines are unique across the deployment: if another tenant already uses `laptop`, yours becomes `laptop-2`.
- Metrics labelled as tenant-wide show totals to members who can't see every project. That is the existing design.

## How the guards work

- **`tests/tna-isolation-api.test.ts`** takes all 163 routes from the server's own route table and generates request bodies from each route's own validator. The two tenants have people, projects and repositories with the same names; everything in A's content and ids is marked. A new route with an unknown id, a new table with no data for A, or a new address outside the route table makes it fail. There is also a control round: the same requests made by A itself must not get "not found".
- **`tests/tna-isolation-sql.test.ts`** finds all SQL in `src/tna` through the syntax tree. A missing tenant condition, two tables read with only one limited, or an `OR` at the outermost level makes it fail. So does an exemption whose statement no longer exists.

What they can't catch:

- SQL that says `tenant_id=?` but is given the wrong value. Only the API test can find that.
- Timing. Whether response time separates "doesn't exist" from "no access" was not tested.
- Anything outside the process: files, system users, the network.

## Required before hosted multi-tenancy

In order of importance. Until the first three are done, don't let customers who don't trust each other share a server.

1. **Execution isolation.** By default, local agents, acceptance commands, counter-evidence copies and release commands all run as the TNA service's system user. Commands are checked by how they are written, which doesn't stop someone set on getting around it, and test scripts in a repository simply run. Anyone who can run code can read the database, other tenants' workspaces and the secrets. Either turn on `sandbox: sbx` (tested only against a simulated `sbx`), or give each tenant its own machine or system user.
2. **A third-party penetration test.** This review and its tests were written by an agent.
3. **Resource limits per tenant.** Run slots (`scheduler.slots`, 8 by default), event streams (200 per deployment, 5 per person), connections (1000), live previews (3) and the evidence queue are shared, so one tenant can crowd out the others. The only mitigations today: tasks that have waited 10 minutes go first, request bodies are capped, and interruptions and questions are limited per person. There is no hard cap on model spend per tenant.
4. **The database.** One process writes one SQLite file. The `VACUUM` that runs when a memory is erased makes every tenant wait, and the cockpit and metrics read all of a tenant's tasks at once. Use one database per tenant, or a database with row-level permissions.
5. **Encryption and backup.** There are no per-tenant encryption keys, and a single tenant can't be backed up, restored or destroyed on its own. Exporting a whole tenant exists; deleting one doesn't.
6. **People leaving.** Access tokens (up to 365 days) and paired devices (up to 90 days in production) aren't checked against the identity provider again. When someone leaves or changes teams, an administrator has to revoke them or remove the person from the configured members.
7. **Tenant management.** Tenants are written in the configuration file, and adding one needs a restart. There is no API to open or suspend a tenant.

## What this review didn't do

- It only read the code and ran tests. There was no real deployment, and no real identity provider, GitHub or push service.
- These were not read line by line; only where they get the tenant from was checked:
  - the device relay and tunnel (`src/tna/relay`, and `relay.ts`, `tunnel.ts` and `network.ts` in `src/tna/devices`);
  - push encryption and sending (`webpush.ts` and `expo.ts` in `src/tna/push`);
  - the GitHub and Linear clients (`git.ts`, `github.ts` and `linear.ts` in `src/tna/integrations`);
  - the sandbox (`src/tna/agents/sandbox.ts`);
  - the task service (`src/tna/task/service.ts`) and the checks before a memory is stored (`src/tna/memory/gate.ts`). The guard checked their SQL; the rest of the logic wasn't read.
- In these, only the parts that deal with tenants were searched for, not the whole file: `src/tna/orchestrator/run-loop.ts`, `src/tna/api/oidc.ts`, `src/tna/memory/compiler.ts`, `src/tna/integrations/delivery.ts`.
- Whether the web page and the phone app clear locally cached content when someone signs in to another tenant on the same device wasn't checked. On the server side, only push notifications were fixed (F4).
- No fuzzing, race-condition testing or denial-of-service testing. The limits quoted come from the code and weren't load-tested.
- Third-party dependencies weren't examined.

Product decision pending: when someone's groups map to several tenants, the first by group name is used. They can't choose, and nothing tells them they belong to another tenant. Whether to offer a choice at sign-in hasn't been decided.
