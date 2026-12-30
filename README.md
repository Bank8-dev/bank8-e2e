
# bank8-e2e - Playwright TypeScript end-to-end suite

> The bank8 vertical's proof that the product works for the person using
> it: a real browser, a real sign-up, a real org - with the same
> restrictions a user has. Built on the official **@playwright/test**
> runner.

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](../LICENSE)
[![Built with TypeScript](https://img.shields.io/badge/Built%20with-TypeScript-blue.svg)](https://www.typescriptlang.org/)
[![Docs](https://img.shields.io/badge/docs/read-3aa757.svg)](https://bank8.dev/docs/services/e2e)
[![Website](https://img.shields.io/badge/website-bank8.dev-1a73e8.svg)](https://bank8.dev)

The suite drives **only the bank8 tenant apps** (bank8-admin,
bank8-ebank, bank8-eteller) through the browser and the
BFF8 proxy - platform setup happens in `tests/global-setup.ts` via the
**sentin8-cli** binary, and Dash flows live in the platform's own e2e
repo (`sentin8-e2e`). Per `AGENTS.md`, e2e **never touches the database
directly** - no psql, no backdoor API access from the UI suites.

**Scope**: the recipient journey (the former eFintech /
eOpenCA consent flow) lives in the openfin8 vertical's own suite,
[`OpenFin8/openfin8-e2e`](https://github.com/OpenFin8/openfin8-e2e) -
this suite covers bank8's services and apps only.

**Scenario catalogue**: [`SCENARIOS.md`](SCENARIOS.md) is the proposal for the
full coverage: thirteen personas, roughly sixty scenarios across customer,
teller, back office, compliance, risk and reporting, with full CIBA coverage
(happy and adversarial). It also records which scenarios are blocked on product
work and why, so coverage can be measured honestly.

## Suites

| Suite | Path | Description |
|-------|------|-------------|
| Lifecycle | `tests/bank8_lifecycle.spec.ts` | Serial UI journey across the bank8 apps: Ben creates ledger products in Admin, Alice signs up via eBank and opens accounts, Bob finds her in eTeller and deposits, Alice verifies her balance. The recipient journey (the consent flow at eOpenCA) lives in openfin8-e2e. |
| Tenant auth flows | `tests/protocol/suite4_tenant_auth_flows.spec.ts` | HTTP-only: OIDC discovery, JWKS, token, health on tenant auth hosts. |
| Tenant resolution | `tests/protocol/suite6_tenant_resolution_enforcement.spec.ts` | HTTP-only: cross-tenant isolation, host resolution, 401 on cross-tenant. |
| Token exchange | `tests/protocol/suite8_token_exchange.spec.ts` | HTTP-only: RFC 8693 token-exchange protocol behavior. |
| CIBA - assisted | `tests/ciba/assisted.spec.ts` |: customer confirms while signed in, walks a signed-out customer through sign-in-then-authorize, and proves the binding message + short code match on both sides. |
| CIBA - decoupled | `tests/ciba/decoupled.spec.ts` |: inbox delivery, denial never mints a token, expiry is terminal, ending the session cuts access. |
| CIBA - security | `tests/ciba/security.spec.ts` |: wrong approver refused, delegated scope narrowed, poll contract, two delegations isolated. |
| Payments | `tests/backoffice/payments-*.spec.ts` | PAY-01..07 instructions, PAY-12..19 card lifecycle, PAY-22..25 mandates/metrics. |
| Lending | `tests/backoffice/lending.spec.ts` | LND-02/03/05/07/08/11: preview writes nothing, schedule closes exactly, apply-approve-open-disburse, repayment idempotency. |
| Borrowing base | `tests/backoffice/borrowing-base.spec.ts` | The collateral-backed credit line end to end: LTV ladder, line open with sweeps seeded disabled, low-end collateral reading, derived-and-capped certificate, decision naming its certificate, the acquirer capture that posts the draw, sweep toggle, draws view, and the branded certificate page. |
| Branch | `tests/backoffice/branch.spec.ts` | BRN-01..19: office/teller setup, drawer arithmetic, idempotency, zero-variance close, two-phase vault transfer. |
| Accounting | `tests/backoffice/accounting.spec.ts` | ACC-01/03/04/06/09: chart of accounts, journal projection exactly-once, balance proof, the documented missing period-close route. |
| Regulatory | `tests/backoffice/regulatory.spec.ts` | Reporting obligations/runs/submissions, risk limits upsert + validation + exposures + stress scenario, compliance onboarding application create/queue/decide and alerts. |
| Extensibility | `tests/backoffice/extensibility-wasm.spec.ts` | WASM module upload/validation/activation/execution, product-addressed execution, host functions, env scoping, contract simulation. |
| Operator SDUI | `tests/backoffice/sdui_pages.spec.ts` | Every declared admin page of all eight services renders without an error state. |

### Fixtures

| Fixture | Purpose |
|---|---|
| `fixtures/tenant.ts` | Typed `.tmp/test-meta.json` loader plus the app/BFF/Auth origins. Customer Auth is ENV-scoped (`auth.{env}.{org}`); staff Auth is `auth.staff.{org}`. |
| `fixtures/sign-in.ts` | `customerSignIn` / `staffSignIn` -> `{bffSession, auth, userId, mutationHeaders}`. Establishes the Auth session by API from the page context, then lets the app's own button complete a silent SSO. |
| `fixtures/teller-session.ts` | Bob signed in to eTeller, with the BFF handle the `/delegate/*` calls must use (a delegation started without a staff session loses its `act` claim). |
| `fixtures/admin-session.ts` | Ben signed in to Admin, plus `proxy(service)` and `warmServiceViaBff`. |
| `fixtures/delegation.ts` | The CIBA primitives: `startDelegation`, `pollUntilToken` (the only call that mints), `denyCiba`, `approveAssisted`, `delegatedAccountCount`. |
| `fixtures/seed.ts` | Public-API preconditions: identity, ledger customer + identity link, products, `openAccountViaApp`, and the ordering that makes them work. |
| `fixtures/warmup.ts` | Waits for a fresh run's on-demand TLS leaves so the first call to each service does not lose the ACME mint race. |
| `fixtures/strict.ts` | The `test` export used by the new suites: wires the console/HTTP recorder in and provides `staffContext`, `customerContext` and `customer2Context` (two customers must never share cookies). |

## Tenancy model - where every URL comes from

All URLs the suite touches are **tenant org/env** URLs, derived from the
run's personas (`fixtures/testdata.ts`):

| Surface | Form |
|---------|------|
| App runtime | `https://{app-slug}.{env-slug}.{org-domain}` |
| BFF8 proxy | `https://bff8.{app-slug}.{env-slug}.{org-domain}` |
| Tenant auth (customer) | `https://auth.{org-domain}` |
| Staff auth env | `https://auth.{env-slug}.{org-domain}` |

`org-domain` is the platform default `{org-slug}.{SENTIN8_DOMAIN}` or the
org's custom domain (the personas declare theirs, e.g. `ibank8NNNN.local`).
The single platform-surface exception is Sentin8:Auth's system-realm
endpoint (`Auth8URL`), which the CLI's device-flow sign-in in
global-setup posts against and the protocol suites probe for system-realm
issuer checks.

## Prerequisites

1. **A running bank8 + platform stack** - from the tree root:
   ```bash
   make infra-up && make start          # platform group: infra + services
   cd bank8 && make start               # vertical: enrolled services + apps
   ```
2. **Node 20+ and a package manager** (npm or pnpm).
3. **Local CA trust** - `scripts/with-ca.sh` installs the Sentin8 local
   root CA into the trust store and exports `NODE_EXTRA_CA_CERTS` before
   launching the runner (Node's bundled store ignores the system store).

## Setup

```bash
make install          # pnpm install + Chromium download
```

## Running

```bash
# Whole web suite (lifecycle + protocol + ciba + backoffice + regulatory):
# failfast on the first failure. This is what `npm test` runs, and what the
# aggregation nightly invokes for every vertical.
./scripts/with-ca.sh make test-web

# Both legs: web (Playwright) then android (Patrol)
./scripts/with-ca.sh make test

# Individual suites
./scripts/with-ca.sh make test-lifecycle
./scripts/with-ca.sh make test-protocol
./scripts/with-ca.sh make test-ciba
./scripts/with-ca.sh make test-backoffice
./scripts/with-ca.sh make test-regulatory

# Direct runner invocation (equivalent)
./scripts/with-ca.sh npx playwright test

# Type check / HTML report
make lint
make report
```

Environment toggles: `PLAYWRIGHT_HEADLESS=true` (CI), `SENTIN8_DOMAIN`
(overrides the default `local.sentin8.dev`), `SENTIN8_CLI_BIN` (CLI path
override), `PLAYWRIGHT_MAX_FAILURES=0` (disable failfast).

## Fleet TLS posture inheritance

The suite tests the fleet the operator booted, so the spawned
`sentin8-cli` must present the fleet's OWN TLS posture - the CLI is a
rustls client whose key-exchange offer is keyed off
`SENTIN8_TLS_PQ_MODE` (defaulting to `exclusive`, X25519MLKEM768-only,
when unset). A fleet booted `classical` (the tree-root `.env` posture)
rejects that offer with a silent TLS `HandshakeFailure`: the CLI's
`signup`/`call` fail as connection errors with no HTTP trace, the
idempotent signup leaves the persona nonexistent, and the device-flow
approval sign-in 401s. `fixtures/env.ts` therefore loads the fleet TLS
posture vars (`SENTIN8_TLS_PQ_MODE`, `SENTIN8_TLS_CIPHER_PROFILE`,
`SENTIN8_TLS_CLIENT_AUTH`, `SENTIN8_MTLS_CLIENT_AUTH`) from the same
tree-root `.env` the fleet is booted from, and `fixtures/cli.ts`
`planeEnv()` copies them into every CLI child - real-environment values
always win. This mirrors the platform suite's DESIGN §4 invariant 7.

## CLI delegation and the auth master key

Cross-env CLI calls (`sentin8-cli call <service> ... --env=<tenant>`)
delegate through `POST /delegate/access-token` on the cert-presenting
`cli-delegator` transport, which unseals the captain-sealed bootstrap
enrollment record (`$SENTIN8_RUN_DIR/bootstrap-enrollment.json.enc`) with
`SENTIN8_AUTH_MASTER_KEY`. When the key is missing from the CLI child
environment the CLI degrades silently: it prints a warning, uses the
stored user token instead - minted for the SYSTEM env - and every
cross-env call is refused with `403 caller has no role in the target
environment`. `fixtures/env.ts` therefore loads `SENTIN8_AUTH_MASTER_KEY`
from the tree-root `.env` so `planeEnv()` passes it on. The key never
appears in output; only the CLI's own warning names the variable.

## Layout

```
bank8-e2e/
├── package.json / tsconfig.json / playwright.config.ts
├── fixtures/
│   ├── testdata.ts    - tenant-first URL helpers + personas + listing payloads
│   ├── state.ts       - cross-suite state via .e2e-state.json
│   ├── harness.ts     - Flutter semantics helpers, tenant sign-in/up flows
│   ├── apiclient.ts   - direct HTTP client (local CA)
│   ├── cli.ts         - sentin8-cli subprocess runner + setup call helpers
│   ├── strictpage.ts  - console-error / HTTP-error assertions
│   └── index.ts       - barrel export
├── scripts/
│   └── with-ca.sh     - CA trust wrapper
└── tests/
    ├── global-setup.ts          - platform setup via sentin8-cli (once per run)
    ├── bank8_lifecycle.spec.ts  - the serial UI lifecycle
    └── protocol/                - HTTP-only suites (4/6/8)
```

## The read-your-writes rule

Every mutation test asserts the **server-side effect** (through the BFF8
proxy or the CLI), not UI text. History: the ledger audit-INSERT arity
bug produced exactly this blind spot - every posting rolled back
server-side while the teller UI reported "$500 deposited successfully",
and the suite stayed green for weeks. Two corollaries:

- Tenant data is resolved **through the same surface the human uses** -
  e.g. the eTeller account list is fetched via the delegated BFF session
  (`/proxy/bank8-ledger/v1/accounts`), never with a platform-operator
  token (env-locking makes that path empty by design).
- The suite is a **product-gap detector, not a workaround engine** - a
  state that cannot be reached through the UI/API is a backend gap to
  fix, never something to paper over with direct data access.

## Strict page assertions

`StrictPage` records console errors and HTTP ≥ 400 responses during
browser interactions; any console error or HTTP failure fails the test.

## Test subtitles

Every test carries a `subtitle` annotation that states WHY the scenario matters
in banking terms. It renders under the title in the HTML and JSON reports, so a
failure or a skip is readable without opening the spec:

```ts
test(
  'PAY-15 no response ever returns a full PAN',
  {
    annotation: {
      type: 'subtitle',
      description:
        'Card data leaking through an API response is a breach regardless of ' +
        'what is stored, so no response may carry a full PAN.',
    },
  },
  async ({ meta, staffContext }) => {
    // ...
  },
);
```

The subtitle explains the consequence of the behaviour being wrong, not the
assertions. "A card that can jump from cancelled back to active is a card that
can be spent after it was killed" tells a reviewer what breaks in the bank;
"expect(status).toBe(409)" is already in the code.

Notes:
- The annotation form takes the title, an options object, then the body, so the
test declaration becomes multi-line. That is the only reason those
three-argument declarations look different from the rest.
- A conditional skip (`test.skip(!isAndroid(), '...')`) is not a test and takes
no subtitle.
- In a **headed** run (`PLAYWRIGHT_HEADED=true`) the subtitle is painted live
  under the running browser as a movie-style caption (`fixtures/observer.ts`)
  together with the newest `logStep`, so a reviewer can watch the scenario and
  read its reason without opening the spec. Headless runs skip the overlay;
  `BANK8_E2E_OVERLAY=false` forces it off (or `true` on even in headless).
## Choosing the platform under test

The same eBank instance serves both clients, so the platform is a run property:

| Target | Command | Driver |
|---|---|---|
| `web` (default) | `make test-web` | Playwright + Chromium |
| `android` | `make test-android` | `flutter test integration_test` on an attached device |
| both | `make test` | web first, then android |

`E2E_TARGET` selects the leg (`web` | `android`). Two runners exist because
Playwright cannot see inside a native Flutter app: there is no DOM, no
accessibility tree it can query, and no way to start an Activity. The android leg
therefore asserts with Flutter widget matchers inside the app.

The android leg needs, in addition to a booted device:

- `E2E_ENV_SLUG` and `E2E_ORG_DOMAIN` - the instance host is derived as
  `bank8-ebank.{env_slug}.{org_domain}`.
- `ANDROID_DEVICE_ID` when more than one device is attached.
- `E2E_EXPECT_REACHABLE=1` to REQUIRE a live bootstrap. Without it the test
  accepts "failed closed" as a valid outcome and says which happened, so a green
  run against an unreachable backend is never ambiguous.

### Known environment limitation: the emulator cannot resolve the fleet domain

Fleet hostnames resolve on the host through mDNS (`nsswitch` → `mdns4_minimal` →
avahi), not through a DNS server. An Android emulator cannot use that path, and
the Play Store system image is not rootable, so `/etc/hosts` cannot be edited
either. Consequences:

- the device reaches the host (`10.0.2.2` pings) but cannot resolve
  `*.sentin8.dev`;
- the TLS proxy is L4 and routes on SNI, so an IP-based URL does not work either;
- the app therefore enrolls, attempts bootstrap, and **fails closed** - which is
  the correct product behaviour and what the android leg asserts.

To get a fully green reachable run you need one of: a rootable (non-Play-Store)
system image with a hosts entry, a DNS server the emulator can query, or a host
reverse-proxy that preserves SNI.
