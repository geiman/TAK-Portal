# Caddy Configuration

Below is a sample Caddyfile that is designed to be ran on a Caddy server.  Be sure and replace all DNS Addresses and IP Addresses to match your enviroment.

For instructions to setup Caddy with Docker Compose, see instructions [here](https://caddyserver.com/docs/running#docker-compose).  Please remember that after making changes to your Caddyfile, the Caddy service must be restarted to take effect.

---

```
auth.your-domain-here.com {  # Your Authentik DNS Address
    reverse_proxy 192.168.1.100:9000  # Your Authentik Internal IP Address and Port
}

# Public TAK Portal, protected by Authentik
takportal.your-domain-here.com {  # Your TAK Portal DNS Address
    # Drop any identity headers the client sent. TAK Portal trusts X-Authentik-*,
    # so without this a request on a public path could claim to be anyone.
    # forward_auth sets the real values later for authenticated requests.
    request_header -X-Authentik-*

    route {
        # Outpost path goes to Authentik
        reverse_proxy /outpost.goauthentik.io/* http://192.168.1.100:9000  # Your Authentik Internal IP Address and Port

        # Public paths that do NOT require authentication
        @public {
            path /request-access* /lookup* /locate/* /styles.css /favicon.ico /branding/* /public/*
        }

        # Allow public assets without auth
        handle @public {
            reverse_proxy 192.168.1.100:3000  # Your TAK Portal Internal IP Address
        }

        # Token API for scripts and local AI agents (see API-AND-MCP.md).
        # Authenticated by a portal API token instead of Authentik.
        @tokenapi path /api/v1 /api/v1/*
        handle @tokenapi {
            reverse_proxy 192.168.1.100:3000  # Your TAK Portal Internal IP Address
        }

        # Forward-auth to Authentik outpost
        forward_auth http://192.168.1.100:9000 {  # Your Authentik Internal IP Address and Port
            uri /outpost.goauthentik.io/auth/caddy
            copy_headers X-Authentik-Username X-Authentik-Groups X-Authentik-Entitlements X-Authentik-Email X-Authentik-Name X-Authentik-Uid X-Authentik-Jwt X-Authentik-Meta-Jwks X-Authentik-Meta-Outpost X-Authentik-Meta-Provider X-Authentik-Meta-App X-Authentik-Meta-Version
            trusted_proxies private_ranges
        }

        # Authenticated traffic to TAK Portal
        reverse_proxy 192.168.1.100:3000  # Your TAK Portal Internal IP Address
    }
}

```

TAK Portal's port (3000 above) must only be reachable from Caddy. Anyone who can
reach it directly can send their own `X-Authentik-*` headers and skip Authentik.

`tests/caddyProxy.docker.test.js` runs the Caddyfile above in Caddy 2.11.9 against stub
Authentik and portal servers (`CADDY_TEST=1 node tests/caddyProxy.docker.test.js`, needs
Docker; on Linux also set `CADDY_TEST_BIND=0.0.0.0` so the container can reach the stubs).
Re-run it after changing this file or upgrading Caddy.
