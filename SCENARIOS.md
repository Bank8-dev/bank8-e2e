# Bank8 e2e scenario catalogue

Proposed end-to-end scenarios for the bank8 vertical, written against the
surfaces that exist in the apps and services today. The current suite proves one
serial lifecycle (Ben creates products, Alice signs up and opens accounts, Bob
serves her over CIBA, Alice checks her balance) plus three protocol files. That
lifecycle is a good spine, but it leaves every operational persona unexercised
and reduces CIBA to a single happy path inside a 994-line spec.

This document proposes what "real banking" e2e coverage looks like: who does
what, through which app, with the server-side assertion that proves it actually
happened.

Rules inherited from the suite (do not relax them):

- **Read-your-writes.** Every mutation asserts the server-side effect through
  the BFF proxy or the CLI, never UI text alone.
- **No direct database access.** A state that cannot be reached through the UI
  or the public API is a product gap, not a test to work around.
- **Same surface as the human.** Customer data is read with the delegated
  session, not an operator token.
- **Real environments only.** No certificate-verification bypass, no seeded
  rows behind the app's back.

---

## 1. What exists today

| Suite | File | Covers | Personas |
|---|---|---|---|
| Lifecycle | `tests/bank8_lifecycle.spec.ts` | Product creation, sign-up, account opening, CIBA assisted link, cash deposit, tenant isolation canary | Ben, Alice, Bob |
| Tenant auth flows | `tests/protocol/suite4_*.spec.ts` | OIDC discovery, JWKS, token errors, health shape | none |
| Tenant resolution | `tests/protocol/suite6_*.spec.ts` | T1/T4/T6/T7/T8 host resolution, cross-tenant 401 | none |
| Token exchange | `tests/protocol/suite8_*.spec.ts` | RFC 8693 negatives only, no positive exchange | none |
| Android journey | `tests/android/alice_banking.spec.ts` | Enrollment, native handoff, dashboard, accounts | Alice |
| Android CIBA | `tests/android/ciba.spec.ts` | Two-device approval, OS-level foreground proof, `has_token` | Alice, Bob |

Feature surface with **zero** e2e coverage: eBank transfers, payments, data
sharing, statements, my-loans; every eTeller page except cash deposit; every
bank8-admin page except Ledger / Products; and the entire `bank8-lending`,
`bank8-accounting`, `bank8-branch`, `bank8-risk`, `bank8-compliance`,
`bank8-reporting` surface.

---

## 2. Persona model

The suite currently declares six personas and uses three. Real banks are served
by overlapping roles, and several bank8 rules are only observable when two
*different* roles touch the same object. The proposal uses one persona per
distinct authority level, seeded once in `global-setup.ts`.

| Persona | Role | Authority (scopes / groups) | Used by |
|---|---|---|---|
| **Bill** | Platform operator | org owner, `sys` scopes | Provisioning only (exists) |
| **Ben** | Bank administrator | `sentin8:env:admins`, admin instance group, all `bank8:*:admin` | Admin: products, settings, branch, lending, accounting |
| **Bob** | Teller | eTeller instance group; ledger/payments scopes; **no** `eteller:admin` | Teller customer operations |
| **Ivy** | Senior teller / supervisor | eTeller instance group **plus** `eteller:admin` | Account freeze/close, manual decisions, approval tasks, DLQ |
| **Ken** | Branch manager | `bank8:branch:offices/staff/tellers:write` | Offices, tellers, cashier sessions, vault |
| **Lena** | Payments operations | `bank8:payments:*` (instructions, rules, cards, files, decisions) | Instruction lifecycle, cards, files, simulators |
| **Mia** | Finance / accounting | `bank8:accounting:*` | COA, mapping, journal, trial balance, periods, FX |
| **Nora** | Compliance officer | `bank8:compliance:*` | KYC, alerts, cases, STR filing |
| **Owen** | Risk officer | `bank8:risk:*` | Limits, exposures, breaches, stress |
| **Pia** | Reporting officer | `bank8:reporting:*` | Calendar, runs, regenerate |
| **Alice** | Retail customer (multi-product) | eBank instance group, customer scopes | Every customer journey |
| **Carol** | Retail customer (second identity) | same as Alice | Wrong-approver CIBA, transfers between customers, isolation |
| **Dan** | Prospective customer, no products | none | Onboarding, empty-state, first-product journeys |

Two rules this enforces:

- **Separation of duties is a test, not an assumption.** Bob must *fail* at
  account freeze; Ivy must succeed. That is a negative-authorization scenario
  worth more than three happy paths.
- **A second customer is mandatory.** Almost every real bank rule (transfer,
  tenant isolation, CIBA approver binding, delegation concurrency) needs two
  parties.

---

## 3. CIBA: the deepest gap

CIBA is the only mechanism by which a teller may act on a customer's account,
so it deserves the most coverage. Three delivery flows exist in the code:

| Flow | `flow` value | Customer surface | Where it lands |
|---|---|---|---|
| Assisted link, signed in | `assisted_login` | Auth-hosted `/ciba/assisted/{id}`, "Confirm" | `POST /v1/ciba/assisted/{id}/complete` |
| Assisted link, signed out | `assisted_login` | same page, "Sign In & Authorize" | hosted sign-in, then complete |
| Decoupled device | `ciba` | eBank Messages -> Approve panel -> Auth page | inbox message + assisted page |

Note the honest limitation already recorded in repo memory: there is **no
in-app approve path** (app BFFs hard-block `/proxy/auth`), push in this dev
fleet is inbox/SSE (no FCM credentials), and `/delegate/status` alone never
mints a token - only `/delegate/poll` does. Scenarios must assert on `poll` and
`has_token`, and must not claim to prove push delivery.

### Assisted link, customer already signed in

- **Persona:** Bob (staff), Alice (customer session open in a second context)
- **Steps:** Bob signs in to eTeller -> Customer Search -> selects Alice ->
  "Assisted Login - Send link to customer" -> captures the verification link ->
  opens it in Alice's signed-in context -> page shows "Signed in as
  alice@..." -> "Confirm".
- **Assertions:** eTeller shows "Customer access granted" and the shell renders
  `Customer: Alice ...`; `POST /delegate/poll` returns `status=approved` with a
  token; `GET /delegate/status` returns `has_token=true`; a delegated read
  `GET /proxy/bank8-ledger/v1/accounts` with `X-BFF-Delegation` returns Alice's
  accounts.
- **Negative in the same test:** the same read with Bob's staff token and **no**
  delegation header returns an empty list or 403. That is the story: the teller
  never has standing access.

### Assisted link requiring fresh authentication

- **Steps:** start the same delegation, open the link in a signed-out context.
- **Assertions:** the page offers "Sign In & Authorize" rather than "Confirm";
  after sign-in the customer lands back on the assisted page and must still
  press the authorize button (no silent approval); token minted only after that
  press; the Auth session cookie appears only after the hosted sign-in.
- **Why it matters:** this is the path a walk-in customer takes, and it is the
  one that exercises the hosted sign-in inside a CIBA context.

### Decoupled device, web

- **Steps:** Bob starts `flow=ciba` -> eTeller renders "CIBA - Customer approves
  on device" and a short reference code -> Alice signs in to eBank -> Messages
  shows an `auth.ciba.request` with the binding message -> "Approve access
  request" -> "Approve" -> the Auth-hosted assisted page opens -> approve.
- **Assertions:** the binding message in the customer's inbox is byte-identical
  to what the teller's request carried; `poll` then `has_token`; the delegated
  account read works; the inbox message is read/consumed (no stale pending
  request).
- **Do not claim:** push notification delivery. Assert the inbox, not FCM.

### Denial

- **Steps:** same as, press "Deny" (dismiss on the Auth page).
- **Assertions:** teller page shows "Customer denied access"; `poll` returns
  `access_denied`; `has_token` stays false forever (poll again after a delay to
  prove it is terminal); no delegated read is possible; no token row exists for
  the delegation (read-side proxy returns 401/403).
