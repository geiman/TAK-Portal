# TAK Portal MCP server

Lets a local AI agent (for example Oh My Pi with a model served by oMLX) propose
TAK Portal users, agencies, mutual aid, groups, templates and group additions through
the portal's `/api/v1` token API. A person approves each one in the portal.

```sh
npm install
TAK_PORTAL_URL=https://takportal.example.org TAK_PORTAL_TOKEN=tpk_... TAK_PORTAL_FILES_DIR=~/TAK-attachments node server.js
npm test   # offline tests
```

Setup (Caddy route, creating a token, Oh My Pi config) and the full tool list:
see [docs/API-AND-MCP.md](../../docs/API-AND-MCP.md).
