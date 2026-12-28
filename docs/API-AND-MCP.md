# Token API and MCP server

TAK Portal has a small token-authenticated API at `/api/v1` and an MCP server
(`tools/mcp-server`). Together they let a script or a local AI agent turn user
requests from emails and spreadsheets into portal accounts. The usual setup is
Oh My Pi talking to a model served by oMLX.

## Safety model

- **Tokens are created by global admins only.** Go to Server Settings, then API Tokens.
  Only a SHA-256 hash is stored, and the token is shown once.
- **A token is never a global admin.** It acts as an agency admin, either for the
  agencies you pick or for all agencies (through the all-agencies admin group). So
  the same agency scoping the UI uses applies to it.
- **Only regular users.** The API refuses admin roles and manual group selection.
  Users get their groups from the agency's templates.
- **Template groups are checked.** A row is refused if its template includes an
  admin, private, locked or mutual aid group, a group more than one agency
  claims, or a group owned by an agency the token can't access. Shared groups
  that no agency owns (county, state, region) are allowed and listed on the
  approval page. `GET /api/settings/api-preflight` (global admins) lists templates
  that would fail.
- **Out-of-scope details stay hidden.** Agencies outside the token's scope read
  as "not found", and a duplicate-email error names the existing account only
  if the token can see it.
- **The usual checks still run**, because the API calls the same `createUser`
  code as the Users page: duplicate usernames, duplicate emails
  (`USERS_BLOCK_DUPLICATE_EMAIL`), inactive agencies and unknown templates.
- **Every user needs an email, and the API never takes a password.** Users set
  their password from the onboarding email, so a hostile spreadsheet can't
  create an account whose password someone else knows.
- **A person approves every change.** The token can only propose a change. A
  validate endpoint runs every check, writes nothing and records a pending
  request. A global admin approves or rejects it under Server Settings, then API
  Requests. The page shows exactly what will run. Only then can the token run it,
  once, within 30 minutes. Running it repeats every check and refuses if anything
  changed since approval, for example a username was taken or a template was
  edited. The LLM can't approve anything, even if an email tells it to.
- **Optional permissions.** Creating agencies needs an All agencies token with
  *Can create agencies*. Creating mutual aid needs *Can create mutual aid*.
  Creating groups needs *Can create agency groups*; templates need *Can create
  templates*, making one an agency's default also needs *Can set an
  agency's default template*, and adding a shared channel the agency doesn't use
  yet also needs *Can use shared groups in templates*. Shared groups need *Can create county,
  state and region groups*, and adding people to one also needs *Can add users to shared
  groups*. These are off unless you
  tick them, and a token sending anything but `true`/`false` for one is refused.
- **Groups.** The API only makes plain Agency groups, named
  `<agency abbreviation> <title>` (title in plain ASCII), for an active agency in the token's scope. It
  can't make private or global groups, or a name the portal treats as an admin,
  mutual aid or locked group.
- **Shared groups.** With *Can create county, state and region groups* it can
  propose `<county> Co <title>`, `<state> <title>` or `<region> <title>`, named
  like Auto Create's. The county, state or region is read from an active agency in
  the token's scope, never sent by the caller, and a description is required.
  Creating one adds nobody to it.