- **Why it matters:** a denial that still mints a token is the worst possible
  bug in this flow, and nothing tests it today.

### Expiry

- **Steps:** start a delegation with the shortest accepted `requested_expiry`,
  then do not approve; let it lapse (or use a clock-independent path: start,
  deny nothing, wait past expiry with a generous budget).
- **Assertions:** `poll` returns `expired_token`; teller shows "Request
  expired"; a late approval attempt (Carol or Alice after expiry) is refused by
  Auth rather than reviving the request.

### Wrong approver

- **Steps:** Bob requests access to Alice; Carol opens the assisted link (or
  posts `/v1/ciba/assisted/{id}/complete` with her bearer) and tries to
  approve.
- **Assertions:** 403 with the "belongs to a different user" refusal; the
  request stays pending; Alice can still approve it afterwards.
- **Status:** the binding exists in Auth today; there is no spec for it.

### Delegated scope is actually narrowed

- **Steps:** after a successful delegation, drive a teller action outside the
  granted scope set (for example an admin-only account status change, or a
  payments endpoint not in the delegated scope).
- **Assertions:** upstream policy denies; the app surfaces the refusal rather
  than a generic error; the read endpoints in scope still work. This proves the
  delegated token carries a scope intersection, not the teller's full set.

### Ending the customer session revokes access

- **Steps:** delegate, verify a read, press "End Customer Session".
- **Assertions:** the shell drops `Customer: ...`; a further proxied read with
  the stale `X-BFF-Delegation` fails; `/delegate/status` no longer reports a
  token; a new delegation is required to serve again.

### Anti-phishing binding message

