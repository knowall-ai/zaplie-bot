# Identity connections

Zaplie routes automated rewards by stable identities rather than display names.
For GitHub, the canonical chain is:

```text
GitHub numeric user id -> linked identity -> Entra oid -> people directory entry
```

The GitHub login is stored only as a label. Renaming a GitHub account does not
change reward routing.

## Trust boundaries

- The browser calls `POST /api/identities/github/authorize-url` and
  `GET /api/identities/mine` with its MSAL ID token. The backend validates its
  signature, tenant, audience, and `oid` claim.
- GitHub's client secret, OAuth access token, and `IDENTITY_STATE_SECRET` remain
  in the tab backend. The signed, expiring OAuth state binds the callback to the
  verified Entra `oid` that started the flow.
- The state is tagged `identity`, so a repository-install state cannot be
  replayed here, nor the reverse. The flow is also bound to the browser that
  started it: issuing the authorize link sets a short-lived `HttpOnly`,
  `Secure`, `SameSite=Lax` cookie scoped to `/api/identities/github`, and the
  state carries only its hash. The callback requires the cookie to match and
  clears it, so an authorize link handed to a colleague links nothing.
- "Connect GitHub" navigates the current window to GitHub, and GitHub refuses
  to load inside a frame, so it cannot run inside the Teams tab: start it from
  the portal open in a browser tab. There the portal is first-party, and the
  binding cookie returns on GitHub's top-level redirect to the callback.
  Starting the flow from inside the Teams tab (a popup or a new tab) is
  tracked in https://github.com/knowall-ai/zaplie-bot/issues/495.
- The bot calls `GET /api/identities/resolve` with `TAB_BACKEND_TOKEN`. This is a
  server-to-server secret and must never be exposed through a `REACT_APP_*`
  variable or otherwise sent to browser code.
- A linked GitHub numeric id can belong to only one Entra person. Conflicting
  links fail instead of silently reassigning the account.

## Required configuration

Every variable is described in [`docs/DEPLOYMENT.adoc`](DEPLOYMENT.adoc),
*Environment Variables*; the values belong in each process's server-side secret
store.

- **Tab backend:** `AAD_TENANT_ID`, `AAD_CLIENT_ID`, `PORTAL_URL`,
  `IDENTITY_STATE_SECRET`, `TAB_BACKEND_TOKEN` and `ZAPLIE_STORE_KEY`
  (`GET /api/identities/resolve` reads the linked person from the people
  directory, which that key opens). Optional: `GITHUB_OAUTH_CLIENT_ID` with
  `GITHUB_OAUTH_CLIENT_SECRET`, and `GITHUB_OAUTH_REDIRECT_URI` (see *GitHub
  OAuth setup* below).
- **Bot:** `WEBSITE_API_URL` and the same `TAB_BACKEND_TOKEN`. The bot holds no
  wallet credential: the portal pays the reward.

Do not reuse `REWARDS_API_KEY` as `TAB_BACKEND_TOKEN`; the external automation
boundary and the internal bot-to-backend boundary have different exposure and
rotation needs. Missing values and the old `your-secret-token` placeholder are
configuration errors, not development fallbacks.

## GitHub OAuth setup

1. Set `PORTAL_URL` to the portal Settings route for that environment.
2. An admin creates the Zaplie GitHub App from Automations
   ([zero-config setup](setup/zero-config-github.md)). Its OAuth client
   serves "Connect GitHub" with no further configuration.
3. Provision the Entra values in the backend secret store.
4. Provision the same newly generated `TAB_BACKEND_TOKEN` on the bot and tab
   backend, then restart both processes.

To configure the client by env instead (env wins over the stored App
credentials), set `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`
to the Zaplie GitHub App's own client ID and secret, both or neither. A
separate OAuth App is not supported. Register
`<PORTAL_URL origin>/api/identities/github/callback` as that App's callback
URL, and set `GITHUB_OAUTH_REDIRECT_URI` only if its identity callback lives
elsewhere.

Identity and pending-reward JSON stores are runtime data and are gitignored.
Do not copy production identity data into the repository or screenshots.

## Known readiness dependency

`TAB_BACKEND_TOKEN` protects the server-to-server routes
(`GET /api/identities/resolve`, `POST /api/pending-rewards`) and is also
accepted, as an alternative to a verified MSAL token, on the config reads
guarded by `requireSignedInOrBot` (`GET /api/automations`,
`GET /api/reward-amounts`).

Nothing binds the token to server-side callers: `authMiddleware` and
`requireSignedInOrBot` authorize any HTTP client that presents the value in the
`Authorization` header, including a browser. The token is a full bearer
credential for those routes, not a server-only secret by construction; keeping
it out of browsers is an operational obligation. Never expose it through a
`REACT_APP_*` variable, client code, logs, or screenshots, and rotate it
immediately if it reaches any of those.

Administrative writes (`POST /api/automations`, `POST /api/reward-amounts`,
`POST /api/reward-name`) do not accept the shared token: they require a
verified MSAL ID token whose account carries the `Zaplie.Admin` app role.

## Verification

From a Node.js 24 checkout:

```bash
npx jest --ci --runInBand src/services/internalAuth.test.ts src/services/identityService.test.ts src/services/pendingRewardsService.test.ts

cd tabs
npm run test:backend
```

Then exercise the real Settings flow: verify loading and error states, connect a
GitHub account, refresh to confirm the linked handle, and confirm a conflicting
link cannot be reassigned. Finally, call the internal resolve route with a wrong
token (expect `401`) and with the configured server token (expect the linked
`personAad`; never log either token).