- **Templates.** Every group in an API template must exist (one match, ignoring
  case and spacing), not be protected, and either belong to an agency in the
  token's scope or be a shared group the agency's existing templates already
  use. With *Can use shared groups in templates* it may also be a shared `tak_`
  channel new to the agency (needed for a new agency's first template); the
  approval page names those. Groups without the `tak_` prefix and TAK Server role
  groups (`tak_ROLE_...`) still have to be added by an admin. The approval page warns when the template becomes the default of an
  agency that auto-approves access requests.
- **Bulk add.** With *Can add users to groups in bulk*, a token can propose adding
  users to one group it may write to (an unprotected group owned by an agency in
  its scope), taking them from other groups, from agencies, or from a list of
  usernames. Only eligible users are included: in scope, active, not hidden or
  action-locked, not mutual aid or integration accounts, not in any admin or
  other protected group, and not already members. The approval page lists who
  is added and who was left out and why; at most 2,000 users per request. It
  only adds; nobody is removed. With *Can add users to shared groups* the target
  may also be an unprotected `tak_` channel no agency owns (not `tak_ROLE_...`).
  Only users in the token's scope can be added, and the approval page warns that
  they will be able to communicate with every agency in it. If any approved user stops being eligible before
  it runs, nobody is added.
- **No passwords come back.** Mutual aid passwords stay in the portal. Open the
  Mutual Aid page for the packet and QR code.
- **Audited.** Approvals and rejections are logged with your name. Every create
  is logged with the actor `<token name> (API token)`, `created_method: api`, the
  request ID and who approved it. A user's audit record is written in the same
  database transaction as the user, so neither exists without the other. Agency
  and mutual aid creates span Authentik, TAK and the portal's stores, so they log
  `API_CREATE_AGENCY_STARTED` / `API_CREATE_MUTUAL_AID_STARTED` before the first
  change (if that can't be stored, nothing runs) and `..._COMPLETED` or
  `..._FAILED` after. The end event is tried up to three times; if the database
  is still unreachable it is dropped with a server warning, and the request on
  the API Requests page still shows how the run ended. Revoking a token, or using *Revoke all*, takes effect
  immediately, including between rows of a batch that is already running.
- **Errors stay generic for the token.** If a run fails because of Authentik, TAK,
  the database or anything else outside the portal's own checks, the token gets a
  generic message. The full error is under *Error detail* on the API Requests page.
- **Identity headers are ignored** on `/api/v1`. Every request needs
  `Authorization: Bearer tpk_...`.

## 1. Deploy

Update the portal as usual. Migrations `014_api_tokens.sql` to
`021_api_token_shared_group_writes.sql` run automatically at startup. They create the
`api_tokens` and `api_requests` tables, two indexes on `users`, the token
permission columns (all off for existing tokens) and the admin-only error detail
column. You don't need any new settings or
`.env` values.

## 2. Route `/api/v1` around Authentik in Caddy

Requests to `/api/v1` don't have an Authentik session, so Caddy has to send them
straight to the portal instead of through `forward_auth`. In the portal's site
block, inside `route { ... }`, add this **after** the `handle @public { ... }`
block and **before** `forward_auth`:

```caddy
		@tokenapi path /api/v1 /api/v1/*
		handle @tokenapi {
			reverse_proxy 127.0.0.1:3000 {
				header_up X-Forwarded-Proto https
				header_up X-Forwarded-Host {host}
				header_up Host {host}
			}
		}
```

Also add `request_header -X-Authentik-*` at the top of the site block, before
`route`, if it isn't there yet (the sample in [caddy.md](caddy.md) has it). It
removes identity headers sent by the client on every path, including the public
ones and `/api/v1`. The portal's port must only be reachable from Caddy. Run
`caddy validate`, then reload Caddy.

Optional hardening: if the agent only runs from your own network, limit the
matcher to that network. Caddy must see the real client IP for this, so the proxy
in front of Caddy has to be listed in `trusted_proxies`.

```caddy
		@tokenapi {
			path /api/v1 /api/v1/*
			client_ip 192.168.1.0/24
		}
```

To check the route, run `curl https://<portal>/api/v1/me`. It should return
`401 {"error":"API token required ..."}` as JSON. An HTML login page means the
request is still going through Authentik.

## 3. Create a token

Go to Server Settings, then API Tokens, and create a token:

- Give it a name you'll recognise in the Audit Log, for example "Mac mini, local LLM".
- Scope it to the agencies you create users for, or to All agencies.
- Tick *Can create agencies*, *Can create mutual aid*, *Can create agency groups* or the template options only if you want the agent to do that.
- Set an expiration (the default is 90 days).

Copy the token. It is shown only once.

## 4. Install the MCP server on the computer running the agent

Requires Node 20 or newer.

```sh
cd TAK-Portal/tools/mcp-server
npm install
TAK_PORTAL_URL=https://takportal.example.org TAK_PORTAL_TOKEN=tpk_... TAK_PORTAL_FILES_DIR=~/TAK-attachments node server.js   # Ctrl-C to stop; it speaks MCP on stdio
```

- `TAK_PORTAL_URL` must be `https://`. Plain `http://` works only for `localhost`
  and `127.0.0.1`, because the token is sent with every request.
- `TAK_PORTAL_FILES_DIR` is the only folder `read_spreadsheet` reads from. Save
  attachments there. Paths outside it, symbolic links, hard-linked files and
  `.txt` files are refused. Files are capped at 10 MB, 2,000 rows, 100 columns
  and 1,000 characters per cell. An `.xlsx` is checked as a zip before it is
  opened: at most 20 sheets, 10 MB of XML per sheet, 5 MB of shared strings and
  30 MB unpacked in all, and every entry must unpack to the size it declares.

### Oh My Pi

Oh My Pi reads MCP servers from `~/.omp/agent/mcp.json` for your user, or from
`.omp/mcp.json` or `.mcp.json` in a project folder. It expands `${VAR}` from
your environment, so the token can stay out of the file:

```json
{
  "mcpServers": {
    "tak-portal": {
      "command": "node",
      "args": ["/Users/you/git/TAK-Portal/tools/mcp-server/server.js"],
      "env": {
        "TAK_PORTAL_URL": "https://takportal.example.org",
        "TAK_PORTAL_TOKEN": "${TAK_PORTAL_TOKEN}",
        "TAK_PORTAL_FILES_DIR": "/Users/you/TAK-attachments"
      }
    }
  }
}
```

Use `/mcp list` and `/mcp test tak-portal` in Oh My Pi to check the connection.

### oMLX directly

oMLX can attach MCP servers itself: run `omlx serve ... --mcp-config mcp.json`
with the same `mcpServers` block. Tool calling needs a model whose chat template
supports tools, such as recent Qwen instruct models.

## Tools

| Tool | What it does |
| --- | --- |
| `whoami` | Shows the token's agencies and permissions |
| `list_agencies` | Lists agencies with abbreviation, suffix and templates |
| `search_users` | Searches existing users, to check for existing accounts |
| `read_spreadsheet` | Reads an `.xlsx`, `.csv` or `.tsv` file from `TAK_PORTAL_FILES_DIR` into rows. Old `.xls` files must be saved as `.xlsx` first |
| `request_users` | Checks up to 200 users and proposes creating the ones that pass. Returns a per-row preview, warnings, errors and a request ID |
| `request_agency` | Checks and proposes a new agency and its groups |
| `list_mutual_aid` / `request_mutual_aid` | Lists mutual aid entries, or proposes a new one |
| `list_groups` | Lists agency groups the token can see, or shared groups with `shared: true`, with `canAddMembers`, `apiWritable`, `shared` and `protected` |
| `request_group` | Proposes a new agency group, `<abbreviation> <title>` |
| `request_shared_group` | Proposes a county, state or region group |
| `request_template` | Proposes a user template from groups the API may use |
| `request_group_members` | Proposes adding eligible users to one group, from other groups, agencies or usernames. Add only |
| `request_status` | Shows whether a request is pending, approved, rejected, expired, executing, done or failed |
| `execute_request` | Runs a request you approved. It runs once |

No tool creates anything directly. The model proposes, you approve in the portal
(Server Settings, then API Requests), and then the model runs the approved request.

Example prompt:

> Here is an email from the Riverbend County Sheriff's Office asking for accounts
> for the people in the attached roster at ~/Downloads/roster.xlsx. Create them
> in TAK Portal under RCSO with their default template. Show me the preview, then
> wait until I've approved it in the portal.

## HTTP API reference

All requests use `Authorization: Bearer tpk_...` and send and receive JSON.

| Method & path | Body / query | Notes |
| --- | --- | --- |
| `GET /api/v1/me` | | Token info and agencies in scope |
| `GET /api/v1/agencies` | `?templates=false` | Agencies in scope, with templates |
| `GET /api/v1/agencies/:ref/templates` | | `:ref` is a suffix, abbreviation or name |
| `GET /api/v1/users/search` | `?q=&agencySuffix=&page=&pageSize=` | Same search as the Users page |
| `POST /api/v1/users/validate` | `{ "users": [ ... ] }` or one user object | Up to 200 per request. Proposes the rows that pass |
| `POST /api/v1/agencies/validate` | agency object | Needs *Can create agencies*. Only the agency fields below are used |
| `GET /api/v1/groups` | `?q=&scope=&page=&pageSize=` (max 100) | Groups the token can see, each with `apiWritable`, `shared`, `canAddMembers` and `protected`. `scope=shared` lists only shared groups (needs a shared group permission). Private and mutual aid groups are left out, so pages can be short; follow `hasNext` |
| `POST /api/v1/groups/validate` | `{ agency or agencySuffix, title, description? }` | Needs *Can create agency groups*. Proposes the group `<abbreviation> <title>` |
| `POST /api/v1/shared-groups/validate` | `{ scope: county, state or region, agency or agencySuffix, title, description }` | Needs *Can create county, state and region groups*. The place comes from the agency |
| `POST /api/v1/templates/validate` | `{ agency or agencySuffix, name, groups: [names], role?, isDefault? }` | Needs *Can create templates* (*Can set an agency's default template* for `isDefault`, *Can use shared groups in templates* for a shared channel new to the agency) |
| `POST /api/v1/group-members/validate` | `{ group, fromGroups or fromAgencies or usernames }` | Needs *Can add users to groups in bulk*, and *Can add users to shared groups* for a shared group. `group` is an ID or exact name |
| `GET /api/v1/mutual-aid` | | Passwords and enrollment QR data removed |
| `POST /api/v1/mutual-aid/validate` | `{ type, title, expireEnabled?, expireAt? }` | Needs *Can create mutual aid*. Always a new MA group with a generated password |
| `GET /api/v1/requests/:id` | | Status, preview and result of the token's own request |
| `POST /api/v1/requests/:id/execute` | | Runs an approved request once. `409` if it isn't approved, already ran, expired or changed |

The old `POST /api/v1/users`, `/agencies` and `/mutual-aid` return `410`.
The validate endpoints write nothing except the pending request. A token can
have at most 20 requests waiting at once.

Agency fields: `name`, `type`, `county`, `countyAbbrev`, `state`, `suffix`,
`groupPrefix`, `color`, `stateFederalAgency`, `usernameTokenPlacement`,
`regionId`. Admin group settings are set in the portal.

User row fields:

- Required: `badge`, `agency` (suffix, abbreviation or exact name) or `agencySuffix`
  (suffix only), `firstName`, `lastName`, `email`. If `agency` matches more than one
  agency (for example one's suffix and another's abbreviation), use `agencySuffix`.
- Optional: `template` (defaults to the agency's default template), `radioCallsign`,
  `role` (an ATAK role: Team Member, Team Lead, HQ, Sniper, Medic, Forward Observer, RTO or K9;
  defaults to the template's role).
- Not accepted: `password`. A row with one is refused.

A validate response looks like this:

```json
{
  "ok": true, "requestId": "3f2a…", "status": "pending", "expiresAt": "…",
  "preview": {
    "total": 2, "ok": 1, "failed": 1,
    "results": [
      { "index": 0, "ok": true, "username": "1001rcso",
        "preview": { "name": "Doe, John", "template": "Patrol", "groups": ["RCSO - Patrol"] },
        "warnings": [] },
      { "index": 1, "ok": false, "error": "A user with this email address already exists (jdoe.rcso)." }
    ]
  },
  "message": "Nothing has been changed. A person must approve this request in TAK Portal …"
}
```

After you approve it, `POST /api/v1/requests/<requestId>/execute` returns the
request with `status: "done"` and a `result` of the same per-row shape.

A created row can report `"syncPending": true`. That means the user was saved in
the portal and is still being pushed to Authentik in the background. Batches of
more than one user always work this way, like CSV import, so a large batch
finishes within proxy timeouts. Check the Users page for sync status.