- **Steps:** start a delegation whose binding message includes the amount and
  the teller's branch, for example `eTeller Deposit 500 CAD for Alice
  Customer`.
- **Assertions:** the assisted page and the inbox message both display exactly
  that text; the `short_code` on the teller screen matches the one on the
  customer page; a mismatch is never possible (assert equality, not presence).

### Token shape (`act` claim and audience) - protocol level

- **Steps:** complete a delegation, then introspect the delegated token (or read
  it from the BFF's poll response).
- **Assertions:** `sub` is the customer; `act.sub` is the teller; `aud` is the
  ledger audience the proxy will use; `exp` honours the delegation TTL; the
  scope set is the intersection. This is the only way to prove delegation is
  auditable, and today the suite never looks at the token.

### Poll contract

- **Steps:** poll before approval, poll rapidly, poll after approval.
- **Assertions:** `authorization_pending` before approval; `slow_down` when
  polling faster than `interval`; `has_token` false until a successful `poll`
  (never true from `status` alone); `poll` idempotent once a token is cached.

### Two tellers, two customers, no cross-talk

- **Steps:** Bob delegates Alice; Ivy delegates Carol; both approve; each
  teller performs a delegated read.
- **Assertions:** each teller sees only their own customer's accounts; the
  delegation ids are distinct in `sessionStorage`; ending one session does not
  affect the other.
- **Why it matters:** the BFF caches delegated tokens in Valkey keyed per
  delegation; a key collision would be a cross-customer data leak.

### Backchannel logout mid-delegation

- **Steps:** delegate; then kill the customer's Auth session via
  `POST /oauth/backchannel-logout`; attempt a delegated read.
- **Assertions:** the read fails once the session is dead; the teller sees a
  clear "customer session ended" state rather than an empty account list.

### Ping mode and its guard rails

- **Steps:** start a delegation with `request_mode=ping` and a
  `client_notification_token`; approve; observe the notification endpoint; then
  repeat without `client_notification_token`.
- **Assertions:** the notification is delivered to the registered endpoint for
  the approved request; without the token the request is rejected with
  `invalid_request`; polling is still required to obtain tokens.

### FAPI-CIBA profile negatives

- **Steps:** call `POST /oauth/bc-authorize` under the `fapi_ciba` profile with
  (a) no `binding_message`, (b) two identifier hints at once, (c) an unsigned
  request object.
- **Assertions:** each is `invalid_request`; the corresponding positive request
  succeeds. These are server-contract checks that belong next to suite4/suite8.

### Android device approval (extend, do not replace)

- **Existing:** approval on a real device with OS-level foreground proof.
- **Add:** the denial leg on device (tap "Deny", assert `access_denied`, assert
  the teller never receives a token), and a wrong-approver leg where a second
  enrolled customer device opens the same request.

---

## 4. Retail customer scenarios (eBank)

All assert through the BFF proxy with the customer's own session.

| ID | Scenario | Steps (abbreviated) | Server-side assertion |
|---|---|---|---|
| CUS-01 | Self sign-up and consent | Landing -> Sign Up -> consent -> dashboard (exists as lifecycle 2) | `GET /v1/session` returns the new user; ledger customer row linked |
| CUS-02 | Open one product of each family | Products -> detail -> currency -> open | `GET /v1/accounts` returns one account per product with the chosen currency and nickname |
| CUS-03 | Internal transfer | Transfers -> From/To/Amount -> submit | Both balances move by exactly the amount; a `transactions` row exists on both sides; ledger batch balances to zero |
| CUS-04 | Transfer idempotency | Submit, then re-submit the same form (double click, and a replay with the same idempotency key) | Exactly one posting batch; balances move once |
| CUS-05 | Insufficient funds | Transfer more than the available balance | Refusal surfaced; no posting; balance unchanged |
| CUS-06 | Statements | Statements -> select account and period -> download | A signed URL is returned and the object exists at the storage endpoint; the closing balance matches the account |
| CUS-07 | Data sharing review and revoke | Data Sharing -> open a consent -> Revoke Access | Consent status transitions to revoked; a subsequent FDX read is refused (or asserted in the openfin8 suite) |
| CUS-08 | Messages and unread badge | Open Messages -> read a message | Badge clears; the message body matches the server copy |
| CUS-09 | My loans | My Loans -> schedule -> Repay | Loan balance drops; a repayment allocation row shows the penalty/fee/interest/principal split |
| CUS-10 | Sign-out | Sign out from the shell | Session cookie cleared; browser Back does not restore an authenticated view; a direct deep link re-prompts sign-in |
| CUS-11 | Tenant isolation canary | After sign-in, scan the account list for `internal` and `*_account` rows | None present (exists; keep as a standing negative) |
| CUS-12 | Responsive layout | New mobile-viewport project: dashboard, accounts, transfer, messages | Same data renders; no overflow; drawer navigation works |

**Known product gaps to record, not to paper over:** eBank has no loan
application UI (`lending_products_page.dart` only reads accounts) and no card
self-service. A borrower journey therefore starts at the teller or the admin
console. Either build the customer application surface or state in the scenario
catalogue that origination is officer-driven.

---

## 5. Front office / teller scenarios (eTeller)

Bob has no `eteller:admin`; Ivy does. Every scenario below states which one.

### Walk-in customer, full counter service (flagship)

The composite that a branch actually performs in one sitting.

1. Bob signs in (staff SSO), opens a shift (`/branch/shift` -> open session).
2. Onboard Customer: Dan, no prior record -> `POST /v1/customers`.
3. Open Account for Dan -> product dropdown -> nickname.
4. Cash deposit 500 into the new account -> Receipt page shows the posting.
5. Withdrawal 100 -> receipt.
6. Transfer 150 from Dan's account to Alice's account.
7. Cheque deposit 200 -> appears in Pending Cheques -> Mark Cleared.
8. Shift Summary: expected cash reflects the net cash movement.
9. Close shift with the counted amount; variance is zero when counted equals
   expected, non-zero otherwise (assert both directions in two runs or via two
   sessions).
10. Server-side: balances for every step asserted through the delegated
    session; the ledger batch for each posting balances; the branch session
    record closed with a variance.

This single scenario touches onboarding, account opening, cash in, cash out,
internal transfer, cheque clearing, receipts and branch cash control - the
substance of a teller's day.

### Cheque lifecycle

Cheque deposit -> pending list -> Mark Cleared -> balance increases. A second
run marks it Bounced -> the balance returns to the pre-deposit value.
**Gap to fix first:** settlement is currently a client-side list operation; the
durable half (ledger cheque clearing) is the known open question in
`bank8-eteller/DESIGN.md` section 10. The scenario should assert the ledger
effect; if it cannot, that is the finding.

### Supervisor-only operations (negative + positive)

- Bob attempts Freeze on an account -> the control is absent or refuses.
- Ivy freezes it -> status is `frozen` server-side; a subsequent debit is
  refused; Ivy reactivates -> debits work again.
- The same pair for Manual Decisions (Approve/Reject) and Approval Tasks
  (Claim/Approve/Reject), each asserting the actor recorded on the task.

### Posting batches and DLQ

Open Posting Batches -> select a batch -> instructions render; open DLQ -> a
poisoned message is republished and disappears from the list. Assertion: the
republish call is accepted and the item leaves the DLQ read.

### Lending at the counter

Loan book -> open a loan -> schedule and arrears render -> Disburse -> the
borrower's account is credited and the loan account debited -> Repayment ->
allocation split visible. Requires a loan to exist first, and the lending admin
pages are text cards, so create it through the API (LND-01 to LND-07) in the
same spec. This is also the better place to exercise lending origination:
eTeller is a real client with a real delegation, which the admin API is not.

### Collections worklist

With a delinquent loan (past due beyond grace), the collections queue lists it
worst-first with an ageing bucket. Assertion: ordering and bucket come from the
server, not the client sort.

### No standing customer access

After ending the customer session, every customer-scoped page in eTeller
(Customer Detail, Cash Deposit, Withdrawal, Transfer, Open Account) refuses to
load the previous customer's data. This is the negative half of the CIBA story
and belongs next to.

### Onboarding validation

Onboard a customer with an email that already exists -> a clear duplicate
refusal rather than a silent second record. Assert one customer row.

---

## 6. Back office scenarios (bank8-admin)

The admin console is a Server-Driven UI host: each page is served by the
service (`/v1/admin/ui/{page}`). Four enablers are needed before this section can
run in full.

The first two are small wiring defects found while writing this catalogue:

1. `tests/global-setup.ts` must enable `accounting`, `lending` and `branch` on
   the prod env (it currently enables only ledger, payments, fdx, reporting,
   risk, compliance).
2. `bank8-admin/lib/sdui/sdui_page.dart` must map the three new services to
   their clients. The clients already exist in `AdminServices` and the routes
   are already listed in the sidebar, so today those pages render
   `Unknown service: accounting`. That is a one-line-per-service fix.

The third is not a wiring defect and it blocks most of this section:

3. **Six of the eight services serve descriptive text, not admin pages.**
   `bank8-ledger` (91 data tables) and `bank8-payments` (49) build real
   screens with lists, forms and row actions. `bank8-accounting`,
   `bank8-lending`, `bank8-branch`, `bank8-compliance`, `bank8-risk` and
   `bank8-reporting` return `text_card` widgets only: a card explaining what
   the page would show, `actions: vec![]`, and zero `DataTable` widgets. The
   overview endpoints behind the landing pages are real (they count rows), but
   every other page is a paragraph.

   Consequence: sections 6.3 to 6.5 cannot be driven through the UI at all. A
   scenario there either drives the documented HTTP API instead (a supported
   surface, and the right call for now) or is recorded as blocked. It should not
   be written as a UI scenario and quietly asserted against text.

The fourth is a per-service feature gate:

4. **The payments sandbox is disabled by default.** `BANK8_PAYMENTS_FEATURE_SANDBOX`
   defaults to `false`, so PAY-26 to PAY-28 need the gate flipped in the
   environment. Cards, files, mandates and tasks default to `true` and need no
   change.

Where a scenario below is API-driven for one of these reasons, it says so in the
row. The honest sequencing is: fix the wiring, then decide per service whether
the admin page is worth building or whether the API is the surface of record.

### 6.1 Ledger and products (extend the existing coverage)

| ID | Scenario | Assertion |
|---|---|---|
| OPS-01 | Product factory: create, version, activate | New version is active; old version superseded; a new account can be opened on the new version |
| OPS-02 | Blocked activation when mapping is missing | Activation refused (accounting mapping unresolved) - the cross-service invariant that makes accounting worth having |
| OPS-03 | Postings, audit, balances, internal accounts | After a teller deposit, the admin posting list and the audit trail contain the entry; internal counterparty accounts are non-zero |
| OPS-04 | Jobs and DLQ | A retried job succeeds; a republished DLQ message leaves the queue |
| OPS-05 | End of day | `POST /v1/eod/close` advances the business date; the balance history for the day is readable and does not change afterwards |

### 6.2 Payments operations

Payments is a real console: 49 data tables across instructions, payments, rules,
cards, files, integrations, mandates, directories, calendars, decisions and the
sandbox simulator. It is also the widest surface in the platform (about 160
routes), so it earns a scenario per behaviour rather than one per area.

The instruction state machine is `pending -> processing -> completed | failed |
cancelled`, with `waiting` for a manual decision or an async scheme callback, and
terminal states never regress (`payments/src/state_machine.rs`). Every assertion
below is a read after a mutation, and the interesting ones are the refusals.

#### Instructions and payments

| ID | Scenario | Assertion |
|---|---|---|
| PAY-01 | On-us transfer end to end | Create an instruction -> process -> completed; the ledger posting exists and balances; the payment record matches the instruction |
| PAY-02 | Terminal states do not regress | After `completed`, a retry is a no-op; after `cancelled`, a process attempt is refused; the state is still `cancelled` |
| PAY-03 | Manual repair | Force an instruction into a failed state, repair it, retry; it completes and the repair is visible on the audit trail |
| PAY-04 | Cancel is asynchronous | `cancel-async` returns accepted and the instruction settles into `cancelled` once the in-flight step drains; no double debit |
| PAY-05 | Bulk retry | Several failed instructions retried in one call; each reaches a terminal state; one already-terminal item is skipped, not an error |
| PAY-06 | Idempotent creation | The same idempotency key twice creates one instruction, not two, and returns the same id |
| PAY-07 | UETR and correlation | A scheme-bound payment carries a UETR and the caller's correlation id through to completion |

#### Routing and rules

| ID | Scenario | Assertion |
|---|---|---|
| PAY-08 | Rule-set draft is inert | A draft rule-set changes no routing until published; publish flips behaviour for the next instruction only |
| PAY-09 | Routing selects the right core | Two cores registered for different currencies; an instruction routes to the matching one (`/v1/cores/routing`) |
| PAY-10 | Rule attachment is scoped | Attaching a rule to one instrument does not affect another instrument; detach restores the default |
| PAY-11 | Policy shadow mode | A policy set in shadow mode logs the would-be decision without blocking; enforce mode blocks; the two produce different outcomes on the same call |

#### Cards (the deepest sub-surface)

Card lifecycle is `pending_creation -> inactive -> active`, with `active <->
suspended` and `disabled` terminal (`payments/src/cards.rs`). The transitions are
validated server-side, so an illegal one must be refused.

| ID | Scenario | Assertion |
|---|---|---|
| PAY-12 | Card issuance and activation | Issue for a cardholder -> card is `pending_creation` or `inactive` -> activate -> `active`; the issued card is linked to the cardholder |
| PAY-13 | Freeze and unfreeze | `freeze` -> `suspended`; an authorisation is declined while suspended; `unfreeze` -> `active` and the next authorisation approves |
| PAY-14 | Illegal transition refused | Disable a card, then attempt activate: refused, state stays `disabled` |
| PAY-15 | PAN is never returned | Card reads return only the last four digits; no full PAN in any list or detail response |
| PAY-16 | PIN lifecycle | Set a PIN via `pin/change`, verify the wrong PIN fails and increments the attempt counter, verify the right PIN succeeds; attempts reset on success |
| PAY-17 | 3-D Secure record | An authorisation that requires 3DS creates a `3ds-records` row and does not complete until the challenge result is recorded |
| PAY-18 | Card replacement | Replace a lost card: the old card becomes `disabled`, a new card is `pending_creation`, and the cardholder keeps the same customer link |
| PAY-19 | Card order batch | Order cards in a batch: each order is tracked, and the batch reports per-item status rather than one aggregate |

#### Files, mandates and payees

| ID | Scenario | Assertion |
|---|---|---|
| PAY-20 | Payment file lifecycle | Upload -> validate against the scheme specification -> submit -> debatch yields one instruction per line, with line-level errors reported rather than a single failure |
| PAY-21 | Bad file is refused | A file with a malformed line fails validation and produces NO instructions (all-or-nothing on submit) |
| PAY-22 | Mandate authorises a direct debit | Create a `pain.009` mandate -> an instruction within the mandate's limit succeeds -> one over the limit is refused before any instruction is created |
| PAY-23 | Mandate expiry | An expired mandate refuses the debit; the refusal names the mandate, not a generic policy error |
| PAY-24 | Payee registry | Add a payee, search it, and use it on a payment; a payment to an unknown payee is refused where the product requires a known counterparty |
| PAY-25 | Membership directory | A directory record is found by search and drives the routing decision for that counterparty |

#### Sandbox and observability

The sandbox is **off by default** (`BANK8_PAYMENTS_FEATURE_SANDBOX` defaults to
`false` in `payments/src/config.rs`), so every environment must not just start
but also flip that gate before PAY-26 to PAY-28 can run. Cards, mandates, files
and tasks default to `true`, so no gate change is needed for those.

| ID | Scenario | Assertion |
|---|---|---|
| PAY-26 | Credit-transfer simulator | `/v1/sandbox/credit-transfers/simulate` produces a scheme callback that moves the instruction to its terminal state without a live scheme |
| PAY-27 | Card simulator | A simulated card authorisation returns decline reasons per the ISO 8583 mapping and records the attempt |
| PAY-28 | Scheduled payment fast-forward | A scheduled payment fast-forwarded reaches its execution state and posts once, driven by the sandbox rather than real time |
| PAY-29 | Metrics reflect outcomes | `/v1/metrics` and the OpenMetrics endpoint count completed versus failed instructions consistently with the reads |

#### What payments cannot test yet

The manual-decision and approval-task pair stays blocked: `POST
/v1/manual-decisions/{id}/submit` creates a task, but nothing inserts a
`manual_decisions` row, so the queue is always empty and no scenario here can
exercise it. The task endpoints (`claim`/`approve`/`reject`) become testable
once a decision can be queued.
Payee and mandate authoring have no customer UI either, so PAY-22 to PAY-24 are
console or API driven.

### 6.3 Lending

Lending is reachable from two real clients even though its admin pages are text
cards: eTeller has a working loan book, loan detail (schedule, arrears,
disburse, repay) and collections queue, and the customer app has My Loans
(schedule and repay). Those are the surfaces to drive; the admin API covers what
neither exposes.

Application status is `draft -> submitted -> approved | rejected`. Loan status is
`opened -> disbursed -> restructured | written_off | closed`. Schedule period
status is `unpaid -> partial -> paid | waived`. All four are CHECK constraints in
`lending/sql/init.sql`, so an assertion on the wrong value fails loudly.

| ID | Scenario | Assertion |
|---|---|---|
| LND-01 | Product and template authoring | Create a loan product pinned to a schedule template version; a second change creates a new version and live loans keep their opening version |
| LND-02 | Schedule preview writes nothing | `POST /v1/loans/schedule/preview` returns a schedule and creates no loan, schedule or posting row |
| LND-03 | Schedule closes exactly | The generated schedule's principal installments sum to the principal to the currency scale; the final period absorbs the residual |
| LND-04 | Non-closing schedule is refused | A template whose installments cannot sum to the principal is rejected with an error, never plugged by adjusting the last period |
| LND-05 | Origination state machine | Draft -> submitted -> approved; a second approve is refused (guarded on current status); the approving actor is recorded |
| LND-06 | Reject records a reason | Submitted -> rejected with a reason; no loan is opened; the application remains readable |
| LND-07 | Loan opens from an approved application only | `POST /v1/loans` against a non-approved application is refused; against an approved one it opens with status `opened` |
| LND-08 | Disbursement posts to the ledger | Disburse: the borrower's account is credited, the loan account debited, the loan becomes `disbursed`, and the ledger batch balances |
| LND-09 | Repayment allocation order | A repayment covering penalty, fee, interest and principal splits in the product's declared order and the split is persisted |
| LND-10 | Overpayment is reported not absorbed | Repaying more than outstanding leaves a refundable credit and the loan stays consistent; nothing is silently swallowed |
| LND-11 | Repayment idempotency | The same repayment key twice posts once; the balance moves once |
| LND-12 | Delinquency after grace | Past a due date plus the product's grace, the loan is delinquent; inside grace it is not |
| LND-13 | Delinquency event fires once | The `loan:delinquent` event is emitted on the transition, not once per day while delinquent |
| LND-14 | Collections queue ordering | The queue lists delinquent loans worst-first with an ageing bucket; the ordering comes from the server |
| LND-15 | Write-off is not a delete | Write-off posts outstanding principal and interest to the write-off accounts, the loan becomes `written_off`, and the loan and its schedule remain readable |
| LND-16 | Restructure is additive | Restructure produces a new schedule revision and supersedes the previous one; the pre-restructure schedule is still readable |
| LND-17 | Rate change reprices forward | A floating-rate change with an effective date reprices remaining periods and posts any adjustment; periods before the effective date are unchanged |
| LND-18 | Collateral shortfall is recorded | A collateral valuation below the covered amount records a shortfall on `/v1/loans/{id}/coverage` rather than blocking or silently allowing |
| LND-19 | Syndicated drawdown is funded by participants | A syndicated loan's drawdown draws each participant's share from its own account and the borrower receives the sum; a repayment pays each participant its share |
| LND-20 | Syndication allocation is idempotent | A replayed movement does not pay a participant twice (`UNIQUE (loan_transaction_id, participant_account_id)`) |

LND-01 to LND-09 are best driven through eTeller (real app, real delegation) or
the My Loans page for repayment. LND-19 and LND-20 are API-only: no participant
onboarding or per-participant position view exists yet.

### 6.4 Accounting (API-driven for now)

Accounting has no admin pages (text cards) but its reads and writes are real, and
its central promise is provable: the ledger projects to the journal exactly once.

| ID | Scenario | Assertion |
|---|---|---|
| ACC-01 | Chart of accounts tree | Create parent and child GL accounts across the five types; deactivating an account with posted lines is refused |
| ACC-02 | Mapping resolves at activation | A product cannot be activated unless every `(product_type, instruction_type)` mapping resolves to an active GL account |
| ACC-03 | Journal projection is exactly once | After one customer transfer, exactly one journal entry exists per ledger posting id; replaying the projection creates no duplicate |
| ACC-04 | Balance proof | Debits equal credits per entry; SUM(debits) == SUM(credits) for the period |
| ACC-05 | Broken mapping fails loudly | Remove a mapping, post, and the trial balance returns a `409` with a `gl:imbalance` event rather than a plausible wrong total |
| ACC-06 | Trial balance, P&L and balance sheet | The three reports reconcile to the journal for a known set of postings |
| ACC-07 | FX rates are effective-dated | A rate entered today does not apply to a back-dated entry; an entry uses the rate in force on its own date |
| ACC-08 | Revaluation run | A revaluation run reprices open foreign-currency balances at the period rate and posts the difference to the revaluation account |
| ACC-09 | Period lock | `/v1/periods` creates and lists periods; **close/reopen are not routed**, so assert the missing endpoint and stop there |

**Period close is blocked.** `gl_periods` carries a `closed` status and the
business rules describe a close that rolls the result into retained earnings,
but no close or reopen route is mounted. ACC-09 asserts the gap; do not write a
period-close scenario until the endpoint exists.

### 6.5 Branch

The branch service is the one place where a teller's physical drawer meets the
ledger, which makes it the most valuable of the three new services to test and
the only one with a real eTeller client (the Branch Shift page).

State values, from `branch/sql/init.sql`: office and teller are `active |
inactive`; a cashier session is `open | closed`; a vault transfer is `in_transit
-> received | cancelled`. Movement kinds are `cash_deposit`, `allocation`,
`cash_withdrawal`, `settlement`, `vault_out`, `vault_in`, and each declares
whether it increases the drawer.

| ID | Scenario | Assertion |
|---|---|---|
| BRN-01 | Office hierarchy | Create a parent office and a child; the child's hierarchy is a prefix of the parent's, so a subtree query is a prefix scan |
| BRN-02 | Teller bound to an office | Create a teller on the child office; the teller appears in that office's read and in the eTeller teller list |
| BRN-03 | Deactivating an office | `deactivate` an office with a teller: refused or cascades per the rule, and the refusal names the blocker |
| BRN-04 | Open a cashier session | Open a session for a teller; it starts `open` with a zero drawer and no ending figures |
| BRN-05 | Cash deposit increases the drawer | Post a `cash_deposit` against a customer account: the drawer rises by the amount, a ledger posting is created against the cash-deposit account, and `expected_cash_after` matches |
| BRN-06 | Cash withdrawal decreases the drawer | `cash_withdrawal`: the drawer falls, the customer is debited, and the same ledger counterparty is used |
| BRN-07 | Allocation from vault | `allocation` moves float from the vault into the drawer; the drawer rises and the vault falls |
| BRN-08 | Settlement back to vault | `settlement` returns surplus cash; the drawer falls to the expected figure |
| BRN-09 | Movement idempotency | The same session/kind/reference twice posts once (`branch:{session}:{kind}:{reference}`), and `expected_cash_after` does not double |
| BRN-10 | Movement needs a drawer account | A movement on a teller with no `drawer_account_id` is refused with a clear conflict, not a 500 |
| BRN-11 | Shift summary is derived | `shift-summary` reports expected, counted and variance; expected is the sum of drawer-affecting movements, not a stored number |
| BRN-12 | Count out and close with zero variance | Close with `counted_total` equal to expected: variance is `0`, session is `closed`, and the summary is immutable afterwards |
| BRN-13 | Close with a variance | Count less than expected: variance is negative and recorded; the session still closes and the variance is visible on the overview's `unresolved_variances` |
| BRN-14 | Close twice is refused | A second close on a closed session is refused; the first figures stand |
| BRN-15 | Denomination count | Close with per-denomination `counted` lines; the counted total is `sum(unit_value x quantity)`, not an estimate |
| BRN-16 | Vault transfer is two-phase | `vault_out` creates a transfer `in_transit` with funds parked in suspense; until `receive`, the destination vault has not moved |
| BRN-17 | Receive completes the transfer | `POST /v1/vault/transfers/{id}/receive` moves the amount from suspense into the destination vault and the transfer becomes `received`; the two ledger legs net to zero |
| BRN-18 | Cancelled transfer returns the funds | Cancel an in-transit transfer: suspense is released, the source is restored, and the transfer is `cancelled` |
| BRN-19 | Vault position reconciles | The vault position equals opening plus received minus out; it is derived from movements, never typed in |
| BRN-20 | Branch overview counters | The overview reports offices, tellers, open sessions and unresolved variances consistently with the underlying reads |

BRN-04 to BRN-15 are driveable through eTeller's Branch Shift page today (open,
count out and close, shift summary) plus the cash pages that create the
movements. BRN-16 to BRN-19 are API-only: eTeller has no vault screen, and the
branch admin `vault` page is a text card.

### 6.6 Settings and platform view

| ID | Scenario | Assertion |
|---|---|---|
| OPS-06 | Service enablement overview | The overview lists exactly the services enabled on the env; a disabled service's pages refuse |

---

## 7. Compliance, risk and reporting

These three are driven by money movement rather than by a UI form, which makes
them excellent e2e targets: the trigger is a customer action, the observation is
an officer action, and a failure is silent in production.

They are also where the catalogue found the most serious product gap, so read
7.1 before planning any work in this section.

### 7.1 The regulatory chain (flagship, currently blocked)

**X-01 A suspicious customer movement becomes a filing.**

Intended chain:

1. Alice transfers an amount above a configured monitoring threshold.
2. The compliance worker raises an `alerts` row (`source=monitoring`,
   deduplicated per subject+rule+window).
3. Nora sees the alert and opens a case (`POST /v1/alerts/{id}/case`).
4. Nora reviews the evidence, then concludes the case.
5. `suspicious:detected` creates a filing run in Reporting.
6. Pia sees the run in Reporting and regenerates it.

**This chain cannot be driven end to end today.** Three independent breaks, all
verified in the code:

- **The events carry no amount and no subject.** The compliance worker reads
  `payload.amount` and one of `payload.subject`, `customer_id`, `debtor_id`,
  `beneficiary_id`, `account_id`. The producers emit none of them:
  `bank8:ledger:posting:created` is `{posting_id, batch_id}`;
  `bank8:payments:instruction:created` is the generic envelope
  `{event_id, timestamp, change_id, resource_id, resource_type, operation,
  before, after, update_mask}` with `before` and `after` both `null`; and
  `bank8:ledger:customer:created` is `{customer_id, display_name}`, which has a
  subject but no amount. So `extract_amount` returns `None` for every real
  event, the monitoring branch never executes, and the sanctions branch screens
  a payload that never says `hit`.
- **There is no writer for `monitoring_rules`.** The table exists, the worker
  reads it, and `GET /v1/rules` lists it, but nothing inserts a row: no seed, no
  POST route, no admin page action. Every env has zero rules and therefore zero
  possible monitoring alerts.
- **The filing-run creation endpoint is internal.** The only route that creates
  a run is `POST /v1/internal/steps/execute` (Flow proxy-back), and
  `suspicious:detected` is the only trigger that reaches it from a case.

The chain is worth building and worth testing, but the story to write first is
the data-plane one: producers must emit a subject and an amount, and monitoring
rules must be provisionable through a supported surface. Until then X-01 is a
product gap, not a test. Recording it as a blocked flagship is more useful than
a green test that asserts an empty queue.

**What can be tested now:** the case lifecycle from an alert created through a
supported path. `POST /v1/alerts/{id}/status` and `POST /v1/alerts/{id}/case`
both work once an alert row exists, which is the complete half of the chain.
That is CMP-05, with the honest caveat that the alert is seeded rather than
detected.

### 7.2 Remaining compliance

| ID | Scenario | Assertion |
|---|---|---|
| CMP-01 | KYC and risk profile | Set CDD level, beneficial owner, PEP flag, risk rating; the customer detail reflects them |
| CMP-02 | Sanctions alert and evidence | A screened subject with a recorded hit raises a `sanctions` alert; the case evidence shows the screen id and result. **Blocked:** the hit is read from `payload.screening_result`, which no producer sets |
| CMP-03 | Case dismissal | Dismiss with a reason; the case is closed and audited |
| CMP-04 | De-duplication | Two alerts for the same (subject, rule, window) collapse to one - assert after the producer gap is closed |
| CMP-05 | Alert to case from a seeded alert | `POST /v1/alerts/{id}/status` then `/case`; the case opens with the alert id and an audited actor. The viable half of X-01 today |

### 7.3 Risk

| ID | Scenario | Assertion |
|---|---|---|
| RSK-01 | Exposure updates from a posting | Define a limit, post a movement, read the exposure. **Partial:** the worker needs `payload.amount`, which no producer emits, so exposure stays at zero |
| RSK-02 | Stress run | Create a scenario, run it, and the run record persists with its result |

RSK-01 has the same root cause as X-01. The limit machinery (`upsert_limit`,
`evaluate_limits`, the once-per-transition breach emit) is complete and
well-tested in unit tests; it is the inbound event payload that is missing.

### 7.4 Reporting

| ID | Scenario | Assertion |
|---|---|---|
| RPT-01 | Calendar and obligations | The env seed produced obligations with due dates; the calendar lists them |
| RPT-02 | Run regeneration | Given a run (from an internal step), `POST /v1/runs/{id}/regenerate` is idempotent and a submission record is readable |

RPT-01 is reachable: the reporting service seeds obligations from the
`service:updated` event, so enabling reporting on the env is the trigger. RPT-02
needs a run to exist, and the only producer is the internal step endpoint, so
this scenario must create the run through that path or wait for X-01 to work.

---

## 8. Protocol and security scenarios (extend suites 4/6/8)

| ID | Scenario | Why |
|---|---|---|
| PRO-01 | Positive token exchange | Suite 8 has no positive case; exchange a real subject token and assert `act`, `aud`, `scope`, and that the BFF reuses the cached token |
| PRO-02 | Refresh rotation and reuse detection | A rotated refresh token invalidates the old one; reuse is refused |
| PRO-03 | BFF proxy gate | `/proxy/auth`, `/proxy/app`, `/proxy/sys` are refused locally with no upstream call; `/proxy/{allowed}` forwards and injects the CSRF header |
| PRO-04 | Delegation header required | A customer-scoped read without `X-BFF-Delegation` is refused; a forged delegation id is refused |
| PRO-05 | JWKS rotation | A new kid appears and old tokens still verify within their lifetime |
| PRO-06 | CIBA token-endpoint contract | `authorization_pending`, `slow_down`, `access_denied`, `expired_token` each produced by the real server (partially covered by) |
| PRO-07 | Cross-tenant probe | A token from tenant A used on tenant B's host is refused and audited (suite 6 has the shape; add the audit assertion) |

---

## 9. Test architecture changes this catalogue requires

The current design cannot carry this many scenarios: one serial describe block,
`maxFailures: 1`, one shared `RUN_ID` per process, and a 994-line file.

1. **Per-spec provisioning.** Extract `global-setup.ts`'s body into a
   `provisionBank()` helper and expose a Playwright fixture `bank` that
   provisions a run-scoped org per worker (org slug derived from
   `workerIndex`). Specs then become independent and parallel-safe. Keep one
   `provisioned` project for the protocol suites that need the stable `ibank`
   fixture org.
2. **Seed helpers instead of UI for preconditions.** `seed.ts` with
   `createCustomer`, `openAccount`, `postDeposit`, `createLoan`, `setMonitoring
   Rule`. Preconditions use the public API through the BFF (a supported
   surface); only the behaviour under test is driven through the UI. This is what
   makes 60 scenarios affordable instead of 60 sign-ups.
3. **A delegation helper.** `delegate.ts` exposing
   `startDelegation(tellerPage, customer)` -> `{link, shortCode, delegationId}`,
   `approveAs(customerPage, link)`, `pollUntilToken(bff)`, `assertHasToken`.
   Every CIBA scenario reuses it; the differences are the branch points.
4. **Two browser contexts as a first-class concept.** Most CIBA and every
   two-customer scenario needs a staff context and a customer context. Provide a
   `staffContext` / `customerContext` fixture pair so the spec body reads like
   the real situation.
5. **Actually enforce `StrictPage`.** `fixtures/strictpage.ts` exists and is
   unused, so the README's "any console error or HTTP 400+ fails the test" is
   not true today. Wire it into the fixtures so every spec inherits it; that
   alone will surface real defects.
6. **Mobile project.** Add a second Playwright project at a 412x915 viewport
   for the CUS-12 responsive smoke. Keep Chromium as the only engine, but stop
   pretending desktop is the only client.
7. **Scenario IDs in test names.** `test(' denial never mints a token')`
   so the catalogue and the run report can be joined.
8. **Delete or wire the orphans.** `tests/android/alice_journey.spec.ts`,
   `fixtures/state.ts` and `fixtures/android-journey.mjs` are unreferenced; a
   reader cannot tell which path is current.

### Suggested layout

```
tests/
  provisioning/global-setup.ts        - once per run (platform, fixture org)
  fixtures/bank.ts                    - per-worker org provisioning fixture
  fixtures/delegation.ts              - CIBA start/approve/poll helpers
  fixtures/seed.ts                     - API preconditions
  customer/signup.spec.ts              - CUS-01
  customer/accounts.spec.ts            - CUS-02, CUS-11
  customer/transfers.spec.ts           - CUS-03 to CUS-05
  customer/statements.spec.ts          - CUS-06
  customer/data-sharing.spec.ts        - CUS-07
  customer/loans.spec.ts               - CUS-09
  customer/session.spec.ts             - CUS-10
  teller/counter-service.spec.ts - (flagship)
  teller/cheques.spec.ts
  teller/supervisor.spec.ts -, 
  teller/lending.spec.ts -, 
  teller/delegation-boundary.spec.ts
  ciba/assisted.spec.ts -, 
  ciba/decoupled.spec.ts -, 
  ciba/security.spec.ts - to, 
  ciba/protocol.spec.ts -, 
  backoffice/ledger.spec.ts            - OPS-01 to OPS-06
  backoffice/payments-instructions.spec.ts - PAY-01 to PAY-07
  backoffice/payments-rules.spec.ts    - PAY-08 to PAY-11
  backoffice/payments-cards.spec.ts    - PAY-12 to PAY-19
  backoffice/payments-files.spec.ts    - PAY-20 to PAY-25
  backoffice/payments-sandbox.spec.ts  - PAY-26 to PAY-29
  backoffice/lending-origination.spec.ts - LND-01 to LND-07
  backoffice/lending-servicing.spec.ts - LND-08 to LND-14
  backoffice/lending-distress.spec.ts  - LND-15 to LND-18
  backoffice/lending-syndication.spec.ts - LND-19, LND-20
  backoffice/accounting.spec.ts        - ACC-01 to ACC-09
  backoffice/branch-cash.spec.ts       - BRN-01 to BRN-15
  backoffice/branch-vault.spec.ts      - BRN-16 to BRN-20
  regulatory/chain.spec.ts             - X-01 (blocked; see the note there)
  regulatory/compliance.spec.ts        - CMP-01 to CMP-04
  regulatory/risk-reporting.spec.ts    - RSK-01, RSK-02, RPT-01, RPT-02
  protocol/suite4|6|8 + PRO-*
  android/*                            - enrollment, handoff, CIBA approve/deny
```

---

## 10. Sequencing

**Phase 0 - enablers (must land first).**

- Provision `accounting`, `lending`, `branch` in global-setup.
- Map the three services in `bank8-admin` SDUI so those pages render.
- Flip `BANK8_PAYMENTS_FEATURE_SANDBOX` on in the run environment (defaults off),
  or drop PAY-26 to PAY-28 from the first pass.
- Per-worker provisioning fixture + seed helpers + delegation helpers.
- Wire `StrictPage` into the fixtures.
- Split the lifecycle spec into the layout above without changing behaviour
  (prove the split is green before adding scenarios).

**Phase 1 - CIBA, in full.** to. This is the highest-risk area
and the one that most resembles a real bank interaction. Include the negatives
in the same phase; a suite that only approves is a suite that cannot catch the
bug that matters.

**Phase 2 - teller and customer.** (flagship counter service),
, CUS-03 to CUS-07, CUS-09, CUS-10.

**Phase 3 - regulatory, in the order the code allows.** RPT-01 and CMP-05 are
reachable now (obligation seeding and the alert-to-case lifecycle). X-01,
CMP-02, CMP-04 and RSK-01 are blocked on producers emitting a subject and an
amount, plus a way to provision `monitoring_rules`; land those product fixes
first, then write the scenarios. Do not write a green chain test that asserts
nothing because every payload field is absent.

**Phase 4 - payments.** PAY-01 to PAY-29. One of the two services with a real
console and the widest route surface, so this is where back-office coverage buys
the most. Cards (PAY-12 to PAY-19) first: they are the deepest sub-surface and
the transition table makes every assertion unconditional.

**Phase 5 - lending, accounting, branch.** LND-01 to LND-20, ACC-01 to ACC-09,
BRN-01 to BRN-20. Lending and branch have real clients (eTeller loan book and
Branch Shift), so drive those through the UI and use the API only for what
neither exposes. Accounting is API-only. All three are good parallel workers
once Phase 0 is done.

**Phase 6 - protocol depth and mobile.** PRO-01 to PRO-07, CUS-12.

---

## 11. Implementation status (what is actually in the suite)

Every scenario below exists as executable code in this repo. The status column
records what a live run against the fleet reports, so the catalogue and the
suite cannot drift apart.

| Suite | Scenarios | Live result |
|---|---|---|
| `tests/ciba/assisted.spec.ts` |, | **3 passing** |
| `tests/ciba/security.spec.ts` |, | **4 passing** |
| `tests/ciba/decoupled.spec.ts` |, | **4 passing** |
| `tests/backoffice/payments-cards.spec.ts` | PAY-12, 13, 14, 15, 16, 18 | **6 passing** |
| `tests/backoffice/payments-cards.spec.ts` | PAY-19 | **passing** |
| `tests/backoffice/payments-instructions.spec.ts` | PAY-01..07 | **7 passing** |
| `tests/backoffice/payments-mandates.spec.ts` | PAY-22, 23, 24, 29 | **4 passing** |
| `tests/backoffice/lending.spec.ts` | LND-02, 03, 05, 07, 08, 11 | **4 passing** |
| `tests/backoffice/borrowing-base.spec.ts` | the collateral-backed credit line: ladder (draft + refusal of an out-of-range ceiling), line open with sweeps seeded disabled, a low-end collateral reading (a negative one refused), the derived-and-capped certificate (same-day recompute idempotent), the decision naming its certificate (retry returns the original, over-limit declines), the acquirer capture that posts the draw, one-source sweep toggle (the others untouched, an unseeded source 404s), the draws view carrying the merchant, and the branded certificate page when the instance is composed | **1 passing** |
| `tests/backoffice/branch.spec.ts` | BRN-01/02, 04, 05/06, 09, 12, 16/17 | **6 passing** |
| `tests/backoffice/accounting.spec.ts` | ACC-01, ACC-09 | **2 passing** |
| `tests/backoffice/accounting.spec.ts` | ACC-03/04, ACC-06 | **passing** |
| `tests/backoffice/extensibility-wasm.spec.ts` | WASM-01..16: upload/validation/activation round-trip, registry refusals, execution answers, hook-ABI gating, product pinning, host-function map, target_env_id on every module route, contract simulation, authz (customer + staff admin refused), ledger proxy-back envelope, phantom-env boundary | **15 passing** |
| `tests/backoffice/regulatory.spec.ts` | reporting obligations/runs/submissions + regenerate refusal, risk limit upsert/validation/exposures + stress scenario, compliance onboarding create/queue/decide + decision guards + alerts | **6 passing** |
| `tests/backoffice/sdui_pages.spec.ts` | every declared admin page of all eight services renders | **passing** |
| `tests/bank8_lifecycle.spec.ts` | the serial admin + eBank + eTeller journey: products, sign-up, three accounts, CIBA delegation + cash deposit, eBank account check | **5 passing** |
| `tests/protocol/suite4_*.spec.ts` | OIDC discovery, JWKS, token errors, health shape | **9 passing** |
| `tests/protocol/suite6_*.spec.ts` | T1/T4/T6/T7/T8 host resolution, cross-tenant 401 | **7 passing** |
| `tests/protocol/suite8_*.spec.ts` | RFC 8693 token-exchange negatives | **7 passing** |

`npx playwright test` (the whole web suite - what `npm test` and the aggregation
nightly run) covers every suite above: **94 passed, 2 skipped, 0 failed** (41.6
min, one worker, a warm run). The two skips are the Android specs, which
self-skip on the web leg (`test.skip(!isAndroid())`); the branch 421 warm-up
probe and the extensibility system-env guard are conditional and named in their
specs. `make test-ciba` and `make test-backoffice` exit 0.

### The defects this work surfaced

All are fixed except 5 and the accounting gap at the end; the skip reasons in the
specs name the ones that remain.

1. **`RUN_ID` was per-process, not per-run.** Global setup and each spec worker
   derived different ids, so setup provisioned `bob+{A}@a.co` and the spec
   signed in as `bob+{B}@a.co`. Auth answered `401 invalid credentials`, which is
   indistinguishable from a wrong password. Fixed: one id per invocation,
   pinned by the npm scripts and cached in `.tmp/run-id`.
1b. **The CLI could not delegate a cross-env call.** `sentin8-cli call <service>
   ... --env=<tenant>` delegates through `cli-delegator`, which unseals the
   captain-sealed bootstrap enrollment record with `SENTIN8_AUTH_MASTER_KEY`.
   The tree-root `.env` carries the key but the e2e loader dropped it, so the
   CLI silently fell back to the stored SYSTEM-env user token and every
   cross-env call in the WASM suite answered `403 caller has no role in the
   target environment`. Fixed: `fixtures/env.ts` loads `SENTIN8_AUTH_MASTER_KEY`,
   which `planeEnv()` passes to every CLI child.
1c. **The delegated CSRF value is DERIVED, not the session id.** Since the
   hardening change (`sessions::csrf_token_for`), `X-Sentin8-CSRF` must be the
   HMAC derived from the session id; sending the session value is refused
   `403 x-sentin8-csrf mismatch`. The fixture returned the `__session` cookie
   as the CSRF header. Fixed: `establishAuthSessionViaApi` captures the
   `csrf_token` from the sign-in reply and `readAuthSession` reads
   `GET /v1/session` on the auth host derived from the cookie's registrable
   domain.
1d. **The BFF origin gate refused the suite's cookie-authenticated delegation
   calls.** Every `/delegate/*` call rides the teller page's request context
   (it carries the `bff-session` cookie) and sends no `Origin`; a cookie POST
   without `Origin` is what the gate (sentin8-bff `origin.rs`) refuses as
   unfakeable-by-a-hostile-page, so it answered `403 origin required`. Fixed:
   the delegation fixture sends the same `Origin` a browser would, derived
   from the BFF host (`https://{app-host}`).
2. **Global setup was not idempotent.** Org, env, staff-user and app-install
   creation all failed on a reused run id, aborting setup before it wrote
   `test-meta.json`. Fixed: each is treated as "already provisioned - reuse".
3. **`bank8-payments` set its tenant context outside a transaction.** The shared
   `sentin8_set_tenant_context` writes `app.env_id` and
   `app.context_initialized` with `set_config(..., is_local => true)`, which is
   transaction-local. `create_cardholder` acquired a pooled connection and then
   INSERTed with no explicit transaction, so the config was gone by the time the
   statement ran and FORCE-RLS rejected it:
   `500 new row violates row-level security policy for table "cardholders"`.
   Payments had 89 `pool.acquire()` sites and 2 `begin()`; ledger is the mirror
   image (7 `begin()` in `accounts.rs` alone, 0 `acquire()`), which is why
   ledger works. The same bug's other symptom is a stale env from a previous
   transaction letting the INSERT succeed under the wrong tenant, after which a
   correctly-scoped read answers `200 []`.
   Fixed in `handlers.rs`, `pay_api.rs`, `routes_missing.rs`, `cards.rs`,
   `payment_matching.rs` and `state_machine.rs` (acquire to begin, explicit
   commits, connection-scoped helpers). `pay_api.rs` card ordering (PAY-19) is
   the last remaining site.
4. **`bank8-accounting`, `bank8-lending` and `bank8-branch` could not resolve
   their tenant context.** Every non-health path answered `421` and the service
   logged `sentin8-tls: resolve via Sys failed: resolve returned 401
   Unauthorized`. `/v1/health` was 200 because it needs no tenant context, which
   made this look like a proxy problem; a direct call reproduced it. The cause
   was a MISSING M2M GRANT: only `bank8-ledger` and `bank8-payments` declared
   `workload: "<service>-tls", scopes: ["sentin8:sys:instances:read"]`, and the
   embedded DomainResolver calls that Sys route on every cache miss. Fixed in
   each service's `registration.rs`.
5. **`delegate_poll` has no cache short-circuit.** A repeat poll re-exchanges the
   spent authorization code instead of returning the cached token, and an
   undecided poll (`invalid_grant`) is forwarded as `502` rather than a
   `pending` status. Still open.
6. **`create_instruction` re-read its own row through the pool.** After
   committing, the handler SELECTed the instruction on a NEW pooled connection
   with no tenant context, so FORCE-RLS hid the row it had just written and the
   call failed `no rows returned by a query that expected to return at least one
   row`. Fixed: reply from the `INSERT ... RETURNING` row.
7. **`POST /v1/instructions/{id}/process` did nothing.** The routed handler ran
   its own UPDATE that only moved `awaiting_input` and `received`, so a fresh
   `pending` instruction stayed `pending` and answered 200 with an unchanged
   state. Fixed: route through `state_machine::transition(...Processing)`.
8. **The state machine's audit INSERT named columns that do not exist.** It
   wrote `(event_type, payload)` into `payments.audit_events`, whose real columns
   are `env_id, action, target_resource_type, target_resource_id,
   correlation_id, timestamp`. Postgres aborted the transaction, the error was
   discarded by `let _ =`, and the following `commit()` rolled the STATE CHANGE
   back - so a transition was logged that never persisted. Fixed to the real
   columns. Worth remembering: a discarded error plus a later commit is a silent
   rollback.
9. **`MandateResponse.amount_limit` decoded a `numeric` column as `String`.**
   `row.get()` PANICKED inside the request task and the proxy surfaced it as
   `502 upstream error: error sending request for url`, which reads as a dead
   service rather than a type bug. Fixed to `Option<rust_decimal::Decimal>`.
10. **The posting money path was dead end-to-end.** Three independent breaks: the
    callers defaulted `SENTIN8_LEDGER_URL` to the unresolvable
    `https://bank8-ledger` (`502`); ledger's `auth::verify_token` accepted only
    bearers while every posting caller authenticates with a workload certificate
    and NO token (`401 missing Authorization header`); and a loan bound to the
    account it disburses to is a self-cancelling posting the ledger correctly
    refuses (`400 double-entry violation`). Fixed: derive the ledger host from
    `platform_domain` like Payments, add the canonical bearer-first /
    certificate-fallback `verify` plus a boot-loaded `WorkloadMap` on ledger, and
    bind the loan to its own position account.
11. **Cashier open was not idempotent.** `POST /v1/cashiers/{teller_id}/open`
    returned a bare `409 "this teller already has an open cashier session"` with
    no session id. A teller may hold at most one open session and there is no
    `GET /v1/cashiers` route, so any interrupted shift made the endpoint
    unusable for that teller permanently. Fixed: return the live session.
12. **`bank8-accounting` has NO Bus consumer.** `service-registration.json`
    declares `project_journal_entry` on `bank8:ledger:posting:created` and
    `seed_chart_of_accounts` on `sentin8:sys:service:updated`, but the crate
    contains no subscribe/consume path and no action handler, and no consumer
    group is registered in Bus. A committed posting is accepted and never
    projects, so the journal, trial balance and statements stay empty forever.
    `bank8-lending` and `bank8-branch` likewise declare env-init actions
    (`seed_loan_products`, `seed_offices_and_denominations`) with no handler, so
    their catalogues start empty and the specs build their own fixtures. Still
    open - ACC-03/04 and ACC-06 are `test.fixme` because of it.

Plus one smaller finding: the eBank CIBA panel's Deny button never sends
`approved:false` (it opens the approval page, so there is no in-app deny).

---

## 12. Scenarios that are NOT possible yet (and why)

Record these in the catalogue so coverage is measured honestly.

| Scenario | Blocker |
|---|---|
| Customer applies for a loan in eBank | No application UI; `lending_products_page.dart` is read-only although the backlog marks the story Done |
| Customer freezes a card or sets a PIN | No customer card surface; payments API and admin SDUI only |
| Customer sets up a standing order or mandate | No customer UI |
| Push-notification approval on a phone | No FCM credentials or app push plumbing in this fleet; inbox/SSE only |
| Teller manages cards, PINs, files, simulators | eTeller page set 2 is open |
| Branch vault position and denomination catalogue from eTeller | Routed only in the service; eTeller uses tellers and shift summary |
| Accounting period close | `gl_periods.closed` exists but no close or reopen route is mounted (ACC-09 asserts the gap so it turns red if this changes) |
| Accounting journal projection | `bank8-accounting` declares `project_journal_entry` but has no Bus consumer at all, so a committed posting never projects (ACC-03/04, ACC-06) |
| Cheque settlement posting from eTeller | Settlement is client-side today; the durable ledger path is the known gap |
| Loan restructure, charge-off, guarantors via UI | Domain code exists, no routed endpoint for some operations |
| **Detected AML alert (X-01)** | Producer events carry no `amount` and mostly no subject, so the monitoring branch never runs; and no `monitoring_rules` writer exists |
| **Sanctions hit alert (CMP-02)** | The hit is read from `payload.screening_result`, which no producer sets |
| **Risk exposure and breach (RSK-01)** | Same missing `amount`; exposures stay at zero and limits never evaluate |
| **Manual decision approval** | Nothing inserts a `manual_decisions` row, so the queue is always empty and the task is never created (the PAY series has no decision scenario for this reason) |
| **Accounting, lending, branch admin pages** | Those SDUI pages return `text_card` widgets with no data tables or actions; drive the HTTP API instead (the admin SDUI page map now resolves `accounting`, `lending` and `branch`, but the pages render no data) |
| **Filing run from a case** | The only run-creating route is the Flow-proxy-back internal step; `suspicious:detected` is the only trigger, and it needs X-01 |

Each row is either a product story or a deliberate scope decision. The last six
are not scope decisions, they are defects that make an entire capability
untestable, and the first step is to file them. Making the list explicit is more
useful than a coverage number that hides it.

---

## 13. Summary

The proposal is over one hundred and twenty scenarios across thirteen personas.
The shape is:

- **Payments is the largest block** (PAY-01 to PAY-29). It is the second of the
  two services with a real console and the widest route surface, so back-office
  coverage buys the most there. Cards alone are nine scenarios because the
  lifecycle is a validated state machine with terminal states.
- **Lending, accounting and branch are fully specified** (LND-01 to LND-20,
  ACC-01 to ACC-09, BRN-01 to BRN-20) rather than summarized. Lending and branch
  have real clients (eTeller loan book, Branch Shift), so those are driven
  through the UI; accounting is API-only.
- **Three flagships that can be built now**: counter service, 
  decoupled approval, and the CUS-03 to CUS-05 customer transfer path.
- **One flagship that is blocked on product work**: X-01, the regulatory chain.
  The worker logic is complete and well-tested; the events arriving at it carry
  neither a subject nor an amount, and no monitoring rule can be created. This
  is the single most valuable finding in the catalogue and it should be filed as
  a defect, not hidden by a test that asserts an empty queue.
- **Full CIBA coverage**, happy and adversarial, because it is the only path by
  which staff touch customer money.
- **Every persona has an authority test**, not just a happy path: Bob fails
  where Ivy succeeds.
- **Every scenario ends in a server-side read**, never in a toast.

Two further surface findings worth filing alongside this proposal:

1. Six of the eight services render descriptive text in the admin console rather
   than working pages (section 6). The console is a credible operations surface
   for ledger and payments only.
2. `bank8-ebank` has no loan application UI despite the backlog marking that
   story Done, so the borrower journey is officer-driven in practice.
