# Security

The security model for the IC-WBT app (Integrated Catchment - Water Balance
Tool; repo slug water-management). The data it holds is
catchment configuration and farm-level water use for named farms. It is not
financial data, but it is commercially sensitive to the client and may be
personal information under POPIA (see [plan.md questions](./plan.md#questions-for-the-client)).

## Authentication

- **Accounts:** email + password, 8–200 characters. Passwords are hashed
  with **Argon2id** (OWASP's first choice; RFC 9106) from Node's own
  `node:crypto`, as a standard PHC string carrying its parameters
  (`$argon2id$v=19$m=65536,t=3,p=1$<salt>$<tag>`: 64 MiB, 3 passes, a 16-byte
  random salt, compared in constant time; `auth/password.ts`). Argon2id reads
  the whole password, so long passphrases are never cut short. Under vitest
  and on the e2e API server (`PASSWORD_HASH_FAST=1`, an override Lambda
  refuses at startup) new hashes use the smallest parameters. An account
  hashed before 2026-10 has a **bcrypt** hash (`bcryptjs`, cost 12), which
  still checks; its next right password anywhere (sign-in, adding a
  factor, changing the address or the password, deleting the account,
  which a refusal can leave in place; `rehashFor`/`storeRehash` in
  `auth/routes.ts`, `auth/auth.db.test.ts`), replaces it with an Argon2id one (only if it is still
  the hash just checked; it revokes no session; issue #382). Changing or
  resetting the password replaces it anyway. Until
  then bcrypt reads only the first 72 bytes of its password. A hash with
  other Argon2id parameters than new ones get is upgraded the same way, so
  raising them later needs no migration. Emails are `citext`, so lookups
  ignore case. The hash never leaves the backend.
- **Session:** an HS256 JWT signed with `AUTH_JWT_SECRET` (`jose`). It carries
  the user id and a random session id (`jti`, required: a token without one
  is refused, since it could never be signed out) and has a 7-day expiry. It sits in the **`wm_session` cookie**,
  which is `HttpOnly`, `SameSite=Lax` and `Secure` (Secure can be turned off
  only for plain-http local dev). JavaScript never sees the token.
- **Same-origin in production.** CloudFront serves the site and proxies
  `/api/*`, so the cookie is first-party. Together with `SameSite=Lax`, this
  blocks cross-site POSTs from carrying the session. CORS allows only the
  `ALLOWED_ORIGINS` list (with credentials; `Content-Type` is the only allowed
  request header). The API accepts JSON bodies only.
- **CSRF middleware.** Hono's `csrf()` (`backend/src/app.ts`) additionally
  rejects cross-origin, non-safe requests whose `Origin` isn't in
  `ALLOWED_ORIGINS` (`403`) — a second layer alongside `SameSite=Lax` against the
  cross-site form posts a browser can still make without triggering CORS.
- **Revocation:** every signed-in request re-reads `app_user.sessions_revoked_at`;
  a session issued before it (JWT `iat_ms`, falling back to `iat`) is rejected,
  as is a session for an account that no longer exists. A password reset sets
  the watermark, so it signs out every device, including a thief's, and so
  does `POST /auth/logout-everywhere` ("sign out everywhere", for a lost
  laptop or a suspected copied cookie). Changing the password while signed
  in (`POST /auth/change-password`, the Account page) sets it too. The
  watermark only moves forward (`app_user_sessions_watermark`, 067): an
  update to an earlier time or to NULL keeps the later one, so no update can
  revive a signed-out session. It then
  re-issues this device's cookie, so only the device that changed it stays
  signed in. **Plain logout** (`POST /auth/logout`) signs that one session
  out on the server as well as clearing its cookie (issue #51): its `jti`
  goes into `revoked_session` (102, through `app_revoke_session`, under the
  signed-in account only) until the token would have expired, and the same
  one-statement check reads it (`app_session_state`), so a copied cookie
  stops working at sign-out, not 7 days later. The account's other sessions
  stay signed in. A sign-in left at the code step ends with it: its
  two-step challenge is revoked the same way and its `wm_mfa` cookie
  cleared (`auth/mfa.db.test.ts` "signing out at the code step"). Tests:
  `auth/session.db.test.ts` "signing out". Rotating
  `AUTH_JWT_SECRET` logs everyone out.
- Login returns the same error for an unknown email and a wrong password.
- **Sign-in lockout** (`login_throttle`, `backend/src/auth/routes.ts`
  `LOGIN_THROTTLE`): the 5th sign-in attempt in a row without the right
  password locks that **address** for 1 minute; each attempt after a lock ends
  doubles it (2, 4, 8 … minutes), capped at 15. While locked, login answers
  `429` with `Retry-After` and doesn't check the password. A correct password
  or a password reset clears the count; a day without attempts forgets it.
  The signed-in checks of the current password (changing the address or
  password, adding a factor, deleting the account) count on the same record
  and a right one clears it too, so asking for an address change again and
  again never locks the owner's own sign-in (`auth/email-change.db.test.ts`
  "a right current password is no failed attempt").
  It is keyed by the typed address, not the account, so an address with no
  account locks exactly the same way and the lockout reveals nothing about
  which accounts exist. Attempts are counted *before* the password check under
  a row lock, so parallel guesses can't slip past. Attempts made during a
  lock never extend it.
- **Trusted devices keep the lockout bounded** (070, `auth/device.ts`).
  Anyone can lock an address, and one wrong guess each time a lock ends
  locks it again, so a script could otherwise keep its owner out
  indefinitely (a reset cleared the count, and five guesses re-locked it).
  A browser that proved it knows the address's password (a correct
  sign-in, a password reset, sign-up, a password change) gets an
  `HttpOnly` `wm_device` cookie (180 days): a random device id and an HMAC
  (a key derived from `AUTH_JWT_SECRET`) over the address, the account's
  session watermark and the id. With a valid one, that browser's attempts
  count on its own `(address, device)` record in `login_device_throttle`
  (same 5 free attempts, same doubling to 15 minutes, a day to forget), so a
  stranger filling the shared record can't lock it, and its own sign-in
  clears only its own record. A cookie for another address, from before the
  watermark moved (reset, password change, "sign out everywhere"), or with a
  bad MAC counts on the shared record like any stranger; an unknown address
  can never have a valid one, so the no-enumeration property holds. A
  stolen device cookie buys its thief one more bucket at the same pace, no
  more. Plain logout keeps the cookie (it is what lets you back in during
  an attack); "sign out everywhere" retires it. The WAF's per-IP rate
  limits (below) are still the first line against spraying many addresses.
  Changing the password while signed in checks the current password through
  the same lockout (the device's record on a trusted device, else the
  address's), so a stolen session can't guess it faster than the sign-in
  form. Tests: `auth/login-throttle.security.db.test.ts` (the owner's
  device, a reset's browser and a new account's signing in through a
  stranger's lock with a no-cookie positive control; the device's own
  lock, doubling and cap; binding to address, watermark and MAC; hammering
  never extends a lock; the day boundary at 23 and 25 hours; the reset-mail
  cooldown at 50 and 70 seconds; time moved in the database, never slept).
- **Credentials never stand in for each other.** Most of the app's
  credentials share one shape (43 base64url characters, stored as SHA-256:
  verify, reset, invite, share, render and unsubscribe tokens, and a
  second-factor reset's confirm and cancel tokens, 205, each in its own
  table: `mfa_reset.confirm_hash`, `mfa_reset_cancel`), so each is
  looked up only in its own table and, for email tokens, for its own purpose.
  The backend reads a credential in exactly five places: the `wm_session`
  cookie (`auth/session.ts`), `Authorization: Bearer` on `/ingest/*` only
  (`ingest/auth.ts`), `?token=` on the one-click unsubscribe, the billing
  provider's `Stripe-Signature` on `POST /billing/webhook/:provider` only
  (`billing/provider/signature.ts`: an HMAC-SHA256 over `t.` + the raw body
  under `BILLING_WEBHOOK_SECRET`, compared in constant time, 300 s either way,
  a 256 KiB body cap; 404 unless the path names the configured provider, and
  `app_billing_apply` runs with no user, docs/billing.md § Webhooks and
  providers), and `?t=` on the mock provider's checkout and portal pages
  (`GET`/`POST /billing/mock/checkout` and `/billing/mock/portal`,
  `billing/mockCheckout.ts`; dev only). Those four routes are public: the
  credential is a signed session token (`billing/provider/mock.ts`: the
  account, the plan or subscription and the return URLs, HMAC-SHA256 under
  the dev `BILLING_WEBHOOK_SECRET` with its own context string, so it is
  never a valid webhook signature), for one account and one hour. They answer
  `404` unless `BILLING_PROVIDER=mock`, which production refuses (§ Infrastructure,
  "Production configuration fails closed"), so they never answer on the deployed API. The two POSTs are
  exempt from the CSRF check (§ Alerts, "The unsubscribe token" › CSRF), docs/billing.md § The
  mock. Every other token travels in its public route's JSON body. No route takes a token from a
  path parameter. An unsubscribe token turns off only its own subscription,
  whose person, project, kind and farm can never change (trigger
  `alert_subscription_stamp`). `auth/token-confusion.security.db.test.ts`
  presents every credential in every other kind's slot and sweeps the live
  route inventory, with each credential's own slot as the positive control;
  its source sweep fails when a new place starts reading a credential.

## Two-step sign-in

TOTP (RFC 6238) with recovery codes, issue #282, `150_mfa.sql`. One phished
password could otherwise publish a restriction to a catchment's farmers or
decide a licence application. Three decisions of the operator's, of
2026-10-08, shape it now:

1. **Who must use it** (`204_mfa_opt_in.sql`): required for the actions that
   reach people outside the team, and opt-in per project and team for the
   rest (Who must use it, below).
2. **Which factors count** (`206_mfa_email_code.sql`): an authenticator
   app, or a code by email (hydrologists find authenticator apps hard),
   beside or instead of the app; a recovery code stands in for either
   (Code by email, below).
3. **Recovering a lost factor** (`205_mfa_recovery.sql`): the person
   themselves after a 3-day wait, or a team admin for a member below admin
   at once, before the operator (Recovery, below).

"Has a factor" is **one test**, the SQL function `mfa_has_factor(p_user)`
(invoker's rights: as `water_app` RLS limits it to the caller's own rows;
called from the definer functions it sees any account), true for a confirmed
authenticator or confirmed codes by email; the API's `hasConfirmedFactor`
(`auth/stepUp.ts`) calls it, so the requirement, the sign-in challenge,
`GET /auth/mfa`, a sign-off's `cannotSign`, the reset functions and the team
admin's reset can't disagree. Removing factors is **two functions**:
`mfa_remove_factors(p_user, watermark)` removes every factor (the
authenticator, codes by email and their live code, the recovery codes), ends
a waiting reset and moves the session watermark, for a completed reset, a
team admin's reset and the operator; `mfa_remove_factor(p_user, method,
watermark)` is the owner turning off one factor (Recovery codes, below), and
falls through to the first when it was the last. Neither is granted to
`water_app`; the owner reaches the second through
`app_mfa_remove_own_factor`.

- **What it is.** An account can add an authenticator app (Account page,
  `POST /auth/mfa/totp/enrol` then `…/confirm`), codes by email (below), or
  both. From then on a right password at `POST /auth/login` buys no
  session: it answers `{ mfaRequired: true, methods }` (`methods`, the
  factors the account has, `totp` and/or `email`, so the page can offer
  "Email me a code"; `mfaRequired` stays for older clients) and sets a
  **5-minute challenge** cookie
  (`wm_mfa`, `HttpOnly`, `SameSite=Strict`), and `POST /auth/mfa/verify`
  trades the challenge and a code (six digits from the app or the email, or
  a recovery code) for the session and the trusted-device cookie. The challenge is a
  JWT under the session key with **its own issuer**, so it never passes as
  a session nor a session as it; it is good once (its `jti` goes into
  `revoked_session` through `app_claim_session`, 412, which says whether
  this request recorded it: of two sent at once with two right codes, the
  second rolls back, its code unspent, and gets `401 mfa_challenge_expired`;
  `auth/mfa.db.test.ts` "one challenge sent twice at once"), and a password reset voids it like a session (the
  watermark). `auth/token-confusion.security.db.test.ts` presents it in the
  session's slot and as a bearer key (refused) and at the code step with a
  code (accepted).
- **The session says how it signed in.** The JWT carries `amr` (RFC 8176):
  `["pwd"]`, or `["pwd", "otp"]` after a code (from verify, or from
  confirming an enrolment on this browser). `otp` covers an emailed code
  too: RFC 8176's `otp` is any one-time password, and the method isn't a
  claim (an unknown `amr` value makes a token invalid, so none was added;
  the security log records which factor was turned on or off). A token
  without `amr` (from before) is password-only; an unknown value makes the
  token invalid.
  Changing the password keeps the session's `amr`; turning a factor off
  moves the session watermark (every other session is signed out, so none
  signed in with it outlives it and counts again after a later
  re-enrolment) and reissues this browser's session: as `["pwd", "otp"]`
  while another factor is still on (the person just gave a code), else
  `["pwd"]`.
- **The code.** `auth/totp.ts`, on `node:crypto` (an HMAC-SHA1, the
  dynamic truncation and a modulus, RFC 4226 § 5.3), 6 digits, 30-second
  steps, one step either side of now. A step at or before the last one
  accepted is refused (`user_totp.last_used_step`), so a code can't be
  replayed. Tests: the RFC 4226 and RFC 6238 Appendix B vectors (SHA-1,
  SHA-256, SHA-512), the window and replay (`auth/totp.test.ts`).
- **The secret, at rest.** 20 random bytes, sealed by the backend before it
  reaches the database: AES-256-GCM under a key derived (HKDF-SHA256) from
  `APP_ENCRYPTION_KEY`, with the account id as authenticated data, so a
  sealed secret copied onto another account's row doesn't open
  (`auth/secretBox.ts`). `APP_ENCRYPTION_KEY` is an API runtime secret (the
  sops key `app_encryption_key`, § Runtime secrets); the committed dev value
  is a `dev-only-` placeholder `check:env` pins and the API refuses in
  production. Rotating it voids every authenticator: remove each through
  `mfa_remove_factor(…, 'totp', now())` as the schema owner (which keeps the
  recovery codes of accounts with codes by email still on) and have each
  person set theirs up again (deployment.md § Runbooks 15). Codes by email survive a rotation:
  only a live code (10 minutes) stops matching, and the next send is under
  the new key.
- **Code by email** (`206_mfa_email_code.sql`, `auth/emailCode.ts`,
  `auth/mfa-routes.ts`). Turned on from the Account page with the current
  password (`POST /auth/mfa/email/enrol`, through the sign-in lockout like
  the app's), which emails a code to the account's confirmed address;
  `…/email/confirm` takes it back and the factor is on. At sign-in, `POST
  /auth/mfa/challenge/email` (public: the `wm_mfa` challenge is the
  credential, as for verify) emails a code, and `…/mfa/verify` takes it like
  an app code; signed in, `POST /auth/mfa/email/send` emails one for the
  step-up, for turning a factor off and for new recovery codes. The code: six
  digits from `crypto.randomInt`, **10 minutes**, good once, one live code
  per account (a new send replaces it, whatever it was for), bound to its
  purpose (`enrol` confirms a pending factor, `use` everything else). It is
  stored as an **HMAC-SHA256 under a key derived from `APP_ENCRYPTION_KEY`**
  (HKDF-SHA256 with its own `info`, over the account id, the purpose and the
  code), not a plain SHA-256: a six-digit code has under 20 bits, so anyone
  who read the table (a backup, a leaked dump, an SQL injection) could try
  all million against a plain digest in a moment, account id mixed in or
  not; under a key the database never sees, the stored value is useless
  alone. The code table and the send log are deny-all; only
  `app_mfa_email_send` and `app_mfa_email_use` (SECURITY DEFINER, the
  current user only) and the removals (`mfa_remove_factor(s)`, which void the
  live code with the factor) write them, so nobody can plant a
  code of their choosing or skip the limits. **Every check goes through the
  code throttle** like an app code (a wrong emailed code counts the same).
  **Send limits** (an email costs money, and a stream of them is abuse): a
  minute between sends and at most five in a rolling hour per account,
  under the account's row lock (parallel sends queue; one goes), answering
  `429 mfa_email_wait` with `params.seconds` and `Retry-After`; a send the
  transport refused answers `503 mfa_email_failed` and still counts. The
  limits are per account, so someone who knows the password can spend the
  hour's five sends from the sign-in challenge and keep the owner's code
  email back for up to an hour; the recovery codes (or the app, if on) are
  the way in meanwhile, and the password should be changed, since it is
  known. On an account with both factors a six-digit guess is tried against
  the app and the email under one throttle count, so a guesser gets one more
  valid code per attempt; with the lockout the odds stay negligible. The
  email has no link (the code is typed where it was asked for) and keeps
  the code out of the subject (a lock screen's preview); it says what the
  code is for, so one nobody asked for stands out ("someone knows your
  password"). **The tradeoff, said on the Account page:** whoever reads the
  inbox can also reset the password (§ Password reset), so with codes by
  email the inbox alone guards the account, where the app needs the phone
  too. The app stays the stronger factor and is offered first; codes by
  email still stop a phished or reused password from working on its own.
  Tests: `auth/mfa-email.db.test.ts` (enrolment needs the password; the
  right, wrong, expired, reused and replaced code; the throttle; the send
  limits and the race; step-up and the fresh code; RLS with positive
  controls, the edges), `auth/emailCode.test.ts`, `mail/templates.test.ts`,
  `lib/auth/codeMethods.test.ts`, and end to end with the emails really
  sent, `e2e/tests/mfa-email-mailpit.spec.ts` (turning it on, signing in,
  Send again, a pack sign-off's fresh code, both ways on, turning it off).
- **Recovery codes.** Ten, shown once when the first factor (of either
  kind) is confirmed or when a new set is made (`POST
  /auth/mfa/recovery-codes`, which needs a code from the app or by email):
  10 characters from a 30-letter alphabet without look-alikes (about 49
  bits each), stored as SHA-256, each deleted when used. One set per
  account, kept while any factor is confirmed: adding a second factor shows
  none (`recoveryCodes: null`), and removing one keeps them while the other
  stays; they go with the last factor. Made harder to lose
  (205): the Account page offers them as a text file and on the clipboard
  (both made in the browser; the server sends them once, `no-store`), says
  how many are left, and warns at two or fewer to make a new set.
- **Enrolment needs the password.** `…/totp/enrol` and `…/email/enrol`
  check the current password through the sign-in lockout, as changing the
  password does, so a stolen session can't put its own factor on the
  account and lock its owner out. Adding a **second** factor beside one
  already on also needs a session that signed in (or stepped up) with a
  code (`403 mfa_step_up` otherwise, at …/enrol and …/confirm,
  `requireCodeForAnotherFactor`): a password-only session lives its 7 days
  after the first factor goes on, and with the password it could otherwise
  add a factor of its own and, by confirming it, become two-step without
  ever giving the owner's factor's code. At …/confirm the check runs before
  the code throttle counts (and again inside the confirm), so a refusal is
  never counted as a code guess (issue #881). The same rule holds for
  changing the email address, changing the password and deleting the account (`403 mfa_step_up`,
  `auth/stepUp.ts` `requireCodeIfEnrolled`, before the password is checked).
  Turning a factor off needs a code (from
  the app, by email, or a recovery code). Tests:
  `auth/mfa-email.db.test.ts` "adding a second factor needs a session that
  gave a code" (each order, a pending app or pending codes by email,
  refusals not counted on the throttle, positive controls).
- **Code throttle.** Every code check (sign-in, confirm, turn off, new
  codes) counts on the account's `mfa_throttle` row first, in its own
  transaction under a row lock, like `login_throttle`: the 5th wrong code in
  a row locks the account's code checks for a minute, doubling to 15; a right
  code clears it; a day forgets it. Only `app_mfa_attempt` and
  `app_mfa_succeeded` (SECURITY DEFINER, the current user only) touch it, so
  nobody can clear their own count. Each wrong code logs `login_failed`
  with reason `bad_code`, counted by the login-failed alarm. The WAF's
  per-IP limit on `/api/auth/*` covers `/api/auth/mfa/verify` too.
- **Who must use it.** Opt-in per project and team, and always for the
  actions that reach people outside the team (`auth/stepUp.ts`,
  `204_mfa_opt_in.sql`). The operator's decision of 2026-10-08, replacing
  the role-based requirement of 2026-10-01 (every project owner, team admin
  and assessor, and every signer): a requirement on every owner made a
  first-time owner set up an authenticator before they could invite a
  colleague to their own catchment, for actions whose harm stays inside the
  team (the team can see and undo who was added, what key was made), so it
  is the team's choice now.
  - **Opt-in.** `project.require_mfa` and `team.require_mfa`, off by
    default. An owner sets the project's, a team admin the team's (`PATCH
    /projects/:id { requireMfa }`, `PATCH /teams/:id { requireMfa }`; the
    switch on the Project page and in the team settings). Where the project
    requires it, or its team does (`app_project_requires_mfa`, a definer, so
    an owner shared a team project directly, who can't read the team row,
    is still held to it), its owners need a session signed in with a code
    before any owner action: `requireRole(…, 'owner')` calls
    `requireProjectStepUp` after the role check passes (so an outsider still
    gets 404 and learns nothing): members, invites, API keys, data feeds,
    share links, deleting the project, and the owner checks a route makes
    by hand (removing someone else from the project, leaving isn't; an
    owner making or revoking a share link of any kind). A run's sign-off
    (`POST …/runs/:runId/signoffs`) follows the project's setting too, with
    its fresh code (below): with the setting off it needs neither. Where
    the team requires it, `requireTeamRole(…, 'admin')` calls
    `requireTeamStepUp`, and removing someone else from the team is stepped
    up too; the team's setting also covers the owner actions on every team
    project.
  - **Always, whatever the settings.** The actions that reach farmers, the
    public or a licence decision, where a phished password does harm the
    team can't undo: publishing to farmers (`POST` and `PATCH
    …/publication`, publishing and withdrawing an outlook), recording the
    authority's decision on an application (`…/decide`), endorsing a
    published baseline (`…/publication/:pubId/endorse`), recording a
    signer's registration check (`…/registration-checks`), and signing,
    issuing and withdrawing an evidence pack (`requireFreshCode`, below).
    And a team admin removing a member's lost factor (Recovery, below)
    always needs a fresh code: it takes a factor off someone else's account.
    The legal reasoning of 2026-10-01 stands for these: a pack's sign-off
    is a professional statement under a real name on the public verify
    page, which an authority relies on, so it is only as strong as the
    signer's password without a second factor (a false one would be a GN
    R267 reg 20 offence by whoever made it, and a POPIA s19 failure by us),
    and a published restriction or a recorded decision reaches people who
    can't check who made it.
  - **Turning a setting on** needs the person turning it on to be signed in
    with a second factor themselves (`requireOwnSecondFactor`, the same
    `403 mfa_required` / `mfa_step_up`, so the prompt below shows), so a
    project can't lock out everyone at once. **Turning it off** is an
    owner's (admin's) action under the setting, so it is stepped up by the
    setting itself. Both are recorded in the history
    (`project.mfa_requirement`, `team.mfa_requirement` on each team
    project); only an owner may change the project's column, even through
    the database (`project_require_mfa_guard`, since `project_update` lets
    an editor update the row; `team_update` is admin-only already).
  - **The guards.** `auth/stepUp.test.ts` finds every hand-rolled `'owner'`
    / `'admin'` / `rank.owner` comparison in the backend and fails unless
    its file calls a step-up (`requireProjectStepUp`, `requireTeamStepUp`
    or `requireStepUp`) or is listed with why it gates no action, and
    checks that each always-required route still calls the unconditional
    check. Without a factor the answer is `403 mfa_required` ("set it up
    on your Account page"); with one but a password-only session, `403
    mfa_step_up` ("sign in again with a code"). Either factor counts. The
    check reads the session's `amr` from the request's `requestAuth`
    (AsyncLocalStorage, set by `requireUser`) and whether the account has a
    confirmed factor (`hasConfirmedFactor`, the one test above), so a
    factor turned off since sign-in no longer counts. Work outside a request (the job runner) isn't stepped up: no
    job kind needs more than editor, and the request that queued it was
    checked. Everyone may turn two-step sign-in on for their account, and
    is asked for a code at sign-in once they have. `GET /auth/mfa` says
    whether the person's roles need it (`required`: an owner or admin
    where a project or team requires it, a member acting for a responsible
    authority, or an assessor; false while the switch below is off, so the
    prompts say what the routes do). Any editor may publish to farmers, so
    an editor isn't told up front; the refused action prompts.
- **A fresh code for signing, issuing and withdrawing** (licensing
  positions item 9; provisional position, pre-counsel research,
  2026-10-01). A sign-off of an evidence pack (the applicant's
  specialist's included), issuing a pack and withdrawing one, and a run's
  sign-off where the project requires two-step sign-in
  (`requireProjectFreshCode`), also need a
  code (from the app or by email) **within the last 10 minutes**, not only at
  sign-in: a sign-off publishes a professional statement under a real name
  on the public verify page, and a session left open on a shared computer
  mustn't make one (a false one would be a GN R267 reg 20 offence by whoever
  made it, and a POPIA s19 failure by us). The session JWT carries `otp_at`
  (epoch ms), set only where a code was just checked (`…/mfa/verify`,
  `…/totp/confirm`, `POST /auth/mfa/step-up`) and never carried over by a
  re-issue (changing the password keeps `amr`, not `otp_at`); a token whose
  `otp_at` isn't a number or comes without `otp` is invalid.
  `requireFreshCode` (`auth/stepUp.ts`) answers `401 mfa_fresh_code` when
  it is older than 10 minutes (or more than a minute ahead), after
  `requireStepUp`, so enrolment still comes first (`403 mfa_required` before
  a first sign-off). The workspace asks for a code in a dialog
  (`layout/FreshCodeDialog.svelte`, its own chunk; `lib/auth/freshCode.svelte.ts`;
  with codes by email on, **Email me a code instead** sends one through
  `POST /auth/mfa/email/send`, which the same field takes),
  POSTs it to `/auth/mfa/step-up` (same throttle as every code check; a
  recovery code works and is recorded) and sends the action again, once
  (`lib/api/client.ts`). The step-up also turns a password-only session into
  a two-step one. Off with the switch below. Tests:
  `auth/stepUp.db.test.ts` (each action at 11 minutes, the step-up and the
  control), `lib/api/client.test.ts` (the retry).
- **The prompt.** Only a refused action prompts, never the role or a
  project's setting alone (the operator's decision, 2026-10-03, replacing
  the up-front banner of 2026-10-01, and kept by the opt-in of 2026-10-08: a
  project that never does a protected action is never asked, and one that
  does meets the prompt at that action, which the API refuses, so nothing is
  less protected). Turning a project's or team's requirement on without a
  second factor is refused the same way, so it prompts too. A `403 mfa_required` or
  `mfa_step_up` from any request (the API client's `onError`) shows a banner
  (`layout/MfaBanner.svelte`, its own chunk, mounted by
  `routes/+layout.svelte`; the state is `lib/auth/mfaPrompt.svelte.ts`):
  **Set up two-step sign-in**, a link to the Account page's panel
  (`/account#two-step`), or **Sign in again**, which signs out and returns to
  the page after the password and the code. The action's own error message
  stays where the page shows it. `GET /auth/mfa` (read once per account, and
  again when the tab comes back into view) only clears a refusal it shows
  resolved; its `required` still tells the Account page which roles need it.
  End to end against a server with the requirement on:
  `e2e/tests/mfa-required.spec.ts` (a second e2e API, `MFA_API_URL`: the
  Project page's switch refused, the prompt, set up, the switch on). The banner is English
  and stays off the translated pages (the Account page has its own warning,
  the farm view's roles never need it). Dismissable until the next refusal
  (every refused action brings it back, operator's decision, 2026-10-01), and
  for the rest of the tab (`sessionStorage`, so a reload doesn't bring it
  back; the operator's call, 2026-10-01). After a refusal, while the need stands, the account
  menu keeps a badge and leads with **Set up two-step sign-in** or **Sign in
  again with a code**, dismissed or not, so it never drops out of sight;
  signing out forgets the dismissal. Tests: `lib/auth/mfaPrompt.test.ts`,
  `e2e/tests/mfa-prompt.spec.ts` (the e2e server has the requirement off,
  so the spec plays the production answers with `page.route`).
  Tests: `auth/stepUp.db.test.ts` (with the setting off, an owner's and a
  team admin's actions and a run's sign-off on a password; with the
  project's or team's on, each refused without, with the same person signed
  in with a code as the positive control; the always-required actions
  refused with the setting off; turning it on without a factor refused;
  outsiders and viewers still get their 404 and 403).
- **The switch.** `MFA_REQUIRED=false` turns the requirement off for the
  backend's DB tests and the e2e API server, whose hundreds of fixtures
  publish, decide and sign with a password; `stepUp.db.test.ts` turns it
  back on. With it off, so is the check on turning a project's or team's
  setting on, and the settings themselves have no effect.
  Lambda refuses `false` at startup (`config/production.ts`) and so does the
  check itself (`mfaRequired`). Local dev requires it unless
  `.env.development.local` says otherwise (run-locally.md).
- **RLS.** `user_totp`, `user_email_otp` and `user_recovery_code` are the
  account's own rows for every command; `account_security_event` (a factor
  turned on or off, a recovery code used, new codes, a reset's steps) is the
  account's own and append-only (no update or delete, even for its owner, so
  a thief can't erase that they turned it off); `mfa_throttle`,
  `mfa_email_code` and `mfa_email_send` are deny-all. `auth/mfa.db.test.ts`
  and `auth/mfa-email.db.test.ts` prove each, with the owner's own rows as
  the positive control. A reset of a
  lost factor (`mfa_reset`, 205) is the person's own to read and nobody's to
  write; its cancel links and request cap are owner-only (Recovery, below).
- **Recovery** (operator decision, 2026-10-08; `205_mfa_recovery.sql`,
  `auth/mfaReset.ts`, `auth/mfa-reset-routes.ts`,
  `teams/mfa-reset-routes.ts`). A lost phone (or an inbox out of reach) with
  the recovery codes is a recovery code at sign-in, and with both factors on
  the other factor works. No code at all *and* lost codes has three ways
  out, the first two without the operator:
  - **The person, with a wait.** At the sign-in's code step (**Lost your
    phone and your recovery codes?**), `POST /auth/mfa/reset` needs the
    live `wm_mfa` challenge, so the password was proven a moment ago, and
    reveals nothing a person without the password could learn (the
    challenge is what only a right password buys). It changes nothing: it
    emails a confirmation link to the account's address (its own token
    kind, SHA-256 in `mfa_reset.confirm_hash`, single use, 1 hour; a new
    request voids an unused one, and so does a change of address, since the
    link went to the old one: `POST /auth/confirm-email-change` ends the
    account's unconfirmed reset through `app_mfa_reset_end_unconfirmed`, 414,
    as it deletes the other links mailed there; a confirmed reset keeps
    waiting, its emails going to the new address). Following it starts a **3-day wait**
    (`effective_at = now + 72 h`, the constant `MFA_RESET_WAIT`: no
    environment can shorten it). During the wait the factor keeps working;
    the start, a reminder every 24 hours (none in the last 2 hours) and the
    end are emailed, each with a **cancel link that needs no sign-in**
    (another token kind, `mfa_reset_cancel`, one per email, all valid until
    the reset ends). Any right code from the owner cancels it (`…/verify`,
    `…/step-up`, new recovery codes and turning a factor off; from the app, by email, or a
    recovery code), since it proves they still have a factor. So a thief
    who has the password *and* the inbox of an account with only the app
    still has to get past three days of emails to the owner, any one of
    which stops it (with codes by email on, the inbox is already a factor,
    the tradeoff under Code by email); one who has
    only the password gets a link mailed to the owner, which the email
    says means the password is known. At `effective_at` the job worker's
    tick (`runMfaResets`, every transport's tick; not a job kind, since a
    job belongs to a project) completes it in one transaction:
    `app_mfa_reset_complete` refuses a reset whose wait isn't over, removes
    every second factor (both kinds) through `mfa_remove_factors`, which
    moves the session watermark (every session signed out), and logs it; then the completion
    email goes. Abuse limits: one reset waits at a time per account (a
    partial unique index), 3 requests per account in 24 hours (each an
    email: SES bills it; `mfa_reset_quota`, `429 mfa_reset_limit`, logged as
    `login_failed` `locked`), dead links logged as `login_failed`
    `invalid_link`. If the start email can't be sent, the reset is marked
    unnotified (`app_mfa_reset_notice_failed`) and the next tick sends a
    reminder with a cancel link at once. The confirm and cancel pages act only on a button, so a
    mail scanner that opens a link starts or stops nothing.
  - **A team admin, at once, for a member below admin.** `POST
    /teams/:id/members/:userId/mfa-reset`: team admin and, always, a code
    from the last 10 minutes (`requireFreshCode`, whatever the team's
    setting, since it takes a factor off someone else's account); never
    the admin themselves (`409`: they use the self-service path), and
    **never another admin** (`403 mfa_reset_admin`; operator decision,
    2026-10-08: one admin's stolen session must not be able to strip a
    co-admin's factor, so a locked-out admin uses the self-service path or
    the operator); someone outside the team gets the usual `404`, and so
    does an admin naming someone not in it. `app_mfa_team_reset` checks the
    facts again in the database (the target's role included), removes every
    factor through `mfa_remove_factors` (the authenticator and codes by
    email alike), signs the member out everywhere and logs
    `mfa.reset_by_admin`; the route records `team_member.mfa_reset` on each
    of the team's projects and emails the member. **Nor anyone who is an
    admin of any other team** (359, operator decision 2026-11-24; the same
    `403 mfa_reset_admin` and words as for this team's admins;
    `app_mfa_team_reset` answers `team_admin`). That answer tells the
    caller one bit, that this member administers some team, never which
    one: accepted, since refusing at all says as much. An admin owns
    every project of their own team, so stripping a member's factor there
    gives them nothing on those projects they couldn't do already; but the
    member's account reaches more than this team: as an admin of another
    team they own its projects, and a factor removed by this team's admin
    (one stolen session) would open those to whoever holds the password.
    Such a person recovers through the self-service reset or the
    operator's identity-checked reset (below; deployment.md § Runbooks 14).
    What remains: a plain member's other memberships (direct project roles,
    member or viewer of another team) are opened the same way; the member,
    emailed, sees it in their security log, and every project they reach
    can require two-step sign-in of its own. The team page offers it only
    on rows below admin (it can't see other teams; the API refuses those).
  - **The operator, last** (deployment.md § Runbooks 14): when the person
    can't reach the inbox or can't wait and has no team admin, after
    checking who is asking out of band.

  `mfa_remove_factors` and `mfa_remove_factor` are the only places a
  second factor is removed, and `mfa_has_factor` the one test that an
  account has one (all three at the top of this section). The reset's
  steps are in the
  person's security log (`mfa.reset_requested`, `…_confirmed`,
  `…_cancelled`, `…_completed`, `…_by_admin`, `…_by_operator`). RLS:
  `mfa_reset` is the person's own to read and nobody's to write (only
  `SELECT` is granted), so no one can move `effective_at` to skip the
  wait; `mfa_reset_cancel` and `mfa_reset_quota` are owner-only. Tests:
  `auth/mfa-reset.db.test.ts` (the lifecycle, the reminders, every cancel,
  the dead and reused links, the cap, one at a time, RLS with positive
  controls, the team admin's reset and its refusals),
  `auth/token-confusion.security.db.test.ts` (both new tokens in every
  slot), `mail/templates.test.ts` (the emails, the date in South African
  time under skewed time zones), `e2e/tests/mfa-reset-mailpit.spec.ts` (the
  emails really sent, through Mailpit, for an app factor and an emailed
  one).

## Sign-up by invitation

Production ran invite-only from 2026-10-05 and has been **open since
2026-10-06** (`signup_open = true`), opened by the operator before go-live
Gates A and C ([legal-status.md](./legal-status.md): the information
officer's registration and a published business address). While sign-up is
closed, `POST /auth/register` makes an
account only through a **live invite for exactly the address it signs up
with** (a project or team invite, or a farmer invite); anything else (no
token, a malformed or unknown one, a live invite for another address) is
`403 signup_closed`, with no account made and no email sent.

- **The switch** is `SIGNUP_OPEN` on the API (`backend/src/auth/signupOpen.ts`):
  `true` open, `false` invite only. **Unset, it is closed on Lambda** and
  open locally (dev, the tests, the e2e server), so production can't open by
  accident: a backend released before Terraform sets the variable is still
  closed. Terraform sets it from `var.signup_open` (default `false`);
  `config/production.ts` refuses any other value at the API's start.
- **Order:** the terms check, then the sign-up throttle, then this check,
  then anything that touches the address. So guessing invite tokens is
  throttled like any sign-up, and a taken and a free address get the same
  `403`: the check can't be used to find accounts.
- **People still join** the way they do with sign-up open: a project member
  invites them, and the invite link signs them up, verified and joined. An
  existing account is untouched; signing in, resets and verification work
  as before.
- **To open or close it:** `signup_open = true` or `false` in the
  tfvars, plan and apply (no release needed). Tests: `auth/signupOpen.test.ts`,
  `auth/signupClosed.security.db.test.ts`, and the `signup_open` runs in
  `infra/tests/guardrails_map.tftest.hcl`.

## Changing the email address

Issue #641 item 5 (347_email_change, `auth/email-change-routes.ts`). A
signed-in person asks with the new address and their **current password**
(checked through the sign-in lockout, as changing the password is, so a
stolen session alone can't move the account). With a second factor on, the
session must also have signed in (or stepped up) with a code (`403
mfa_step_up`, checked before the password so it never counts on the lockout),
as adding another factor needs: a password-only session from before the first
factor lives its 7 days, and with the password it could otherwise send the
emailed codes, the factor-reset links and every later notice to its own inbox
(test: `auth/email-change.db.test.ts` "with a second factor on, a
password-only session can't change the address"). A link goes to the **new**
address (the email-token pattern: 32 random bytes, only the SHA-256 stored in
`email_change`, single use, 48 h, one pending change per account, a newer one
replaces it); the account's address switches **only** when that link is used,
and the **old** address then gets a notice naming the new one. Until then
nothing about the account changes. Limits: the verification email's one-a-minute
cooldown and the account's daily cap of reset, verification and change emails
(078's `account_mail_quota`). **No enumeration:** the answer is the same `202`
whether or not the new address has an account (a taken address gets no
link: its holder gets an email of its own, `emailChangeTakenMail`: someone
asked to change an account's address to this one and nothing changed on
either account; if it was them, sign in with this address (with a
password-reset link) or, for an account never confirmed, confirm it (a
confirmation link); if not, ignore it. It never names the account that
asked. It goes under that address's own cooldown and cap), sent inside the
same `answerAlike`, so after the same time and under the same limits (the link
is issued, and counted, before the address is looked up), so this reveals no
more than sign-up. If an account takes the address after the link went out,
the switch is refused (`409 email_change_taken`) by `app_user`'s unique email;
only the holder of that inbox can see it. On the switch the address is marked
verified, a bounce suppression (the old address's) is cleared, and outstanding
verify and reset links to the old address are dropped. Every session of the
account is signed out, as a password change does; the browser that confirms
keeps a fresh session if it is signed in to that account. A
disposable new address is refused only with `BILLING_ENFORCED` on, as at
sign-up ([billing.md § Verified email on Free](./billing.md#verified-email-on-free)).
A pending change dies when the owner secures the account: changing the
password, a password reset and "sign out everywhere" each delete the
account's `email_change` row, so a link someone asked for with a stolen
session and the password (to their own inbox) can't move the account to
them afterwards (`auth/email-change.db.test.ts` "a pending change dies when
the owner secures the account", with a positive control).

## Password reset, email verification and invites

- **Tokens** are 32 bytes from `crypto.randomBytes`, mailed as base64url. The
  database stores **only the SHA-256 hash** (`email_token.token_hash`,
  `invite.token_hash`), so a DB dump, replica or query log never yields a
  working link. Tokens are **single-use** (consuming deletes the row), scoped to
  a purpose (a verify token can't reset a password), and expire: reset **1 h**,
  verify **48 h**, invite **7 days**. Issuing a new one replaces the old one.
  Malformed tokens are rejected before any DB work.
- **A reset hashes the new password only for a live link**
  (`auth/email-routes.ts`). The Argon2id hash (64 MiB, about 0.1 s) is the
  costliest work a signed-out caller can ask for, and `/auth/reset-password`
  sits under only the WAF's `/api/auth/` rate rule, not the sign-in CAPTCHA.
  So the link is consumed first, and the hash runs inside that transaction
  only when it named an account: a made-up, spent or expired token is
  refused after one indexed delete. A failing hash rolls the transaction
  back and leaves the link unused (`auth/reset-password-cost.db.test.ts`).
- **No account enumeration:** `POST /auth/forgot-password`,
  `POST /auth/resend-confirmation` and `POST /auth/register` each answer the
  same `202` body for known and unknown addresses. Sign-up is **email-first**
  (issue #57): it signs nobody in, and the account can sign in only once the
  emailed link confirms the address (`403 email_unconfirmed` otherwise, said
  only after a correct password). A taken address gets an email instead of an
  answer: a fresh confirmation link if it was never confirmed, else "you
  already have an account" with a password-reset link, both under the
  address's cooldown and daily cap, so sign-up can't be used to flood an
  inbox. The one exception is sign-up through a **live** invite for exactly
  that address, which names it already: `409 account_exists` there tells the
  holder nothing new. Any other token (made up, expired, withdrawn, or another
  address's invite) gets the ordinary `202`, so carrying one can't tell a
  taken address from a free one (`auth/auth.db.test.ts` "a made-up, or
  another address's, invite token doesn't tell a taken address from a free one").
  **Timing too** (issue #51): `forgot-password` and `resend-confirmation`
  never wait for the send (it is started and left to finish), and answer
  after one fixed floor of 200 ms from the start of the request, known
  address or not, which also covers a known address's token write
  (`auth/accountMail.ts` `answerAlike`; `auth/accountMail.test.ts` drives
  it with promises, no clock). In Lambda a send still in flight when the
  answer goes finishes at the environment's next invocation, or is lost if
  the environment is retired; the floor gives it that long first, and a
  lost link is asked for again. `register` answers through the same
  `answerAlike` (after its password hash, which both paths make): a taken
  address whose link the cooldown or daily cap holds back (a
  `forgot-password` just before) sends nothing, so awaiting the free
  address's confirmation mail made it the slower answer
  (`auth/register-timing.db.test.ts`, with a transport that never finishes).
  A sign-up through a live invite for its address waits the floor too.
- **Confirmation before sign-in** leaves one legacy state: an unconfirmed
  account signed in before this rule (its session stays valid until it
  expires) still sees the confirm-your-email banner and can resend the link
  (`POST /auth/resend-verification`). Opening a confirmation link trusts that
  browser for the address's sign-in lockout (`auth/device.ts`), as a password
  reset does.
- **Adding people by email is capped** (issue #51, `101_invite_throttle.sql`,
  `invites/invites.ts` `INVITE_CAP`): 300 addresses a day per inviting
  person and per project or team, across the member, farmer, bulk-farmer
  and team-member routes, each address counted before it is looked up and
  a bulk dry run counted too. Any registered user can own a project, and
  every add mails the project's name to an address the adder chose; the
  cap bounds it. `app_invite_attempt` (SECURITY DEFINER) counts only for
  the project's owner or the team's admin, so nobody can use up another
  project's allowance; the table is deny-all. Tests:
  `invites/invites.db.test.ts` "the daily cap on adding by email".
- **Adding someone never tells the adder whether the address has an
  account, and never makes anyone a member unasked** (issue #136,
  `109_invite_accept.sql`). Every add by email is an invite with the same
  answer (`{ invited: true, invite }`, bulk `'invited'`) and the same row
  in the owner's invite list, for no account, an unconfirmed one and a
  verified one alike; only the email differs (a sign-up link, a
  confirm-your-address link, or a link to the invitations page), and the
  adder never sees it. A verified account joins only when its holder
  accepts (`app_accept_invite`, SECURITY DEFINER, which checks the invite
  is for the caller's own verified address). `app_my_invites` shows the
  caller their own live invites and nothing about anyone else's. A decline
  (`app_decline_invite`) logs `invite.declined` with the masked address
  and no actor, so the owner learns an invite was declined, never by whom.
  Tests: `auth/account-tokens.security.db.test.ts` "adding someone by
  email doesn't reveal whether the address has an account",
  `invites/invites.db.test.ts`.
- **An invite is good only while its sender may still send it**
  (`155_invite_sender_role.sql`). RLS checks the sender only when the
  invite is written, so every function that lists, describes or accepts one
  (`app_my_invites`, `app_accept_invite`, `app_invite_for_token`,
  `app_accept_invites`: the invitations page, a sign-up through the link, a
  confirmation or password-reset link) takes it only while its `invited_by`
  still owns the project (directly, or as an admin of the team that owns it)
  or administers the team (`app_invite_sender_holds`). An owner removed or
  demoted, or a team admin demoted, leaves invites nobody can accept, at
  any role; a lapsed invite's link is invalid like an expired one. Checked
  where the invite is used rather than by deleting invites when a role
  changes, because a role can be lost in more ways than a trigger list
  keeps up with: the check fails closed on all of them. The remaining
  owners see such an invite flagged (`senderLapsed`) and re-send it (which
  makes them its sender) or revoke it; a deleted sender's invites cascade
  away with the account. A lapsed invite **revives** if its sender regains
  the role (owner, or team admin): accepted by the operator (2026-10-01),
  since they could re-send it anyway, so keeping it dead would protect
  nothing. Tests: `invites/invites.db.test.ts` "an invite is
  good only while its sender may still send it", `farms/invites.db.test.ts`
  (a lapsed farmer invite links no farms).
- **Sign-up throttle** (`079_signup_throttle.sql`, `auth/signupThrottle.ts`):
  at most **10 sign-ups per client address an hour** and **500 in all an
  hour**, in Postgres so it holds across Lambda instances; past either,
  `429 signup_throttled` with `Retry-After`. Each attempt is counted before
  the address is looked at, so once throttled a taken and a free address get
  the same answer, and a refused attempt isn't counted, so hammering never
  extends the wait. The WAF's per-IP `/api/auth/*` rule (100 per 5 minutes)
  stays in front of it; it matches the path after `URL_DECODE` and
  `NORMALIZE_PATH`, so a percent-encoded spelling the API would route to the
  auth handlers (`/api/%61uth/login`), or one with `//` or dot segments,
  can't slip past it. The API refuses those spellings itself as well
  (`400`, [§ Infrastructure](#infrastructure), ambiguous paths), and the
  per-account limits don't depend on the WAF at all
  ([§ Throttles that don't depend on the WAF](#throttles-that-dont-depend-on-the-waf)).
  - *The client address* (`http/clientAddress.ts`) is the `X-Viewer-Address`
    header, which the `/api` CloudFront Function (`api_strip_prefix`,
    `infra/s3_cloudfront.tf`) sets from the connection's IP, overwriting any
    value the viewer sent, and it is read only on a request that passed the
    shared-secret check (`edgeVerified`, `app.ts`). X-Forwarded-For is never
    read. An edge-verified request without a usable address shares one key
    (fails closed). IPv6 is keyed by its /64. Locally (no shared secret) the
    header is ignored and the key is the socket peer, or one fixed key under
    `app.request`. Only a SHA-256 of the key is stored, deleted when its
    window ends.
  - *Tests:* `SIGNUP_THROTTLE=off` turns it off for the backend test setup and
    the e2e API server, which sign up hundreds of accounts from one address.
    It is test-only: the API Lambda refuses to start with it
    (`config/production.ts`), and the code ignores it in Lambda anyway.
    `signupThrottle.security.db.test.ts` tests the throttle with it on. A
    developer who trips it locally can set it in `backend/.env.development.local`.
  - *Accepted residual risk:* a `409` still reveals a taken address, at 10
    guesses per address an hour (more for someone with many addresses, up to
    the global 500). The global ceiling also means a distributed sign-up flood
    can hold up real sign-ups for up to an hour; invites still work for
    existing accounts, and the ceiling is far above real use.
- **Mail-bombing throttle:** at most one reset, verification or invite email
  per address per minute, enforced in Postgres (`app_issue_email_token` with an
  advisory lock; `invite.last_sent_at`) so it holds across Lambda instances.
  On top, a **daily cap** (078, `account_mail_quota`): at most 10 reset and
  verification emails per address in a rolling 24 hours, so a distributed
  sender can't have one inbox mailed ~1440 times a day. A request from a
  browser holding a valid `wm_device` cookie for the address (auth/device.ts,
  the same trust as the sign-in lockout) counts on that device's own 10
  instead, so a stranger who uses up the shared count can't block the owner's
  own browser. Forgot-password answers the same `202` whether the cap held the
  email back or not (known address or not); resend-verification, which only
  mails the signed-in account's own address, says `verification_limit`.
  `mail-cap.security.db.test.ts` pins the boundary, the window's edge, the
  device allowance and the identical answers. **Accepted residual:** someone
  with no device cookie for the address (a new browser, cleared cookies, a
  reset or "sign out everywhere" since, which retires older devices) can be
  denied a reset link, or a verification email, for up to a day after such an
  attack. They can still sign in with their password, and a trusted device
  keeps its own sign-in lockout (070) and its own reset allowance.
- **Mail failures never change the response** (`trySendMail` logs the error
  without the body, which contains a live token). Mail is sent after the
  transaction commits, so a mailed link always refers to a stored token. The
  log line is `{"event":"mail_send_failed","kind",…}`: the template's kind and
  the error's name/code only (`logging/safeError.ts`), never the recipient,
  the subject (a farmer invite's names a person and their farms) or the
  error's text (SES's `MessageRejected` names the recipient). A CloudWatch
  alarm counts it (`infra/alarms.tf`, `mail_send_failed`), so a broken send is
  paged rather than silent.
- **No personal data in server logs.** Mail, alert and job failures and the
  API's unhandled errors log through `safeError`
  (`backend/src/logging/safeError.ts`): the error's name, machine code
  (SQLSTATE, SES/SMTP code) and HTTP status, plus stack frames for an
  unexpected job failure or an unhandled API error (`unhandled_error`, which
  also names the route's pattern, never the concrete path, since a path can
  carry a token). A failed sign-in or bad account link logs `login_failed`
  with the route's pattern and a reason code only, never the address tried
  (§ Throttles that don't depend on the WAF). The fetcher and renderer
  Lambdas log a failed answer as `feed_fetch_failed` (the feed's and fetch
  job's ids, its source, a reason code and `detail`, which is only the HTTP
  status, one of the live client's own fixed texts, or a fixed label we wrote
  for a server error page or a DWS format check, each checked against an
  allowlist (`failureDetail`): never the stored message, which can name a grid
  cell or a station) and `report_render_failed` (the report and project ids,
  `render`/`store` and `retry`: never the error text or the render token), and
  a failed queue send or PDF store by `safeError` too, as does the worker for a
  queue record it couldn't handle (`worker_record_failed`), a job's progress
  write (`job_progress_failed`) and a `job_dead` alert check it couldn't queue
  (`alert_schedule_failed`). Never an error's message or a pg `detail`, which
  can carry an address or row values. Postgres logs no bind values either
  (`log_parameter_max_length = 0`, and `_on_error`, in `infra/rds.tf`), so a
  slow statement is logged without its parameters.
- **Email verification** is not required to sign in (V1). It *is* required to
  claim invitations: `app_accept_invites()` only converts invites for a
  **verified** address, so someone who registers an invitee's address first
  gets nothing. Signing up through the invite link counts as verified only when
  the link's invite is for the exact address being registered.
- **Invites** are visible and revocable only by project owners / team admins
  (RLS on `invite`); invitees have no access until they have an account and
  accept (a verified account, on `/account/invitations`), or confirm the
  address the invite was sent to (no account yet, or an unconfirmed one).
  Accepting goes through a `SECURITY DEFINER` function that re-checks
  verification.
- **Adding an existing but unverified account** doesn't make it a member:
  `POST …/members` adds only **verified** accounts directly. An unverified one
  gets a pending invite (the same response as an address with no account, so
  the owner learns nothing about whether it's registered; the `invite.sent`
  audit row, and so History and the data export, are the same too, with no
  "was mailed" flag, since an unverified account inside its verification
  cooldown gets no new email; `account-tokens.security.db.test.ts` compares
  all of them, and a failed send is logged server-side only) and an email to the
  address asking to confirm it; confirming accepts the invite. This stops
  someone who pre-registers a colleague's address from being added in their
  place. Residual risk: if the real inbox owner clicks "confirm" on an account
  someone else created, that account (whose password the squatter knows) is
  verified and joins. The email tells them to use "Forgot password" instead if
  they never created the account — a reset proves the inbox, sets their own
  password, revokes the squatter's sessions and accepts the invite.
  Closing this fully means sign-up that is email-first (confirm before the
  account exists), which is an operator decision (see Known gaps).
- **Email content:** every user-controlled value (project/team names, display
  names) is HTML-escaped; subjects and extra header values are stripped of
  CR/LF; `sendMail` refuses a recipient that isn't one bare address (a
  one-lined "a@x Bcc: b@y" is a group to b@y for nodemailer).
  `mail/outbound.security.test.ts` feeds hostile text to every exported
  `…Mail` builder (the list comes from the modules' exports) and sends each
  through the SMTP and SES transports. Links use `SITE_URL`
  from config, never the request's Host header. The reset and verify pages
  strip the token from the address bar and set a `no-referrer` policy
  (`<meta name="referrer">`; the invite sign-up page does the same).
- **Transport:** SES via the Lambda's IAM role in production (no SMTP password
  to hold). The `log` transport refuses to print message bodies inside Lambda,
  so a misconfigured deploy can't write live links into CloudWatch.
- **Guard:** `backend/src/auth/account-tokens.security.db.test.ts` sweeps the
  catalogue (every credential-like column must be a CHECK-constrained 32-byte
  `bytea` digest, allowlist with reasons) and every text/json/bytea column for
  the raw tokens just mailed; pins the 1 h / 48 h / 7 day lifetimes (a re-sent
  invite included); races `app_consume_email_token` across two open
  transactions; refuses forged session JWTs (unsigned, other key, HS512, other
  issuer, expired, non-uuid subject, tampered, no or a malformed session id)
  and pins the 7-day cookie; and
  checks that adding a member, team member or farmer (single and bulk) and
  signing in answer the same for an unknown address and an unverified or
  wrong-password one.
- **Verified email on Free** (issue #641, 343_free_email_gate; off unless
  `BILLING_ENFORCED`): on a Free project an unverified or disposable-domain
  address can't start an assistant turn or switch a data feed on (`403
  email_unverified` / `email_disposable`), so the costly parts need a real
  inbox. `app_free_email_gate` is a definer function that answers a
  non-member NULL and a member only their own address and whether it is
  verified; the error text never carries the address. The disposable list
  is vendored (CC0, `backend/src/auth/disposableDomains.ts`), never fetched
  at runtime ([billing.md § Verified email on
  Free](./billing.md#verified-email-on-free)), and refreshed by a monthly PR
  (data-sources.md § disposable-email-domains). With `BILLING_ENFORCED` on,
  sign-up (`400 signup_disposable`) and an email change (`400
  email_change_disposable`) refuse it too (a sign-up through a live invite for exactly that address is
  exempt).

### Throttles that don't depend on the WAF

The WAF's `/api/auth/*` limit is per IP and matches the path, so it can be
spread over many client addresses
or, before the path check below, dodged with an encoded path. Every
credential-guessing or mail-sending auth route therefore has its own limit
in Postgres, keyed by the **account address** (the typed, trimmed,
lower-cased email), never by the client address or the path, so it holds
across Lambda instances and whatever the request came through (issue #126):

| Route | Limit | Where |
|---|---|---|
| `POST /auth/login` (and `change-password`'s current-password check) | 5 free attempts, then a lock of 1 minute doubling to 15 minutes; a trusted device counts on its own record | `005_login_throttle.sql`, `070_login_device_trust.sql`, `auth/routes.ts` `LOGIN_THROTTLE` ([§ Authentication](#authentication)) |
| `POST /auth/forgot-password` | 1 reset email a minute, 10 a day (plus 10 per trusted device) | `app_issue_email_token`, `078_account_mail_cap.sql` (Mail-bombing throttle above) |
| `POST /auth/resend-confirmation`, `POST /auth/resend-verification`, a sign-up with a taken address | the same cooldown and daily cap, on verification emails | the same |
| `POST /auth/mfa/reset` (a reset of a lost second factor, 205) | 3 requests (each an email) per account in 24 hours, under a per-account advisory lock; only with a live sign-in challenge, so only after a right password; one reset waits at a time, which bounds its reminders to one a day | `app_mfa_reset_request`, `205_mfa_recovery.sql` (§ Two-step sign-in → Recovery) |
| `POST /auth/reset-password`, `POST /auth/verify-email`, `POST /auth/mfa/reset/confirm`, `POST /auth/mfa/reset/cancel` | none per account, by design: the account isn't known until a token matches, and a token is 256 random bits, single-use and short-lived, so guessing one is not a feasible attack at any rate; malformed tokens are refused before any database work | `auth/tokens.ts`, `auth/email-routes.ts` |

`POST /auth/register` is the one auth limit keyed by client address (sign-up
has no account yet; above), with a global ceiling that doesn't depend on it.
`auth/per-account-throttles.security.db.test.ts` sends every request from a
different viewer address through an edge-verified app, so a limit keyed on the
client would never engage, and checks that the sign-in lock, the reset
cooldown and the verification cooldown each still do (with positive
controls), and that `/%61uth/login` is refused before it is counted.

**One password sprayed across many accounts.** Each account is limited on
its own, so trying one password against many accounts from many addresses
passes every limit above. Two controls see it: the WAF's **sign-in CAPTCHA**
(below) makes every IP past 20 sign-ins in 5 minutes solve a puzzle, and the
failures are **counted across all accounts**: every failed credential check logs one line,
`{"event":"login_failed","route":"/auth/login","reason":"bad_password"}`
(`auth/loginFailed.ts`), which the `login-failed` alarm counts across all
accounts (more than 30 in 15 minutes by default, `infra/alarms.tf`;
[deployment.md § Runbooks](./deployment.md#runbooks), Credential stuffing).

- *Reasons:* `unknown_account` and `bad_password` (sign-in; change-password's
  current password is `bad_password` on `/auth/change-password`, and "Delete
  my account"'s password on `/auth/me`, issue #112), `locked`
  (refused by the lockout before the password is checked), and `invalid_link`
  (a malformed, used, expired or unknown reset or verification token, or a
  second-factor reset's confirm or cancel link; `locked` on
  `/auth/mfa/reset` is its daily cap).
- *No personal data:* the line holds the route's pattern and the reason only,
  never the typed address, an account id, the client address or a token; the
  logger's signature takes two closed unions, so a caller can't pass one.
- *The client can't tell the reasons apart:* an unknown address and a wrong
  password answer the same `401 wrong_credentials` after the same password-hash
  work (`dummyHash()`, a real hash at the parameters in use), and neither sets a cookie. `login-throttle.security.db.test.ts`
  compares the two answers and checks the lines (with a no-line positive
  control for a correct password and a good link).
- *Why an alarm and no global circuit breaker:* a breaker that slows every
  sign-in once failures across all accounts pass a threshold would be counted
  in Postgres (Lambda has many instances), and its input is free to produce:
  anyone can fail a sign-in with a made-up address. So an attacker could
  switch it on at will, turning an attack on the few into a slowdown for
  everyone, and each held request keeps an API Lambda busy (duration billed,
  reserved concurrency used), so the delay spends this account's money and
  crowds out real users rather than the attacker's. It also wouldn't stop a
  spray, only stretch it. The alarm costs nothing on the request path; the
  response is the operator's (a tighter or blocking WAF rule, the runbook).
  The puzzle is per IP at the edge instead: it costs a real user nothing
  unless their own network is over the threshold.

### Sign-in CAPTCHA

`infra/waf.tf` `SignInCaptchaPerIP` (issue #126): past
`waf_signin_captcha_per_5min` (default 20) `POST /api/auth/login` requests from
one IP in 5 minutes, AWS WAF answers a sign-in that carries no valid CAPTCHA
token itself, with **HTTP 405 and `x-amzn-waf-action: captcha`** (an API
request gets no interstitial page). A request with a valid token is counted
and goes on. Below the threshold nobody sees a puzzle.

- *Scope:* `POST` and exactly `/api/auth/login`, after URL-decoding,
  normalising and lower-casing the path (as the auth block rule does), so
  `/api/%61uth/login` counts too. Not forgot-password or the confirmation
  resends: they answer the same `202` for every address, so they reveal and
  guess nothing, and each address is capped at 10 emails a day (above);
  spraying them costs mail, not accounts.
- *Order:* after `RateLimitAuthPerIP` (100 per 5 minutes on `/api/auth/*`,
  blocks), so an IP past 100 is blocked outright rather than offered a puzzle
  (solves are billed, $0.40 per 1,000), and before the site-wide limit.
- *Immunity:* a solved puzzle lasts 300 seconds (`captcha_config`, pinned
  rather than inherited): enough to sign in; someone paying people to solve
  puzzles buys 5 minutes, still under the 100-per-5-minute block, with every
  failure still counted by the `login-failed` alarm.
- *The page:* the API client turns that 405 into an `ApiError` with code
  `captcha_required` (`frontend/src/lib/api/client.ts`, `isWafCaptcha`: the
  header, not the status alone). The sign-in page then loads AWS's CAPTCHA
  JavaScript API (`jsapi.js`) **only then**, renders the puzzle in the form
  (`auth-extras/SignInCaptcha.svelte`, focus to its heading; the puzzle's
  audio button plays a spoken version), and sends the sign-in again with the
  token in the `x-aws-waf-token` header. A retry that gets the 405 again, or
  a script that fails to load, says "Too many sign-in attempts from your
  network. Wait a few minutes, then try again." (never a loop).
  `lib/auth/wafCaptcha.test.ts` and `e2e/tests/captcha.spec.ts` (a faked 405
  and a stub SDK) test it.
- *Off locally:* the script URL and key are build-time config
  (`PUBLIC_WAF_CAPTCHA_SCRIPT_URL`, `PUBLIC_WAF_CAPTCHA_API_KEY`), empty in the
  committed env files; there is no WAF locally, so nothing asks for a puzzle.
  A production build without them shows the "wait" message instead.
- *The API key* (`aws_wafv2_api_key.captcha`, CloudFront scope, token domain
  the site's domain only) lets pages on that domain render this account's
  puzzles. It ships in the page, like any CAPTCHA site key; it goes to a
  GitHub secret only because the provider marks it sensitive.
- *CSP:* the one third-party origin the site allows. Once
  `waf_captcha_integration_url` is set, the header's `script-src` and
  `connect-src` add exactly the CAPTCHA SDK's origin
  (`<id>.edge.captcha-sdk.awswaf.com`) and its challenge script's
  (`<id>.edge.sdk.awswaf.com`, which `jsapi.js` loads; without it no token is
  issued), and `media-src` allows `data:` for the audio. SvelteKit's meta CSP
  adds the same two to `script-src` from the build's script URL
  (`frontend/svelte-options.js` `wafCaptchaOrigins` refuses any other shape). No `'unsafe-eval'`,
  no `blob:`, no wildcard: loading AWS's SDK (2026-09) under exactly this
  policy in Chromium drew no violation beyond its web-font stylesheet on
  `static.captcha.awswaf.com`, left blocked (the puzzle uses the system font).
  Guardrail runs `signin_captcha*` pin the rule, the key and the CSP.
- *Switch-off:* `waf_signin_captcha_action = "COUNT"` keeps the rule counting
  and stops the puzzle ([deployment.md § Runbooks](./deployment.md#runbooks),
  The sign-in CAPTCHA misfires).
- *Limits:*
  - Per IP: a botnet with each address under 20 sign-ins per 5 minutes never
    meets it; the `login-failed` alarm is what sees that.
  - The puzzle's words are AWS's, in English (it has no Afrikaans); the
    heading and explanation around it are translated.
  - Anyone can load the public SDK with the public key and submit solves,
    which AWS bills. Budgets and Cost Anomaly Detection
    ([deployment.md § Budget alerts](./deployment.md#budget-alerts)) are the
    backstop; AWS offers no cap on it.
  - The challenge script's host is derived from the integration URL (same id
    on `sdk.awswaf.com`), as AWS's SDK does today. If AWS changes that, the
    puzzle fails to load under the CSP and the page says to wait: it fails
    closed, and the runbook's step "the puzzle doesn't render" covers it.

## Render tokens

Server-side PDF reports (WP-2.15 Phase B; [architecture.md § Server-side reports](./architecture.md#server-side-reports))
add a new way in: a headless Chromium, run by the job worker or the renderer
Lambda, must read a project as the member who asked for its report, without
that member's password or session. It gets a **render token**, and the token
buys a **render session** that can read one report and nothing else.

- **The token** (`render_token`, `023_reports.sql`) is the `email_token`
  pattern with purpose `report`: 32 random bytes, stored **only as their
  SHA-256**, **single use** (consuming deletes the row), **5 minutes** (the
  insert trigger sets the expiry whatever the caller sent; in production the
  worker issues one only once its request holds a render slot and is sent,
  so a burst of renders waits in the job table without tokens, rather than
  outliving them on the renderer's queue: architecture.md § Server-side
  reports, render slots), and tied to one
  user, one project and one run. Only the requester can issue it, as
  themselves, for a project they can view and a run of that project (RLS
  and the trigger); a farmer can't. An impact report's token (082) also names
  its baseline run (`against_run_id`), which may be in another project but
  must be one the issuer can read (the trigger, under their RLS). A pack's
  token (purpose `pack`, 119_pack_render) names one evidence pack
  (`pack_id`) and no run: the trigger checks that the issuer reads that pack
  (RLS, as themselves) and that it was issued (`issued_at`: never a draft,
  nor a draft withdrawn before its issue), and a CHECK keeps exactly one
  target per purpose. An applicant's copy's token (purpose
  `applicant_pack`, 165_applicant_copy; provisional position, pre-counsel
  research, 2026-10-01) names one issued pack too, but its issuer is a
  party of the pack's application (`app_applicant_pack_meta`: the
  application's owner or someone they shared it with, and the pack was
  issued), not a viewer: the trigger and `render_token_insert` say so, and a
  pack token asked for by anyone else stays a `pack` token. It is issued by the `report_render` job (or the
  `pack_render` job, as the editor who issued the pack or asked again, or
  the `applicant_pack_render` job, as the party who asked for their copy),
  which runs as the requester under RLS, and never leaves the server side:
  it goes to the local Chromium in memory, or in production over the
  SSE-encrypted `render-requests` queue to the renderer Lambda. It is never
  logged, never put in a URL, and never stored raw.
- **The exchange** (`POST /auth/render-session`, public: the token is the
  credential) consumes the token, re-checks that the requester can still see
  the project and that the run is still one of its runs, and an impact
  report's baseline too (`403` otherwise); for a pack's token, that the
  requester still reads the pack and it was issued,
  and sets a `wm_session` cookie whose JWT carries `scope: { p, r }` (with
  `a: { p, r }` for an impact report's baseline) and
  lives **10 minutes** (a pack's carries `scope: { p, k }`, the project and
  the pack; an applicant's copy's `scope: { p, k, s }`, with the pack's
  application, after the exchange checks the requester is still its
  party). The answer also names the project's time zone
  (`app_project_time_zone`, 217: any member reads it, so an applicant's
  copy gets it too; `null` otherwise), which the renderer's browser runs in
  so the PDF's dates are the catchment's day (issue #521). The renderer
  treats it as input: a name its Intl doesn't know, or none (an API older
  than the field), prints in the default zone (`reports/render.ts`
  `renderTimeZone`); it changes how dates read, never what the page may
  load. A used, expired, unknown or malformed token gets one
  answer, `400`. Both refusals carry the machine-only code
  `render_token_refused`: the renderer fails a report for good only on that
  code, so a WAF or CloudFront `403` in front of the API (no code) is
  retried with backoff, not mistaken for a refused token
  (`reports/render.ts` `sessionRefusal`, `reports.test.ts`). The renderer calls it through its browser context's own
  request client, so the cookie lives only in that throwaway context, which
  is closed with the browser after the render.
- **The scope** (`reports/scope.ts`, enforced in `requireUser`): a render
  session may make **only `GET`** requests, and only to `/auth/me`,
  `/projects/<p>`, `/projects/<p>/series`, `/projects/<p>/runs/<r>` and its
  `/series`, `/day`, `/signoffs` and `/publication` (the run's place in the
  publications, issue #70): exactly the reads the report route
  makes. A pack's session reads only `/projects/<p>/packs/<k>` and its
  `/signoffs`; an applicant's copy's only
  `/projects/<p>/scenarios/<s>/packs/<k>` (the party's D2 projection), never
  the editor's pack route, the application or its download
  (`evidence/applicant-copy.db.test.ts` sweeps every signed-in route). An impact report's session may also `GET /compare/runs` with
  exactly `a=<baseline project>:<baseline run>&b=<p>:<r>` (those two
  parameters, once each: the impact section's one read), and the
  baseline run's `/series` with exactly `key=natural_flow` or
  `key=ewr_shortfall` (the licence-impact board's, issue #53 R7; no other
  key, no `nodeId`), and never the baseline's project, the run itself or
  its other series. Any other method, project, run or route (the run list, members,
  jobs, reports, teams, compare, every write, and the run's own reads the
  report doesn't make: its CSV exports, the workbook's bulk series,
  reproduction, allocation comparison, model input, ensembles) answers
  `403`. A path with encoded characters or dot segments
  is refused outright. A `scope` claim that isn't a well-formed pair of UUIDs
  makes the whole token invalid, so a render session can never widen into a
  full one. RLS still applies underneath: the session is the requester's, so
  it sees at most what they see. It is also revoked with every other session
  of the account (the `sessions_revoked_at` watermark).
  A **pack's session** reads less still: only `/auth/me`,
  `/projects/<p>/packs/<k>` and its `/signoffs`, with no query string (the
  frozen manifest holds the whole evidence report, so the pack's page reads
  no run, no series and not even the project). The pack list, the pack's
  PDF, every write and every other route answer `403`; a claim mixing a
  pack with a run or a baseline, or naming anything but one UUID pair, is
  invalid (`render-session.security.db.test.ts`, `scope.test.ts`).
  `/auth/me` answers `renderSession: true` for it, and the app skips the
  terms re-acceptance step for it (`termsGateApplies`): the step is a
  person's, and a session that can accept nothing would otherwise render
  the step instead of the report and time out. Refusing at queue time
  instead would stop every scheduled report after a terms change until its
  editor signed in; the report's readers are members under their own
  acceptance.
- **Tests:** `reports/reports.db.test.ts` checks single use, expiry, the
  scope on another project, another run and every other kind of route, with a
  positive control (the report's own reads answer `200`), a requester who
  lost access between issue and use, and that farmers and strangers can't
  issue one; its "impact reports" block checks the baseline: a requester who
  reads both runs queues one and gets the one comparison (positive control),
  one who can't read the baseline is refused by the route, the database and
  the token, a baseline that becomes unreadable between issue and use is
  refused at the exchange, and a baseline deleted or unshared after the
  request fails the render without a retry (never a plain report instead);
  `reports/render-session.security.db.test.ts` sweeps every
  route in the live inventory (`app.routes`) with a render session: it
  reaches exactly its allowlist of the report's reads (each `200`, and `403`
  for another run or project the requester fully owns) and gets the scope's
  `403` everywhere else; it also checks the session's 10-minute life, its
  revocation by "sign out everywhere", that a malformed `scope` claim opens
  nothing, and that eight simultaneous exchanges of one token give exactly
  one session; `reports/scope.test.ts` pins the path rules; and
  `reports/render.db.test.ts` has a real Chromium check that the session is
  refused the project list mid-render, and that an impact report's session
  makes its comparison. `evidence/packs.db.test.ts` checks a pack's token
  end to end: the render_pack request's token opens a session that reads
  its pack and sign-offs and gets `403` everywhere else, once; the trigger
  refuses a token for a draft. `db/cross-project-refs.security.db.test.ts`
  classifies the two baseline references as cross-project by design, fixed
  at insert.
- **What the renderer can reach.** Locally, the dev site and API. In
  production the renderer Lambda is outside the VPC with no database access
  and no secrets; it opens the public site through CloudFront and the WAF
  like any browser. Its role can receive `render-requests`, send
  `render-results`, put objects under `reports/` in the reports bucket and
  under `packs/` in the packs bucket (infra/packs.tf): it can't read, list
  or delete a PDF, nor change or bypass a pack's retention. The worker may
  delete under `reports/` (a deleted report's PDF, issue #903) and nothing
  else in that bucket: no read or list. It opens only its configured
  `RENDER_SITE_URL`: a render request carries ids and the token, never a URL.
  Its browser is confined to that site and `RENDER_API_URL` whatever the
  page asks for (`reports/render.ts` `confineToOrigins`): any request to
  another origin (an image, a fetch, a frame, a script navigation) is aborted
  before it leaves, a navigation's redirect chain is walked hop by hop first
  and refused if any hop leaves, a render whose page tries to leave fails at
  once without retry, and only a page of the site is ever printed. What
  Playwright can't route (the redirect hops of a subresource, WebSockets,
  preconnects, WebRTC, service workers) is refused by Chromium itself, from
  its launch flags (`confinementArgs`): no host but the site's and the API's
  resolves (IP literals included, so no DNS-prefetch channel either), every
  other origin goes to a proxy that can't exist (`*.invalid`, with the
  implicit loopback bypass removed, so the site's own host on another port is
  refused too), WebRTC may use only proxied UDP (none), and service workers
  are blocked. The site's CSP is a third layer in production only.
  `reports/render.origin.db.test.ts` checks each case with real Chromium
  against a counting "elsewhere" server that also counts raw TCP
  connections, WebSocket upgrades and STUN packets, with a positive control
  (the report prints, and a same-site subresource redirect still loads;
  skipped locally where Playwright's Chromium isn't installed; under CI a
  missing browser fails it, docs/testing.md § Tests that need a service or a
  browser);
  `reports/reports.test.ts` pins the flags. Residual: this is the browser
  policing itself, so a Chromium bug that ignored its own flags, or code in
  the renderer's Node process, could still reach the internet (the Lambda
  has open egress). The infra-level fix is an egress allowlist, a tradeoff
  not taken ([infra/README.md](../infra/README.md), the renderer).
- **The PDFs** are in a private bucket (public access blocked, TLS only,
  SSE-S3), under keys derived from the project and report ids (never stored
  or taken from a message), deleted after 7 days. A download is a
  **CloudFront signed URL** that lasts **60 seconds**, minted per request by
  `GET /projects/:id/reports/:jobId/pdf` for a viewer of the project and
  handed over as a `302` (`no-store`, `no-referrer`); the status route
  carries no link (issue #126). The URL is on the site's own origin,
  `/reports/<project>/<report>.pdf`: a CloudFront behaviour that serves the
  bucket through its own origin access control and **only** to a request
  signed by a key in the distribution's trusted key group (a canned policy,
  RSA-SHA256, covering the exact URL, the download file name included, and
  the expiry; `reports/cloudfrontSign.ts`). The bucket policy lets that one
  distribution (`AWS:SourceArn`) `GetObject` under `reports/`, and nothing
  else reads it: the API holds no S3 grant at all, only the private key
  (from its runtime secret, § Runtime secrets), and the renderer may only
  put. So the transfer itself, not just the redirect, passes CloudFront and
  the WAF's per-IP rate rule, and the only lasting handle on a PDF is the
  API route, behind the session, the WAF and the project's membership;
  every download re-checks membership. The behaviour caches nothing and
  forwards only `response-content-disposition` to S3. It takes precedence
  over the SPA, so the frontend must never serve anything under `/reports`:
  `scripts/guards/check_reports_path.mjs` (run by `pnpm test:guards` and
  CI's guard step) fails on a top-level `reports` route, a top-level dynamic
  route, or a static file there. Locally
  (`REPORT_DOWNLOADS=presigned`, the default) the link is a pre-signed MinIO
  GET instead, so no cloud account is needed; production's config check
  refuses anything but `cloudfront` (§ Production configuration). The
  alternative, streaming the PDF through the API, was not taken: the API's
  Function URL does stream since WP-1.29a (the CSV exports, deployment.md
  § Response streaming), but past its first 6 MB a stream is paced at about
  2 MB/s, holding a VPC Lambda open, billed and counted against the API's
  reserved concurrency for every transfer, where a signed URL costs the API
  one request. **Emails carry no PDF and no download link**:
  they link to the app's `/projects/:id/reports/:jobId` page, which needs the
  reader signed in and still a member, so a forwarded email opens nothing.
  Recipients must be direct project members with viewer or above, checked
  when asked for and again when the mail is sent; a viewer may email only
  themselves; on-demand PDFs are capped at 10 an hour per user and project.
  A PDF or schedule emails at most 20 people, and a project has at most 10
  schedules. The hourly and schedule caps are counted under an advisory lock
  (per user and project, per project), so a burst of concurrent requests
  can't pass them together (`jobs/costCaps.security.db.test.ts`).
- **Accepted residual risks.** A signed link works for its minute for
  whoever holds it, from any address (a canned policy binds no IP), and may
  be fetched more than once in that minute. But every fetch, like every
  redirect, now counts against the WAF's per-IP rate rule and shows in the
  distribution's request and blocked-request alarms, so a member scripting
  downloads is throttled on the transfer itself, not only on minting. Don't
  log the `Location` header. The signing key is operator-generated and
  kept like the session key: in sops (`cloudfront_private_key`), handed to
  Terraform as an ephemeral variable and written only into the API's
  write-only runtime secret, so it is **never in Terraform state** (§ Runtime
  secrets). Only the public keys are, which is harmless. Terraform can't
  check at plan time that the sops key and the configured public key are a
  pair, so the API checks at cold start (`reports/cloudfrontSign.ts`
  `assertKeyPair`: the same public key, and a probe it signs verifies) and
  refuses to start on a mismatch, rather than signing every link with a key
  CloudFront rejects. Rotation overlaps two trusted keys, so no valid link
  fails (docs/deployment.md § The report-download signing key). A render request dead-lettered in production still holds its token
  until it expires (5 minutes): the DLQ is encrypted and readable only by the
  account. The worker's inline render (local and CI only) holds the job's
  database transaction open for the few seconds it takes.

## Share links

Read-only links to a project's published baseline for people outside it
(WP-2.3 phase 2; `025_share_links.sql`, [api.md § Share](./api.md#share)).
The link is the credential: whoever holds it reads the catchment-level
result without signing in, until it expires or its owner revokes it.

- **The token.** 32 random bytes, base64url (43 characters), the emailed
  tokens' format (`auth/tokens.ts`). `share_link.token_hash` holds **only its
  SHA-256** (`CHECK` 32 bytes, `UNIQUE`); the raw token is in the `201` that
  creates the link and nowhere else: not in the list, not in the database,
  not in a log. A lost link can't be shown again, only replaced.
- **In the fragment.** The URL is `/share#t=<token>`. A browser never sends
  the fragment to a server, so the token doesn't reach CloudFront, WAF or
  Lambda access logs, or a `Referer`. The `/share` page reads it, strips it
  from the address bar with a `goto` that replaces the history entry
  (as the reset pages strip `?token=`; e2e checks each page's address after load),
  and POSTs it in a JSON body. The `goto` is a real navigation, never a
  shallow one: a shallow entry keeps the tokened URL in SvelteKit's history
  state, and Back from another page navigates to it, sending the spent token
  again (account.spec.ts checks Back on the email change page). The page sets `noindex` and
  `no-referrer`. A link pasted into a chat app is still readable by whoever
  sees the message: that is what a link is.
- **Owner-only for a baseline link.** `share_link` RLS: SELECT, INSERT (as
  yourself) and UPDATE for `app_has_role(project_id, 'owner')`; nobody else
  sees a baseline link's row. Targeted links widen this for their own
  target only: an application's to its assessors and applicant
  ([Scenario links](#scenario-links-wp-315-115_scenario_share_notessql)),
  a pack's to the project's editors and its application's applicant ([Pack links](#pack-links-wp-315-128_pack_share_notessql)). `water_app`
  may update only `revoked_at` / `revoked_by` and may not `DELETE` (the
  catalogue test pins both): a revoked link stays as the record of who made
  and withdrew it. An insert trigger stamps `created_by` and `created_at`.
  Revocation is final in the schema, not just in the API: the
  `share_link_revoke_final` trigger (065) refuses an update that clears or
  moves `revoked_at` or names someone else in `revoked_by`, so not even an
  owner's own transaction can bring a withdrawn link back (only the
  foreign key's `SET NULL` on the revoker's account deletion passes; 067
  refuses clearing `revoked_by` while that account exists).
  Lifetime 1–365 days (API and `CHECK`).
- **What it reveals.** Only through `SECURITY DEFINER app_share_view` (search
  path pinned): for a live, unrevoked, unexpired token of a project with a
  **current** publication, the project name, who published it and when, the
  WUA's notice (both languages, the percentage, the next date), and
  `catchment_view` rebuilt from an allowlist of keys (dates, the farm count,
  EWR days not met per site). Never the modeller's note, never a farm's row,
  name or id, and the outlet's name is dropped because the outflow node may
  be a farm. A key added to `catchment_view` later doesn't reach the public
  until it is added to the allowlist. Anything else answers no row, and the
  API turns every dead link into the same `404` (unknown, malformed,
  revoked, expired, unpublished), so the answer never says which.
- **The k rule on series.** `app_share_series` returns only the catchment
  allowlist (`natural_flow`, `simulated_outflow`, `observed_flow`, `ewr`,
  `ewr_shortfall`) of the current published run, monthly means plus the last
  365 days. The rule is **split** (164; provisional position, pre-counsel
  research, 2026-10-01): **the river** (`natural_flow`, and `ewr`, the
  requirement made from it) is returned at any holder count, since it
  describes the river and no holder's use (it is close to the public WR2012
  quaternary record); **the use** (`simulated_outflow`, `observed_flow`,
  `ewr_shortfall`) only when the catchment has at least `FARMER_K` = 5 farm
  holders (counted from nobody's point of view: one user's farms once, an
  unlinked farm on its own) **and** passes the dominance rule (below). In a
  smaller catchment natural flow minus
  outflow is the farms' use, and with one farm it is that farm's
  (design [farmer-view.md §10.3](./design/farmer-view.md#103-decisions-this-design-takes-for-the-client-to-confirm)),
  so it stays linkable to a person "by a reasonably foreseeable method"
  (POPIA s1, de-identify). An applicant reads the same split
  (`run_series_select_contributor`, `app_contributor_published_runs`,
  `app_contributor_use_runs`; `scenarios/applicantResults.ts`
  `impactedShown`), of the published base always and of an application run
  only when every op was a proposal (`appShown`, 118): the results view and
  RLS draw the same line (issue #523 G9 (d)). Five is a judgement in line with
  statistical-disclosure practice, not a number in any statute.
  Farm keys are refused in the API and again in the function. The literal 5
  in the SQL is pinned to the engine's `FARMER_K` by `share.db.test.ts`.
- **The dominance rule beside k** (232_small_catchments, issue #523 G8;
  provisional, pending the CISO and counsel's D3 review, #92). k alone
  doesn't protect a catchment where one holder does almost all the
  abstraction: natural flow less the outflow is then mostly that holder's
  use. `app_run_use_shown(run)` is the one place that decides whether a
  run's use may be shown to someone kept from each farm: k as above, and,
  over the run's modelled supply per holder (`avgSuppliedM3Day` of
  `summary.farms` **and** `summary.users`, the other water users: a mine, a
  town, an industrial or private abstractor, since 235; a holder's nodes
  summed; an application's new farms and users its owner's), either no
  supply at all (nobody takes water, so natural flow less the outflow is
  no holder's use) or 5 or more holders with some, none above 80 % of the
  total and no two above 90 %. Before 235 only the farms were parts, so a
  dominant other water user beside 5 even farms passed, and so did any user
  when every farm took nothing. k still counts farm holders only: it is the
  number of farmers each is hidden among, and a mine or a town makes no
  catchment of four farms safe to show; the users count in the dominance
  rule, where their take is part of the use. One loosening follows: with
  5 or more farm holders, fewer than 5 of them taking water plus enough
  users can now pass (232 withheld it), since the use is then spread over
  5 or more holders (pinned by the five-even-users case). The limits are the
  registered volumes' (engine `allocations/holders.ts` `totalShown`,
  `DOMINANCE_TOP1` / `DOMINANCE_TOP2`; the second limb keeps a reader who
  knows one holder's use, such as an applicant's own, from reading the
  largest of the rest as the total less theirs). It governs the use's
  series of a share link (`app_share_series`) and an applicant
  (`app_contributor_use_runs`, `app_contributor_catchment_runs`), the
  applicant's results (`app_application_run_results` `farm_holders_ok`,
  over the run and its base), a scenario link's volumes per run
  (`app_share_run_projection`) and a pack's volume rows over both its runs
  (`app_share_pack`, `app_applicant_pack`). The arithmetic is
  `app_use_parts_shown`, pinned to `totalShown` on fixed and random sums by
  `share/small-catchments.db.test.ts`, which also works out
  `app_run_use_shown` from a run's summary (farms and users) on each run of
  its dominant-user cases (a mine above 80 % beside six even farms
  withheld, a small user shown as the control; every farm at zero supply
  with one user withheld, five even users shown; five users and one farm
  holder withheld); both helpers are invoker's rights,
  closed to `water_app`, called only from SECURITY DEFINER functions. A
  farmer's own even share (`app_other_farm_holders`, 020) is a different
  aggregate and keeps k alone.
- **A published DWS gauge record shows at any holder count** (232, #523 G8,
  from the licensing assessors' review). Observed flow at a DWS gauging
  station is published by DWS Hydrological Services, so hiding it below
  five holders protects no one. A run marks the outlet's observed series
  that holds one (`run_series.meta` `publishedBy: 'DWS'`, `station`;
  `runs/publishedRecords.ts`, decided in the statement that reads the
  values): an outlet flow record whose **every reading a DWS river-gauge
  feed wrote** (`time_series.feed_id` + `feed_days`; a person's upload or
  edit releases the days it covers), and not gap-filled (a filled day may
  be a donor record's, a private logger's among them). Not the series'
  free-text `source`: an editor's word would let a mislabelled private
  logger through, so a DWS record imported from a workbook stays under the
  rule until a DWS feed writes it (fail closed). A scenario run is never
  marked; an applicant reads the published base run's record, in
  `run_series_select_contributor` and in the results' `gaugeRecords`; a
  share link's `observed_flow` likewise. Private loggers, the simulated
  outflow and the EWR shortfall keep k and dominance, but that doesn't keep
  the use itself: **accepted residual (for the CISO and counsel's D3
  review, #92).** Where the DWS gauge is at the outlet, its record is in
  effect the measured outflow, and natural flow is shown at any holder
  count (164), so natural flow less the shown DWS record gives the use
  upstream of the gauge at any holder count, k and dominance
  notwithstanding. DWS publishes the record anyway, and a share link's
  natural flow beside DWS's own published record already allowed the same
  sum since 164, so 232 adds no inference anyone couldn't make from public
  data; the withheld outflow still keeps the *modelled* use from such a
  reader. Runs stored before 232 carry no
  mark. **The database checks the mark** (235, defence in depth behind
  storeRun): `run_series_published_mark`, a BEFORE INSERT and UPDATE OF
  meta trigger, strips `publishedBy` and `station` unless the row is the
  outlet's `observed_flow` / `observed_flow_other` of a run that is no
  scenario run (`from_scenario`), and the run's input of that record's
  kind (`run_input_series.series_id`, by the label's kind) is an outlet
  series a DWS feed for that very river-gauge station wrote whole (the same
  `feed_days` check as storeRun's, on the live series; storeRun stores the
  run's inputs before its series so the trigger can see them). So a future
  insert path, or a bug in `publishedRecordMeta`, can't mark a private
  logger. The gap-filled exclusion stays the app's (the `_fill` sibling may
  be stored after). It checks the series link and the feed, not that the
  run's stored input equals the live values, and an editor can already
  create a `dws` feed and set `feed_id` / `feed_days`: it stops a future app
  path or a bug, not a determined editor (who owns the catchment's data
  anyway). Tests: `share/small-catchments.db.test.ts` (an uploaded record
  hidden below k as the control; a DWS-fed one shown to the applicant, the
  share link and the results; a day a person wrote, and a private logger,
  never marked; a forged mark stripped by the trigger on another key,
  another station, a scenario run and a record with a person's day, a
  genuine one kept), `runs/publishedRecords.test.ts`.
- **Rate limiting.** Nothing app-level: the WAF's per-IP rule on `/api/*`
  (`waf_rate_limit_per_ip`, `infra/waf.tf`) covers `/api/share/*`, and a
  256-bit token can't be enumerated. `last_used_at` moves at most once an
  hour, so a busy link doesn't write on every view.
- **Audit.** Created by and revoked by are on the row; audit events for both
  wait for the audit log (WP-2.4, issue #28; [followups.md](./followups.md)).
- **Tests:** `share/share.db.test.ts` (owner-only CRUD with a positive
  control, the dead-link cases against a live one, the response scan for the
  note and every farm name and id, the `last_used_at` throttle, farm keys,
  and the k boundary at 1, 4 and 5 holders, the river's series shown at 1
  as the positive control), `share/share.security.db.test.ts`
  (a link made under one publication reads only the current one, view and
  series; a sweep over every key the published run stores, catchment and
  node level, answers exactly the allowlisted catchment series, one row
  each, with no farm name, id or note; the TypeScript and SQL allowlists
  pinned to one list; revocation final even in SQL, with the account-deletion
  control) and `routes.test.ts` (the two reads on the public allowlist,
  answering `400` rather than `401`).

### Pack links (WP-3.15, 128_pack_share_notes.sql)

A link to **one** issued evidence pack, for a comment period or an
assessor without an account. The same token model (32 bytes, SHA-256 at
rest, in the fragment with `&k=pack`), with these differences:

- **Who makes one.** An editor or the owner, and only while the pack is
  `issued` (`app_share_link_creatable`; the route answers `404` for a pack
  not in the project, `409` otherwise). A draft is still changing; a
  superseded or withdrawn pack no longer stands, so nobody is sent a fresh
  link to it. Below editor, only the **application's owner**, for a pack of
  their own application (131_applicant_packs, as for a scenario link:
  `app_applicant_pack_meta`'s `canShare`); the route answers `403` to
  anyone else below editor (the consultant they shared it with included),
  found or not, and `409` for their own superseded or withdrawn pack. What
  the link shows is the same public projection whoever made it, so an
  applicant's link reveals no more than an editor's (it names no unit,
  their own included). Editors and the owner list and revoke every pack
  link (`app_share_link_visible`), an applicant the ones they made while
  they are still the pack's party (135: their own `created_by` and
  `app_applicant_pack_meta` answering them, so an editor demoted since
  neither reads nor revokes the links they made then); the owner's
  inventory names the pack by its report's title, its status and version,
  through the owner's own RLS, and an applicant's list through
  `app_applicant_pack_meta` (they read no pack row).
- **Never wider than verify, plus the pack's own figures.** Only through
  `SECURITY DEFINER app_share_pack`: its `verify` is `app_verify_pack`'s
  object for the pack, unchanged, so a link reveals nothing about the
  pack's standing, hashes or signers that its printed code doesn't already.
  The figures come from the **frozen manifest** (never the live model, runs
  or settings), rebuilt from an allowlist in SQL
  (`app_share_pack_projection`, not callable by `water_app`) and again
  field by field in TypeScript (`share/links.ts toSharePack`): the report's
  title and mode, both runs' dates and engines, page 1's river rows (a
  reserve row names a gauge, never the outlet: its node may be a farm) with
  their bands, each EWR site's compliance, and the paired change by month.
  The volume rows (shortfall, outflow MAR) only at 5 or more farm holders
  (the `k` rule above) and only when the report changed no baseline
  assumption (as a scenario link's volumes). Never a user's, farm's or
  allocation's row, name or figures, the other applications, the works a
  site sits below, the settings, model, input diff or series hashes, the
  applicant's statement or notes, or anyone but the signers. The PDF,
  manifest and reproduction bundle are **not** offered through a link: each
  carries the whole report.
- **A pack that no longer stands.** Once superseded or withdrawn, the link
  answers `verify` (its status, the reason or successor's hash) and the
  comments, and `figures` `null`, in the database and again in TypeScript:
  a forum given the link never keeps reading figures the applicant
  withdrew. A draft, or a pack withdrawn before it was issued, answers
  nothing (it was never public), the same `404` as a dead link.
- **One target.** A pack link opens nothing on `/share/view`,
  `/share/series` or `/share/scenario`, and no baseline or scenario link
  opens a pack; `share_link_target_check` refuses another project's pack.
- **Comments** as on a scenario link (§ Notes above): an account in the
  project, while the pack is issued with a live link.
- **Tests:** `share/pack-share.db.test.ts` (who makes, lists and revokes,
  each with its control; one kind only, both ways; revoked and expired
  against a live token; verify's object unchanged; the string scan for
  every unit, the holder, the applicant's name and statement, another
  application, ids and e-mails in a manifest seeded with them; the `k` and
  baseline-assumption rules; withdrawn and superseded; the note matrix),
  `share/links.test.ts` (the TypeScript allowlist, and no figures once not
  issued, against rows with planted extras), `routes.test.ts`
  (`POST /share/pack` public) and the cross-project, mass-assignment and
  write-route sweeps.

### Scenario links (WP-3.15, 115_scenario_share_notes.sql)

A link to **one** submitted or decided scenario (an application), so an NGO
or a catchment forum can read it during a comment period. The same token
model as above (32 bytes, SHA-256 at rest, in the fragment, now with
`&k=scenario` beside it so the page asks the right read), with these
differences:

- **Who makes one.** An editor on a scenario they read (the assessors), or
  the applicant on their own, only for an **application** (a team
  scenario's ops name the real farms by id with their values, which no
  projection hides, so it is refused) and only while it is `submitted` or
  `decided` (a draft is still changing). Not someone the applicant shared it with,
  not a viewer, not a farmer. Enforced by the insert policy
  (`app_share_link_creatable`), with the route answering `404` / `403` /
  `409` first. The assessors list and revoke every link to a scenario they
  read; an applicant only the links they made (`app_share_link_visible`).
  Baseline links stay the owner's alone. The owner reads and revokes every
  link in the project, whoever made it: the Project page's Share links list
  is that inventory (`GET …/share-links?scope=all`, owner only), each link
  with its target's name and status. The name comes through the owner's own
  RLS on `scenario` (a plain `LEFT JOIN`, no definer read), so a draft
  application the owner can't read lists as an unnamed target, never its
  name.
- **One target.** The target is fixed at creation (no UPDATE grant) and
  checked to be a scenario of the link's project (a trigger). A scenario
  link answers nothing on `/share/view` or `/share/series`, a baseline link
  nothing on `/share/scenario`, and a link to scenario A never reads
  scenario B. A withdrawn scenario's link is dead until it is submitted
  again; a deleted scenario's is dead for good.
- **What it reveals.** Only through `SECURITY DEFINER app_share_scenario`,
  rebuilt from an allowlist in SQL and again field by field in TypeScript
  (`share/links.ts toShareScenario`), so a column or summary field added
  later reaches no one until it is added to both: the scenario's name,
  description, status and decision (the assessor's reasons are the public
  record of a decision), its ops and their hash, its own node ids and those
  nodes' names only (every other node stays an id, as in the applicant
  projection, D2), each op's class; for the base run and its newest run of
  the current ops, dates, engine version, EWR days not met and each EWR
  site's Reserve compliance (the outlet unnamed); and the public comments
  with their authors' display names. Since 291, once decided: the licence's
  granted terms (ops and hash, own nodes' names only, the conditions in
  words, a public record as the decision note is), what followed the
  decision (`decision_event`: kind, forum, date, reference, note, a
  variation's terms; never who recorded it or when) and the licence's
  standing (`app_scenario_licence`, its event by position, not id); and,
  submitted or decided, the WULA reference (294, shown since 300_share_wula): its
  number and the works as applied for, `{ ref, text }`, in the applicant's
  own words, as the scenario's name and description already are (the
  applicant's own text about their own application, frozen once
  submitted), with each op's `works` tag (a ref of that list) inside the
  ops, which goes with a withheld op. Every
  `allocation.set` on a unit that isn't the application's own is left out
  of the ops, every run's per-op classes and every terms' ops by
  `app_share_scenario` itself (291, `app_share_kept`, as for a viewer kept
  from each farm's volume, #523 G1), with a count (`withheldOps`): a
  registered volume never leaves through a link, whichever code serves the
  function's output. `toShareScenario` filters again
  (`withheldAllocationOps`) as a second line. Each `opsSha256` stays the
  hash of the full list, withheld ops included (a hash reveals no volume),
  so it identifies the application or the decision but doesn't verify the
  ops a link shows when any were left out; the page doesn't print it. The free text a link reader now sees (the
  conditions, and each event's reference and note, beside the decision
  note) is a public record: whoever records a decision must never put
  personal information in it, such as an appellant's name; the schema
  caps only its length (228). The applicant's own text on the link (the
  name, description and the WULA works' words) is theirs to write as for
  the application itself, which a link makes public by design: it is
  submitted to be read in a comment period. Flow volumes, farm totals and site
  deficits only at 5 or more farm holders (the k rule above). Never a farm's
  row or figures, a member list, an e-mail, an allocation or its holder
  (`user_display`), or a `parties` / `assessors` / `team` note.
- **Only results the backend stored.** The function returns each run's
  stamp and digest (`app_run_digest_body`, not callable by water_app), and
  the API shows results only when both stamps verify
  ([Run stamps](#run-stamps)): a run written past the API is shown to no
  one as evidence (`results: 'unverified'`).
- **Comments** need an account (step-3 D5 (a)): a member of the project
  posts a `public_participation` note, allowed only while the scenario is
  open for comment (a live scenario link, or decided after it was ever
  shared).
- **Link participants** (`166_public_participation`; licensing positions
  item 7, provisional position, pre-counsel research, 2026-10-01). Anyone
  signed in comments through a live link to a submitted or decided
  application, or to an issued pack, with **no project role**: an NGO is
  never made a `viewer` to comment, since a viewer reads every farm's
  figures (POPIA s10). `POST /share/comment` (a session and the token)
  calls `SECURITY DEFINER app_share_comment`, which writes one
  `public_participation` note on the link's own target as the signed-in
  person, stamped with `note.share_link_id`; `note_insert` refuses a
  `share_link_id` from water_app, so nothing else can claim a link. No
  grant or policy reaches the project for them: they read what the link
  shows and their own data export, nothing else. 10 such comments an hour
  per account, counted under a lock on the account's row (`429
  comment_throttled`), on top of the WAF's per-address limit. Every dead,
  revoked, baseline or closed link is the same `404`. The project's members
  see the author's name as the link does (`app_link_comment_author`, since
  `app_user_visible` hides non-members). Tests:
  `share/participation.db.test.ts`.
- **The objection warning.** Every public-participation comment box says
  that a comment in the app is not a written objection (only a timeous
  written objection keeps a right to appeal, NWA s148(1)(f)), and prints
  the notice's address and closing date when the applicant gave them
  (`app_share_objection`).
- **The register opt-in and the reg 19 record.** `note.register_consent`
  (the commenter's tick, fixed at insert, public comments only) is the only
  way a commenter's email reaches the applicant: `app_participation_export`
  (`SECURITY DEFINER`, since a contributor reads no other account's email)
  answers the application's owner and the editors who read it, and puts the
  email in only where the tick is; a withdrawn or removed comment's words
  go to the editors only. Every download is audited
  (`scenario.participation_exported`, with the number of emails).
- **Only the run the backend stored, and its labels.** The function returns
  the newest five runs of the current ops; the API shows the newest whose
  stamp verifies, and takes each change's proposal / baseline class from
  that run only, so a row written past the API neither hides the stored run
  nor relabels a baseline assumption. Volumes only when every change was a
  proposal (the applicant's own units): a baseline assumption on another
  unit (its demand set to 0) would otherwise make baseline minus
  application that unit's figures. Posting one says the author's display name is shown on the
  link. Editors moderate by soft delete, which removes it from the link. An
  application that drew public comments can't be deleted
  (`scenario_comments_kept`), so the record doesn't cascade away.
- **Tests:** `share/scenario-share.db.test.ts` (who makes, lists and revokes
  a scenario link, each with its control; the owner's inventory, every link
  with its target to the owner alone, a draft target unnamed with a
  submitted one as control, and the owner's revoke of an applicant's link; one target only, both ways, and
  the baseline link unchanged; revoked, expired and withdrawn against a live
  token; the string scan for other farms' names and ids, members, e-mails,
  the holder and non-public notes; unverified results hidden; the k rule),
  `share/links.test.ts` (the TypeScript allowlist against a row with
  planted extras, the terms and events included) and `routes.test.ts` (`POST /share/scenario` public);
  `share/scenario-share-licence.db.test.ts` (291: none while submitted;
  the granted terms, events and standing once decided; another unit's
  volume, its name and who recorded an event never shown, each with the
  assessor's read as control; `app_share_terms` refused to water_app).

## API keys

Per-project keys for the ingest endpoint (WP-2.9; `039_api_keys.sql`,
[api.md § Ingest](./api.md#ingest)). A new trust boundary: a request with no
session, whose credential is a long-lived secret held by a machine (a
logger gateway, a script). The key can merge days into one project's series
and nothing else.

- **The key.** `wm_<prefix>_<secret>`: `prefix` is the first 8 characters of
  the row's id (a generated, `UNIQUE` column; it finds the row and tells keys
  apart in lists), `secret` is 32 random bytes as base64url (43 characters).
  `api_key.key_hash` holds **only the SHA-256 of the whole key** (`CHECK` 32
  bytes, `UNIQUE`). With 256 bits of entropy a slow hash adds nothing (the
  emailed tokens' reasoning). The raw key is in the `201` that creates it
  (`Cache-Control: no-store`) and nowhere else: not in the list, the
  database, the audit subject or a log. A lost key can't be shown again, only
  replaced. The Settings panel's `curl` example uses a `$WM_INGEST_KEY`
  placeholder, never the key.
- **Checking a key** (`ingest/auth.ts`), on every request:
  1. the `Authorization: Bearer …` value must match our exact format, or the
     request is refused before any database work;
  2. `app_api_key_lookup(prefix)` (`SECURITY DEFINER`: there is no user)
     returns the row, and the presented key's SHA-256 is compared with the
     stored one with **`crypto.timingSafeEqual`**. An unknown prefix is
     compared against a dummy hash, so it costs the same;
  3. a missing, malformed, unknown, wrong, revoked or expired key all get
     the same `401 { error: "invalid or missing API key" }`;
  4. `app_api_key_take` takes one request from the key's token bucket (60,
     refilled at 60 a minute, under a row lock so concurrent requests count
     one by one) in its own committed transaction: a failing request still
     counts. An empty bucket is a `429` with `Retry-After`.
- **Key context and RLS.** The work runs in `withApiKey` (`db/tx.ts`), which
  sets `app.current_api_key_id` (transaction-local, like the user id) and
  **no** user id. `app_api_key_project(scope)` re-checks the key on every
  statement (exists, not revoked, not expired, holds the scope) and is NULL
  when a user id is also set, so the two contexts never mix. Permissive
  policies let the key SELECT, INSERT and UPDATE `time_series` of its project
  (and only the series in its `allowed_series`, `app_api_key_allows`), and
  INSERT `audit_event` rows with `actor_user_id` NULL and itself as
  `actor_api_key_id`. No delete. Every other policy calls `app_has_role`,
  which is false without a user: a key reads no model, run, member, project,
  key, history or feed (`ingest.db.test.ts` checks each, with its own series
  as the positive control). It can't write a series revision either, so a
  key's merge keeps none (like a data feed's).
- **An editor learns one bit about keys** (240_series_name_key_listed). The
  series rename (`PATCH …/series/:id { name }`, issue #556) must refuse a
  name a key's `allowed_series` holds, but `api_key` stays owner-only. So
  `app_series_name_key_listed(project, kind, name)` (`SECURITY DEFINER`,
  pinned `search_path`, `EXECUTE` to `water_app` only) answers just whether a
  live key of the project lists that `{ kind, name }`: false unless the
  caller is an editor of the project, false in a key's transaction, and no
  key id, name or list comes out (`series/rename.db.test.ts`, a stranger's
  call as the negative).
- **Automatic re-runs from a key** (042_auto_rerun). A key's ingest that
  changes days queues the project's automatic re-run (when it has them on)
  as the key's **creator** (`api_key.created_by`), through `SECURITY DEFINER
  app_enqueue_rerun`; the key itself gets no job policy. The re-run runs as
  that person under RLS and fails closed if they are no longer an editor, so
  a key never makes a run its creator couldn't. If the creator's account was
  deleted (`created_by` NULL), or the creator was removed from the project
  or holds less than editor there now (414, `app_rerun_acting_user`, direct
  or through the team), the re-run is **skipped** (no job,
  `rerunQueuedFor: null`) and the ingest still commits: never a run as
  nobody, never a job queued as someone the runner would refuse, never a
  `rerunQueuedFor` time for a run that won't happen, and never lost data
  (`ingest.db.test.ts`, a creator still an editor as the positive control).
  The key itself keeps working: it belongs to the project, and its other
  owners see and revoke it.
- **A push that looks wrong holds the automatic runs** (WP-2.16, the
  "leaked or mis-configured gateway key" abuse case; `series/hold.ts`). A
  key's days that the engine's data-quality rules flag (a negative rain or
  flow, or a value above its series' outlier limit) are merged, so nothing
  is lost, but the merge records `series.held` as the key, queues no re-run
  and answers `rerunHeld`; the re-run handler then does nothing while a
  `series.held` event is newer than the project's latest run a person made,
  so neither an already-queued re-run nor a later clean push can carry the
  bad days into an automatic run, or an automatic publication. The hold
  ends when a person runs the model. A person's own merge is never held; a
  data feed's values are checked by its parser. The outlier limit is the
  engine's (5× the 99th percentile of the series' non-zero days for rain,
  10× for flow), taken from the series **without** the push (its days before
  the merge, less the days the push overwrites) and without every day that
  key wrote before and nobody has written since (`series_key_days`, 053),
  so a key can't lift the limit over itself, in one push or slowly, batch by
  batch under it. A person's write over a key's days (or a feed's) makes
  them count again: they are that person's values now. **Limits** (a
  partial mitigation):
  - a plausible wrong value, inside the series' usual range, isn't caught;
  - the outlier rule needs 100 non-zero days in the series, so a short
    series is checked for negatives only (a new one a key creates is held
    whatever its days, below). Such a push **pauses automatic publishing**
    (operator decision, 2026-10-01, #93: option (b) for auto-publish, (a)
    for automatic runs): when no outlier limit could be taken at all, the
    merge records `series.unchecked` as the key and answers
    `autoPublishHeld: true`; the automatic run still runs, so a new
    logger's figures stay current in the workspace, but
    `publish/autoPublish.ts` publishes no automatic run while such an event
    is newer than the project's latest manual run
    (`uncheckedSinceLastRun`). So a leaked key's absurd value in a short
    series can reach an automatic run, which only staff see, and never
    farmers until a person has run the model on it. Holding the runs too
    was rejected: a new logger's automatic runs would wait for a manual run
    every day, for months on a dry rain record. A ceiling per kind was
    rejected: it works for rain, but flow has none. Editors seed a series
    with its record so far, not one day (the `409` below says so), which
    shortens the paused stretch;
  - when the days left without the key's own are too few for the rule (a
    series the key alone fills, like a logger's), the limit comes from what
    a person last **accepted**: the values the project's latest manual run
    read from that series (`run_input_series.series_id`, read by the key
    through `app_api_key_accepted_series`, 056), which a key can't write,
    since it can't make a run. Running the model is already what ends a
    hold, so it is the same act of review. Those values fill the key's
    days; days a person or a feed wrote since count as they are now. A
    poisoned day a person ran the model over becomes part of the
    reference: the reference is as good as that review;
  - **until a manual run has read the series** (or read fewer than 100
    non-zero days of it), there is no accepted reference, and the limit is
    deliberately the series without the push only, which that key's
    earlier pushes shape (`limitFrom: 'own'` in the held event and the
    response; the History line says the range was the key's own). The
    alternative, no outlier limit until a person runs the model, would let
    even one absurd value through; this still catches that, and a key
    poisoning slowly can lift it only until the first manual run. A run
    saved before 056 records no series, so it is no reference either.

- **A key can't swap the model's input** (issue #51). A run reads the
  first outlet series of each kind by name (`runs/execute.ts`
  `loadLiveInput`), so a key free to create series could add one named to
  sort ahead of the person's and the model would read the key's days, with
  nothing held (a new series has no history for the outlier limit). Two
  rules close it, for every key, whatever its `allowedSeries`:
  - a key may **create** a series only of a kind the project has no outlet
    series of; otherwise the merge is `409` and a person adds the series
    first, with its record so far: the message says so, since a series with
    fewer than 100 non-zero days is checked for negatives only (Limits
    above). The key may then merge
    into it (`series/merge.ts` `assertKeyMayCreate`, through
    `app_project_has_outlet_series`, SECURITY DEFINER because a key limited
    to some series can't see the others, `100_key_series_kind.sql`; called
    under the series cap's per-project advisory lock, so two keys can't add
    the second series of a kind at once);
  - a push that **creates** a series always holds the automatic runs
    (`newSeries: true` in `series.held` and `rerunHeld`, `series/hold.ts`
    `heldFor`): the series becomes the model's input for its kind, so a
    person looks before a run reads it.

  Tests: `ingest/ingest.db.test.ts` "a key can’t add a series the model
  would read in place of a person’s" (a second rain series refused for an
  open and an allow-listed key, the model input unchanged, a merge into the
  existing series as the positive control, a new kind held, the kind check
  answering only writers).

  Recovery is the runbook in
  [deployment.md § Runbooks](./deployment.md#runbooks) (revoke, find the
  days from the key's events, re-push; a key's merge keeps no series
  revision). Tests: `ingest/ingest.db.test.ts` (held, not queued, the
  handler waiting, a person's run ending it, a person's merge not held; a
  key pushing in batches held by the limit without its own days, another
  key's and a person's days counting, the guard's directions; a key that
  alone fills a series held by the accepted values, a genuine value passing,
  the `own` bootstrap before a manual run; a push into a short series
  running automatically but not published until a person runs the model,
  with a long-enough record as the positive control), `series/hold.test.ts`.
- **Scopes.** `series:write` only (a `CHECK` allows nothing else). The route
  checks it (`403`), and so does the database.
- **Allowed series.** Optional, 1–50 `{ kind, name }`. Checked in the route
  for a clear `403`, and again by the policies, so a series outside the list
  doesn't exist for the key.
- **Owner-only management.** `api_key` RLS: SELECT, INSERT (as yourself) and
  UPDATE for owners. `water_app` may update only `revoked_at` / `revoked_by`
  and may not `DELETE` (the catalogue test pins both), so a key's hash,
  scopes and series can't change after it is made. Revocation applies to
  the next request, and is final in the schema, as a share link's is: the
  `api_key_revoke_final` trigger (067) refuses an update that clears or
  moves `revoked_at` or changes `revoked_by`, except the foreign key's `SET
  NULL` when the revoker's account is deleted. `db/final-columns.security.db.test.ts`
  sweeps every column `water_app` may update whose name records a one-way
  event (`revoked`, `superseded`, `consumed`, `used`, `deleted`, `decided`,
  …) and fails on one no probe there covers. A key belongs to the project, not to the owner who made
  it: it keeps working if that owner leaves, and any owner can revoke it
  (the list says who made each one). Audit events `api_key.created` / `api_key.revoked`, and
  every ingest merge is `series.created` / `series.merged` by `API key
  “<name>”`, with the key's id on the row.
- **Transport.** No cookie is read or set, so CSRF doesn't apply; the
  existing `csrf()` middleware still refuses a cross-origin form post, and
  the routes take JSON only. CORS isn't opened: gateways aren't browsers.
  The general 4 MB body cap and the 60 000-day series cap apply. In
  production the WAF's per-IP limit covers `/api/ingest/*` too, before the
  per-key bucket.
- **Tests:** `ingest/ingest.db.test.ts` (owner-only CRUD with a positive
  control, only the hash stored, every bad key the same `401`, revoked and
  expired keys, another project's key in the API and in SQL, allowed series,
  scopes, what a key can't read, the audit actor, idempotency, `429` and the
  bucket under 12 concurrent takes), `ingest/keys.test.ts` (format, parsing
  before any database work, and the comparison going through
  `timingSafeEqual` whichever byte differs), `routes.test.ts` (the ingest
  routes key-gated, the owner routes session-gated) and
  `e2e/tests/api-keys.spec.ts`. `ingest/ingest.security.db.test.ts` sweeps
  the live inventories: every policy a key context can pass (`pg_policies`)
  is on an allowlist with its reason and calls `app_api_key_project`, so
  revocation and expiry reach every one; a key of the **same** project reads,
  updates and deletes nothing in any RLS table or view but its own allowed
  series and `series_key_days` rows (`isolation.db.test.ts` does another
  project's key; `app_user` is in the sweep, under RLS since 068); no GET route returns the secret or its hash after the `201`
  (`no-store`); an expired key's context sees nothing; a key can't rename
  or move its series out of bounds; and a wrong secret under a real prefix
  (which the History shows) takes nothing from the key's bucket.

## Alerts

Email alerts (roadmap WP-2.13; `051_alerts.sql`, [api.md § Alerts](./api.md#alerts),
[data-model.md § Alerts](./data-model.md#alerts-051_alertssql)). The risks
are mail-bombing (a loop, a flapping figure or a hostile editor mailing
people over and over), an unsubscribe link that can be forged or turned
against its owner, and a farmer's mail naming a neighbour's farm.

- **Opt-in per catchment.** Nothing is evaluated or sent until an editor
  switches a kind on (`PUT /projects/:id/alert-rules`, recorded as
  `alert_rules.changed`). The WUA decides when its members start getting
  mail, as it decides when a run is published.
- **Rate limits, in layers.**
  - *Once per crossing.* A rule has at most one firing event (a partial
    unique index), and it re-arms only after the value recovers past the
    threshold **plus a margin** (dam level + 5 points, or a full dam past 95 %; other kinds in
    [api.md § Alerts](./api.md#alerts)), so a figure hovering at the line
    sends one mail, not one a day (`alerts/rules.ts`, `rules.test.ts`).
    A cleared event never fires again (`alert_event_guard`).
  - *Once per event per person, ever.* `alert_delivery`'s primary key is
    `(event_id, user_id)`, and `app_alert_fan_out` refuses an event older
    than an hour, so an old event can't be mailed out again.
  - *At most 5 immediate alert emails per person per day*
    (`ALERTS_DAILY_CAP`), the day running from 06:00 to 06:00 in the
    project's time zone (059_local_day; South Africa's by default); the rest
    wait for that person's next 06:00 digest, one email per
    catchment. A digest is bounded too: at most 20 alerts written out
    (`DIGEST_MAX_LINES`, the newest), then "…and N more" with a link to the
    app, all marked sent with it; and at most 200 lines a person are claimed
    for one digest run (`app_alert_claim_digest`), shared by turns across
    their catchments (371) and the rest skipped as over the limit (each
    catchment's digest says how many of its own were), so a flapping rule can't build a huge email or a backlog. The cap is applied when a delivery is claimed, one person at
    a time under an advisory lock, so two workers can't both send the sixth.
    This bounds what any source can send a person, a hostile editor
    flapping thresholds included (their edits are in the audit log).
  - *Never twice after a crash.* A delivery is marked `sending` before the
    mail goes and `sent` after; one left `sending` past its lease is marked
    `failed`, never re-sent. A transport error is retried at most 3 times.
  - *The kill switch.* `ALERTS_ENABLED=false` on the worker stops every send
    and drops what was waiting (`app_alert_skip_all`), so turning it back on
    doesn't release the storm; events still open and clear, so the app
    stays right ([deployment.md § Runbooks](./deployment.md#runbooks), alert
    storm; the `alert_storm` CloudWatch alarm).
- **Recipients, and access at send time.** `app_alert_recipients` (SECURITY
  DEFINER, search path pinned) lists who gets a kind from each member's
  **current** role (direct or through the team), their choice and the
  kind's default; applicants never, farmers only their own farms' dam
  alerts and the restriction notices, unverified addresses never. It
  answers an editor of the project (the job's acting user) or the worker's
  own context, and nobody else. When the mail is built, the worker opens a
  transaction **as the recipient** (`withUser`) and asks
  `app_alert_my_mode` again: a member removed after the event, or who
  turned the alert off, gets nothing (the delivery is `skipped` with why);
  nor does anyone once an editor has switched the event's rule off
  (`alerts/send.ts` `RULE_OFF`).
- **A farmer's mail names only their own farm.** The mail is built as the
  recipient under RLS: the event (`alert_event` RLS: a farmer sees their own
  farms' events and the notice events), the farm's name (`node` RLS) and the
  notice (`run_publication`) are read with the farmer's rights, so the mail
  can't contain a row they may not read. A dam event's `detail` comes from
  that farm's own publication projection. Tests scan the rendered farmer
  mail for every other farm's name (`alerts.db.test.ts`, `mail/alerts.test.ts`).
  The dam figure is the **published** projection's, never an unpublished
  run's: a farmer is told only what the WUA stands behind.
  The `farms_short` alert (141, issue #120) carries **counts only** (farms
  short, of how many, the dates), never a farm's name, and goes only to the
  WUA's staff (editors and owners; viewers by choice; never a farmer): the
  shortfall counts are the staff-only part of a publication.
- **The unsubscribe token.**
  - Each subscription has a random 32-byte nonce; its token is
    HMAC-SHA256(`ALERTS_TOKEN_SECRET`, nonce), base64url (43 characters),
    and the row stores only the token's SHA-256 (`unsubscribe_hash`,
    unique). Only the worker holds the secret (it builds the mails, and
    derives the same token for every mail, so a link in an old mail keeps
    working); the API checks a token by its hash alone and has no secret to
    leak. Neither a database leak (nonce and hash) nor the secret alone
    makes a valid token.
  - It **only ever turns its own subscription off**
    (`app_alert_unsubscribe`), without signing in: a leaked link can at
    worst stop one person's alerts of one kind (a digest's, all of one
    catchment's), and "Manage your alerts" turns them back on.
  - *Tampered*: hashes to nothing, `404`. *Replayed after a re-enable*:
    turning a choice back on draws a new nonce and clears the hash, so the
    old link is dead. *Expired*: there is no time limit (old mails must keep
    working), but a token whose person is no longer a member (or, a farmer,
    no longer linked to the farm) is refused. A repeat of a valid token is
    harmless (a mail client may post twice).
  - *Where it travels.* The mail's link is `/alerts/unsubscribe#t=<token>`:
    in the fragment, like share links, so it never reaches a server log;
    the page strips it from the address bar and POSTs it as JSON. The RFC
    8058 `List-Unsubscribe` header must carry it in the URL
    (`/api/alerts/unsubscribe?token=…`: a mail client's one-click post has a
    fixed body), so that one address can appear in CloudFront, WAF and API
    access logs; its worst use is the one above.
  - *The page asks first.* The landing page shows "Stop these emails" and
    acts on the click, not on arrival, so a mail scanner that opens (and
    even renders) links can't silently switch a farmer's dam alerts off.
    The one-click header is the one-click path.
  - *CSRF.* `POST /alerts/unsubscribe` is exempt from the `csrf()` check
    (`app.ts`, exact method and path): a mail client form-posts it from its
    own servers with no Origin. It reads no session cookie, so a forged
    cross-site post can do only what the token's holder could do anyway.
    The only other exemptions are the mock billing pages' two form posts
    (`POST /billing/mock/checkout`, `POST /billing/mock/portal`), on the
    same reasoning: they post from the API's own origin, which isn't a site
    origin, read no session, act only for their signed token's account, and
    answer `404` unless `BILLING_PROVIDER=mock`, which production refuses.
    `routes.test.ts` checks the exemption stays that narrow (the same form
    post to any other route is refused).
  - *Rate limiting.* The WAF's per-IP rule on `/api/*`; a 256-bit token
    can't be guessed.
- **"Was this useful?" (issue #74, `151_alert_feedback`).**
  - *No tracking.* Every alert email and digest carries two plain links,
    Yes and No, to `/alerts/feedback#t=<token>&a=yes|no`. No email carries
    an image, a pixel or a tracked link, SES open and click tracking is not
    switched on, and opening the mail or a link records nothing: the page
    preselects the link's answer and stores it only when the reader presses
    **Send**, so a mail scanner that opens links answers nothing (Privacy
    §3: "We do not use analytics, advertising or tracking tools"). Open
    tracking was considered and dropped: it is tracking, and some mail apps
    fetch images on their own, so it is unreliable too.
  - *The token.* Single-purpose: HMAC-SHA256(`ALERTS_TOKEN_SECRET`,
    `"wm-alert-feedback/v1/"` + a per-mail nonce), its own label beside the
    unsubscribe token's, so neither works at the other's route
    (`token-confusion.security.db.test.ts`). The worker makes the row as the
    recipient, only for a delivery of theirs being sent
    (`app_alert_answer_slot`); the row stores the nonce and the token's
    SHA-256, and the API, which holds no secret, looks the token up by its
    hash (`app_alert_answer`). It answers only its own email, without
    signing in, for 30 days after the mail, and only while its person can
    still open the catchment; a second answer replaces the first. Its worst
    use, leaked: someone answers one email's question for that person.
  - *Who reads it.* The person (their own rows, and in their data export)
    and the project's editors and owners (RLS). The editors' route,
    `GET …/alert-feedback`, sends counts per kind and comments, never who
    gave them; a comment is shown as text, never as HTML. water_app has
    SELECT only; every write is a SECURITY DEFINER function.
  - *Retention.* Unanswered rows 30 days after the mail, answers 365 days
    after they were given (`app_purge_alert_answers`, each tick); deleted
    with the account (cascade).
  - *CSRF.* The page posts it same-origin as JSON, so the `csrf()` check
    applies (the unsubscribe stays the only exemption).
- **Headers.** `List-Unsubscribe`, `List-Unsubscribe-Post:
  List-Unsubscribe=One-Click` and `Auto-Submitted: auto-generated` go out on
  every alert mail (SESv2 `Simple` content's `Headers`; nodemailer's
  `headers`). `sendMail` makes every header value one line and refuses a
  header name that isn't a token, so no user text can inject a header.
- **Liability.** A dam alert says it is the model's estimate from the WUA's
  published figures, not a measurement of the dam or an instruction, to
  check the dam and ask the WUA, and that only a notice from the WUA or DWS
  is a restriction (to the WUA's staff, the same in the third person); the staff-only EWR forecast alert says it comes from the
  newest forecast run, which may not be published, and is an estimate, not
  a restriction; a forecast says forecasts change; a restriction notice
  says it is the WUA's own words and questions go to the WUA. The
  operational alerts (feeds, jobs) carry no liability line
  ([ui.md § Alerts](./ui.md#alerts)).
- **A bounced or complaining address pauses its alerts.** SES drops mail
  to an address on its suppression list; the app learns of it through the
  configuration set's `BOUNCE` / `COMPLAINT` event destination → SNS
  `ses-events` → SQS `mail-events` → the worker (`mail/suppression.ts`,
  057). The person's `app_user.mail_suppressed_at` is set, they drop out of
  `app_alert_recipients`, the deliveries waiting for them are skipped, and a
  delivery already made is skipped when it's built (the worker checks the
  flag as the recipient). Their choices are kept, so turning mail back on
  restores them.
  - *Trust.* Only SES, for this configuration set in this account, may
    publish to the topic (`aws:SourceArn`, `aws:SourceAccount`); only the
    topic may send to the queue; the worker reads a record as an SES event
    only when it came from that queue (`MAIL_EVENTS_QUEUE_ARN`), and a
    message on the mail queue is never read as a job message or the other
    way round (`lambda-worker.test.ts`). The body is parsed strictly
    (size, at most 50 recipients, only a permanent bounce or a complaint
    suppresses), and `app_mail_suppress` runs only in the worker's own
    context. The log line carries counts, never an address.
  - *Stale events.* An event about a mail sent before the person last
    turned mail back on (`mail_resumed_at`) suppresses nothing.
  - *Turning it back on* (`POST /me/alerts/resume`) clears only the caller's
    own flag and takes their address off SES's account-level suppression
    list (`ses:DeleteSuppressedDestination`, the API role only; `*` is the
    only resource IAM allows for it). At most once a day per person (`429`
    otherwise; checked and stamped in one conditional `UPDATE`, so two calls
    at once can't both pass), so an address that keeps bouncing costs the account one
    bounce a day, not a loop.
  - *The SES endpoint.* The SES API endpoint's policy repeats the IAM
    split (`ses_endpoint`, `ses.tf`): the API and worker roles may send, as
    no-reply@ only, and only the API role may release an address; no other
    principal can use the endpoint. That the endpoint carries
    `DeleteSuppressedDestination` at all is to be confirmed on the first
    deploy (infra/README.md step 10b, #126).

## Authorization: per-project roles enforced by Postgres RLS

Full detail is in [data-model.md § Access control](./data-model.md#access-control).
In short:

- **Cross-project isolation is swept, not sampled**
  (`backend/src/isolation.db.test.ts`). Every API route that names a
  project or team is called by a signed-in outsider and by another
  project's owner with the victim's ids: every read must fail without
  leaking the victim's data, every write must fail, and the victim's data
  must be unchanged afterwards. Every table with a `project_id` is then
  read, updated and deleted through RLS as those users and as another
  project's API key: nothing visible, nothing changed. An owner-only
  table `water_app` has no grant on at all (`allocation_holder_salt`, 219)
  is left out of that sweep by name, and pinned on its own: every role,
  the project's owner included, is refused it (42501), while its definer
  function still keys the owner's holders with it (the positive control);
  any other table the app role can't read fails the sweep as a lost
  grant. Both sweeps come
  from the live route list and the catalogue, so a new route or table is
  covered automatically; the owner's positive controls prove they aren't
  vacuous. The two layers are tested apart: `requireRole` answers 404 at
  the route, and RLS alone must hold if a route forgets it.
  Every table sweep's UPDATE sets a column the app role may update to
  itself (`backend/src/__tests__/rlsProbe.ts`). Until 2026-11-27 they all
  wrote `SET project_id = project_id`, which twenty tables whose grants are
  column by column (`note`, `model_run`, `project_member`, `evidence_pack`,
  `share_link`, `api_key`, `run_publication`, …) refuse on the grant
  (42501) before any policy runs, so the sweeps never tried their UPDATE
  policies. That applies here, in the team-loss sweep and in the
  applicant's "nothing else" sweep.
- **Below editor, RLS changes only your own rows**
  (`backend/src/projects/below-editor.security.db.test.ts`). The role
  ladder (below) checks each route's role; this checks the policies under
  it. On the role ladder's project, plus an evidence pack, a delineation
  request and an allocation import, a viewer, a farmer, an editor demoted
  to viewer and a viewer removed from the project each try UPDATE and
  DELETE on every row of every table with a `project_id`. They may change
  only their own notes, their own alert preferences and their own
  membership (leaving). A demoted editor loses the scenario, pack and
  request they could change at once. A removed viewer reads no row and
  changes none, their own note included. The owner's and the editor's
  sweeps reaching those tables are the positive controls.
  **413_rls_sweep_closes** closed three loose ends the sweep's review found
  (`backend/src/db/migration-413.security.db.test.ts`, each with a positive
  control): a queued `delineation_request` keeps its project and maker (an
  editor of two projects could move one, or name another as who queued
  it); `app_share_allowed` answers false unless the caller holds a role in
  the project (it had told any caller, an outsider or a session with no
  user, who in another project is a contributor and in which party), with
  the rule moved to the owner-only `share_allowed_rule` that the share
  triggers call; and `report_delete` needs the requester to still be a
  viewer, as `report_update` does.
- **Irrigation systems** (`198_irrigation_systems.sql`,
  `200_irrigation_system_seed_invoker.sql`,
  `201_irrigation_system_viewer_read.sql`). `irrigation_system` is read from
  viewer up and written by editors. A farmer or an applicant reads none of
  it (201; 198 had let every role read it): its rows are the project's,
  an "Imported, NN %" row was made from a farm's own efficiency, and the
  farm view takes the systems from the published run's inputs server side,
  not from the table (the table sweeps in `farmer-privacy.security.db.test.ts`
  and `applicant.security.db.test.ts`). A new project gets its six SABI rows from an insert trigger;
  the seed function it calls runs with its caller's rights and `water_app`
  can't execute it, so it can't be used to write rows into a project the
  caller has no role on (`irrigationSystems.db.test.ts`).
- **Billing** (`323_billing.sql`, issue #641; [billing.md](./billing.md)). A
  plan and its usage are read by the account's person, and a team's by the
  team's admins only: `GET /teams/:id/plan` answers `404` to anyone else
  (a member, an outsider), and no project role (editor, viewer, farmer) reads
  another person's account. `water_app` has SELECT only on `plan`,
  `billing_account`, `subscription` and `usage_counter`; every write goes
  through the SECURITY DEFINER functions (`app_my_billing_account`,
  `app_team_billing_account`, `app_usage_add`) and triggers
  (`billing.db.test.ts`). Subscription status is written only by
  `app_billing_apply` (326), the provider webhook's function, which runs
  with no user and refuses (`42501`) inside a user's or an API key's
  transaction; `billing_event`, its de-duplication, is owner-only
  (`apply.db.test.ts`), and 352's `app_billing_orphan_claim` and
  `app_billing_orphan_done`, which mark a subscription for a deleted account
  pending and then cancelled and refunded (or skipped, when it is a late
  event about one its account used), refuse a user the same way
  (`orphan.db.test.ts`). The billing write routes follow the same rule: a
  team's `POST /teams/:id/plan/checkout`, `/portal`, `/seats` and
  `/assistant-share` answer `404` to anyone but a team admin before any
  provider call or body read (`app_team_set_assistant_share`, 339, answers
  NULL to anyone else; `assistantShare.db.test.ts`), and seat
  changes never write `subscription.seats` (the webhook brings them back
  through `app_billing_apply`; `seats.db.test.ts`, 333's
  `app_billing_live_subscription_ref` answers only the account's person or
  team admins). The Team seat guard (334, [billing.md § Team seats](./billing.md#team-seats))
  is a set of triggers on `team_member`, `project_member` and `project`
  calling owner-only functions (`app_team_seats_in_use`,
  `app_team_seat_guard`: `water_app` can't execute either), so no path that
  gives someone a seat skips it. It refuses only when the transaction's
  `app.billing_enforced` is `on`, which `db/tx.ts` sets from
  `BILLING_ENFORCED` alone; no request value reaches it, and the default is
  off. Its refusal reaches the client as `402 plan_limit` with fixed words
  and only the whole numbers it put in its `DETAIL` (`http/errors.ts`
  `planLimitParams`), never the database's text (`teamSeats.db.test.ts`,
  `errors.test.ts`).
- **Accounts under RLS** (`068_app_user_rls.sql`). `app_user` had no RLS
  (sign-in reads it before anyone is signed in), so any `water_app`
  transaction, an API key's or the job tick's included, could read every
  account's address and password hash and update any account. Now a
  signed-in person sees their own row and the people they work with
  (`app_user_visible`: anyone who is, or was, part of a project they can
  open, or in a team with them; "was" keeps a removed member's name on the
  runs, scenarios and jobs they made, which the routes inner-join), and
  updates only their own row. A farmer (073) sees, in a project they are
  only a farmer in, just the accounts their pages name (the publication's
  publisher and last editor, a farm note's author on their farm, whoever
  linked them), never another farmer's or a member's address. An applicant
  (a `contributor`, 076) sees the same, plus the owner, the other shared
  members and the deciding assessor of the applications they read, never
  another applicant's or a member's address. No user (an API key, pre-sign-in, the tick)
  sees no account. Nobody inserts or deletes one directly: sign-up is
  `app_register`, deletion the operator's. The pre-sign-in paths use narrow
  `SECURITY DEFINER` lookups that answer one account (`app_auth_account` for
  sign-in and forgot-password, `app_session_revoked_at` for the session
  check), adding a member by address uses `app_user_by_email` (signed-in
  callers only), and the token-proven flows (verify, reset) act as the
  account the token proved (`actAsUser`, `db/tx.ts`).
  `backend/src/auth/app-user.security.db.test.ts` proves each, with positive
  controls, and lists every inner join to `app_user` in the backend
  (`JOIN … ON`, an `UPDATE`'s or a comma join's `FROM app_user`) so a new
  one needs a decision. Every view must be `security_invoker` (an
  owner-rights view skips RLS): `db/catalogue.db.test.ts` fails on one that
  isn't, or on a materialized view, unless it is allowlisted with a reason.
- **RLS refusing a write is never a silent success** (issue #56). A write
  on a row the route has already authorised goes through `mustChange`
  (`backend/src/http/errors.ts`): zero rows changed means RLS refused it,
  and the route answers 404, what a non-member gets, instead of 2xx.
  `backend/src/rlsSecondLayer.db.test.ts` switches the role check off and
  proves a viewer's project, series and team writes each get that 404 and
  change nothing.
- **Same-project references are swept from `pg_constraint`**
  (`backend/src/db/cross-project-refs.security.db.test.ts`). RLS can't stop
  an editor of *both* A and B pointing a row of A at a row of B, and a
  foreign key is checked without RLS (so an id, even another project's, is
  enough). Every foreign key onto a table with a `project_id` is therefore
  either composite on `(project_id, …)` or held by a same-project trigger
  (`assert_same_project` or the table's own guard), except three with a
  checked reason (`api_key_throttle` and `report_schedule_recipient` have
  no `project_id`; `alert_delivery` has no write policy). The test tries each
  as `water_app`, INSERT and (where `water_app` may) UPDATE, with A's row
  (accepted) and B's (refused), then every write route whose body names a
  row (inventoried from the zod schemas' uuid fields), and finally checks no
  row of A or B references the other. A new foreign key or request field
  fails until it is classified. 069_cross_project_refs closed the two it
  found: `model_revision.restored_from` (sequential ids, so any editor could
  plant a "restore" of another project's revision and, the key being NO
  ACTION, block that project's deletion; `restored_from_run` is held the
  same way) and `alert_event.run_id`. A reference that is deliberately not
  a foreign key is held the same way on write: `time_series.site_node_id`
  (084, a gauge record's site; 209, a land unit's own rain) by
  `time_series_site_same_project`, and for rain also
  `time_series_site_land_unit` (a farm of the same project); the PATCH
  route, a series restore and an import apply one rule (`series/site.ts`)
  and find the node in the project first (`series/site.db.test.ts`,
  `series/unitRain.db.test.ts`). 209's `time_series_site_from_feed` sets a
  new series' site only from a feed of the same project (SECURITY INVOKER,
  under the writer's RLS).

- Roles are **viewer < analyst < editor < owner**, per project (with `farmer` and
  `contributor` below viewer, WP-2.1 and WP-3.3: see below). A team grants one of
  them on every team project: team **viewer → viewer**, **analyst → analyst**,
  **member → editor**, **admin → owner** (`app_project_role()`, 008_team_viewer,
  435_analyst_scope). The mapping is
  explicit and an unrecognised team role grants nothing, in SQL
  (`app_project_role`), the API (`hasTeamRole`) and the UI, so a role added
  later can't silently become an editor. `backend/src/teams/teams.security.db.test.ts`
  guards it from the live `team_role` and `project_role` enums: a new team
  role fails until its mapping is pinned there, every team role × direct role
  pair (an analyst's included) resolves to the higher of the two, and a team role the mapping doesn't
  name (a renamed enum value, rolled back) grants nothing. It also proves that
  losing the team (removed, left, the team deleted, the project moved out)
  leaves the user no row of the project in any `project_id` table, not even
  the runs, notes and scenarios they wrote, no RLS update or delete, and no
  route under `/projects/:id` that answers; and that no one below team admin
  can promote, add or remove members through RLS.
  **The ladder is swept, not sampled** (`backend/src/projects/role-ladder.db.test.ts`):
  every `/projects/:id` route is called with a request its validation
  accepts (so a route that parses before it checks the role can't hide
  behind a `400`), and a wrapper on `requireRole` records the role each one
  asks for. A write needs editor unless it is in `LOWER_ROLE_WRITES` (leave
  the project, copy it, a report to yourself, your own alert preferences,
  notes, scenario routes whose own rules decide), with the reason and the
  status a viewer gets; the owner-only routes are exactly `OWNER_ONLY` and
  the editor-only reads exactly `EDITOR_READS`, and the routes below viewer
  (the farmer's and the contributor's) exactly `BELOW_VIEWER`, each with the
  lowest role it admits and why. Viewer, contributor and farmer get `403`
  from everything above them and nothing changes; a farmer gets `403` from
  every contributor route; a farmer or contributor asking an allowed route
  for an id that isn't there gets `404`; an editor gets `403` from every
  owner-only route; an analyst passes every check a viewer passes, gets
  `403` from every route above viewer, and gets what a viewer gets from each
  lower-role write except `ANALYST_WRITES` (making a scenario, running one),
  leaving the baseline unchanged; the farmer, the contributor, the editor and
  the owner pass their own checks (positive controls). This replaced the older
  per-role sweeps in `farms.db.test.ts` and `applications.db.test.ts`,
  which sent empty bodies and accepted `400`, so a route that validates
  before its role check never reached it.
  The role functions every policy
  calls (`app_current_user_id`, `app_team_role`, `app_project_role`,
  `app_has_role`) are PL/pgSQL since 026_rls_role_plpgsql: a SQL function with
  `SECURITY DEFINER` or a pinned `search_path` can't be inlined and is planned
  again on every call, and a policy calls them once per row (writing a run's
  hundreds of series spent 0.8 ms a row on them). Keep new role helpers in PL/pgSQL
  for the same reason. And return before the query when there is no user
  (`app_current_user_id()` NULL: an API key's session, the job queue's), as
  `app_project_role` does since 094_role_check_no_user and `app_user_visible`
  always has: with the user NULL every custom plan of the query folds to
  "false" and looks cheaper than the generic plan, so PL/pgSQL's plan cache
  plans it again on every call (~150 µs a row; the ingest key sweep over
  every table timed out in CI). `role-check.db.perf.test.ts` guards it.
- **The analyst** (434_analyst_role, 435_analyst_scope, issue #960) sits
  between viewer and editor, so every `app_has_role(…, 'viewer')` read admits
  one and every `app_has_role(…, 'editor')` write refuses one without being
  touched. An analyst reads everything a viewer reads (the allocation
  switch, alert defaults and the "Show model inputs" toggle are a viewer's)
  and may: make team scenarios, run **any** team scenario, and edit, rebase
  and delete only the team scenarios they made, while each is a draft. They
  may not change the model, series, settings, map, allocations, feeds or
  members, run the base model, move a scenario's status (submit, withdraw,
  reopen, decide), publish, sign or issue anything, make applications or
  evidence packs, run sweeps or set a scenario's mitigation alternatives.
  The writes are extra permissive policies only: `scenario_insert_analyst`,
  `scenario_update_analyst` (their own team draft, before and after, so no
  status move passes), `scenario_delete_analyst`, `model_run_insert_analyst`
  (a manual, unpinned run of a team scenario of the project, made by them; a
  base run, `scenario_id` NULL, still needs an editor), and
  `run_series_insert_analyst` / `run_input_series_insert_analyst` (the rows of
  a scenario run they made in this transaction, `app_own_new_scenario_run`).
  The API checks the same (`scenarios/routes.ts` `assertCanEdit`, the runs
  route's `authorize`). An analyst can't trim the project's runs (an editor's
  base runs among them): their own scenario runs are capped at
  `ANALYST_RUNS_KEPT` (10) per project by `app_trim_analyst_runs` (SECURITY
  DEFINER, deletes only the caller's own scenario runs that nothing keeps).
  Kept from each farm's volume (#523 G1), an analyst writes no op that sets
  one (`403`), nor replaces the ops of a scenario that holds one (`409`).
  An analyst holds no seat (the seat counters list editor-level roles only).
  Tests: `role-ladder.db.test.ts` (each route), `below-editor.security.db.test.ts`
  (RLS over every project table: only their own team scenarios beyond a
  viewer's rows), `teams.security.db.test.ts` (team × direct pairs) and
  `scenarios/analyst.security.db.test.ts` (make and run, the baseline through
  the API and RLS, another person's scenario, status moves, the cap, team
  analysts).
- **Leaving a team, or being removed from it, takes its projects** (operator
  decision, 2026-11-24; `backend/src/teams/leaveProjects.ts`). Until then a
  member who created a team project stayed its direct owner after they left
  or were removed, so removing someone from the team left them the projects
  they had made in it. Now `DELETE /teams/:id/members/:userId` drops their
  direct project roles on the team's projects in the same transaction as
  the removal and its history entries (a `farmer` row stays: it reaches only
  their own farm). A project they alone owned directly is handed to a team
  admin first (the admin removing them, else the longest-standing other
  admin), so the keep-owner trigger's direct owner is always there and the
  team's admins keep the project. A demotion isn't serialised with it, so an
  admin demoted at that moment can end up a team member who owns the project
  directly: no project is left without an owner, and the remaining admins
  still own it through the team. Removals from one team serialise on a
  per-team advisory lock taken before anything is read (`lockTeamLeave`):
  `assertNotLastAdmin`'s row lock can't do it, since a plain member leaving
  can't lock the admin rows (`FOR UPDATE` needs the UPDATE policy).
  Their own projects outside the team are untouched. Tests:
  `teams/leave-projects.db.test.ts` (the removed creator loses access, an
  admin owns it, the keep-owner trigger holds, a concurrent leave, the
  positive control).
- **Only a team admin takes a project out of its team** (issue #900,
  392_team_project_move_admin). Moving a project to personal, or to another
  team, needs admin on the team it is in, besides project owner and member
  or admin of the team it goes to. Before, a plain member who created a
  team project (its direct owner), or an outside person the team shared it
  with as a direct owner, could take it out: the team's admins lost it, and
  the member could then leave the team and keep it, which defeated the
  decision above. `project_update`'s WITH CHECK sees only the new row, so a
  BEFORE UPDATE OF `team_id` trigger (`project_team_move_guard`, invoker
  rights, water_app only, so a team's deletion still sets its projects'
  team to null) refuses it, and `PATCH /projects/:id` checks first with
  `403 team_move_admin`. Moving a personal project into a team is
  unchanged. Tests: `teams/teams.db.test.ts` (the member and the outside
  owner refused through the route and SQL, a team admin allowed).
- **Your own id in any case is you.** The member routes (`DELETE
  /teams/:id/members/:userId`, `DELETE /projects/:id/members/:userId`)
  compare the id case-insensitively with the caller's, as the team's MFA
  reset does, so an uppercased own id is a leave, not a removal of someone
  else (which needs admin or owner and step-up). So does stepping down as
  the authority's delegate (`DELETE /projects/:id/authority-delegates/:userId`):
  an uppercased own id withdraws your own proposal or delegation, where it
  had been refused as a removal of someone else
  (`projects/authority-delegates.db.test.ts`).
- The backend connects as **`water_app`**: no superuser, no `BYPASSRLS`, owns
  no tables. Each request that touches project data runs in a transaction that
  sets `app.current_user_id` (transaction-local), and RLS policies on every
  project table check membership and role. A bug that forgets a `WHERE
  project_id = …` therefore returns nothing rather than someone else's data.
  The one other request context is an ingest request's `withApiKey`
  (`app.current_api_key_id` and no user), which the key policies limit to
  its own project's series ([§ API keys](#api-keys)).
- A project you are not a member of returns **404**, never 403, so project
  existence doesn't leak.
- **Change history and audit log (WP-2.4, 030).** `model_revision`,
  `series_revision` and `audit_event` are append-only for `water_app`
  (`SELECT` and `INSERT` grants, no `UPDATE` or `DELETE` policy); only the
  `series_revision` retention trigger deletes, and only that series' old
  rows. An audit row must name the caller as its actor. Viewers and above
  read history; farmers and strangers see nothing. Invite emails in events
  are masked. A team role is a project role on every team project, so a
  team member added (directly or by an accepted invite), re-roled, removed
  or leaving, and a team deleted, is an event on each of the team's projects
  (`team_member.*`, `team.deleted`; 072). Guards:
  `history/write-routes.db.test.ts` sweeps every write route in `app.routes`
  (under `/projects/:id` and outside it) for the row it must write, with a
  reason for each exemption; `history/audit-trail.security.db.test.ts` tries
  `UPDATE`, `DELETE` and `TRUNCATE` on the audit trail (the three tables,
  `signoff`, `run_nomination`) as every actor (each project role, a team
  admin, a stranger, an API key, no user) and lists the only functions whose
  body rewrites a trail row (two triggers: the series retention trim and
  account-deletion pseudonymisation). Details: [data-model.md § Change history and audit log](./data-model.md#change-history-and-audit-log-030_historysql).
- **`SECURITY DEFINER` functions are executable by `water_app` only**
  (028_definer_grants, issue #37). They run as the owner, so Postgres's default
  `EXECUTE` grant to `PUBLIC` would hand the owner's rights to any role that can
  connect. Every one has `PUBLIC` revoked; the non-trigger ones are granted to
  `water_app` (routes and RLS policy expressions call them as it); trigger
  functions get no grant (Postgres checks `EXECUTE` only at `CREATE TRIGGER`).
  The owner's default privileges close future functions the same way, and a
  catalogue guard (`catalogue.db.test.ts`) fails if any `SECURITY DEFINER`
  function is executable by a role other than the owner and `water_app`.
- **Farm scope (WP-2.1, 019/020).** A `farmer` ranks below viewer, so every
  existing policy and every `requireRole(…, 'viewer')` refuses them (fail
  closed; `projects/role-ladder.db.test.ts` calls every `/projects/:id` route
  as a farmer with a request its validation accepts and expects `403` at the
  role check, except the reasoned `BELOW_VIEWER` routes). Extra `SELECT` policies let them read their linked
  farms, the gauges and their own membership row, and nothing else: no other
  farm's name or figures, no member list, no series, runs or run series. A
  farmer-facing aggregate of farm quantities needs at least `k − 1` other
  holders (`app_other_farm_holders`, `k = 5`), counted by holder, not farm
  node, so a multi-farm owner can't back out a neighbour's figures; flow
  volumes are never shown to farmers because in a small catchment they reveal
  a neighbour's use (design [farmer-view.md §10](./design/farmer-view.md)).
  Open with the client and the security lead: who may hold viewer on a
  project with farmers (FV-D5), since viewers see every farm.
- **Seasonal outlooks to farmers (issue #53 R5, 106).** A farmer never
  reads a seasonal outlook (`seasonal_outlook` stays viewer-only): an
  editor publishes one level, and the farmer reads that publication's row
  for their own linked farms only (`outlook_publication_farm_select`:
  viewers, or `node_id IN app_farm_nodes(project_id)`), holding the engine's
  `FarmOutlookProjection`, that farm's own share of demand met and its own
  dam's end-of-season fill, no other farm's id, name or figure
  (`views/farmOutlook.test.ts`, `outlooks/publication.db.test.ts` with a
  positive control, beside an unlinked contributor and a user with no role
  here, who read no farm's row). The publication row itself (level, season,
  who published) is every member's; no route gives a farmer more than their
  farm's projection, the season and the level (`GET /outlook-publication`
  is viewer+). What was published is append-only; a publication is ended,
  never edited or deleted by `water_app`. Issue #122's privacy review found
  no catchment-wide outlook figure reaching farmers, so the `k ≥ 5` rule
  isn't engaged; one reaching them later must apply it. The level label is
  the WUA's own free text (up to 100 characters) and reaches every farmer
  as typed, so it is the WUA's to keep free of figures
  ([farmer-view.md §12](./design/farmer-view.md)).
- **Publications and the farm view (WP-2.3, WP-2.6 API, 022).** A farmer reads
  run results only through the project's current publication: its counts-only
  `catchment_view`, their own farms' stored projections (`publication_farm`)
  and their own farms' farm-allowlist series of the published run
  (`run_series_select_farmer`: `demand`, `supplied`, `deficit`,
  `dam_storage`, `spill`, `transfer`; no flow series, no catchment series,
  nothing of an earlier publication). A superseded publication is history
  and frozen in the schema (`run_publication_final`, 067): no column of it
  changes, so an editor can't rewrite an old notice or bring an old
  publication back as current. The farm routes
  (`/projects/:id/farm…`) admit the farmer role, answer `404` alike for a
  node the farmer isn't linked to, a gauge or a node that doesn't exist, and
  null the even share below `k − 1` other holders per viewer. The outlet is
  named to a farmer (farm view, publication list, data export) only when a
  gauge of the project has its name: the outflow node may be a neighbour's
  farm (`publish.ts hiddenOutletName`, `farms/outlet-name-privacy.db.test.ts`),
  as the share link already drops it. Tests:
  `publish/publication.db.test.ts` scans a farmer's farm view and
  publication list for every other farm's id and name, with positive
  controls; `role-ladder.db.test.ts` keeps every other `/projects/:id` route
  refusing a farmer. `farms/farmer-privacy.security.db.test.ts` sweeps the
  inventories so a new table or route is covered the day it lands: every
  `project_id` table read as each farmer (and a co-farmer on the same farm)
  may show only rows naming their own farms, their own `user_id` rows, and
  the reasoned `FARMER_MAY_READ` extras; every farmer GET answer is scanned
  for the neighbour's farm, crop, note, allocation holder and name; every
  farmer write aimed at the neighbour's farm is refused and changes none of
  its rows (positive controls: each farmer's own farm, and a viewer). The modeller's publication `note` is withheld from
  farmers by the API but not by RLS (a column can't be hidden from one role
  there): the publish dialog tells the modeller farmers don't see it, and it
  must not be relied on as a secret. Publishing records `published_by`, and a
  notice change `updated_by` / `updated_at`; the full audit log is WP-2.4.
  Share links (a public, token-bearing catchment page) are not built yet
  (WP-2.3 phase 2).
- **Notes (WP-2.7, 037).** The note routes admit the farmer role and leave
  the scoping to RLS: a farmer reads and writes only `farm`-visible notes on
  their linked farms (`note_select_farmer`, `note_insert`), never a `team`
  note or a run, settings, project or other farm's note. Only the author
  edits a body (`note_guard`); a delete is soft, the body kept for editors'
  audit trail and hidden from everyone else. Bodies are plain text, rendered
  with Svelte's escaping (no `{@html}`, no markdown; the `rawHtml.test.ts`
  guard, [§ Input handling](#input-handling)). The project export
  (`export.json`, viewers and above) carries the undeleted notes the
  exporter can read and never a deleted body, even to an editor; the import
  ignores them and a copy takes none, so a note is never re-authored under
  someone else's name ([data-model.md § Notes](./data-model.md#notes-037_notessql)). Tests:
  `notes/notes.db.test.ts`, with positive controls; `role-ladder.db.test.ts`
  lists the note routes among the farmer-allowed ones (`BELOW_VIEWER`).
  **Scenario notes (WP-3.15, 115):** three more audiences, `assessors`,
  `parties` and `public_participation`, each read and written as the matrix
  in [data-model.md § Notes](./data-model.md#notes-037_notessql) says,
  through `SECURITY DEFINER` helpers; the viewer policy (`note_select`) now
  reads only `team` and `farm` notes and only on a scenario it reads, so a
  viewer never reads the applicant's `parties` exchange. A farmer reads none.
  Every edit of a scenario note keeps the text it replaced (`note_revision`,
  written only by a trigger, read as the note is). Tests:
  `share/scenario-share.db.test.ts` (the matrix, reads and writes, each with
  a positive control; the revisions).
  **Pack notes (WP-3.15, 128):** `team` (read and written where the pack is
  read: `note_select` / `note_insert` test it through evidence_pack's own
  policy, so a contributor, who reads no pack row, never sees one) or
  `public_participation` (`note_select_pack`, `app_pack_note_visible`,
  `app_pack_note_writable`: posted by a member contributor or above only
  while the pack is issued with a live pack link; editors always read them,
  other members while open or once the closed pack was shared). A farmer
  reads none; every edit is kept. Tests: `share/pack-share.db.test.ts`.
- **Same-project triggers** reject references to another project's nodes or
  crops, even when the UUID is known. `land_cover` (013, WP-1.35) has the
  model tables' viewer/editor policies and a same-project trigger on its
  `node_id`; `human-impacts.db.test.ts` checks a member sees its patches, a
  non-member none, and a patch can't be attached to another project's farm.
- A **last-owner guard** means a project can't be orphaned (and a
  last-admin guard, a team): the deferred `project_member_keep_owner` and
  `team_member_keep_admin` triggers refuse, at commit, a change that leaves
  none, and the member routes answer `409` first. Both hold **when two
  owners (admins) give it up at the same moment** (149_last_owner_lock):
  the routes lock the project's owner rows (the team's admin rows) `FOR
  UPDATE` before their check, and each trigger takes a per-project
  (per-team) advisory lock before counting, so the second change waits for the first, re-reads, and
  is refused. Without the locks each read the other as still there (its
  change not yet committed), both passed, and the project was left with no
  owner. The trigger lock is the backstop for every other path, the
  operator deleting `app_user` rows among them; its re-read needs READ
  COMMITTED, the level every write runs at. Tests:
  `projects/last-owner-race.db.test.ts` (forced interleavings through the
  routes and straight at the triggers: two leaving, two demoting each other,
  and for a team also two removing each other, where the second finds
  itself out of the team and gets `404`, and one demoting the other as that
  one leaves).
- **Runs are immutable by privilege.** `water_app` may `UPDATE` only
  `model_run.notes` (a column-level grant, 007_run_notes), so no API bug can
  rewrite a run's inputs, outputs or label after the fact; who last changed
  the note is stamped by a trigger. The catalogue test pins that column list.
- <a id="tamper-evidence"></a>**Tamper evidence for the nominated evidence run** (010_run_nomination).
  Which run, and so which runoff model, a project stands behind is kept as an
  append-only history, so an applicant can't quietly switch to whichever model
  is kindest and pretend it was the choice all along:
  - `water_app` has `SELECT` and `INSERT` on `run_nomination` and nothing
    else, with no update or delete policy: changing the nomination adds a
    row, and no API bug or direct SQL as the app can rewrite or remove an
    earlier one (the catalogue test's `APPEND_ONLY` guard pins it).
  - Who, when, the runoff model and the engine version are stamped by a
    `SECURITY DEFINER` trigger from the session and the run itself, so they
    can't be forged; the reason is required.
  - The runs the history names are kept: the foreign key refuses their
    deletion, the run cap skips them, and the delete route answers `409`.
  - The history shows everywhere a reader weighs results: the Runs tab, the
    run header, compare, the summary CSV; a later run of another runoff model
    raises a warning (since engine 1.0.0 only a stored legacy run can be
    one).
  - The **project is kept too** (issue #43, 035_project_evidence_guard): a
    project with any nomination, current or since replaced, can't be deleted.
    The `project_evidence_guard` BEFORE DELETE trigger (`SECURITY DEFINER`,
    `search_path` pinned) refuses it for every role, the schema owner
    included, and on every path: the route (which answers `409` first,
    naming the run), a direct `DELETE` as `water_app`, and any cascade into
    `project` (there is none today: deleting a team sets `project.team_id` to
    `NULL`, and deleting an account clears `project.created_by` and
    `run_nomination.nominated_by` rather than cascading, 138). The history
    can't be withdrawn, so once a project nominates it is kept as the licence
    record, until the operator removes it out of band (below) at the end of
    that record's life ([§ Personal information](#personal-information-popia),
    sign-offs); a copy starts afresh without its runs.
  - The operator can still remove such a project out of band (a court order,
    a test project that nominated by mistake), deliberately and visibly: as
    the schema owner, in one transaction, `ALTER TABLE project DISABLE
    TRIGGER project_evidence_guard; DELETE FROM project WHERE id = '…';
    ALTER TABLE project ENABLE TRIGGER project_evidence_guard;`. Record why
    in the operator log; the app has no path to it.
  - A project with an evidence pack past draft is kept too
    (112_evidence_pack, `project_pack_guard`, [§ Evidence packs](#evidence-packs)).
  - Limits: an issued pack's PDF and reproduction bundle, which survive
    outside the database, are not built yet (WP-3.14, [evidence-pack.md](./evidence-pack.md)). The schema owner (`water`, migrations only)
    is not bound by the grants. A nomination proves what the project said and
    when, not that the run is right: that is the assessor's review.
- **Uncertainty bands can't be cherry-picked or forged** (014_run_uncertainty,
  [model.md §2.10e](./model.md#210e-uncertainty-bands-engine--0260-issue-4-phase-9)).
  An applicant could otherwise run an ensemble again and again, with other
  seeds or looser thresholds, and keep only the kindest band, or post a band
  the model never produced:
  - the **database draws the seed** when the ensemble is started, before
    anything runs, and stores the resolved options and thresholds with it;
    neither is in the app's column grant, so neither can change later;
  - every start is **kept** (no `DELETE` grant or policy): the Runs tab shows
    how many ensembles a run had, abandoned ones included, and what differs
    between their rules;
  - a result is stored **once**, by whoever started it, and only after the
    server has regenerated the whole Latin-hypercube sample from the seed and
    re-run member 0 and **three members picked with `crypto.randomInt`**,
    finding the same scores, verdicts and outputs (`verifyEnsemble`,
    `verifyPaired`, tolerance 1e-6 relative; a paired band on a baseline
    stored on another engine also posts that baseline's kept sets re-run on
    its own run's inputs, checked the same way, issue #897); the bands are then summarised
    on the server from the members, and the header (farms, sites, EWR line)
    comes from the server's own run of member 0;
  - limits: an unchecked member's outputs are taken on trust, so a forger
    must alter members the server may not pick (each check has a chance of
    catching it; forging many members is caught almost surely); the coverage
    count needs every kept member's daily flow, so the server checks only
    its consistency, and "Reproduce" in the Runs tab re-runs the whole
    ensemble in any viewer's browser. The engine version must match: an
    ensemble started on another version can't be completed.
- **Background jobs run as a person, never as the system** (016_jobs,
  [architecture.md § Background work](./architecture.md#background-work)).
  A job is queued by an editor, as themselves (RLS; the insert trigger stamps
  the acting user and resets every lifecycle field, so a forged `done` or
  another user's id doesn't stick), and the worker runs it inside
  `withUser(acting user)`: normal RLS, and a role check first that fails the
  job closed (dead, nothing written) if the user was demoted or removed
  since. There is no RLS-bypassing principal. The only cross-project steps
  (claim, finish, purge, queue stats) are `SECURITY DEFINER` functions with a
  pinned `search_path`, executable by `water_app` only, that return routing
  columns and never a payload; the worker reads the payload as the acting
  user and validates it as untrusted input. `water_app` has no `UPDATE` or
  `DELETE` on `job`. A job's stored error is written by the server, never
  database text, and wake messages carry a job id only.
  Both halves are swept over the live handler registry
  (`jobs/trust.security.db.test.ts`): every kind is dead once its user drops
  below the handler's role (only `report_render` runs for a viewer, on an
  allowlist with its reason), and a job queued in one project whose payload
  names another project's feed, report, sweep, outlook or run changes nothing
  there, even for someone who edits both (the handler scopes every read by
  the job's project; `app_begin_feed_fetch` and the `yield_result` guard
  check it again in the database). The per-user caps on queued
  sweeps, outlooks, yield calculations and cumulative assessments (2 each;
  an assessment counts while its job or any of its dams' firm-yield jobs,
  `assessment_yield` (297), is pending, so the cap also bounds those, at most
  the engine's `CUMULATIVE_YIELD_SEARCHES_MAX` (160) an assessment; the
  tick's `app_fail_stopped_assessments` (301) runs for the worker only, and
  the one exception it uses in the assessment's complete-once guards fails,
  never completes, and only on a yield the job table shows stopped)
  are counted under a per-user advisory lock, so a concurrent burst can't
  pass them, and the database refuses a sweep member, assessment member or
  outlook level past the API's cap
  (`jobs/costCaps.security.db.test.ts`). An issued licence's background run
  of its terms (`scenario_run`, 293) is one engine run, queued only by a
  decision or appeal event recorded with two-step sign-in by a member acting
  for the authority, one pending per scenario and at most 5 per member under
  the same kind of lock; past the cap nothing is queued and the decision
  still stands (`scenarios/licensedRun.db.test.ts`).
  **Automatic re-runs** (042_auto_rerun, [architecture.md § Automatic
  runs](./architecture.md#automatic-runs)) are queued and pushed back by
  `SECURITY DEFINER app_enqueue_rerun`, which touches only that project's
  pending re-run, and only for someone `app_rerun_acting_user` answers for:
  the signed-in editor, or a live API key of the project, whose re-run runs
  as the key's creator and fails closed if they are no longer an editor
  ([§ API keys](#api-keys)). `job_enqueue` still stamps any signed-in enqueuer
  and refuses a plain insert with no user; only a definer function
  (`current_user` ≠ `session_user`) may name the acting user. A client can't
  queue a re-run at all (no route does; `POST /jobs` was removed on
  2026-11-25), and an auto run
  never publishes itself unless the project opted in to "if no new
  warnings", never for the first publication.
- **The evidence report is a viewer read, and adds nothing a viewer can't
  already see** (issue #71, `GET /projects/:id/runs/:runId/evidence-report`,
  `backend/src/evidence/report.ts`). `requireRole(…, 'viewer')`, so a
  contributor or farmer gets `403` (the role ladder lists it with the other
  viewer reads). It runs in one `withUser` transaction opened read-only, so
  building the report can't write, and RLS decides every row it reads: the
  named run, the base run it recorded (`404` if the reader can't see it),
  the scenario, nominations, publications, history and ensembles. What it
  returns is what `/compare/runs` and the Runs tab already show a viewer
  (the two runs' summaries and inputs, the input diff with stored values,
  every farm by name), assembled by the pure engine builder; Step 3 D2's
  anonymising is for what an applicant holds (ER10), and a contributor gets
  none of it. § 4's other applications on the baseline (evidence-3) are read
  the same way: the scenario and run policies decide which appear, so a
  viewer's report lists no submitted application (only editors read those)
  and nobody's lists a draft (only its applicant reads it, and it isn't an
  application yet); `report.db.test.ts` checks both, with the team's submitted
  scenario as the positive control. Only two numbers of each run leave the
  database, not its summary.
- **An import report can't be forged or rewritten** (017_project_import). What
  the importer flagged is the audit trail of a workbook's mistakes, so only the
  import that created the project may write it (the insert trigger checks the
  project was created by that user in the same transaction and stamps who and
  when), and `water_app` has no `UPDATE` or `DELETE` on it. Viewers read it.
  See [§ Import reports](#import-reports).
- **Stored run inputs are readable only through a run you can see, and are
  never shared across projects** (021_series_blob, roadmap WP-3.1,
  [data-model.md § Stored run inputs](./data-model.md#stored-run-inputs-021_series_blobsql)).
  A run's input series are kept content-addressed (`series_blob`, keyed by
  the SHA-256 of the values) so the run can be recomputed years later:
  - **Dedup is per project, by design.** The key is `(project_id, sha256)`,
    not the hash alone. A global store would dedup a little more (two
    projects with the same public rainfall record), but it would need a read
    path from one project into content another project wrote, and an
    `INSERT … ON CONFLICT` would tell anyone who can write a blob whether
    *some other* project holds exactly those values: an existence oracle for
    guessable data. Per project, neither exists; the cost is one extra copy
    of a series two projects share (tens of KB).
  - **Read = through a visible run.** `series_blob`'s `SELECT` policy needs a
    `run_input_series` row the user can see, and that table's needs a
    `model_run` the user can see; both subqueries are themselves under RLS. So
    blobs follow `model_run`'s policy (viewer today), and narrow with it if
    run visibility does (045: an application's runs follow the application). Knowing a hash gives
    nothing: another project's member reads no row, by hash or at all
    (`reproducible.db.test.ts`, with the owner and a viewer as positive
    controls), and can't point a run of theirs at it (the composite foreign
    key finds no such blob in their project).
  - **Immutable by privilege.** `water_app` has `SELECT` and `INSERT` only on
    `run_input_series`, and `SELECT` only on `series_blob` (the catalogue
    test's `APPEND_ONLY` and `NO_INSERT`). A blob is written only through
    `app_store_series_blob` (074_series_blob_digest, `SECURITY DEFINER`, for
    an editor or a contributor), which takes the values as their JSON text
    and keys the blob by that text's SHA-256 itself, so no caller, even past
    the API, can put other values under the hash of content a later run will
    store (that run would otherwise reference the planted blob and fail
    `loadRunInput`'s check). A reference only by an editor, to a run of the same project
    saved **in the same transaction** (the insert policy checks
    `model_run.created_at = now()`), so an older run can't be given inputs
    after the fact. Removal is only the `series_blob_gc` trigger
    (`SECURITY DEFINER`, pinned `search_path`), which deletes a blob of the
    affected project once no run references it; the foreign key refuses
    removing one that is still referenced.
  - **Integrity on the way out.** `loadRunInput` re-hashes every blob and
    checks it against the run's own snapshot hash, start date and length, and
    refuses (`inconsistent`) rather than present altered values as the run.
    The schema owner (`water`, migrations only) could still alter a blob; the
    check catches that too.
  - **Cited runs** (`model_run_cited`, `SECURITY DEFINER`): it answers only
    "is this run cited" for a run id the caller already holds, and sees every
    citation even when a narrower policy hides the citing row from the caller,
    so a trim never tries to delete a run someone else's scenario rests on.
- **Scenarios are the project's, and a submitted one can't be changed**
  (024_scenarios, [data-model.md § Scenarios](./data-model.md#scenarios-024_scenariossql)).
  Viewers read, editors write; farmers read nothing, because a scenario's ops
  and its base run name every farm (fail closed, as for `model_run`). The
  `scenario_guard` trigger (`SECURITY DEFINER`, pinned `search_path`; it
  reads `model_run` past RLS only to compare two project ids) stamps the owner
  from the session, refuses a base run of another project even to an editor of
  both, and freezes a scenario's ops, base and owned nodes once it isn't a
  draft, whatever the API does; a scenario run records the ops it applied, and
  their SHA-256, in its own immutable snapshot. Ops are untrusted input: the
  engine's validator rebuilds each from its known fields (unknown keys never
  reach the database), ids must be UUIDs, and at most 500 ops and 1 MiB are
  stored. A run series can name only a node of its own run's snapshot
  (`run_series_nodes_in_run`), so no run can be given series for another
  project's node.
- **Applicants: the contributor role** (WP-3.3, 044/045,
  [data-model.md § Applicants](./data-model.md#applicants-044045),
  [scenarios.md § Applications](./scenarios.md#applications-wp-33)). A new
  trust boundary *inside* a project: an applicant works on the assessor's
  published baseline without seeing other applicants' drafts, other farms'
  inputs or anything unpublished.
  - **Fail closed.** `contributor` ranks below `viewer`, so every existing
    policy and every `requireRole(…, 'viewer')` route refuses it untouched;
    `projects/role-ladder.db.test.ts` calls every `/projects/:id` route as
    a contributor with a request its validation accepts and requires `403`
    at the role check except the `BELOW_VIEWER` ones (the farmer's, and the
    scenario routes, where RLS and the route's own rules decide), and the route inventory (`routes.test.ts`) lists every new
    route as auth-gated.
  - **The published run stays on the server.** A contributor can't read any
    run's row (its `inputs` and `summary` hold every farm), `/runs/*` and
    `/compare/runs` refuse them, and a scenario run answers them with its
    metadata only. The base reaches the server through
    `SECURITY DEFINER` `app_published_run_input` / `app_published_run_series`
    (only a run a publication names, only to a contributor or above); what
    leaves is the applicant projection (`scenarios/applicant.ts`: their own
    farms and the gauges in full, every other node anonymised and blanked).
    An application is checked in its applicant's namespace (049: the engine
    meets every hidden node under its anonymous name, and every hidden crop,
    transfer, land-cover patch and borehole under an opaque id and name,
    `applyScenario`'s `mask`), so its messages quote no hidden name or id
    without any text redaction, count nothing hidden, and a rule broken
    because of hidden data reads only "doesn't apply to the catchment as
    modelled" (wording pending the client, issue #90). The DB test scans everything the applicant
    received for another farm's name. RLS gives a contributor no run row
    at all, their own application's included (046_contributor_runs), since
    its `inputs` snapshot is the whole base with the ops applied: the run
    count, last run and a new run's metadata come through the `SECURITY
    DEFINER` `app_scenario_run_meta` (never `inputs` or `summary`), and the
    owner's run cap through `app_trim_application_runs`. Of an application
    run's series they read its own nodes' and the catchment allowlist
    (under the share links' k), never another farm's, and none at all of a
    run whose ops weren't all proposals (118: a baseline assumption on a
    hidden farm, its demand halved, would make the difference from the base
    that farm's figures). The deliberate paths to a full input or summary in
    a contributor's transaction are `app_published_run_input` /
    `app_published_run_series`, which the server needs to run the
    application, and `app_application_run_results` (118), which hands the
    server an application run's summary and model and its base's summary for
    `GET …/scenarios/:sid/results`; both are projected before anything
    leaves (`scenarios/applicant.ts`, `scenarios/applicantResults.ts`: the
    EWR sites, the catchment under the split k rule (the river always, the
    use at 5 or more holders), their own units, other units
    downstream only as "Farm 3" and whole percentage points of share
    supplied (the pack's measure), and of a run with a baseline assumption
    nothing of the application's side but the EWR, beside the published
    base's side as RLS serves it, issue #523 G9 (d)). The DB test
    (`scenarios/results.db.test.ts`) scans the answer for every other farm's
    name and the hidden crop.
  - **Drafts are private, even from the assessors.** Who reads an
    application is one function (`app_scenario_visible`), and its runs and
    their series follow it; editors see it once submitted, viewers once
    decided. The project's log names an application only once it is decided.
    Notes on its runs, sign-offs of them and yields of it or its runs follow
    it too (045 rewrote `note_select`, `signoff_select` and
    `yield_result_select`, which had checked the project role only). One
    exception, the applicant's own choice: a run their application cites as
    a mitigation alternative (298_scenario_alternatives) is readable with
    that application once it is past draft (`app_alternative_run_readable`,
    in `model_run_select`, `app_hidden_scenario_runs`, `app_run_digest` and
    the allocation-holder definers), never before and nothing else of the
    alternative's scenario; an alternative is only ever the applicant's own
    scenario's run on the application's base run, checked by the route
    against `app_scenario_alternative_candidates` and by
    `scenario_alternative_guard` in the table, with one refusal for any
    other run so none is shown to exist
    (`scenarios/alternatives.db.test.ts`).
    Who that is, exactly: **everyone who can read the citing application**
    once it is past draft, under the run rules that already apply to its own
    runs. That is its assessors (editors and up) once submitted, viewers once
    decided, and its co-applicants: whoever the applicant shared it with
    reads the cited run's row, series and digest as they read the
    application's own runs, which for a contributor is none of the row (046:
    no contributor reads a run row, not even their own) and only the
    own-unit and allowlisted series their application's runs give them; a
    shared member of viewer role or above reads it in full. The editors
    who read it may then write its note and its pin, as on any run they read
    (`model_run_update`, 007/015: editor and up, the column grants limit an
    update to `notes` and `pinned`), as they already may on the
    application's own runs once submitted. That is deliberate: neither is
    part of the run's digest, so neither touches its server stamp, the
    report prints no alternative's note, and a pin only keeps a run that
    `model_run_cited` already keeps from trim and delete while the
    application is past draft. A pin set then outlives a withdraw and
    reopen (the run stays kept until an editor unpins it), as on the
    application's own runs. The test reads each opened path (the run, its
    series by the route and in the table, its digest, its holder keys and
    kinds) for a cited run and an uncited draft, as an editor, a viewer
    before the decision, the consultant it is shared with and the applicant,
    so reverting any one of 298's branches fails it.
  - **Tables added alongside it** (sign-offs, notes, allocations, API keys,
    yields and jobs, dam curves, boreholes) were audited at the merge: a
    contributor reads only their own linked farm's farm-scoped rows (as a
    farmer does) and none of the viewer or owner tables
    (`scenarios/contributor-tables.db.test.ts`, each with a positive
    control). The one later exception is their own yields
    (`096_contributor_yield`): a yield job and its result on a dam of an
    application they own, and nothing of anyone else's
    (`yield/contributor.db.test.ts`). The worker admits a role below a job
    kind's own only through `JobHandler.alsoRole`, exactly that role, and the
    handler checks the target again as them; `jobs/trust.security.db.test.ts`
    allowlists each such kind with its reason. The notes route treats a contributor as a farmer (a farm note
    on their own farm only), and the team portfolio query now requires
    `role >= 'viewer'` rather than `role <> 'farmer'`, which a contributor
    passed.
  - **No one decides their own application**: the trigger refuses a decision
    by the owner, whatever their role by then.
  - **Only a member acting for the responsible authority records its
    decision** (163_licensing_authority; provisional position, pre-counsel
    research, 2026-10-01: under the National Water Act only the responsible
    authority decides a licence, s27, s41, s42). `scenario_guard` refuses
    the move to `decided` unless `app_acts_for_authority`, and the route says
    so first (`403`). The same right, checked by `run_publication_endorse`,
    endorses a published baseline; an endorsement is set once and never
    changes (`run_publication_final`), except that the endorser's account
    going clears `endorsed_by`. `projects/authority.db.test.ts` tries each
    through the route and past it, with a confirmed editor as the positive
    control.
  - **The same members record a licence's granted terms and what followed
    the decision** (227_licence_terms, 228_decision_events, issue #523 G3,
    G4). The granted terms go with the decision (`scenario_guard`: only with
    `licence_issued`, set once, never changed). An appeal event is a new
    `decision_event` row: its insert policy asks `app_acts_for_authority`
    and `decision_event_guard` (SECURITY DEFINER) asks it again, refuses an
    application's owner, holds the sequence under a per-scenario lock and
    stamps the author and time; `water_app` has no `UPDATE` or `DELETE` on
    it, so the record of an appeal can't be rewritten or removed. The events
    are read by whoever reads the scenario (the policy asks the scenario's
    own policies): the applicant and their shared members see the events on
    their own application, another applicant sees nothing. Granted terms are
    checked under the applicant's mask like the application's own changes,
    and stored with only the application's own nodes' names, so they quote
    no hidden farm's name to the applicant; for a viewer kept from each
    farm's volume, the terms' volume changes are left out as the scenario's
    are (`viewerScenario`). `scenarios/licence.db.test.ts` tries each,
    through the route and past it, with positive controls.
  - **The authority, not the host, decides who acts for it**
    (229_authority_delegates, issue #523 G5; the licensing assessor's review,
    D1: "the host controls who acts for us"). `app_acts_for_authority` (and
    `app_authority_members`, the list) count only a **confirmed** row of
    `authority_delegate` whose person holds editor or above in the project,
    directly or through its team (`app_member_role`); a proposal grants
    nothing. `authority_delegate_guard` (with RLS saying the same) holds
    water_app to:
    - **propose**: an owner, or a member already acting for the authority
      (whose proposal is confirmed at once: they are the authority);
    - **confirm**: only a member already acting for the authority. With
      none confirmed in a project, only the operator confirms the first,
      as the schema owner, on the authority's written request
      (`authority_confirm_by_operator`, closed to water_app; deployment.md
      runbook; `pnpm dev:authority:confirm` locally), so the host can't
      bootstrap the authority by itself;
    - **withdraw** a proposal: the owner (or the authority, a *decline*, or
      the person). **The owner can't remove a confirmed delegate**; any
      member acting for the authority can, and anyone can step down.
    The person must hold editor or above when proposed and when confirmed;
    one who loses it (removed, demoted, out of the team, the project moved
    team) lapses at once (`authority_delegate_prune`, from triggers on
    `project_member`, `team_member` and `project`), so coming back needs the
    authority again. Every change is in the History, written by the database
    itself (`authority_delegate_audit`, so the operator's SQL is logged too):
    `authority.proposed`, `.confirmed` (with `via` and the operator's
    reference), `.withdrawn`, `.declined`, `.removed`, `.lapsed`,
    `.grandfathered`. Confirming and removing need two-step sign-in always
    (as deciding does); an owner's proposal or withdrawal, where the project
    requires it. 163's `project_member.acts_for_authority` and its trigger
    are gone (dropped by 303 once every release in production read
    `authority_delegate` instead). **Residual:** the host still controls
    access: an owner who removes or demotes a delegate ends their delegation
    (logged as `authority.lapsed`); it can never make someone act for the
    authority.
    **Grandfathered:** every flag set before 229 on a member who still held
    editor or above was carried over as confirmed (`confirmed_via
    'grandfathered'`, an `authority.grandfathered` event whose actor is the
    owner who last ticked it), so decisions in progress didn't stop; the
    authority can remove any of them. `projects/authority-delegates.db.test.ts`
    tries each rule through the route and past it, with positive controls,
    and replays the carry-over.
  - **No editor is also an applicant** (the conflict guard, D1 (c), 163).
    Someone who edits the project (editor or owner, directly or through its
    team, `app_member_role`) can't be in an applying party, own an
    application or be shared one there: `AFTER` triggers on
    `project_member`, `team_member`, `project` (moving into a team),
    `scenario` and `scenario_member` raise `role_conflict`, which the API
    answers as `409 role_conflict` with fixed words (never the database's
    text). Otherwise an editor of a consultancy-hosted project could read
    every submitted application and decide with their own client's in view.
    Rows that conflicted before 163 aren't rewritten; their next change is
    refused until it resolves the conflict.
  - **Cumulative assessments are the editors' alone** (145_assessment,
    WP-3.11): an assessment names every application in it and shows what
    each does, so `assessment` and `assessment_member` are read and written
    by editors only (RLS and the routes, `403` below editor); a contributor
    never learns another application exists from one, and a viewer, who
    reads an application only once decided, doesn't read a submitted one
    through it. A member's ops are copied from its scenario by the database
    (`assessment_member_guard`, as the caller, so RLS hides a draft
    application: it can't be named), never taken from the request.
    `assessments/assessments.db.test.ts` checks each with a positive control;
    `db/cross-project-refs.security.db.test.ts` and
    `jobs/trust.security.db.test.ts` cover its references and its job.
  - **An application's own farms are its owner's farm links, now**
    (071_application_own_nodes). The `scenario_owned_nodes` trigger refuses
    an application whose `owned_node_ids` name a farm its owner isn't linked
    to (`42501`), so a write past the route can't claim a neighbour's farm;
    and what a contributor sees in full (the base projection, the check, a
    new run, their runs' series through `app_contributor_run_nodes`) is the
    stored list cut to the owner's *current* links
    (`app_application_own_nodes`): once the owner unlinks a farm (it changed
    hands), an application made while linked shows it anonymised like any
    other. The stored list stays the assessors' record.
  - **The "nothing else" sweep** (`scenarios/applicant.security.db.test.ts`)
    runs as applicant A beside applicant B over every table with a
    `project_id` (from `pg_catalog`): what A reads is a subset of its `READ`
    map, what A updates or deletes of `CHANGE`, and no copy of a row A can't
    read inserts; then every contributor route that takes an id, with B's
    application, farm, note and consultant, answers `403`/`404`, names none
    of them and leaves B's rows unchanged. No insert is a known gap
    (`KNOWN_INSERTS` is empty): 045's `series_blob_insert_contributor`
    admitted any blob, its hash unchecked, until 074_series_blob_digest
    moved blob writes into `app_store_series_blob`, which computes the key
    itself. `model_run_insert_contributor` (045) still lets an applicant
    insert their own application's run rows (the database can't tell that
    insert from the backend's: same role, same user), but such a row can't
    be judged: every run the backend stores carries a server stamp
    ([§ Run stamps](#run-stamps)), and a sign-off and an
    application's decision refuse a run without a matching one, so a
    summary the engine never produced is never signed or decided on.
  - **No existence oracles** (049_applicant_oracles,
    `scenarios/oracles.db.test.ts`: each probe answered identically for the
    hidden and the free case, each with a positive control).
    *Sharing*: an applicant can't name an address; they pick from
    `…/share-candidates`, the other members of their own applying party as
    the project owner set it, and every other id (a member or not) gets one
    `404`, every address one `403`; the insert trigger enforces the same rule
    (`app_share_allowed`), and moving someone out of a party ends the shares
    it allowed. *Names*: renaming their own farm to a hidden neighbour's
    name, or naming a crop like a hidden one, applies exactly as a free name
    does; the hidden one is renamed with a suffix in that application's runs,
    and only the assessors are told (`check.renamed`). An application's name
    is unique among its owner's applications only, so naming a draft after
    someone else's says nothing either. *Ids*: an op that targets the id of
    a hidden crop, transfer, land-cover patch or borehole answers `… not
    found`, and one that reuses it applies, exactly as for a free id (the
    hidden items are under opaque ids no op holds while the ops apply); the
    new item moves to a fresh id in that application's runs, and only the
    assessors are told (`check.reIds`). *Counts and rules*: removing a hidden
    farm reports nothing it carried, and a rule the op breaks only because
    of hidden data (a hidden item, a hidden farm's borehole rule, no
    catchment area left; flow shares over 100 % too until engine 1.105.0
    retired the specific shares, issue #616) says only that the op
    doesn't apply to the catchment as modelled. Whether it applies can't be
    hidden (a model that breaks a save rule can't run); the words are the
    client's call (issue #90).
  - **D1**: a team member who is also a contributor is an editor (the
    effective role is the max), so a consultancy mustn't host the baseline in
    its own team while its staff act for applicants.
- **Data feeds run as the owner who configured them** (018_feeds,
  [architecture.md § Data feeds](./architecture.md#data-feeds)). Owners
  attach and change feeds (RLS); saving stamps the saver as the feed's acting
  user, and every fetch is a job queued as that user, so the merge into the
  series is an ordinary RLS write that fails closed once they lose the editor
  role. The scheduler's claim, the health update and the production
  ingest-results routing are `SECURITY DEFINER` functions for `water_app`
  only; the health update re-checks that the caller is an editor of the
  feed's project, and a direct write can never set the health columns (the
  `data_feed_stamp` trigger), so an owner can't make a dead feed look fresh.
- <a id="run-stamps"></a>**Run stamps** (077_run_stamp,
  `backend/src/runs/stamp.ts`). RLS decides who may write a run's rows, not
  whether the engine produced them: an applicant may insert their own
  application's runs (045) and an editor any run of the project (001, and
  `UPDATE` on `run_series`), so someone with SQL as `water_app` could store
  results the engine never computed. So the backend signs every run it
  stores (`storeRun`, the one save path: `POST …/runs`, a scenario or
  application run, an import's run, the re-run job): `model_run.stamp` is an
  HMAC-SHA256 under a key derived by HKDF (its own label) from
  `AUTH_JWT_SECRET`, which the database never holds, over
  `app_run_digest(run)`, a SHA-256 of the run's evidence in a canonical,
  session-independent encoding (id, project, engine version, dates, trigger,
  the inputs snapshot, the summary, the stored input series' kinds, starts
  and blob hashes, every output series' node, key, meta and values). The
  stamp binds the run's id, so one copied onto another row doesn't verify.
  `app_set_run_stamp` is the only writer (the run's maker, in the storing
  transaction, once; `water_app` has no `UPDATE` on the column), and
  `app_run_digest` answers only for a run the caller reads or has just
  stored. Where a run is judged, it must verify: a sign-off refuses one that
  doesn't (`409`, code `run_unverified`), and so does an application's
  decision while any of its runs doesn't; the evidence report prints no
  figure from a mitigation alternative whose run doesn't (298, its column
  *Not assessed*). `GET …/runs/:runId` says
  `verified`, and the assessors see an application's unverified runs
  (`unverifiedRunIds`, a warning in its panel). Editor-made runs are stamped
  too (the same path, and an editor can write run rows directly just as
  well), so every sign-off needs one. Runs stored before 077 have no stamp
  and read as unverified: re-run them to sign one (there was no production
  deployment then). Verifying re-hashes the run's rows (a fraction of a second for a
  400-series, multi-decade run), which is why the run list doesn't carry it.
  *Signing* doesn't (304): `storeRun` hashes the binary parameters it sent,
  which are `array_send`'s bytes of the stored arrays, and
  `app_run_signing_digest` builds the same canonical digest with those
  hashes and everything else read from the rows. It trusts nothing it
  shouldn't: the stamp key is still the backend's alone, a hash that doesn't
  match the rows only makes a run that never verifies (fails closed), and
  the function answers only for the caller's own unstamped run made in this
  transaction, with exactly one well-formed hash a stored series, else NULL
  (`runs/stamp.db.test.ts` § the signing digest). It is `SECURITY DEFINER`
  for the same reason `app_run_digest` is (077): the storing transaction of
  an applicant can't read their own run's rows (046), and its gate is
  `app_set_run_stamp`'s exactly (`created_by` the caller, `stamp` still
  NULL, `created_at = now()`), so it answers for no run but the one being
  stamped. *Drift guard:* before signing, `stampRun` re-hashes one or two
  of the stored series (the first constant one, built by `array_fill`, and
  the first sent one) through `app_run_series_sha256` (`SECURITY DEFINER`,
  the same gate) and compares them with the hashes it is about to sign. Should
  Postgres's `array_send` and the backend's encoding ever disagree (a
  Postgres or node-postgres change, an encoder bug), every new run would
  otherwise silently read as unverified. On a mismatch it logs
  `run_stamp_drift` (run id and series keys, never values; alarmed on both
  the API and worker log groups, `infra/alarms.tf`, essential tier) and
  signs from the stored rows with `app_run_digest`, the pre-304 path. It
  doesn't fail the run: the run is still stored, verifies and can be signed
  off, the operator is paged, and the only cost is the old 0.3 s until the
  encoder is fixed. Failing would turn an encoding drift into every run
  failing.
  *Rotation:* a new `AUTH_JWT_SECRET` leaves every stored run unverified
  (existing sign-offs and decisions stand; new ones need a fresh run), which
  after a leak is what you want, since the old key could have signed
  anything. The worker Lambda holds the secret too (its re-run job stores
  runs); it never signs or reads a session.
- The schema owner (`water`) is used only for migrations, never by the running
  API or the job worker.
- The DB test suite (`pnpm test:backend:db`) checks these rules as `water_app`,
  and its catalogue test (`backend/src/db/catalogue.db.test.ts`) checks that
  every table has RLS and policies, `water_app` owns nothing and can't bypass
  RLS, every function pins `search_path` and every foreign key is indexed.
  Treat a failing RLS test like a failing auth check: never skip it.
- **Every route needs a session unless it is on the public allowlist**
  (`/health`, register, login, logout, forgot/reset password, verify email,
  invite info, and the billing routes [§ Credentials](#credentials-never-stand-in-for-each-other)
  describes: the plan list, the provider's webhook and the dev-only mock
  checkout and portal pages). `backend/src/routes.test.ts` (a unit test, no DB) walks every
  registered route and fails if a non-public one answers an anonymous request
  with anything but `401`.
- **Errors never echo the database.** `backend/src/http/errors.ts` maps
  Postgres error codes to fixed messages; anything else is a generic `500`,
  logged as one structured `{"event":"unhandled_error","method","route",…}`
  line through `safeError` (no message, no path). The Lambda invocation
  succeeds, so the `Errors` metric never sees these; a log metric filter +
  alarm on that line (`infra/alarms.tf`, `unhandled_error`) pages them.

## Input handling

- Every request body is validated with **zod** before it reaches SQL. Queries
  are parameterised (`pg`), and there is no string-built SQL.
- **No mass assignment.** A body sets only the fields its schema names:
  unknown keys are refused (`.strict()`, most project routes) or dropped
  (zod's default strip), never stored, and server-owned columns (ids,
  `project_id`, `created_by`/`author_id`/`user_id`, `role`, `created_at`,
  `revoked_at`, hashes, statuses) come from the session and the route, not the
  body. `http/mass-assignment.security.db.test.ts` sweeps every POST/PUT/PATCH
  in `app.routes` with the role ladder's sample bodies plus hostile extras
  (top level and nested) and searches every row the request wrote (by `xmin`)
  for them; a new route or table is covered without a list. It found the
  settings patch passing unknown keys through into `project.settings`, every
  revision, copy and run input (including engine-only inputs such as
  `damStorageReset`); they are now dropped.
- Model documents are validated as a whole: references resolve inside the
  document, the network is a tree with one outflow, and names are unique.
- Series are capped at 60 000 values. The backend itself caps every request
  body at 4 MB (Hono `bodyLimit`, `backend/src/app.ts`, `413` past it),
  tighter than and ahead of Lambda's 6 MB payload limit in production. The
  one exception is `POST /projects/import` (a whole project document), capped
  at 5 MB on the route, after the session check, so an anonymous caller never
  gets a large body read.
- **Hostile JSON bodies** are refused once, for every route, by `readJson`
  (`backend/src/http/body.ts`) with `400` and the code `body_refused`: a NUL
  (`\u0000`) in any string or key (Postgres refuses NUL in text and jsonb,
  which was a `500` on `PATCH /projects/:id`, `POST /projects`, `/copy` and
  `/teams`), a number that overflows to ±Infinity (`1e400`), and nesting past
  64 levels (a deep `settings` value overflowed the stack). The walk is
  iterative. A route whose fields are all optional (start a run, a scenario
  run, restore a revision) calls `readJson(c, { optional: true })`, which
  takes an empty body as `{}` but still checks one that is there: these had
  read the body with `c.req.json().catch(() => ({}))`, so a NUL in a run
  `label` reached Postgres as a `500`. `http/body.guard.test.ts` fails on any
  source file under `backend/src` that reads a body itself (`req.json()`,
  `req.text()`, `parseBody()`, `req.raw…`) outside `http/body.ts`.
  `http/body.security.db.test.ts` sweeps every POST/PUT/PATCH in the live
  route inventory with each, and then puts a NUL into every string and
  `1e400` into every number of each route's own sample body
  (`__tests__/routeSamples.ts` `SAMPLE`).
- **Series values** must stay finite and below 10¹² in the canonical unit
  *after* conversion (1e308 in inches was Infinity in mm), and a project holds
  at most **1 000 series** (`series/limits.ts`): a new series past it is `409`
  on PUT and merge, and a project file with more is `400`, where one 5 MB file
  had created 50 000 in a 12-second transaction. The cap is hard
  (`075_series_cap.sql`): `app_project_series_count` (SECURITY DEFINER,
  answering only an editor or a live `series:write` key of the project)
  counts every series, not just the ones an API key limited to some series
  can see, under a per-project advisory lock, so a concurrent burst at the
  limit gets exactly the room left. `series/limits.security.db.test.ts`.
- **Allocation files** (`allocations/parse.ts`): 2 MB, 5 000 rows and
  **200 columns** a row, the last checked while splitting so a million-column
  header is refused before it is built (`allocations/parse.security.test.ts`).
- The server never parses a workbook. A b023 `.xlsm` / `.xlsx` is parsed
  either offline by the Python importer or **in the browser**, and only the
  resulting project document reaches the API (`POST /projects/import`, the
  same zod validation and 5 MB cap as a `.json` upload).
- **Untrusted workbook parsing (in-browser import, WP-1.31).** The file is
  hostile until proven otherwise (`frontend/src/lib/spreadsheet/import/`):
  - it is refused over 150 MB or 250 sheets before anything is unpacked;
  - `zip.ts` reads the zip itself and bounds-checks every offset and length
    against the file. Each part is capped at 128 MB unpacked and all the
    parts read at 256 MB together, checked against the declared size before
    anything is allocated, and inflation (the platform's
    `DecompressionStream`) stops the moment a part produces more than it
    declared, so a zip bomb is a clear "too large" error, not a crashed tab.
    Encrypted entries, ZIP64, split archives and compression methods other
    than stored and deflate are refused, and every part's CRC-32 is checked;
  - the picked file is read from disk a slice at a time (`Blob.slice`), never
    loaded whole, and every slice's offsets are checked against the file's
    size first;
  - only the parts the import reads are ever unpacked (content types,
    relationships, the workbook, shared strings, styles, the b023 config
    sheets; for the Load crop factors dialog's node-based reader,
    `nodeCrops.ts`, only `[Crop_Factors]` and `[Crop_Areas]`, under the same
    caps). The VBA project, the per-farm result sheets, drawings and
    embedded objects are never inflated;
  - those parts are parsed by the import's own streaming reader, not a
    general XML or spreadsheet library (`xml.ts`, `sheet.ts`,
    `sharedStrings.ts`, `workbookParts.ts`): each part is tokenized as it
    inflates, so no sheet is ever held whole. There is no DTD support at
    all: a `<!DOCTYPE>` or any other declaration is refused, so no entity
    can be defined, and entity references are never expanded beyond the five
    XML built-ins and numeric references (the rest stay literal text).
    Every tag, comment and CDATA section is capped at 1 MB, nesting at 128
    levels, and a cell value or shared string at 1 M characters (Excel's own
    limit is 32 767). Unclosed or mismatched tags, text outside the root,
    UTF-16 parts, markup inside a value and a cell pointing at a shared
    string that isn't there are all typed `UnreadableWorkbookError`s
    (`corrupt`), with a test for each (`xml.test.ts`, `workbook.test.ts`).
    Cells are kept as typed-array slots, so the memory a sheet can take is
    bounded by its unpacked size, which the zip caps already bound;
  - nothing is evaluated: the reader keeps cached cell values only (formula
    text is never read, the VBA project never unpacked), and the one place
    formula text matters (hand-written [Transfers] rules) reads the
    plain-text copy b023 keeps, matched against a fixed rule shape, never
    executed;
  - error messages, notes and the unmapped report quote sheet and farm names
    and formula text from the file, so the import dialog renders all of it as
    text (plain Svelte interpolation, never `{@html}`); an e2e test imports a
    workbook whose farm is named `<img src=x onerror=…>` and checks it shows
    literally and runs nothing;
  - it all runs in a module worker from `'self'` (`worker-src 'self'`), and
    only the extracted project reaches the server, through the same
    validation as any `.json` import.
- No shipped code uses SheetJS any more: the `.xlsx` export writes its own
  OOXML (since 2026-09-26) and the in-browser importer reads with its own
  reader. The tests still use SheetJS CE 0.20.3 (a dev dependency), to
  compare the two readers cell by cell and the export with what SheetJS
  wrote byte for byte, pinned in `frontend/package.json` to its official CDN tarball. No registry
  vouches for a URL tarball, and the lockfile's `integrity` was a weak pin
  for one: pnpm up to 10.34.9 dropped it when it rewrote the lockfile
  (pnpm/pnpm#14351; Dependabot's npm PRs lost it every time, issue #1026),
  pnpm before 10.34.1 then installed whatever the URL served, and an install
  from a warm store never re-reads the tarball (below, "CI's dependency
  cache"). So the pin is `scripts/guards/tarball-pins.json`, which no tool
  rewrites: the tarball's sha512 and a sha512 over the files it unpacks to.
  `packageManager` pins pnpm 10.34.10, which keeps the lockfile hash and
  refuses to install a URL tarball without one. `pnpm check:pins` fails an
  unpinned URL tarball, a lockfile hash that is missing or isn't the pinned
  one, a `packageManager` below that pnpm, a root `postinstall` that no
  longer runs the check, and a workflow that installs under
  `--ignore-scripts`. The root `postinstall`
  (`scripts/guards/tarball_pins.mjs`) hashes the installed files on every
  `pnpm install`, local and CI, and fails the install when they differ or
  the URL has no pin. It looks in each workspace's link and in pnpm's
  virtual store, so a transitive URL tarball is covered, and every copy it
  finds is hashed. Only a package with no copy on disk and no record of
  being installed (a `--prod` or filtered install) passes unchecked, and the
  install says so; a copy that should be there and can't be read fails. Do not use the stale npm `xlsx` 0.18.5,
  which has known advisories. Dependabot and `pnpm audit` don't track a URL
  dependency, so check the SheetJS release notes and bump it by hand.
- **Outbound fetches and their answers are untrusted (data feeds, WP-2.10).**
  A new trust boundary: the app now downloads from third parties
  (data.chc.ucsb.edu for CHIRPS / CHIRPS-GEFS, www.dws.gov.za for DWS).
  No personal data goes to either: a request carries a public file path or a
  station code and dates, never a user, project or catchment name, so neither
  host is a sub-processor. (Cell coordinates aren't sent as such: a grid is
  read by byte range, which shows only which grid rows, i.e. latitude bands,
  a feed reads.)
  - Only fixed hosts are fetched: the URL is built from the source and a
    validated config (cells or a bounding box as numbers in range, a station matching
    `^[A-Z]\d[A-Z]\d{3}$`), never from user text, so a feed can't be pointed
    at an arbitrary URL (no SSRF). The one exception is a station API feed,
    whose URL its owner types; it has its own guarded client and rules
    ([§ Station API feeds](#station-api-feeds)). The live client enforces it too: it asks
    only those two hosts over HTTPS (`FEED_HOSTS`, `feeds/http.ts`) and
    follows redirects itself, at most 3, each re-checked, so a redirect
    can't send the fetcher (open egress) to another host or plain HTTP.
    The WOfS pass (issue #604 R5-C, `backend/src/dams/observed/wofs/`)
    adds Digital Earth Africa's STAC search (`explorer.digitalearth.africa`)
    and its public bucket (`deafrica-services.s3.af-south-1.amazonaws.com`)
    to `FEED_HOSTS`. What a STAC answer may point the fetcher at is
    checked too (`stac.ts`): an item's water asset only as a `wofs_ls/…tif`
    key in that bucket (no `..`, no other bucket or host), and a `next`
    page only to the same search endpoint, at most 20 pages. Issue #624
    adds the Sentinel-2 L2A Collection 1 and Sentinel-1 RTC buckets
    (`deafrica-sentinel-2-l2a-c1.s3.af-south-1.amazonaws.com`,
    `deafrica-sentinel-1.s3.af-south-1.amazonaws.com`, anonymous) to
    `FEED_HOSTS`, and `assetUrl` reads each collection's hrefs only against
    its own bucket and key prefix (`s2_l2a_c1`: `sentinel-2-c1-l2a/…tif`;
    `s1_rtc`: `s1_rtc/…tif`), so no item can point at another collection's
    objects or another key of the bucket. A request
    carries a traced dam's lon/lat box and dates, never its name, project
    or owner; the scenes are public and read anonymously, and the COG
    reader refuses anything but the expected format, with every tile's
    decompressed size bounded (`raster/cog.ts`).
    The observed actual ET sources (issue #623) add two hosts shared with
    things that aren't ours, `storage.googleapis.com` (every public Google
    Cloud Storage bucket) and `edcintl.cr.usgs.gov` (all of FEWS NET's
    downloads), so each is held with a path limit too (`FEED_HOST_PATHS`):
    a fetch or a redirect may ask only under FAO's WaPOR bucket
    (`/fao-gismgr-wapor-3-data/`) and SSEBop's v6.1 dekadal tree, the
    parsed path checked after dot segments resolve.
    `FEED_SOURCE=fixtures` is the default
    everywhere but the production fetcher, so dev and CI never fetch.
    On Lambda only the fetcher may build a live client at all
    (`assertLiveFeedRequestsAllowed`, `allowLiveFeedRequests` at the
    fetcher's init): the API and the worker, which carry
    `FEED_SOURCE=live` for the cell cache, are refused whatever
    `FEED_FETCHER` and the cutover's flags say (issue #604 R3-C,
    `feeds/http.test.ts`, `jobs/handlers/feed-fetch.cutover.db.test.ts`).
  - The user agent names the operator's contact address (`FEEDS_CONTACT`,
    which CHC asked for, issue #604): the only setting that reaches a
    request header. It goes in only if it matches a plain address
    (`FEEDS_CONTACT_RE`, `config/production.ts`: no spaces, brackets,
    semicolons or line breaks), else is left out, so it can't inject a
    header or break the agent; production refuses to start the fetcher
    without a real one. It is the operator's own address, never a user's,
    and lives only in the tfvars (the repo is public).
  - Every response is bounded: 20 s timeout (all hops and the body), 4 MB cap whether declared or
    streamed, range reads for the grids (`feeds/http.test.ts`). A GeoTIFF is parsed by our own
    bounds-checked reader (dimensions up to 100 000 pixels, strips up to 8 MB
    read and 2 MB decoded, GDAL metadata up to 1 MB, GeoKeys up to 4096, and
    LZW codes checked, each before the read or allocation it bounds;
    anything outside the known layout refused; `feeds/sources/tiff.test.ts`), and a DWS page by a strict
    parser that refuses a changed header, impossible or duplicate dates and
    the site's HTTP-200 error page. Values must be finite and non-negative
    (a DWS gap is null, never a zero); rainfall over 2 000 mm/day is refused.
  - Errors stored on the feed and shown in the panel are ours
    (`feeds/errors.ts`), never an upstream body.
  - In production the fetch happens in the **fetcher Lambda, outside the VPC
    and with no database access**: its role may only receive fetch requests and
    send results, and it refuses a request for a longer window than one fetch
    reads (120 CHIRPS days, 20 DWS years). The worker validates each result
    again (`FetchResult`, or `CellsResult` for a CHIRPS answer's cells, with its file `tags` and `recheck`, 210: size, dates in order, bounded counts, tags of printable ASCII, values, a flat `meta` within `last_meta`'s
    byte budget, no U+0000, so nothing it accepts can fail the database after
    the merge), checks it answers a real `feed_fetch` job of
    that feed, and drops one for a feed changed since, before anything merges
    as the feed's acting user. It applies only the answer to the feed's newest
    fetch, once, and refuses one with a day outside the window that fetch
    recorded on the feed (`029_feed_fetch`; the window comes from the worker,
    never the answer). A compromised fetcher could at worst send wrong
    numbers for the days feeds asked it for, into the series those feeds
    already target (and, for CHIRPS, the shared cell cache, below).
  - **The shared CHIRPS cell cache** (`208_chirps_cell_cache`,
    [data-model.md § The CHIRPS cell cache](./data-model.md#the-chirps-cell-cache-208_chirps_cell_cachesql))
    is a cross-tenant table: every project's CHIRPS feeds over a cell read
    the same row, so a wrong value written by one fetch reaches every
    project over that cell. So `water_app` has SELECT only (any signed-in
    session: the values are public CHIRPS data), and the only write is
    `chirps_cache_merge`, `SECURITY DEFINER`, callable only from a running
    job of the CHIRPS feed it names (lease live), whose acting user is still
    an editor. It refuses, whole,
    any value outside 0–2000 mm (NaN marks the sea), a day before the
    product begins or after today, a preliminary `rnl` value, a malformed
    fetch; and it never replaces a final value with a preliminary one, so a
    late or forged preliminary answer can't undo a final. Before that, the
    ingest accepts only the feed's own cells, the days of the window it
    asked for and the feed's product, so an answer can't fill the cache
    for a place no feed asked about (that check is the app's: the cells a
    config names are worked out in TypeScript, so the function binds the
    write to the feed and its product, not to its cells). What remains: the fetcher's values
    are believed (it read the files; the worker can't), so a compromised
    fetcher could write plausible wrong values for the cells it was asked
    about, now into every project over them rather than one series. That
    is the same trust as before, wider in reach; the fetcher's role still
    only receives requests and sends answers. The worker reads each kind of
    message only from its own queue (`lambda-worker.ts` `MESSAGE_QUEUES`,
    the ARNs in `JOBS_QUEUE_ARN`, `INGEST_RESULTS_QUEUE_ARN` and
    `RENDER_RESULTS_QUEUE_ARN`): a fetch result only from `ingest-results`,
    a render's answer only from `render-results`, a wake only from `jobs`.
    So the fetcher can't answer for a report or a pack, nor the renderer
    (headless Chromium) for a fetch; a message on the wrong queue is logged
    (`job_message_wrong_queue`, its type, no body) and dropped
    (`lambda-worker.test.ts`). A fixture database's
    synthetic values carry `origin = 'fixtures'` and are never read by a
    live feed.
  - **Re-checking finals** (`210_chirps_final_recheck`). The re-check adds
    HEAD requests and reads of final files to the fetcher, by the same
    client: HTTPS to `data.chc.ucsb.edu` only (`FEED_HOSTS`), every
    redirect checked, the URL built from constants and a date the request
    schema bounds (the product's first day to today). A file's tag is kept
    only as 1–200 printable ASCII characters (`fileTag`, again in SQL
    `chirps_tag_ok`). Only `chirps_recheck_apply` replaces a cached final,
    and only for a day the worker's own claim asked that fetch for
    (`claim_job`, which must be the feed's own `feed_fetch` job, queued as
    the caller: a claim id read from the shared table is no key) or a
    cell-day already marked stale; a HEAD result counts only for a file the
    fetch claimed. So a forged answer can't rewrite
    finals the feed never asked about, and at worst marks the claimed days
    stale (they are read again). A revision is logged (`chirps_revision`)
    and reaches each project's series with a History event. Our own copy's revisions (issue #604, 245) reach the cache only through
    `app_mirror_apply_revision`, which only the worker (no user, no API
    key) may call: it validates the manifest and day bounds, only ever
    *marks* cached finals stale (never writes a value), and records the
    revision in `mirror_manifest`, which `water_app` can read but not write.
    The copy's Zarr chunks are written by Lambdas that read the internet, so
    the worker and API inflate each gzip chunk only up to what its shape and
    type can hold (`mirror/store.ts` `gzipDecodedLimit`, never past 64 MiB): a
    chunk that inflates further (a gzip bomb, a corrupt object) fails that
    read as a format error instead of exhausting the reader's memory.
    Since 246 it does so in parts (at most 4000 days a call, logged in
    `mirror_change`, also read-only to `water_app`), and the worker records
    how far each product of the copy runs in `mirror_copy` through
    `app_mirror_record_copy` (the same no-user caller only, bounds-checked
    dates), so the API reads the copy's dates from the database and never
    needs the bucket. A fetch that read before a revision can't undo it:
    `chirps_recheck_apply` clears only a stale mark made before its fetch
    was queued, and a merge marks the finals it read inside a change
    applied since (`mirror_mark_raced`, owner-only).
  - **DWS gauge records** (247, issue #604 R3-B). `gauge_record` and
    `gauge_record_span` are reference data, readable by any signed-in
    session and written by no app path: `app_gauge_record_load_web` (the
    weekly pass, only the worker with no user and no API key) and
    `gauge_record_write` (the operator's `pnpm import:dws`, invoker's
    rights, closed to `water_app`). Both bound every input (a river gauge
    code, a span of at most 20 years ending by today, each day inside it
    once, flows 0–100 000 m³/s and never NaN, quality codes 1–8 letters
    or digits, at most 7330 rows a call, the web load at most 731 days).
    The weekly pass's files cross from the fetcher (outside the VPC,
    internet) to the worker through the private mirror bucket, so the
    worker treats them as untrusted input: each is schema-checked
    (`StationFile`, the same bounds) before the function checks them again.
    The worker's only write to the bucket is the station list
    (`dws/stations.json`, its role's one PutObject there, and the S3
    endpoint's matching statement): public station codes of enabled DWS
    feeds, `app_dws_feed_stations` (worker only), never a project or a
    user. The fetcher's role reaches `dws/` only (get and put, no delete),
    and its log lines carry counts and a reason, never a station.
  - **Dam observations** (issue #604 R5, architecture.md § Dam
    observations) follow the same pattern. The worker writes
    `dams/wanted.json` to the private mirror bucket: the uids of matched
    waterbodies (public DE Africa ids) and **every traced dam's outline**
    with its map feature id, from all projects (`app_dam_outlines`, worker
    only). An outline is a project's drawing, so it leaves the VPC only to
    our own bucket, for our own fetcher; what DE Africa receives is, for
    Waterbodies, a list of public waterbody uids in a WFS filter (for their
    integer ids) and that id in the API's path, with the date range asked
    (a request names no dam, project or person), or for WOfS a STAC
    search over the dam's box **snapped outward to a 0.05° grid** (about
    5.5 km; `stac.ts` `snapSearchBox`), never the outline or its exact box,
    and then HTTP range reads of the scenes' COGs, which reveal only which
    512 × 512-pixel tiles (about 15 km at 30 m) of a scene are read. The
    sum over the exact outline runs in our fetcher. Never a project, a name
    or a user. On that basis DE Africa is not treated as a sub-processor
    (to be confirmed by the CISO / Security Analyst). The fetcher's role reaches `dams/` only (get and put, no
    delete); the files coming back are schema-checked (`handover.ts`) and
    bounded again by `app_dam_observation_load`, and land only on dams the
    file's uid is matched to, or the dam its feature id names. The live
    client's `FEED_HOSTS` gained `deafrica-services.s3.af-south-1.amazonaws.com`
    and, for the Waterbodies API (2026-10-30), `api.digitalearth.africa`
    and `geoserver.digitalearth.africa`, each kept by `FEED_HOST_PATHS` to
    the one path we read (`/waterbodies/` and its tree, the `/geoserver/wfs`
    endpoint itself and nothing longer), since both
    serve far more; the WFS filter is built only from uids that match
    `WATERBODY_UID` (no quote can reach the CQL), and its JSON answer is
    checked per feature (`parseWbIds`). The log lines carry counts and a
    reason, never a uid or dam.
  - **Reference evaporation in the copy** (issue #604 R5-E). The
    mirror-ingest Lambda (outside the VPC) also calls the Copernicus CDS for
    AgERA5, with ERA5-Land's CDS key read from Secrets Manager at run time
    (never logged; Terraform creates the secret empty), and NASA POWER's
    public API (no key), at most a request a second, region-wide, never for a
    project or a person. The worker reads the two products from the private
    bucket as untrusted input: each manifest is schema-checked
    (`mirror/manifest.ts`, the URLs and coverage per product) and each value
    is refused outside 0–30 mm a day (`feeds/fromMirrorEt0.ts`) before a feed
    writes it. The fetcher refuses an `agera5_et0` request: no per-feed path
    reaches either upstream.
  - **Observed actual ET** (issue #623; `277_et_observation.sql`,
    `281_et_units.sql`, architecture.md § Observed actual ET). `et_observation` holds a unit's satellite
    actual ET per dekad: a project's viewers read it, a farmer or contributor
    only their own linked units' (`et_observation_select_farmer`, through
    `app_farm_nodes`), and `water_app` holds SELECT only. Only the worker,
    with no user, writes it (`app_et_observation_load`, `SECURITY DEFINER`,
    42501 to any signed-in caller), every value bounded, onto a node that is
    a unit with parcels, refused when its parcels changed after the fetch;
    the load marks are owner only. Changing a unit's parcels drops its rows
    (`et_parcels_changed`). The dam observations' pattern for the fetch: the
    worker writes `et/wanted.json` to the private mirror bucket, **every
    unit's farm parcel outlines** from all projects with the unit's node id
    and the land cover's cropland cells under them (`app_et_units`,
    `app_et_cropland`, worker only, 42501 otherwise), never a name, a
    project or a user. The outlines leave the VPC only to our own bucket, for
    our own fetcher; what FAO's bucket receives is a dekad's public file path
    and HTTP range reads of its COG, which reveal only which 512 × 512-pixel
    tiles (0.5°, about 50 km) and tile-table rows are read. The mean over the
    exact parcels runs in our fetcher. On that basis FAO is not treated as a
    sub-processor (to be confirmed by the CISO / Security Analyst, as for DE
    Africa). The fetcher's role reaches `et/` only (get and put, no delete);
    the worker's one write is `et/wanted.json` (its role and the S3
    endpoint's `WorkerWritesEtWantedList`). The files coming back are
    schema-checked (`water-use/observed/handover.ts`), then bounded again by
    `app_et_observation_load`, and land only on the unit their key names.
    The live client reaches `storage.googleapis.com` under
    `/fao-gismgr-wapor-3-data/` only (`FEED_HOST_PATHS`); log lines carry
    counts and reason codes, never a unit. Guarded by
    `water-use/observed/observations.security.db.test.ts` (positive controls
    throughout), `tick.db.test.ts` (no name, project or user in the wanted
    list) and the farmer-privacy sweep.
- Svelte escapes output by default, and nothing in the frontend renders a
  string as markup: no `{@html …}` block, no `innerHTML` / `outerHTML` /
  `insertAdjacentHTML` / `document.write` / `createContextualFragment`, no
  `bind:innerHTML` / `bind:outerHTML` on a contenteditable element.
  `frontend/src/lib/rawHtml.test.ts` fails on any of them anywhere under
  `src/` (WP-2.16: notes, the WUA's notice, the share page and every name a
  person types are text). Help text has its own parser (`lib/help`), not
  HTML. A real need for markup would need a sanitiser and a reasoned entry in
  that guard. The same guard checks the chart library: the uPlot build the
  app bundles writes series labels (typed names) and its legend read-out
  through `textContent`, never markup. Also banned there: `setHTMLUnsafe`,
  `parseHTMLUnsafe`, `DOMParser.parseFromString`. The one exception is the
  map's attribution control: MapLibre sets a source's `attribution` as
  innerHTML (behind its own weak sanitiser), so every value put into one
  (`mapStyle.ts` `terrainSource`, `riversCredit`) goes through
  `escapeAttribution` (round-4 hardening; `mapStyle.test.ts`). Today they
  are all build-time constants. Mail templates escape
  every interpolated value (`mail/templates.ts` `escapeHtml`,
  `templates.test.ts`).
- **No script URLs.** Svelte escapes attribute text, not what it means:
  `href={x}` runs script when x is `javascript:…`.
  `frontend/src/lib/urlAttributes.security.test.ts` scans every component's
  URL attributes (`href`, `src`, `srcset`, `action`, `formaction`, …, and
  `{href}` shorthand). A value that starts with literal text (`/…`, `?tab=…`,
  `#…`, `{basePath()}/…`) sets its own scheme, and that scheme must be http(s),
  mailto or tel, never protocol-relative. SvelteKit's `resolve()`/`asset()`
  put the base and a `/` first, so one whole `resolve('<literal>')` or
  `asset('<literal>')` whose path starts with a literal segment passes without
  review, with only `+` terms after it (names, member access, calls, strings,
  templates); any looser operator at its top level (`||`, `??`, `?:`, a comma,
  `&&`), a non-literal argument, or `resolve('') + x` (which could make
  `//host`) stays an expression. Any other value that starts with an
  expression must be a *reviewed* head, listed with where its value comes
  from and the components it was reviewed in (the same name in another
  component is a new one). A new one fails until someone reviews it, and a
  listed head a listed component no longer uses also fails. The app's URL builders (`runHref`,
  `withParam`, `farmHref`, …) are called with hostile ids and must stay on
  the app's origin. The same test bans `srcdoc`, frame, object and embed
  elements, and URL writes from TypeScript (`location =`, `window.open`,
  `.href =`, except the blob download link in `lib/export/download.ts`),
  read from the whole file, since an inline handler in markup is code too. It
  also requires `rel="noopener"` on every `target="_blank"` link. The
  report PDF's download link is built in the client from `PUBLIC_API_URL`
  and the ids (`api.reports.pdfUrl`), never taken from a response
  (`serverPdf.ts` `reportsApi.get`), so no URL the API returns reaches an
  `href`. `?next=`
  after sign-in (`lib/auth/redirect.ts` `safeNext`) follows only a path
  that resolves to the app's own origin, so `/\t/host` (a browser strips the
  tab) is refused as well as `//host`.
- **CSV exports defuse spreadsheet formulas.** Farm, run and series names are
  user-controlled and the files are opened in Excel by other project members,
  so any text cell a spreadsheet may read as a formula gets a leading `'`
  (`backend/src/export/csv.ts` `FORMULA_START`, OWASP "CSV injection"), and a
  cell holding a comma, quote or line break is RFC 4180-quoted. The rule is
  one rule everywhere (the frontend's copy is `names.ts` `FORMULA_START`, which
  `defuse` and the readers' `undefuse` share): a leading `= + - @`, the same
  after any leading whitespace, a full-width `＝ ＋ － ＠` (OWASP lists them: a
  formula in some locales), or a leading tab, CR or LF. Leading whitespace
  counts since issue #902: LibreOffice Calc 26.2's CSV import, with its
  "Trim spaces" option on, trims an unquoted ` =1+1` and evaluates it (tested
  headless on 2026-11-26; with the option off, the default, the cell stays
  text, and ` +1`, ` -1` and ` @SUM(…)` stayed text either way). OWASP's page
  doesn't mention leading spaces, and Excel, Google Sheets and Numbers weren't
  tested; the rule doesn't depend on them. The apostrophe keeps ` =1+1` text
  in the same test. A trigger after a `;` gets the same apostrophe
  (`csv.ts` `SEPARATOR_FORMULA`, the frontend's `names.ts` `defuseCsv`, which
  the grouped series CSV's `textCell` uses since issue #949:
  `Farm;=SUM(4)` is written `Farm;'=SUM(4)`): Excel in a comma-decimal
  locale, South Africa's among them, splits a CSV on `;`, and so does
  LibreOffice with `;` as its separator, which in a headless test on
  2026-11-27 evaluated `q;=9+9` to 18 and `ok;=SUM(4;5)` to 4; RFC 4180
  quotes don't stop it (that reader doesn't see the quote that opened the
  field, and a quoted `"q;=5+5"` still opened a formula). A `;`
  before ordinary text is left alone; `undefuse` drops the apostrophe again
  when our readers (the paste grids' name matching, the invite CSV, the daily
  table) read a file back, and the workbook's summary sheets, the summary
  CSV's cells, keep it as the CSV has it. The workbook's own string cells
  use `defuse` only, since a workbook isn't split on `;`. Numbers are written as
  numbers. Export file names are ASCII slugs, so `Content-Disposition` can't be
  injected. `export/export.security.db.test.ts` sweeps every `GET … .csv`
  route in the live route table over a project seeded with formula-looking
  names, run label, notes, notes author, series name and allocation fields: no
  text cell may start with a trigger, the quoting must parse strictly, and an
  ordinary name must round-trip unchanged.
- **The grids' CSV templates too.** The node table's, planted-areas and
  crop-factor grids' and the Demands grid's (`network/demandsPaste.ts`
  `demandsCsv`, its names, units, kinds and sources)
  **Download the table as CSV** (issue #285) is built in the browser
  (`frontend/src/lib/spreadsheet/paste/grid.ts` `csvCell`): names go through
  the same `defuse` and RFC 4180 quoting, numbers are written as numbers, and
  pasting the file back drops the apostrophe again before matching a name.
  The Invite farmers dialog's example CSV (`project/farmers.ts`
  `inviteExampleCsv`, the project's own unit names) defuses the same way, and
  `parseFarmerCsv` drops the apostrophe when it reads the file back.
- **A CSV's raw `#` first line keeps typed text to one cell.** A `#` line is
  written raw, not as a quoted cell (a quoted cell wouldn't start with `#`), so
  its commas still split it into cells. Whatever a user typed in it (a unit's
  name, a run's label) has its `%`, commas, quotes and control characters
  percent-encoded first, so a name like `x,=HYPERLINK(…)` can't open a cell of
  its own that a spreadsheet runs (the server's and the actual ET CSV's encode
  `;` too, for a reader that splits on it; the grouped series CSV, whose own
  lines use `; `, encodes a `;` before a formula sign, issue #949): the server's provenance lines
  (`export/csv.ts` `provenanceValue`), the grouped series CSV
  (`series/groupedCsv.ts` `commentLine`) and the observed actual ET CSV
  (`crops/etObserved.ts` `etCsv`). Each has a unit test with such a name.
- **The `.xlsx` workbook treats names the same way.** It is built in the
  browser from the same API data (`frontend/src/lib/spreadsheet/export/`):
  the summary sheets are the summary CSV's cells, already defused; names the
  workbook writes itself (the EWR grid's sites, the Inputs sheet's nodes,
  crops and references) go through `defuse` in `names.ts`, the same rule as
  `textCell`. Every name is a **string cell** and the workbook never writes a
  formula, so Excel shows `=cmd|…` as text; the apostrophe keeps it inert if
  someone edits the cell or copies it into a CSV. The daily sheets' column
  headers are defused too. Cell text is XML-escaped with control characters
  as `_xHHHH_`, and an underscore that would start such an escape in the
  text itself is written `_x005F_` (`writer.ts` `escapeCellText`): Excel
  decodes `_xHHHH_`, so a name typed as `_x003D_cmd` would otherwise open as
  `=cmd`, past the defuse. Unit and e2e tests check both (no cell in the file
  has a formula; `writer.security.test.ts` reads every cell as Excel does). Sheet names are cleaned to
  Excel's rules (none of `[ ] : * ? / \`, at most 31 characters, unique), and
  the file name is the summary CSV's server-made ASCII slug. The worker loads
  from `'self'` only (`worker-src 'self'`), and it only writes (`writer.ts`); it
  never parses anything uploaded.

### Station API feeds

A station API feed (issue #784, `data_feed.source = 'station_api'`,
321_feed_source_station_api) reads a rainfall station from whatever web API
its provider offers: the owner types the URL template, how the key is sent
and how to read the answer. It is the one feed path that asks a URL a person
typed rather than one of `FEED_HOSTS`, and the one that sends a credential
of the owner's to a third party. Off in production until the operator sets
`station_api_feeds` ([deployment.md § Station API feeds](./deployment.md#station-api-feeds));
`STATION_API_FEEDS=on` is what lets the attach route accept one.

**The SSRF guard** (`backend/src/feeds/stationUrl.ts`, `stationHttp.ts`).
The fetcher has open internet egress, so the client, not the network, keeps
a typed URL (or a redirect, or a DNS answer) from reaching anything but a
public HTTPS server:

- **https on port 443 only**, no `user:password@` in the URL, no fragment;
  the host must be a public name (not `localhost`, `*.localhost`,
  `*.internal`, `*.local` or a single label). Checked when the feed is saved
  (`stationUrlProblem`, `feeds/config.ts`) and again before every request and
  every redirect hop.
- **Address ranges refused**, IPv4: `0.0.0.0/8`, `10/8`, `100.64/10` (CGNAT),
  `127/8`, `169.254/16` (link-local: the Lambda runtime and metadata APIs),
  `172.16/12`, `192.0.0/24`, the documentation nets, `192.88.99/24`,
  `192.168/16`, `198.18/15`, multicast and `240/4`. IPv6: anything outside
  `2000::/3` (so loopback, unspecified, IPv4-compatible, ULA including EC2's
  `fd00:ec2::254`, link- and site-local, multicast), and inside it NAT64,
  Teredo, 6to4, documentation and `3fff::/20`; an IPv4-mapped address is
  judged by its IPv4 (`addressAllowed`).
- **DNS pinned at connect time.** A hostname resolves through
  `guardedLookup`, Node's `lookup` option on the request: it refuses the
  whole name if **any** address it returns is refused, and Node connects
  only to the addresses that lookup returned, so a name that answers
  differently a second time (DNS rebinding) gains nothing. An IP literal
  never reaches a lookup, so it is checked before the request. No proxy is
  ever configured on the fetcher (no `HTTPS_PROXY` / `NODE_USE_ENV_PROXY`:
  a proxy would resolve the name itself, past the pinned lookup;
  `infra/tests/cutover.tftest.hcl` checks the fetcher's environment). With
  `fixed_egress_enabled` the fetcher sits in the egress VPC behind a NAT
  instance; the guard is unchanged, and that VPC's own addresses are private
  ones it refuses.
- **Redirects followed by hand**, at most 3, and **only within the URL's own
  origin**: one to another site fails with a message naming that site, so
  the key is never sent anywhere the owner didn't type.
- **Bounded**: one 30 s deadline over every hop and the body, an 8 MB cap
  counted while reading (and on a declared `Content-Length`),
  `Accept-Encoding: identity` with a compressed answer refused (no
  decompression bomb), at most 24 requests a fetch (`STATION_MAX_REQUESTS`;
  a longer backfill continues on the next fetch), one request at a time per
  host at a polite pace (`hostPacer`), our user agent with the operator's
  contact (`FEEDS_CONTACT`).
- **Header validation**: at most 8 extra headers, each name and value checked
  by Node's own validators (no CR/LF), values ≤ 4096 characters, and names
  the transport or the app sets refused (`Host`, `Content-Length`,
  `Transfer-Encoding`, `Connection`, `Cookie`, `User-Agent`,
  `Accept-Encoding`, `Proxy-*`, `Sec-*`, …). A key-carrying header
  (`Authorization`, `X-Api-Key`, …) can't be an extra header, whose value
  every viewer reads: it must be the auth method, whose value is sealed.
- **Errors are ours.** A stored or shown error never quotes the answer's
  body, the URL's query (it may carry a key) or the key; a URL in a message
  is scheme, host and path only (`safeUrl`), and the fetcher's log carries a
  fixed label (`STATION_FAILURES`).

**Credential sealing** (`backend/src/feeds/credential.ts`). The secret part
(a token, a key, a password, Basic's user name) is sealed by the API to the
fetcher's X25519 public key (`FEED_CREDENTIAL_PUBLIC_KEY`): ECIES with a
fresh ephemeral key per seal, HKDF-SHA256, AES-256-GCM, with the feed's
binding as the additional authenticated data (`credentialBinding`: the
feed's id, its URL's origin and how the key is sent). So a sealed credential
copied onto another feed's row (or another project's) doesn't open, and
neither does one whose feed was re-pointed at another site or told to send
the key another way.

- **The key goes only where it was typed for.** A PATCH that moves the URL
  to another origin, or changes how the key is sent (auth kind, header or
  parameter name), drops the saved key unless the same save enters a new
  one (recorded as `cleared`); without this, a second owner could point the
  feed at their own server and receive a key they never saw. The binding
  makes sure of it if a code path ever forgot (`stationApiFeed.db.test.ts`,
  `credential.test.ts`). The URL's host is written out, never a placeholder
  (`config.ts` `stationUrlProblem`): with `{station}` in the host, an edit of
  the station ID would move the key to another site under the same binding.
  The check compares the URL's parsed origin with the placeholders filled
  in several ways, not only the text after `https://`: the URL parser also
  reads `https:\\host`, `https:host` and `https:/host` and drops tabs and
  newlines, and `https:\\{station}%2ecom/` once passed as the site
  `x.com` while the station ID chose the real one (`config.test.ts`).

- **Who can open it: only the fetcher.** The private key
  (`FEED_CREDENTIAL_PRIVATE_KEY`) is the fetcher Lambda's runtime secret
  (§ Runtime secrets), from sops, readable by the fetcher's role alone. The
  database (`data_feed_credential`: owners write, editors read the sealed
  bytes for the fetch job, RLS), a dump of it, the API (it only seals) and
  the production worker (it forwards the sealed bytes to the fetcher over
  the fetch-requests queue, unopened) hold ciphertext. Production refuses
  to start the API or the worker with the private key set, and the fetcher
  with it set while station API feeds are off (`config/production.ts`).
  Locally the worker fetches inline, so it holds the committed dev-only
  pair, which production refuses (the public half by value, the private
  half by what it decodes to).
- **Write-only.** The card shows only "key saved · ends …abcd" (the last four
  characters, and only for a secret of 16 or more) and **Replace key**. The
  key is never in an API response, an export, the feed's history (a change
  is recorded as `saved`, `replaced` or `cleared`), an audit event, a log
  line or an error message.
- **Never in the URL.** A URL template whose query carries a key-like
  parameter (`api_key`, `key`, `token`, `access_token`, `signature`, …,
  `STATION_KEY_PARAMS`) is refused at save, since every viewer reads the
  config: the key goes in the key field with "As a parameter in the URL" as the
  method, and is added only when the request is made.
- **Rotation** of the fetcher's key voids every saved station key: each feed
  then says its key can't be opened, and its owner enters it again.

**401 and 403 back off for hours.** A station API that refuses the saved key
(HTTP 401 or 403, `FeedKeyRefusedError`) is treated like a source that
blocked us: the feed's error says to check or replace the key, and the
scheduler backs it off 2 h × 2ⁿ (242_feed_refused_backoff) rather than
retrying, so a wrong or revoked key never hammers the owner's provider
account into a lockout. A 429 or 503 fails the fetch, and no station feed
in that process asks the host again for its `Retry-After` (60 s without
one, at most 15 minutes; `stationHttp.ts` `STATION_THROTTLED`): before
this, a second feed on the same provider's API asked it straight away.

**What remains (accepted).** Sign-up is open (§ Sign-up by invitation), so
anyone with an account and a second factor can create a project, own it and
attach a station feed: a hostile owner can make our fetcher send `GET`
requests to any public HTTPS host on port 443 of their choosing (not our
own upstreams, `stationUrl.ts` `OWN_UPSTREAM_HOSTS`), with headers they
choose within the rules above. The bound, per feed: at most 24 requests a
fetch (`STATION_MAX_REQUESTS`), each fetch at most 2 minutes
(`lambda-fetcher.ts` `STATION_FETCH_BUDGET_MS`, so a host that trickles its
answers can't hold one of the fetcher's few concurrent runs for longer),
backfill windows chained at least 10 minutes apart
(`STATION_BACKFILL_NEXT_SECONDS`) and stopped after 3 windows in a row that
wrote no rain (`STATION_EMPTY_WINDOWS_MAX`), from 2000-01-01 at the earliest
(`STATION_FIRST_DAY`). Worst case: 3 456 requests a feed a day, and only
while every window holds rain (a real backfill, about two days at one day a
request); against an API that answers nothing, 72 on the first day and 24 a
day after, plus a rate-limited **Run now** (6, then one every 10 minutes); a
failing fetch stops at its first failed request and backs off (15 minutes,
doubling; hours for a refused key). On at most 10 station feeds per
project (`routes.ts` `MAX_STATION_FEEDS`), within its 60 feeds (`MAX_FEEDS`). The requests come from our fetcher's address (the egress
VPC's Elastic IP with `fixed_egress_enabled`), so a target could block it
for every station feed; the named hosts of our own upstreams are refused
(`stationUrl.ts` `OWN_UPSTREAM_HOSTS`, path-style S3 in their regions
included), so a block of those can't come from a station URL naming them. The answers are parsed as rainfall and bounded, never
shown raw; an error quotes at most a short piece of one value, with the key
and any run of 8 or more of its characters blanked (`sources/station.ts`
`scrubKey`; keys are at least 8 characters), though a piece shorter than 8
of a longer key can remain. Every change is
in the feed's history. A provider's
terms and licence are the project owner's responsibility
([data-sources.md § station-api](./data-sources.md#station-api)).
Guards: `feeds/stationHttp.test.ts`, `feeds/stationUrl.test.ts`,
`feeds/config.test.ts`, `feeds/credential.test.ts`,
`feeds/sources/station.test.ts`, `feeds/stationApiFeed.db.test.ts`,
`feeds/stationFetch.db.test.ts`, `lambda-fetcher.test.ts`,
`config/production.security.test.ts`, `config/runtimeSecrets.test.ts`.

**The fetcher's capacity (accepted, bounded).** Station fetches have their
own FIFO queue and their own trigger into the fetcher (`infra/feeds.tf`,
"Station fetches apart"; `jobs/handlers/feed-fetch.ts` `fetchQueue`), at
most 2 at once, and the fetcher's reserved concurrency is
`fetcher_reserved_concurrency` plus those 2. So however many slow hosts an
owner points feeds at, station fetches never take the slots CHIRPS and DWS
fetches use, nor the headroom of the scheduled passes (which a throttle
would drop). A station fetch never falls back to the shared queue: with no
station queue the job fails at once. What is still shared is the station
side itself: every project's station feeds share those 2 executions, one
fetch per host at a time. **Each project's share is bounded**
(363_station_feed_fairness): a project has at most 2 station fetches out at
once (`jobs/handlers/feed-fetch.ts` `STATION_FETCHES_PER_PROJECT`; sent to
the station queue, answer not yet applied). A station `feed_fetch` job
records its fetch only through `app_begin_station_fetch`, which counts the
project's other station fetches out (`app_feed_fetch_out`) under a
per-project advisory lock; without a place it records and sends nothing and
goes back to the job table, its attempt given back (`JobRelease`), asking
again in `STATION_TURN_WAIT_SECONDS` (30 s). Every path that queues a fetch
(the schedule, Run now, a backfill's next window) goes through it. So
however many feeds on slow hosts one project has, another project's feed
waits behind at most 2 of each project's fetches (each up to 2 minutes, 2
at a time), and a project alone still uses both executions and drains its
own fetches as their answers come back. A lost answer holds its place no
longer than a day (`app_feed_fetch_out`'s limit). The bound is per project,
not per owner (accepted): someone with many projects gets each project's
share, so an owner's total is 2 fetches out per project they own with
station feeds. The station queue's age
alarm (over an hour) still pages a backlog. Guard:
`jobs/handlers/feed-fetch.station-fairness.db.test.ts`.

### Import reports

The import dialog sends the review's notes and unmapped report with the
project (`importReport` on `POST /projects/import`,
[api.md § Import report](./api.md#import-report)), and the database keeps them
for every member to read later. Every string in them came from the workbook
(farm and sheet names, a hand-written formula verbatim) through the client, so
the whole report is **untrusted text stored server-side**:

- **Capped by zod before anything is written** (`backend/src/projects/importReport.ts`):
  at most 500 notes and 500 unmapped items, each string bounded (a message
  2000 characters, formula text 8192, a name 200, a sheet 100, a cell 20),
  codes restricted to `[a-z0-9-]`, no NUL, unknown keys dropped, and the two
  lists at most 512 KB of JSON together. A hostile client can store about
  half a megabyte per project it imports, never megabytes; the rest of the
  body stays under the route's 5 MB cap. Over a cap the whole import is a
  `400` and nothing is created. The table's CHECKs (array lengths, 1 MiB of
  jsonb text) back the API up.
- **Rendered as text only**: the Overview's Import record and the review share
  `ImportReportLists.svelte`, plain Svelte interpolation, never `{@html}`. The
  e2e suite imports a workbook whose farm name is an `<img onerror>` payload
  and checks it shows literally.
- **Never evaluated**: formula text is displayed in a `<code>` element, never
  run or parsed.
- Not in `export.json`, so an export can't carry one project's report into
  another's import.

### Calibration rules sign-off

Automated calibration's rules (`settings.calibrationRules`, issue #153,
[model.md §2.10j](./model.md)) are an evidence-integrity control:

- **The server computes and writes every automated fit.** It fits the saved
  rules in its own jobs (`backend/src/calibration/`), stores every score, and
  builds the fit record itself when a fit is applied. A settings save can only
  carry a stored automated record back unchanged (`autoFitRecordError`, a
  `409`), so a client can't claim a fit, a score or a set of rules it didn't
  run. Applying refuses a run whose rules or inputs have changed since
  (a `409`). The seed and search are rules too, so re-running with other
  seeds is a rule change with its own revision, never a way to shop for a
  score. A project file import checks a file's automated record against the
  file's own rules (`importedAutoFitError`); the file itself is the importer's.
- **The sign-off is bound to the account that gave it.** The hydrologist
  types their name as a signature (as on a run's sign-off); the server dates
  it and records the signed-in account as the actor of a
  `calibration_rules.signed_off` audit event (a withdrawal:
  `calibration_rules.sign_off_withdrawn`). No account id is copied into the
  settings. Changing a rule clears the sign-off server-side, and run
  comparison lists every sign-off change.
- **Still open:** any editor may sign off; whether only a named role (the
  hydrologist's) should is the client's call (#90, "Automated calibration
  rules").
- **Account deletion.** The typed signature stays with the rules it signed
  (the settings, their history, run snapshots and the calibration rows), as a
  run's typed signature does; the account is cleared from the audit event
  (`auth/personal-data.security.db.test.ts` RETAINED_AFTER_DELETION).

### Allocations: POPIA minimisation (038_allocations.sql)

A WARMS extract can carry the registered user's identity number, phone
number and address. The app has no use for them, so they never reach the
database:

- The importer (`backend/src/allocations/parse.ts`) **refuses the whole
  file** when a heading looks like an ID number, identity, passport, phone,
  cell, telephone, fax or email column, before anything is stored, and says
  which columns to delete. A 13-digit number in the holder, reference,
  property or farm column is a row problem, so a mislabelled ID column can't
  slip in as a name. Hand entry (`POST`/`PATCH …/allocations`) refuses a
  13-digit number in the holder, reference, property or a condition the same
  way (`idNumberProblem`).
- The registered user's **name** is the only personal field kept, in
  `allocation_holder`, readable by editors and owners and by the linked farmer
  for their own farm; **viewers never read it** (RLS, decision D3). The
  history records registration numbers, file names and counts, never names;
  a viewer reads the allocation events without the registration number (a
  unique identifier, POPIA s1) and volume until an owner lets viewers read
  each volume (`app_audit_subject`, 190, the History's one read of an
  event's subject), and the data-subject export leaves both out of every
  allocation event (they are the registered user's, not the exporter's).
  The same reader gets a `publication.published` event (the season decision
  log, `publish/decision.ts`) of a cap or full-allocation run without its
  per-farm figures (`perFarm`; the farm count stays): they are worked out
  from each farm's volume (issue #523 finding I). The run is told by its
  stored mode while it is kept; once the run cap has trimmed it, an event
  from before 213 (or of unknown time) is withheld, a later one isn't
  (`app_audit_run_held_to_volumes`, 365; `publish/decisionLogCap.db.test.ts`).
  Who is kept from the volumes stays `app_reads_allocation_units`'s to say:
  both `app_audit_subject` forms and `app_audit_run_held_to_volumes` call it,
  and none reads the viewers' switch or ranks a role for it
  (`allocations/authority-reads.db.test.ts` checks every overload).
  The export's `holder` column is only in an editor's file.
- **Decision D3** (provisional position, pre-counsel research, 2026-10-01).
  A per-farm volume beside a farm's name identifies its holder in a rural
  catchment, and over/under-use flags beside a neighbour suggest unlawful
  use. WARMS is not public (s12(2)(a) doesn't apply); comparing registered
  with modelled use is compatible further processing (s15(2)(a)), but
  republishing names or per-farm volumes isn't: NWA s142 releases WARMS only
  "subject to any limitations imposed by law", and PAIA s34(1) would have
  DWS refuse a stranger this. So, by reader:

  | Reader | Names | Per-unit volumes |
  | --- | --- | --- |
  | Members acting for the responsible authority (confirmed delegates, 229) | **always** | **always**, with how each is held (#523 G6: one rule, `app_user_reads_allocation_units` / `_holders`, 231, its first line the authority's) |
  | Owners and editors (the client's staff, its consultants, an authority's assessors on its project) | yes | yes |
  | Farmer or applicant linked to the farm | their own farm's holder | their own units |
  | Viewer | never | only when an owner switches `project.allocations_viewer_units` on (162); otherwise only today's total per water source, at ≥ 5 registered users in force and none (or two) dominating it (provisional, #92); a run's years and § 5's totals of other units as status and modelled use, no registered m³ (#523 G–O) |
  | Share links, pack links, the public verify page | never | never per unit (none shown today; any later total at ≥ 5 holders) |
  | An issued evidence pack (§ 5) | never | the applicant's own units; every other unit as one total per water source at ≥ 5 units (`evidence-15`); at ≥ 5 registered users, and each water year's registered volume only at ≥ 5 in force that year (`evidence-18`, #523 G) |

  With the switch off, a viewer's routes carry no copy of the volumes: the
  run's model and summary per unit, the compare route, the summary CSV, the
  run's model input (refused for a cap or full-allocation run), the farm
  view's registered water ([api.md § Allocations](./api.md#allocations)),
  and the evidence report's Appendix A.1 model and run summaries (left out
  of the live report and of a pack's manifest, which then says
  `volumesWithheld`). On a pack whose runs carry a volume, such a viewer
  gets `403` `pack_volumes_withheld` for the reproduction bundle (its runs'
  inputs and results; redacting it would break its hash) and for the
  manifest and PDF of a pack drafted before `evidence-15`, whose § 5 names
  every farm (issue #523 G1, `evidence/packs.ts` `packVolumesWithheld`;
  `packs.db.test.ts` holds the refusals, with editors, owners and a viewer
  allowed by the switch as positive controls). Also (#523 G1, round 2): a
  scenario's base (`GET …/scenarios/:sid/base`) comes without the
  allocations; a scenario, its check, a run's recorded scenario and the
  compare route come without the ops that set a volume on a unit that
  isn't an applicant's own (every one of a team scenario's;
  `scenarios/viewerOps.ts`, `withheldAllocationOps`), with `withheldOps`
  saying how many; the live evidence report's Appendix A.2 is diffed
  without other units' volumes; and a server report PDF printed for
  someone who reads each volume (`report.with_volumes`, 218) is refused to
  such a viewer (`403 pack_volumes_withheld`, unless they asked for it)
  and its link isn't emailed to them: a scheduled report goes only to the
  recipients who may read it, and a viewer prints their own. The render
  prints at the visibility fixed when the report was queued: the job issues
  its render token with `redact_allocations` (`NOT with_volumes`), and the
  render session (the `x` claim) reads every project as a viewer kept from
  the volumes (`allocationUnitsHidden`), so a requester promoted, or the
  switch turned on, before the render prints nothing the flag doesn't
  allow. An impact report against **another project's** baseline is
  printed that way, without either project's volumes, and any reader of the
  report's project may download it. A scenario sweep's members
  (`GET …/sweeps`, `…/sweeps/:sweepId`) come without their summaries'
  per-unit allocations and their `allocation.set` ops.

  **The one registered m³ such a viewer reads** (issue #523 rounds 3–4,
  operator's decision 2026-10-11): today's total per water source
  (`GET …/allocations` `totals`, `volumeTotals`), given only when the
  takes (or the storage) in force today are 5 or more registered users'
  and pass the **dominance rule**: no one holder above 80 % of the sum and
  no two above 90 % (`totalShown`, engine `allocations/holders.ts`). The
  dominance rule and its limits are **provisional**, pending the CISO and
  counsel's D3 review (#92); before it, one estate of 900 000 m³/a beside
  four farms of 1 m³/a gave the estate's volume as a "5 holder" total
  (#523 O). Every other figure is withheld from that viewer: a run's
  water years (`GET …/runs/:runId/allocations` `totals`) carry the
  modelled use only, and § 5's *Other registered users* totals in the
  live evidence report and in a served pack manifest carry no registered
  m³ (per year, mean or cap) and no status or count of years against the
  band, for the baseline or the application (`withoutOthersRegistered`,
  `othersRegisteredWithheld`; page 1's "above the registered volume" flag
  is rebuilt without them); their modelled use stays, and so do an
  applicant's own units. Page 1's **"Registered vs modelled use"** row and
  § 5's `unitYears` count that viewer only the units § 5 lists one by one,
  an applicant's own (`ownUnitYears`, `registeredUseRow` `ownOnly`,
  `withOwnUnitYears` in `allocations/viewerUnits.ts`; #523 G1c): counted
  over every unit, the totals' units and those left out below 5 holders
  included, a team scenario's run-years over the band at a fixed band
  bounded one unit's volume as the statuses did (round 6), and a single
  left-out unit's count was its own judgement. With no unit of the
  applicant's own judged (a team scenario, baseline evidence) the row reads
  "Not shown" (`ALLOCATIONS_NOT_ASSESSED.othersWithheld`). A pack whose
  frozen row counts other units' years (`countsOthersYears`) is served with
  the row recounted, and its PDF, which prints the frozen count, is refused
  (`packWithheldPart` `pdf`). **No status per year** (#523 round 6;
  operator's decision 2026-10-11, **provisional**, pending the CISO and
  the D3 privacy review, #92): every year with the same rows in force has
  the same registered total, so the statuses of many run-years at a fixed
  band intersect to pin it to well under 1 %, and with today's total (L)
  or two row-set periods (M) one holder's volume to a few percent
  (`allocations.db.test.ts` pools three 30-year runs). Instead the route
  gives at most **one judgement for the whole run** (`judgement`: whole
  years within the band and outside it), only when the rows in force on
  the run's units are the same rows on every day of the run, are exactly
  the rows of today's total for that source (none unmatched or on a unit
  the run lacks, none ended or started since), and pass the 5-holder and
  dominance rules; otherwise `null`. So the total it is judged against is
  the one that viewer already reads today, and pooling judgements tells
  them nothing new. Its band is the run's
  own (`inputs.settings.allocationTolerance`): that viewer's
  `?tolerance=` is ignored, as a band they choose is an oracle for the
  volume (#523 round 5). A run in cap or full-allocation mode holds each
  unit's use to its registered volume, so its modelled use is the volume
  wherever supply met demand: such a viewer gets no totals by year for it
  (`totals: null`, `totalsWithheld: 'allocation_mode'`), and § 5's totals
  of other units leave out that side's modelled use and its mean too
  (`othersUseWithheld`).
  A pack PDF that prints such a total is refused to them (`403
  pack_volumes_withheld`; `packWithheldPart` `pdf`), as is the manifest
  and PDF of a pack drafted before `evidence-18` with one (its totals were
  gated on units over every date). Why not a gate per figure: two sums
  over different rows read at the same time give the rows between them
  exactly, whatever each one's count: a team scenario's baseline and
  application year that differ by one removed row (#523 K), today's total
  less a run's year (the unmatched rows and units the run lacks, L), and
  two consecutive years (a row starting at a year boundary, M). Editors,
  owners and the authority read every figure.

  The holders behind each sum are counted from the rows actually in it,
  by a salted key per row (219): `md5` of a random per-project salt
  (`allocation_holder_salt`, owner-only, never leaves the database) and
  the holder as 162 counts them, so a member who knows the project and a
  list of names has nothing to match the keys against (#523 P). A run
  freezes its rows' keys when it is stored (`run_allocation_holder`,
  owner-only, written by a trigger, read only through
  `app_run_allocation_holders` for the given rows of one run the caller can
  read under `model_run_select`'s rule; since 226 the table also freezes each
  row's authorisation, read the same way through `app_run_allocation_kinds`,
  no volume or holder, for the headline board's mix as at the baseline,
  #523 G2), so rows
  deleted later can't count as new holders (#523 N; a row no living
  holder had, one a scenario op adds, shares one key `gone`). A key is a
  pseudonym of the holder's name: it can't be turned back without the
  salt, but the schema owner, who holds the salt, could confirm a guessed
  name against it. So when a name leaves the project (the last row
  carrying it is deleted, its import undone, or its holder cleared or
  renamed), `allocation_holder_erased` resets every run's frozen key of it
  to `gone` (POPIA s24 erasure; `allocations.db.test.ts` "erasure"). Keys
  otherwise go with their run or project. § 5's totals
  of other units are gated on registered users, not units, and per water
  year on the holders in force, with the dominance rule, for every reader
  (`evidence-18`).

  Applicants and contributors read no registered m³ of anyone else's: an
  applicant's pack view (`app_applicant_pack`, an allowlisted projection)
  carries no § 5, their copy prints that view, and the base they build on
  keeps only their own units' rows. An editor can't change an applicant's
  application (only its applicant), and the applicant's ops can't reach a
  hidden row (`applicationMask`: a hidden allocation id answers "not
  found"), so a pack of an application has no K-type difference.

  Page 1's authorised volume mix is frozen twice: the full one for
  editors, owners, the authority and the PDF (refused to such a viewer),
  and a folded one served in its place to such a viewer, no line of it
  fewer than 5 registered users' volume and no count of them below 5
  (`foldedMix`), as whole-percent shares with no m³ (`evidence-18`; an
  `evidence-17` folded m³ mix is served as its shares), so it can't be
  differenced against the live totals (#523 H) nor form a source × kind
  table with them (#523 J).

  What is true now: such a viewer reads registered m³ only as today's
  per-source totals, each at 5 or more registered users in force, none
  (or two) dominating; no two figures they read at the same time are sums
  over different sets of today's rows. Left: today's total less an
  applicant's own units (listed in their application's live report) is
  the other holders' sum, a group of 4 or more, which the two-holder limb
  of the dominance rule keeps from being mostly one of them; where the
  mix's rows and the live totals are the same rows, a share times the
  total estimates a line to within 1 % of the mix's total; and with
  outside knowledge of an empty source × kind cell (J's premise) can bound
  one holder's volume to that 1 %; and figures read at different times
  (today's total on two days, successive pack versions, a frozen mix
  against a later total) can still be differenced
  ([followups.md § Allocations](./followups.md#allocations-wp-310)). A storage-only (21b) row's warning no longer quotes
  its volume (engine; it reaches a run's summary and the evidence report's
  A.5 verbatim).
  **Cap and full-allocation runs: verdicts and counts only** (issue #523
  finding I, rounds 4 and 5; the operator's decisions, 2026-10-11). Such a
  viewer gets no allocation series (`allocation_room_*`,
  `allocation_left_*`, `allocation_demand_factor`) on any run: a cap's room
  on a licence's first day of a water year *is* the unit's volume. A run
  that caps use at or scales demand to the registered volumes rests on them
  everywhere: each unit's use, every total of use (round 4: the water
  balance less the units shown gave one unit's volume exactly) and every
  flow below a unit (round 5: a gauge's inflow less a dam-less unit's share
  of the natural flow gave its supply exactly, every day). So of such a run
  that viewer reads an **allowlist of verdicts and counts**, nothing else
  (`allocations/verdictsOnly.ts`): per EWR site the days and months its EWR
  is not met, its assurance verdicts (months met, rates, the longest run not
  met), each month met or not (never the share delivered: a share times the
  base run's requirement, which rests on natural flow alone, is that
  month's exact flow; round 6), the no-flow day count and each
  licence-impact board's below,
  verdict and class fields. **No series of any kind** (no natural flow,
  outflow, gauge flow or EWR shortfall, the catchment day trace included),
  no volume (no MAR, shortfall in m³, class bounds or EWR flow), no use
  total, no unit's figure, no ensemble flow figure (members keep EWR counts
  and rates only), no sweep member series. A field, series or report section
  the engine adds later is withheld until it is listed (`verdictsSummary`
  and `verdictsReport` pick keys). It holds on every route that serves runs:
  the run and its series list (`withheldSeries`), `…/series`
  (`403 allocation_series_withheld`), `…/series/bulk`, `…/day` (a unit's and
  the catchment's), the daily, all-farms and summary CSVs and the `.xlsx`
  workbook, the compare route, History, sweep members (`withheld:
  ["series"]`), uncertainty ensembles (a paired band when **either** run
  is one, the run it is listed under or its baseline ensemble's: the band is
  the difference of the two runs' members, so either side's figures give the
  other's back; `ensemblesAsSeen` in `runs/uncertainty.ts`, #523 G1c), yields computed on such a run or
  scenario (`points: null`, `withheld`; judged by the mode the yield job
  recorded it ran with, `yield_result.allocation_mode` from 221, #523 G1c,
  so dropping a scenario's cap op afterwards doesn't release one; a
  scenario's yield from before 221 has no mode and is withheld, a run's is
  judged by the run's own mode, which never changes), the evidence report live, in a
  pack's served manifest (its PDF refused, `packWithheldPart`) and in a
  report PDF printed without the volumes. The summary is marked
  `allocations.verdictsOnly` with `withheld` naming the fields left out, the
  report `withheld`, and the run pages, the report, the outlook and the
  yield panel say so. Such a run can't be published, nor an outlook started
  from it (only one from before 213 can be one); for one published or
  outlooked before, a farm preview by that viewer is refused (`403`), the
  team portfolio and the project list's outcome columns give no use share
  or farm dam level of it (`figuresWithheld`, `portfolio/portfolio.ts`), its
  farm history drops those publications, and the outlook is served without
  its result (a linked farmer keeps their own farm). On **every** report
  such a viewer reads, the licence-impact boards (the modelled one and the
  authorised one, which runs at full allocation on every application) give
  each year class's verdict and months or days below only, no waterfall
  (existing use, the application's, storage change) and no class bounds
  (`boardVerdicts`; round 5, finding 1), and the authorised one without its
  pair's reproduction record (`authorisedVerdicts`, #523 G2: both results
  digests, which would let a guess at the volumes be confirmed by re-running
  it, and each registered volume's authorisation by allocation id; they are
  for re-running the pair from the reproduction bundle, which that viewer is
  refused). Nothing of such a run is served as a flow, so no flow
  differencing is left to accept.
- **The assistant's tools go through the same withholding** (issue #610,
  `backend/src/assistant/tools/`). They read a run only through the
  routes' own readers (`runs/read.ts`: the run, a series, its bulk pages, a
  day, the model input), never `run_series` itself, inside the
  orchestrator's `withUser(…, { readOnly: true })` as the member asking,
  after `requireRole(…, 'viewer')`. So a viewer kept from each registered
  volume gets the redacted run summary, no allocation series (`get_series`
  is refused with the route's reason, and the series aren't listed), and of
  a cap or full-allocation run no series and no gauge fit at all. Their
  answers also leave out every name a member or farmer gave the app:
  `get_network` picks each node field by name (no registered volumes, no
  borehole or demand-object labels), `get_run_summary` drops who made the
  run and its notes, and `get_settings` drops the responsible authority. A
  refusal is the API's own words, never database text
  (`assistant/tools/assistant-tools.db.test.ts`, with the owner as the
  positive control).

  **The canary sweep** (`allocations.db.test.ts`): every `GET /projects/:id/…`
  route in `app.routes` (and `/me/alerts/:projectId`, and two comparisons)
  is called as a viewer kept from the volumes, on the base run, a team
  scenario's run, and team scenario runs that cap and that fully allocate
  (#523 finding I), with a registered volume (whose licence rate can't
  deliver it, so the cap warns), a 21b storage, a scenario op's volume and a
  sweep member's volume planted, and every per-unit series route (`…/series`
  for each allocation key, `demand` and `supplied`, `…/series/bulk`, `…/day`,
  the daily and all-farms CSVs) is asked for the canary unit's own on the
  capped and full-allocation runs; on those runs no two numbers an answer
  serves (the yield list and the evidence report included) may differ by the
  volume either (a derived figure, as the water balance less the units shown
  was), and the round-4 probe itself runs as a test (`allocations.db.test.ts`),
  with the editor reading the volume as the positive control; the round-5
  gauge and board probes run on the engine's invented catchment
  (`allocations/verdictsOnly.test.ts`), and a sweep, an
  uncertainty ensemble, a (draft) evidence pack, an impact report, an
  assessment and a delineation request as fixtures; no answer may hold any
  of the numbers, of either sign, in m³ a year (in figures or grouped in
  words, within 0.5) or as a share matched by closeness: megalitres, a
  day's (÷ 365 or 366, in m³ or ML), a second's, or the run's partial water
  year's, each printed with 6 or more significant digits and agreeing to its
  printed precision (a part in ten million at full precision). The values
  under id keys and the digits of uuids and hashes are skipped, so the
  closeness can be that tight without an id matching (#523 G1c,
  `__tests__/figures.ts`, unit-tested beside it). A route whose `:param` has no fixture fails the test,
  and every answer must succeed or be one of its listed refusals (with the
  reason). An editor reads each number where it is (positive control).
  What it doesn't cover: routes outside `/projects/:id` (`/teams/:id/portfolio`,
  `/auth/me/export`), a pack PDF or bundle's bytes and a report PDF's
  (their routes are redirects; the refusals are tested in
  `packs.db.test.ts` and above), a completed uncertainty ensemble and a
  sweep on a cap or full-allocation base (both unit-tested, with the engine's
  own summaries of random networks in each mode:
  `allocations/verdictsOnly.test.ts`), a farm preview, outlook or yield of a
  cap run from before 213 (`allocations/verdictsOnly.db.test.ts`), and a
  cross-project baseline (its own test, above). Its fixture
  has four more holders' rows in force only from 2040, so the source has 5
  holders while the canaries are the only volumes in force on any day or
  year: a total gated on the source's holders of every date would give a
  canary (#523 G). Five groundwater holders in force throughout make the
  run's years and § 5's total shown to the editor, and every answer is
  also searched for any number under a `registered…` or
  `meanRegistered…` key: only `GET …/allocations`'s today's totals may
  carry one (#523 K/L/M, which give a volume by subtraction, not as
  digits). The tests beside it hold the review's repros for G, K, L, M, N
  and O, each with an editor positive control. Left, tracked: totals in
  successive pack versions, and the folded mix across boards or packs, can
  be differenced. A WARMS
  extract must say how it was obtained (`allocation_source.reference`,
  operator agreement 3A.1(d)); stricter terms from DWS or the CMA win.
- Cells are stored as they came; the CSV export neutralises formula-looking
  cells (`'` prefix), as every export does. A licence condition in words
  (103) is checked like the holder: a 13-digit number there is a row problem.
- **Run inputs** (engine ≥ 1.18.0, issue #72): every run's stored input
  carries the project's allocations so the run replays, but only what the
  engine reads (id, unit, source, volume, storage, validity, months, maximum
  rate, and `waterUse: '21b'` on a storage-only row, issue #72), never the holder's name, the registration number or the property
  (`runs/execute.ts allocationsForRun`; `conditions.db.test.ts` fails if one
  appears). A viewer reads a run's input only with the switch on (above);
  an applicant's projection of a published base keeps only the allocations on
  their own units (`scenarios/applicant.ts`), and a contributor never reads a
  run's summary, whose comparison names every unit.
- The **evidence report's § 5** (issue #71) compares each run's *stored*
  allocations, so it never carries a holder's name or registration number,
  for every reader (viewers and up) and in an issued pack an applicant later
  holds; since `evidence-15` it lists only the applicant's own units, the
  rest as totals (`evidence/report.db.test.ts` fails if a name, a number or
  another unit appears).
- In the data-subject export ([§ Personal information](#personal-information-popia)),
  a farmer gets the allocations matched to *their* linked farms, holder name
  included (what RLS already lets them read). A holder is never matched to
  an account by name: names aren't unique, so matching would hand one
  person another's registration. A registered user without a linked farm
  has no account to export to; their name is the WUA's record, answered by
  the WUA.
- The **farm view** (issue #72, `farms/view.ts farmRegistered`) shows a
  farmer their own farm's registered water: the allocations on that farm in
  force today, summed per source plus the storage, read under their RLS
  (`allocation_select_farmer`). No holder name, registration number or
  property, and a farm they aren't linked to answers `404`
  (`allocations/water-use.db.test.ts`, the WUA's preview as positive
  control).

### Map uploads (152_catchment_map.sql)

The Map tab (issue #288, [maps.md](./maps.md)) takes GeoJSON files and
placed points. The server never trusts the browser with geometry:

- Every geometry is parsed and checked in `backend/src/geo/geojson.ts`
  before it is stored, whatever the client sent: WGS84 ranges (a projected
  file is refused, never reprojected by guess), 2D, the five supported
  types, closed rings with an area that are valid as OGC Simple Features
  and GEOS have it (no ring crosses or touches itself, no two cross or run
  along each other, holes inside and not cutting the polygon into pieces;
  rings may touch at a point), not across the antimeridian. Limits: 5 MB of text, 500 features,
  50 000 positions per feature; the self-crossing sweep stops at 5 million
  comparisons and refuses the ring, so a crafted file can't cost quadratic
  time. Summing a polygon over a grid (land cover, evaporation, the CHIRPS
  cells) clips its rings into rows and then cells by halving the range
  (`geo/clip.ts eachBand`), so the work grows with the vertices times
  log(cells), not vertices × cells: before, clipping the whole row piece to
  every cell let a 48 000-position comb (1.3 MB, valid) cost about 92 s of
  CPU in one viewer GET of `evaporation-proposals`. No clipping order helps
  a shape that puts every vertex in every row (a comb whose teeth run its
  full height: its pieces alone are vertices × rows, about a billion over
  20 000 rows), so the work also has a hard budget (`GRID_WORK_BUDGET`, 8
  million vertices clipped, about a second): past it the summary is a
  problem ("too detailed … simplify it", 400 on the accept routes), not
  minutes of CPU (`geo/clip.test.ts`, `feeds/boundaryCells.test.ts`). The import route has its own body limit (7 MB of JSON, `app.ts`
  exempts that one path from the general 4 MB), and the parse is
  `JSON.parse` of a string: no XML, no zip, no external references on the
  server. A KML, KMZ or zipped shapefile is parsed **in the browser** into
  GeoJSON, which then meets every server check above; the browser is the
  untrusted file's only parser, and it is the uploader's own browser
  ([maps.md § Shapefiles and KML](./maps.md#shapefiles-and-kml)). The
  parsing threats there are bounded anyway: a **zip bomb** (the app's own
  zip reader, `map/upload/zip.ts`, inflates only the entries it needs, refuses
  one on its declared size, counts the bytes as they stream and stops past
  the declared size or a 50 MB total, and refuses encrypted, ZIP64 and
  unknown methods), **XML entities** (the browser's `DOMParser` fetches no
  external entity, DTD or XInclude, and a KML declaring a `DOCTYPE` or an
  `ENTITY` is refused before parsing, so no internal entity expansion), and
  **size** (25 MB picked, 500 records or placemarks counted before
  conversion, 5 MB of GeoJSON out). `rawHtml.test.ts` allows a `DOMParser`
  call only with a literal XML type: the parsed KML is read, never
  rendered.
- Every **area is computed on the server** (`geo/area.ts`); a client's figure
  is never accepted. An area reaches the model only through
  `area-from-map`, an editor's explicit action recorded as a model revision;
  a dam's full-supply area only through `dam-area-from-map` (issue #326
  B-dams), which takes a feature id, never a value: the server re-derives
  the value (the polygon must be a dam linked to that unit). A dam's
  capacity never comes from the map: the register of dams is a reference
  only (#523 C1), and the accept that wrote a registered capacity
  (`dam-capacity-from-register`) was removed. A planted area from land cover only through
  `crop-area-from-land-cover` (issue #326 B-landcover), which takes a crop, a
  dataset and optionally a parcel, never a value: the server sums the
  cropland in the unit's own linked parcels as they are now. Evaporation
  only through `evaporation-from-map` (issue #326 B-evap), which takes a
  dataset label, never a value: the server averages the grid over the
  project's own boundary as it is now.
- **Properties are allowlisted** (`name`, `description`, `ref`; capped):
  a GIS attribute table can carry owners' names, ID numbers or phone numbers,
  and anything else is dropped before storage (POPIA minimisation, as the
  allocations import refuses such columns). The file's name and SHA-256 are
  kept for provenance; its text is not.
- Feature names and descriptions render through Svelte's escaping, and map
  markers are DOM buttons built with `createElement`, labelled with
  `setAttribute` and `textContent`-free SVG (no `innerHTML`;
  `rawHtml.test.ts`).
- RLS: viewers read, editors write; a farmer or applicant reads only the
  boundary, gauges, rivers and their own farm's features. The one route that
  serves them to a farmer is the farm view's map,
  `GET /projects/:id/farm/:nodeId/map` (issue #326 A3): `requireFarm` first
  (another farm answers 404), then a query that names the farm, so it
  answers that farm's own parcels and dams plus the boundary, rivers and
  gauges even for a viewer previewing it, with no node id, properties or
  author; RLS is the second layer. No status comes with it: the page colours
  the land from the farm view's own published band. Guarded by
  `farms/farm-map.db.test.ts` (neighbour as the negative, each farmer's own
  as the positive control) and the farmer-privacy sweep, which now seeds a
  neighbour's parcel and dam (`map_feature` in its `FARMER_MAY_READ`: the
  orientation kinds only). The farm dam page's satellite views,
  `GET /projects/:id/farm/:nodeId/dam-observed` (issue #604 R5-B), work the
  same way: `requireFarm` first (another farm answers 404, a viewer kept from
  the volumes the same 403 as the rest of the farm view), then queries that
  name the farm (`observedFeatures(…, nodeId)`: only this farm's own `dam`
  polygons, and `dam_observation` only for those feature ids), summed over
  them as the comparison does; the answer is the count of outlines, the
  newest clear view (date, area, source), the full area from the farm's own
  node, and the credit, with no feature id, node id, Waterbodies uid,
  upstream key, match status or per-polygon figure. 249's farmer policies
  (`dam_observation_select_farmer`, `dam_waterbody_match_select_farmer`,
  through `app_farm_dam_features()`) are the second layer. The credit,
  "Digital Earth Africa, CC BY 4.0", is shown on the card wherever the
  figure is (the licence asks for it). Guarded by
  `farms/farmer-privacy.security.db.test.ts` (two farms' dam polygons with
  views and matches; the exact answer for the farmer's own, none of the
  neighbour's ids, uid, upstream key or area; the neighbour's farm 404; the
  neighbour reading their own as the positive control; RLS rows per table)
  and `dams/observed/observed.db.test.ts`. The sweep's `FARMER_MAY_READ`
  did need `dam_observation` and `dam_waterbody_match`: they are keyed by
  the map feature, not a node, so the sweep can't tie a row to a farm
  without them, and once it seeds views it sees each farmer read their own
  dam's rows (the entries allow exactly the `dam` features on the farmer's
  own farms). `quaternary_reference`, `dam_register_reference` (157) the land-cover grid (`cropland_dataset`, `cropland_cell_reference`, 173), the orchard and vine grid (`crop_type_dataset`, `crop_type_cell_reference`, 259, empty in production until SANLC's terms are recorded), the evaporation grid (`evaporation_dataset`, `evaporation_cell_reference`, 180), the MAP grid (`rain_map_dataset`, `rain_map_cell_reference`, 207), `river_reference` (171) the gazetteer (`gazetteer_reference`, 225), the soil water capacity grid (`soil_dataset`, `soil_cell_reference`, 268) and the GR4J donor basins (`gr4j_donor_dataset`, `gr4j_donor`, 269; issue #622) are public reference data, readable by any
  signed-in user and written by no app role (the operator loads it as the
  schema owner). The gazetteer's read policy is `FOR SELECT USING (true)`
  with `SELECT` granted to `water_app` and no write policy or grant; it is
  written only by the operator's load (`pnpm import:gazetteer`, or
  `load-reference.yml` in production). The MAP grid is loaded the same way
  in production since issue #560, for its allowed datasets
  (`WAAS-SWCape-2007`, and `Lynch-2004` since 2026-11-08; any other label
  refused, and a `source` too, so the stored credit is the recorded one), and migration 238 adds `map-grid` to
  `reference_load`'s kinds. 225 also creates the `pg_trgm`
  extension (trusted, as the schema owner) for its trigram index. The
  Map's search, `GET /projects/:id/map/search?q=` (issue #523 C5), is
  viewer-gated (`requireRole … 'viewer'` under `withUser`), validates `q`
  (2–100 characters after trimming, at least one letter or digit;
  `SearchQuery`), reads only our own reference tables (no third-party
  geocoder, so what is typed leaves nowhere) and writes nothing. The shared CHIRPS cell cache (`chirps_cell_year`, 208,
  and 210's `chirps_file`, `chirps_cell_stale`, `chirps_revision`, 245's
  `mirror_manifest`, and 246's `mirror_change` and `mirror_copy`) and the
  DWS gauge records (247's `gauge_record`, `gauge_record_span`) are read
  the same way but written by the data feeds, through checked functions
  (`chirps_cache_merge`, `chirps_recheck_claim`, `chirps_recheck_apply`,
  `app_mirror_apply_revision`, `app_mirror_record_copy`,
  `app_gauge_record_load_web`, and the operator's `gauge_record_write`,
  from `pnpm import:dws` locally or `load-reference.yml`'s `dws` kind in
  production; Input handling, above).
- No third-party origin: MapLibre is bundled, its worker is same-origin
  (`worker-src 'self'`, no `blob:`), the basemap is a self-hosted PMTiles file
  with no glyphs or sprites; the CSP is unchanged ([maps.md § CSP and
  bundle](./maps.md#csp-and-bundle)).
- Account deletion: `geo_source.imported_by` and `map_feature.created_by`
  are `SET NULL` (the features are the project's; catalogue guard). A map
  feature holds no personal information about its creator, so the
  data-subject export doesn't list them. `delineation_proposal.created_by`
  and `decided_by` (175), and `start_proposal`'s (178), are `SET NULL` the
  same way.
- **Delineation** (#326 B-delineate, [maps.md §
  Delineation](./maps.md#delineation)): the DEM is read from `DEM_URL`,
  operator configuration, never a URL a user gives, so a click can't point
  the API anywhere (no SSRF surface); a user supplies only a longitude and
  latitude. Each delineation is seconds of CPU and up to about 0.5 GB on the
  API, so it is editor-only, capped at 30 stored proposals a project an
  hour (429), bounded by a window cap and a 20 s budget under the Lambda's
  timeout, and run outside any database transaction. On top of that every
  account has its own cap on elevation-model work (184_dem_attempt,
  `delineation/attempt.ts`), shared by delineate, start, divide and the
  sub-catchments from clicks (each click's preview and the save are one
  attempt each, counted as delineation), and
  counted before the work in the transaction that checks the role: at most
  2 attempts running at once and 60 started an hour, across every project,
  refused and failed attempts included (429). The elevation model's channels
  (each tile computed, not one served from the cache) count in a pool of
  their own (307, `CHANNEL_ATTEMPTS`): 2 running and 150 an hour, so the
  DEM rivers layer can never spend the delineation hour; past it the route
  answers 429 with `details.reason: 'channels_hourly'`. It is per account because the
  per-project count missed the attempts that store nothing (a `too_large`
  refusal still reads and routes the windows), passed parallel requests
  (counted in one transaction, stored in another) and reset with a new
  project, so one account could keep every API Lambda slot busy. An attempt
  whose Lambda died frees its running slot after a 2-minute lease. The row
  names only the account and the kind, goes with the account (cascade) and
  after a day, so it isn't exported (as `account_mail_quota`). The decoders (WebP, PNG, PMTiles) read
  only the operator's file and fail closed on anything malformed, within
  fixed bounds (§ Map data files below). The proposal's polygon passes the same
  `checkGeometry` as every map polygon before it is stored.
  A catchment too large for the request goes to the worker's `delineate`
  job (191_delineation_request, design/delineation.md § Where it runs):
  larger windows (up to 6 144 cells, about 1.1 GB) in the worker's 300 s and
  a 150 s budget, so not on an API slot. Each account may have one
  waiting or running at a time (`DELINEATE_JOBS_PER_USER`, counted under a
  per-account advisory lock; the job's dedupe key names the account): a
  new click in the same project supersedes its waiting one (the job is
  cancelled), and one running, or waiting in another project, is 429. The
  request that queued it has already counted as an attempt (and a
  `background` request counts as one too), the job runs as its editor
  under RLS (it fails closed once they lose the role), and the worker's
  reserved concurrency bounds the total. The request row holds only the
  click, the outcome and who queued it (`SET NULL` with the account).
- **Map data files** (round-4 hardening): the hand-written readers bound
  what a file can make them do, so a corrupt or hostile archive (a
  compromised upstream, a wrong upload) is refused with the reader's own
  error and a 503, never an out-of-memory crash. Tiles are at most 1024 px
  a side, checked before any pixel is allocated (`MAX_TILE_SIDE`; a WebP of
  single-symbol codes decodes any size from a few bytes), and at least
  64 px (`MIN_TILE_SIDE`, else a window is millions of reads); PNG image
  data inflates to its rows at most; a WebP keeps only the prefix-code
  groups its meta image names (at most 4096). PMTiles caps every length the
  archive gives before reading it (directories 4 MiB, metadata 1 MiB,
  tiles 2 MiB) and every gzip inflation (`PMTILES_LIMITS`), and refuses a
  directory claiming more entries than its bytes hold. Over HTTP the DEM
  reader follows no redirect and refuses a server that ignores Range or
  sends more than asked. `delineation/hostile.test.ts` feeds the decoders
  seeded mutations of the fixtures (truncations, bit flips, random splices,
  huge fields) plus the specific bombs. The land-cover import's GeoTIFF
  blocks inflate to their pixels at most (operator-run). The CHIRPS
  reader's GDAL metadata scan is linear (`gdalItems`; the regex it replaced
  backtracked quadratically on a crafted megabyte).
- **Geometry cost** (round-4 hardening): `checkGeometry`'s crossing sweep
  counts every comparison against `GEO_MAX_PAIR_CHECKS` (a 50 000-vertex
  sawtooth whose edges all overlap in longitude took ~9 s of blocked event
  loop before; now refused in under 0.1 s) and checks a polygon's rings
  against each other, so a hole can't cross its outer ring or another hole.
  The touch points it finds (where rings meet at a point, which OGC allows)
  are at most the comparisons made, and the checks on them are linear in
  the rings meeting at each (no crossing there: their directions sorted once
  and read as brackets; a union-find for a cut interior; each ring's touch
  points indexed once for a hole's test point), never pairwise: hundreds of
  holes meeting at one point cost no quadratic time or memory.
  The overlap check (`polygonsOverlap`: MultiPolygon parts, a boundary
  file's polygons, a split's two parts) counts every
  vertex it clips and every edge it visits per latitude slab against
  `GEO_MAX_SWEEP_STEPS` (10 million) and refuses past it, so a comb of long
  teeth at distinct heights, or hundreds of parts whose boxes all meet,
  can't make it quadratic. Holes inside holes (`holesNested`) are found by
  a sweep over the holes' boxes and a point-in-ring test only where one box
  holds another, the ring indexed into latitude strips, with every box
  compared and edge indexed or tested counted against the same budget: a
  big C-shaped hole with thousands of small holes in its box costs its
  edges once, not once per small hole.
  Placing a dam's outline on the DEM (`rasterize`, start from the map and
  divide) adds each edge only to the rows it spans, rather than testing
  every edge on every row, and refuses past `RASTER_MAX_CROSSINGS`.
- **Tracing a dam** (#326 C2, [maps.md § Assisted
  drawing](./maps.md#assisted-drawing)): the raster is `WATER_URL`, operator
  configuration, read with the same fail-closed decoders; a user supplies a
  longitude, latitude and one of four shares. A trace reads at most a
  512-cell window (a handful of tiles, cached per process), takes
  milliseconds and stores nothing; it is editor-only and capped at 300 a
  project and 600 a user an hour, every attempt counted before the work
  under a row lock (so parallel requests can't all pass), the re-trace when
  a traced outline is saved included (`186_map_compute_throttle.sql`,
  `delineation/throttle.ts`, 429 with Retry-After; `throttle.db.test.ts`).
  It had no cap before (round-4 hardening). A traced outline saved names its method on the server's word,
  not the client's: the server traces the click again, and an outline sent
  as unadjusted must equal that trace. Splitting checks each part with
  `checkGeometry` and that the parts make up the shape (areas within 0.1 %,
  and each part within the shape: every edge of a part that isn't one of
  the shape's own has its ends and middle inside or on the outline and
  crosses none of its edges, at most 500 such edges, `geo/splitCheck.ts`;
  before, only the bounding box was checked, so an L cut into two
  rectangles, one outside the L, passed; and the parts don't overlap,
  `polygonsOverlap`, or the same half sent twice passed and the other half
  was lost), in one transaction, so a split
  can't smuggle in an unrelated shape labelled as a split.
- **Start from the map** (#326 C3, [maps.md § Start from the
  map](./maps.md#start-from-the-map)): the same DEM and the same bounds
  (editor-only, its own 30 stored an hour, the account's attempt cap, the window cap and budget, outside any
  transaction). A user names only feature ids of their own project's map
  (read under RLS, so another project's are "not on this map") and roles.
  Apply writes only into an empty model, re-checks the ticks against the
  stored plan (a value can't be ticked that wasn't proposed) and runs the
  model's own validation before saving; the plan is immutable and the
  decision final (178 `start_proposal_final`). Since 185 a proposal of either kind is kept as proposed in the database too, not only by the routes: every column but the decision's is fixed (the polygon, area, dataset, method, project), the maker is the signed-in user on insert and only its account's deletion clears it, an accepted or applied proposal can't be deleted but with its project, and the triggers' "is that account gone?" check runs as SECURITY DEFINER, so app_user's RLS can't hide a live decider (`final-columns.security.db.test.ts`). **Dividing** a model that has
  nodes (182) is the same surface: feature and node ids of the project's own
  map and model only (another project's are "not on this map" / "not in the
  model", `cross-project-refs.security.db.test.ts`), the shared cap, and an
  apply that takes only ticked values and refuses one whose current value
  changed since the proposal, so it never overwrites typed data unseen; the
  mode is as final as the plan (182).

## Personal information (POPIA)

What the app keeps about people, why, for how long, and what happens on a
data-subject request, as built at the end of Step 2 (roadmap WP-2.16). This
is a record of the system, not legal advice: the lawful bases below are how
the roadmap reads them, and every one marked *(confirm)* is an open item for
the client's information officer ([followups.md § POPIA and the Step 2
release](./followups.md#popia-and-the-step-2-release-wp-216)). Loop in the
CISO or security analyst before go-live.

**Roles.** The client (the WUA, or the consultancy for a hydrologist-only
project) is the **responsible party**: it decides whom to invite and why.
The operator (whoever runs this deployment) is its **operator** under POPIA
s20–21 and needs a written agreement with it: the template is
[legal/operator-agreement.md](./legal/operator-agreement.md) (for counsel
review), and a breach follows [legal/incident-procedure.md](./legal/incident-procedure.md). Farmers are invited
by the WUA; nobody is added to a project without an owner acting.

**Lawful basis and consent, today.** Provisional positions (pre-counsel
research, 2026-10-01; not legal advice), each with the objection right
built in. None rests on consent.
- Accounts: the operator's contract with the person, the Terms of use
  (POPIA s11(1)(b)); the operator is the responsible party. Memberships and
  farm links: the client organisation's legitimate interest in managing its
  water scheme and telling members about their own water (s11(1)(f)), the
  client as responsible party. Not consent: a member depends on the WUA for
  water, so consent's voluntariness is open to attack, and it could be
  withdrawn mid-season. The s11(3) objection is exercised by leaving the
  project, which deletes the membership and the farm link (Privacy §4,
  §10). The **privacy notice** is at `/privacy` and the terms at
  `/terms` (research-based, not counsel-reviewed, [legal-status.md](./legal-status.md));
  the sign-up form, invitations included, shows the Terms' main points and
  a required checkbox accepting both, and sends the version it showed: the
  account records it and when
  (`app_user.terms_version` / `terms_accepted_at`, 087; a missing or stale
  version is refused, `terms_not_accepted`). The time is the database's,
  and an account can't backdate or clear its own record
  (`app_user_terms_stamp`). After a change, an account on an older version
  sees a notice before any app page until it accepts
  (`POST /auth/me/accept-terms`, which refuses a stale version the same
  way).
- Notes, the audit log, publications and sign-offs: the organisation's
  legitimate interest in a reproducible record of its decisions
  (s11(1)(f)), kept for the life of the project under s14(1)(b) (the
  organisation reasonably requires it for its functions). No statute
  imposing a duty to keep this record has been identified, so the notice
  claims none (s11(1)(c) is not relied on).
- Alerts (WP-2.13): service messages the WUA switches on per catchment,
  each person choosing right away, daily or off, with a one-click
  unsubscribe in every mail ([§ Alerts](#alerts)), which is the s11(3)
  objection. Basis: the organisation's legitimate interest in warning its
  staff and members about their water supply (s11(1)(f)). Alerts are not
  direct marketing (POPIA s1, s69): no promotional content in any alert or
  digest, so default-on delivery needs no opt-in. `mail/alerts.content.test.ts`
  holds every link in every alert and digest (both languages, farmer and
  staff) to an allowlist: the unsubscribe page, "Was this useful?", the
  farm page or workspace, the alert settings, the account page and
  `/privacy`. SES open and click tracking stays off (§ Alerts, "Was this
  useful?").
- Cookies: the session cookie (`wm_session`), the sign-in lockout's
  trusted-device cookie (`wm_device`, [§ Authentication](#authentication))
  and two-step sign-in's 5-minute challenge (`wm_mfa`,
  [§ Two-step sign-in](#two-step-sign-in)), all strictly necessary. No
  analytics, no third-party scripts or fonts (the CSP allows none), so no
  cookie banner.
- Sub-processors: AWS (hosting, RDS, S3, SES mail, CloudWatch logs), in
  the region chosen at deploy (`af-south-1` recommended; any other region
  is a cross-border transfer under s72 *(confirm)*), and, for the assistant
  only, **Anthropic, PBC** (United States), whose API runs the model
  (Claude) that answers it, under Anthropic's
  [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) and
  the [Data Processing Addendum](https://www.anthropic.com/legal/data-processing-addendum)
  they incorporate (read 2026-12-01; issue #965). Anthropic receives only
  what a turn sends to the model (below); it never reaches the database,
  the files or the mail. Its own sub-processors are listed at
  [anthropic.com/subprocessors](https://www.anthropic.com/subprocessors);
  the DPA gives notice of a new one and 15 days to object (§ C.3).
  The data-feed hosts (CHIRPS, DWS) receive no personal data
  ([§ Input handling](#input-handling)).
- **The assistant's transfer (s72), recorded 2026-10-27 for Bedrock,
  rewritten 2026-12-01 for the Anthropic API** (issues #610, #965;
  [deployment.md § The assistant](./deployment.md#the-assistant)). Each
  model call leaves the model proxy Lambda
  (`water-management-assistant-model`, `af-south-1`, outside the VPC) for
  `api.anthropic.com` over TLS. *Where it goes:* Anthropic, in the United
  States. Under the API's default `inference_geo`, `global`, inference
  "may run in any available geography"; a workspace can be held to `us`
  ("US-based infrastructure" only, at 1.1 × the price), and the data a
  workspace stores at rest is in the US, the only workspace geo offered
  (Anthropic, [Data residency](https://platform.claude.com/docs/en/manage-claude/data-residency),
  read 2026-12-01). The deployment sends no `inference_geo`, so the
  workspace's default decides (legal-status.md: whether to set it to
  `us`). So a turn is a transfer outside South Africa, to the US and, on
  `global`, to a geography not named in advance. *How long Anthropic keeps
  it:* the API's inputs and outputs are deleted "within 30 days of receipt
  or generation", unless agreed otherwise, required by law, or flagged by
  Anthropic's automated trust and safety systems for its Usage Policy
  (then up to 2 years) (Anthropic Privacy Center,
  [How long do you store my organization's data?](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data);
  [API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention),
  both read 2026-12-01). Claude Sonnet 5.5 is not one of the "Covered
  Models" that require 30-day retention. *Training:* "Anthropic may not
  train models on Customer Content from Services" (Commercial Terms § B,
  effective 17 June 2025).
  *What crosses:* the person's message, the conversation the page sends
  back, and the tools' results (the project's settings, network, run
  summaries and series, gauge fits, help text), after the routes' own
  withholding, with member, farmer and registered-user names dropped and no
  email or display name (§ Assistant). A message or a project's free text
  (a unit named after its owner, a note quoted back) can still carry
  personal information: Privacy §4 asks people not to type any. *Not
  crossing:* the usage counters (`assistant_usage`, `assistant_rate`, in
  RDS in `af-south-1`); no transcript is kept anywhere. *Basis (provisional,
  pre-counsel, as the operator's own access from the United States):*
  s72(1)(c)/(d), the transfer is needed to perform the agreement the person
  asked for when they choose to use the assistant, and s72(1)(a),
  Anthropic's DPA (effective 24 February 2025): it processes the data only
  to provide the service on the customer's instructions (§ B), binds its
  own sub-processors to terms "substantially as protective" (§ C.2),
  notifies a security breach "within 48 hours" (§ G.1) and deletes the
  data at the end (§ H). Its transfer clauses are the EU Standard
  Contractual Clauses with UK and Swiss addenda; it names no POPIA
  mechanism, so whether it is a binding agreement giving "an adequate level
  of protection" under s72(1)(a) is for counsel *(confirm)*. Disclosed in
  Privacy §5–§6 (`LEGAL_VERSION` 2026-12-01). *Avoiding it:* the API offers
  no African inference geo; the narrowest is the workspace's `us`, which
  names the destination. Until 2026-12-01 the model was reached through
  Amazon Bedrock, which kept AWS the only processor but from `af-south-1`
  only through its global cross-Region routing; the move is recorded in
  [plan.md](./plan.md) (decisions). The operator agreement's § 11 and
  clause 6.1 name it for each client
  ([legal/operator-agreement.md](./legal/operator-agreement.md)).

**What is kept, and what deletion does.** Every foreign key to `app_user` is
classified (cascade, set null, or restrict) in `catalogue.db.test.ts`
`APP_USER_ON_DELETE`, and every foreign key to `project` cascades (the same
file), so a new column can't ship without a decision.
`auth/account-deletion.db.test.ts` checks the outcome end to end, and
`auth/personal-data.security.db.test.ts` sweeps it: an account with a row
behind every cascade and set-null key is deleted, then every text, json,
uuid and array column of every table is scanned for its email, name and
id, which may survive only where this table keeps them (the audit log's
random id and the 40-day erasure log's, the typed sign-off name, the
sign-in lockout's address). It
found three guards that fought the deletion, fixed in 066: a sweep's or
outlook's guard refused the key's SET NULL (so the account couldn't be
deleted), `alert_rule_check` put the creator back (a dangling id), and a
PDF someone else asked for kept the person as a recipient
(`report.email_to`, now emptied of them by `app_user_pseudonymise`).

| Data | Tables | Retention | Account deleted | Project deleted |
| --- | --- | --- | --- | --- |
| Account: email, display name, password hash, session watermark, when they last downloaded their data (052), whether SES suppressed the address (057), which terms and privacy notice they accepted and when (087) | `app_user`, `email_token` | Until the account is deleted; tokens a week past expiry | Deleted | – |
| A pending change of address (347): the new address they typed, the link's SHA-256, when it lapses and when asked; own row only under RLS; in "Download my data" (`pendingEmailChange`, never the hash) | `email_change` | 48 hours (the link's life), or until used or replaced by a newer one | Deleted (cascades from `app_user`) | – |
| Sign-in attempts, keyed by the typed address (and a trusted device's id, 070): failure counts and a lock time. Not in "Download my data" (reviewed for #906): anyone can type any address, so a row is not the account's (no foreign key) and may be a stranger's attempts on it; it holds no more than a count, and is gone a day after the last attempt | `login_throttle`, `login_device_throttle` | A day without attempts | Not linked to the account | – |
| Reset and verification emails sent, for the daily cap (and a trusted device's id, 078) | `account_mail_quota` | 24 hours | Deleted | – |
| Elevation-model requests per account, for the hourly and running caps (184) | `dem_attempt` | 1 day | Deleted | – |
| Ids of sessions the person signed out (102), and used two-step sign-in challenges (150) | `revoked_session` | Until the token would have expired, 7 days at most | Deleted | – |
| Two-step sign-in (150): the authenticator's secret (sealed, AES-256-GCM), the recovery codes (SHA-256), wrong-code counts; own rows only under RLS | `user_totp`, `user_recovery_code`, `mfa_throttle` | Until turned off (a used code at once); counts a day without attempts | Deleted | – |
| Codes by email (206): whether they are on and since when; the live emailed code (HMAC under `APP_ENCRYPTION_KEY`, with its purpose and expiry); when codes were emailed, for the send limits; the factor own row only under RLS, the code and the log deny-all; in the export as `twoStepEmail` (never the code or the send log) | `user_email_otp`, `mfa_email_code`, `mfa_email_send` | The factor until turned off or removed by a reset; a code until used, replaced or 10 minutes old (then cleared); sends a day | Deleted | – |
| The account's own security log: an authenticator or codes by email turned on or off, a recovery code used, new codes (150, 206), a reset of a lost factor asked for, confirmed, cancelled, completed, or done by a team admin or the operator (205); append-only | `account_security_event` | Until the account is deleted | Deleted | – |
| Resets of a lost second factor (205): when asked for, confirmed and ended, and how; the confirm and cancel links' hashes (SHA-256); requests counted for the daily cap | `mfa_reset`, `mfa_reset_cancel`, `mfa_reset_quota` | An ended reset 90 days (the tick, `app_mfa_reset_purge`); a link's hash until used or the reset ends; counts 24 hours | Deleted | – |
| Adds by email, counted for the daily cap: the adder's id and the project's or team's (101) | `invite_throttle` | 24 hours from the window's first add | Lapses with its window | Lapses with its window |
| Dam traces, counted for the hourly cap: the user's id and the project's (186) | `map_compute_throttle` | One hour from the window's first attempt | Lapses with its window | Lapses with its window |
| The assistant's use (262; 324 added the cache tokens and the cost in micro-USD): the person's tokens (input and output) and messages per project and UTC month, as counts only (never the conversation); own rows only under RLS; in "Download my data" (`assistantUsage`) | `assistant_usage` | The month it counts and the 12 after it (`ASSISTANT_USAGE_RETENTION_MONTHS`, 13), then deleted by the job tick (`app_purge_assistant`) | Kept without the name (`user_id` set null), so the month still counts what was spent, until its retention ends | Deleted |
| The assistant's use per day (336, the dollar caps): the person's messages and cost in micro-USD per billing account and UTC day, counts only; own rows only under RLS; in "Download my data" (`assistantDays`) | `assistant_day_usage` | As `assistant_usage`: purged with it by the job tick (`app_purge_assistant`) | Deleted (`user_id` cascade); the month's cost stays on `assistant_usage` without the name | Deleted |
| The person's billing account (323, issue #641): kind (`user`), its lifetime count of projects created and when it was made; made when their first project needs it or when they open their plan (`GET /account/plan`); own row only under RLS (a team's account is the team's, read by its admins); its customer reference at the billing provider (328, `external_customer_ref`: Stripe's `cus_…`, set at the first checkout; null under the mock and `manual`); in "Download my data" (`billing.account`, the reference included). `project.billing_account_id` points at it | `billing_account` | Until the account is deleted | Deleted (cascades from `app_user`); each project it billed keeps going with `billing_account_id` set null. First, self-service deletion cancels its live provider subscriptions at the provider, or refuses (`503 account_plan_not_cancelled`). The Stripe customer it named, with its invoices, stays at Stripe as the tax record (5 years under the Tax Administration Act s29, counsel to confirm), no longer linked to the person here | – (the account isn't the project's) |
| The billing account's subscriptions (323): plan, status, seats, period, trial end, whether it cancels at period end, the billing interval (332), the provider and its reference; empty in Phase 1 (no provider); read under RLS by the account's person (or its team's admins); in "Download my data" (`billing.subscriptions`) | `subscription` | Until the account is deleted | Deleted (cascades from `billing_account`), after a live provider subscription is cancelled at the provider (billing.md § Deleting an account) | – |
| The billing provider's webhook events for the account (326): the provider, its event id and type, when it arrived, what it did, and the account it named; no one reads it under RLS (owner-only); not in "Download my data", which already holds the subscriptions they set | `billing_event` | 90 days from arrival, then the tick deletes it (327 `app_purge_billing_events`, `BILLING_EVENT_RETENTION_DAYS`; never under 4 days, past Stripe's 3-day redelivery window) | Kept without the account (`account_id` set null when the billing account cascades away) | – |
| The billing account's subscription price conflicts (406, issue #928): the provider, its subscription reference and event id, why the price was refused, the plan, interval and seats claimed, the amount and currency charged and the amount expected, whether a subscription was held, when (and the event's own time, 425), and when, by whom (`event`, or the operator's name or GitHub login) and why it was resolved; no card data, name or address; no one reads it under RLS (owner-only), only the operator's `pnpm dev:billing:report`; not in "Download my data" (the operator's record of a provider event, like `billing_event`) | `billing_conflict` | Open until resolved (a later event for the subscription applies), since each is an action for the operator; once resolved, 90 days, then the tick deletes it (406's `app_purge_billing_events`) | Deleted with the billing account (cascade) | – |
| The billing account's monthly counts (323): server PDF reports queued and evidence packs issued, per SAST month, counts only; read under RLS as `subscription`; in "Download my data" (`billing.usageCounters`) | `usage_counter` | Until the account is deleted | Deleted (cascades from `billing_account`) | – (counted on the account, not the project) |
| When the person's first manual run was saved (407, issue #939): the billing metrics' activation signal, kept when their runs are trimmed or deleted. Owner only (no `water_app` privilege); written once by the `model_run` trigger; read by the owner's `billing_metrics_people` and, in "Download my data" (`firstManualRun`), by `app_subject_first_manual_run()`, a `SECURITY DEFINER` reader of the caller's own row | `first_manual_run` | Until the account is deleted | Deleted (cascades from `app_user`) | – |
| The yearly renewal notices sent to the person (329, issue #641; CPA s14(2)(c)): one per subscription and period, with the period end it was about, its send status, attempts, when it was claimed, sent and settled, and a short failure reason; the email's words aren't stored. Written only by the worker's definer functions; own rows readable under RLS; in "Download my data" (`billing.renewalNotices`: period end, status, when sent and when made) | `renewal_notice` | Kept as the record that the notice went, until its subscription or the person's account is deleted | Deleted (cascades from `app_user`, and from `subscription` with the billing account) | – |
| The plan emails sent to the person (346, issue #641): the grace after a lapse started, the pause landed, a reverse trial ends in 3 days; one per account, kind, occurrence and recipient, with the account it was about (theirs, or a team's they administer), when the occurrence began (`about`), its send status, attempts, when it was claimed, sent and settled, and a short failure reason; the email's words aren't stored. The emails name only the catchments the recipient can read under RLS (others are counted). Written only by the worker's definer functions; own rows readable under RLS; in "Download my data" (`billing.planNotices`: kind, `about`, status, when sent and when made) | `billing_notice` | Kept as the record that the email went, until the account or the person's account is deleted | Deleted (cascades from `app_user` and from `billing_account`) | – |
| The staff grants of the account's plan (330, issue #641): plan, until when, the reason, who granted or revoked it (the operator's name) and when, and each expiry. The reason is written for the customer to read. Written only by the schema owner's grant and revoke functions and the worker's expiry; read under RLS by the account's person and its team's admins; the person's in "Download my data" (`billing.grants`: action, plan, until, reason, granted by, when) | `billing_grant_log` | Kept as the audit record of the plan while the account exists | Deleted (cascades from `billing_account`, so from `app_user` or `team`) | – |
| That a canonical email address has had the Pro reverse trial, and when (342, issue #641 "Once per canonical email"): a SHA-256 of the canonical address (A-Z lower-cased, `+tag` and Gmail's dots dropped), never the address, with no link to any account. Pseudonymous, not anonymous: anyone holding an address can hash it and test for a row, so it is personal information, kept to the least that enforces the rule. Owner only (no `water_app` privilege); written once by `app_reverse_trial_start()`, which hashes the caller's own current address itself (397, issue #914), so no caller can claim another address's trial. In "Download my data" (`reverseTrialClaim`: the hash and when, 396) through `app_subject_reverse_trial()`, a `SECURITY DEFINER` reader that hashes the caller's own current canonical address (`canonical_email`, the SQL twin of `canonicalEmail`) and takes no hash from the caller, so it tests no one else's address; a claim made under an address the person has since changed is linked to nothing and isn't found | `reverse_trial_claim` | Kept for good: the rule is once ever, so a row deleted with the account would give a second trial to whoever deletes and signs up again | **Kept** on account deletion (no foreign key): it names no account and holds no address | – |
| How many times a day Free's verified-email gate refused an assistant turn or switching a feed on (348, issue #641 § Free tier and abuse): one row per SAST day, refusal code (`email_unverified`, `email_disposable`) and feature, with a count. No address, no domain, no user and no project, so it names nobody; listed so this record covers every table. Owner only (RLS on, no policy, no `water_app` privilege); written only by `app_email_gate_refused`, read by the billing report | `email_gate_refusal` | Kept for good: a count names nobody | Not personal information: nothing to delete or export | – |
| The assistant's messages per person in the current hour, for the hourly cap (262); no one reads it but the cap's own function | `assistant_rate` | Until its hour is over: the person's next message or the job tick deletes it | Deleted | – |
| A running assistant turn's reserved budget (264): who began it, on which project, and how many weighted tokens; no one reads it but the assistant's own functions | `assistant_reservation` | While the turn runs: deleted when it is charged, or, if never charged, converted into the usage row in full once it expires (the turn's deadline + 120 s; the next turn or the job tick) | Kept without the name (`user_id` set null) until it is charged or expires | – |
| Display preferences: the workspace sections a person hid from their sidebar (083); own row only under RLS | `user_preferences` | Until the account is deleted | Deleted | – |
| Memberships and roles | `project_member`, `team_member` | Until removed or left | Deleted | Deleted |
| Farmer ↔ farm link (a person tied to a farm's water use) | `farm_link` (`added_by`) | Until unlinked, removed or left | Deleted (with the membership) | Deleted |
| Pending invites: an address, its language, a farmer invite's farms | `invite`, `invite_node` | 7 days live, then 90 days as expired, then purged by the job tick (048) | Deleted if they sent it, and every invite *to* their address, live or expired (383), so the address doesn't wait out the 97 days and a later sign-up with it can't take up the invite (`account-deletion-leftovers.db.test.ts`) | Deleted |
| A farm's figures, personal once linked to a named farmer | `publication_farm`, `run_series` (farm keys), `model_run` | The newest 12 publications and 20 manual runs; published runs kept while published | Stay (the farm's, not the person's; the link goes) | Deleted |
| A farm's season figures in each publication, and the notice as announced (the season decision log, issue #119): staff-only, never a farmer's or applicant's to read; the Restriction log (`GET …/restriction-log` and its CSV, `…/restriction-log/export.csv`, viewers and above) shows the notices and who published them, never `perFarm` | `audit_event` (`publication.published` `perFarm`, `publication.notice_changed`) | For the life of the project, as the rest of the audit log | Stay (the farm's, not the person's; no account is named in them); left out of the publisher's data export | Deleted |
| Notes: body, author | `note` | For the life of the project. A deleted note's text: 90 days, then erased by the tick (`app_purge_deleted_notes`, 158; the `note.deleted` event stays); on a submitted application or an issued pack, kept hidden with the licence record (s14(6)(b)) | Author cleared; body stays | Deleted |
| Public comments through a share link (166): the author, the link it came through, whether they agreed to give their name and email to the applicant for the I&AP register (GN R267 reg 18); the applicant's download of them (the reg 19 record, with the emails agreed to) | `note` (`share_link_id`, `register_consent`); the applicant's own copy once downloaded | As notes; the applicant keeps their copy for their register (reg 18: while the application is considered and two years after a licence is granted), as its responsible party | Author cleared; body stays (as notes); a copy already downloaded is the applicant's | Deleted |
| A scenario or pack note's earlier texts, and who edited (115, 128; WP-3.15): a participation record | `note_revision` | With its note: erased with a deleted note after 90 days (cascade), kept with a licence record's note | Who edited cleared; texts stay, as the note's body does | Deleted |
| A team's privacy contact (168): the name (or office), email and optional postal address the team gives for questions about its projects' information (POPIA s18(1)(b)), shown to its projects' members and farmers and in invitation emails | `team` (`privacy_contact_*`) | Until an admin changes or removes it, or the team is deleted | Unaffected (it is the organisation's contact, not the account's; an admin removes it) | Unaffected (deleted with the team) |
| Erasure log: the internal id of each deleted account, project and team (159), for a restore to delete them again | `erasure_log` (owner-only, no grant to `water_app`) | 40 days, above the 35-day backup maximum (`app_purge_erasure_log`, the tick) | The account's id, 40 days | The project's id, 40 days |
| A public comment's author's display name, shown on the scenario's or pack's share link (115, 128) | `note` (`public_participation`), read by `app_share_scenario` and `app_share_pack` | While the comment and a live link stand | The comment shows "a former member" | Deleted |
| Audit log: actor name, names and masked addresses in subjects | `audit_event` | For the life of the project (the regulator's audit trail; POPIA s14(1)(b)) | Pseudonymised: "Deleted user" as actor and subject (D12, 048), and as the leaver a team project was handed over from (`handedFrom`, 383: by `handedFromId`, or for older entries through the `member.removed` entry the same transaction wrote), and the masked address in invitation entries blanked to `•••` (160). The entries stay and are **still treated as personal information** (owners and editors read them; deleted with the project), not as de-identified. Provisional position (pre-counsel research, 2026-10-01): s24(1)(b) reaches only what s14 no longer authorises, and s14(1)(b) authorises the audit trail. A team that keeps public records (`team.public_records`, 161) keeps the name in its projects' entries | Deleted |
| Model and series revisions: who saved | `model_revision`, `series_revision` | Model revisions for the life of the project; series revisions 180 days / 5 versions | Who cleared | Deleted |
| API keys, share links, publications: who made, revoked, published | `api_key`, `share_link`, `run_publication` | Kept after revocation (the audit record) | Who cleared; a key keeps working, its automatic re-runs are skipped | Deleted |
| Jobs, reports, render tokens: who asked; a report's recipients (`report.email_to`, the account ids the PDF is emailed to, at most 50). Not in "Download my data" (reviewed for #906): operational rows kept 8 days; `email_to` names the recipients the requester picked, often other people's accounts, and the requester's own act is the `report.*` audit event; a schedule's recipients are in `reportSubscriptions` | `job`, `report`, `report_schedule_recipient`, `render_token` | Jobs 30 days after finishing; report rows 8 days, PDFs 7; tokens single use, 5 minutes | Deleted, and the PDFs of their reports removed from storage at the worker's next tick (395, issue #903: the trigger on `report` queues the ids in the owner-only `report_pdf_erasure`, the tick deletes each object, MinIO or the bucket, and retries a failed delete next tick; `reports/erasure.db.test.ts`). A render still in flight when the account goes stores its PDF after the removal: whoever stored it then finds no report row and queues it again (398, issue #911), and the 7-day expiry (production's bucket, and local MinIO's from `pnpm dev:s3:up`) backs that up; nothing can download it meanwhile (the row and its route are gone) | Deleted, PDFs removed the same way |
| Alerts: a person's choices and the mails sent to them; the rules and events | `alert_subscription`, `alert_delivery`; `alert_rule`, `alert_event` | Choices while a member; deliveries 180 days; events 180 days after clearing | Choices and deliveries deleted; a rule's creator cleared | Deleted |
| Evidence pack emails: that a person (an editor, or the applicant) was emailed about a pack's issue or withdrawal, and whether it went; the email itself goes to their account address | `pack_notice` (133) | 30 days after it is sent, skipped or failed (`app_purge_pack_notices`, the tick) | Deleted | Deleted |
| Known engine bug emails: that a project owner was emailed about an erratum that may affect the project's runs, and whether it went | `erratum_notice` (153) | 30 days after it is sent, skipped or failed (`app_purge_erratum_notices`, the tick) | Deleted | Deleted |
| Feeds and report schedules: acting user | `data_feed`, `report_schedule` | While configured | Cleared; the feed or schedule is skipped until someone saves it again | Deleted |
| Registered water users' names (WARMS) | `allocation_holder` | For the life of the project ([§ Allocations](#allocations-popia-minimisation-038_allocationssql); D3: editors, owners and the linked farmer only) | Not linked to an account | Deleted |
| A pseudonym of each registered user's name, frozen with each run to count holders (219, #523): `md5` of a per-project salt and the name | `run_allocation_holder`, `allocation_holder_salt` (owner-only) | With the run; reset to `gone` in every run once the name leaves the project (`allocation_holder_erased`, indexed on the normalised name: undoing a 2 500-row import in a 5 000-row project takes about 70 ms locally) | Not linked to an account | Deleted |
| Registered users' names in issued evidence: none as a field. A run's input and the evidence report carry no holder name (§ 5 names units; Appendix A.1's model rows and A.2's diff have no holder field), so a frozen pack manifest has none either. A name can reach one only as text someone typed (a unit named after its owner, notes, the applicant statement) | `evidence_pack.manifest` (frozen, hashed) | With the pack: an issued pack is never edited (its hash is verified publicly); whether issued evidence is kept against an erasure request is a legal-hold question for counsel (#92) | Not linked to an account | Kept while the project is a licence record |
| Co-workers on an application (115): who was added to which applicant's scenario, by whom and when; read under RLS by those who read the scenario; in "Download my data" (`scenarioMemberships`) through `app_subject_scenario_memberships()` (396), every row of the person's, past RLS (a role drop below contributor deletes the share itself, 049 `project_member_prune_shares`, so nothing is left behind) | `scenario_member` (`user_id`, `added_by`) | While the scenario and the membership stand | Deleted (with the project membership); who added cleared | Deleted |
| An application's decision: the assessor who made it | `scenario.decided_by` | Kept (the decision on the application) | Who cleared; the outcome and note stay (052) | Deleted |
| What followed a decision (an appeal lodged, upheld, set aside or varied): the member who recorded it (228) | `decision_event.recorded_by` | Kept with its scenario (the record of the appeal) | Who cleared; the event stays | Deleted |
| An applicant's "Ask the assessors why" question and the assessors' answer (164): the application's name, the line as they read it, the changes it names, the rule in its real words; no account id (who asked and answered is the audit trail's), but the applicant's own typed text (`scenario_name`, `problem`, and `ops` with their node names and free text), which may be personal information | `application_question` | With the project. Kept when its draft is deleted, `scenario_id` cleared (234, issue #523 G7): the application's record for the authority's s42 written reasons, read by the editors only | The account id is never on the row, but the typed text is **not** removed: a detached question keeps `scenario_name`, `problem` and `ops` after the draft and the account are gone (the scenario's owner is set null, 138; the question no longer goes with the scenario, 234). Whether erasure should redact them is open for counsel ([followups.md](./followups.md) "Redact detached questions on account erasure", #92) | Deleted |
| Sign-offs: typed name and registration | `signoff` | With the run or pack it signs: for the life of the project, and where the project is kept as a licence record (a nomination or a pack past draft), until the record's closing date the project holds (161): the licence's expiry, or any other outcome (refused, rejected, not considered or withdrawn) (233), + 3 years, with a 5-yearly review while no outcome is recorded; the tick tells the owners and the operator, and the operator removes the project on the client's written confirmation (deployment.md § Runbooks, item 16; § Authorization, "Tamper evidence"; POPIA s14(1)(b), s14(6)(b); provisional position, pre-counsel research, 2026-10-01) | Account cleared; name stays ([§ Liability](#liability)) | Refused while a nomination or an issued pack holds the project |
| Registration checks (167): the name and number the host found on the public SACNASP or ECSA register, the outcome, who checked (the organisation) and when, who recorded it | `registration_check`, `signoff_registration_check` | A check no issued pack rests on: until the account is deleted; one bound to an issued pack's sign-off: as the sign-off (the licence record) | Account cleared; an unbound check deleted (`registration_check_forget`), a bound one stays without the account, as the sign-off's typed name does | Deleted with the project |
| Evidence packs: who drafted and issued them; the signers' names and registrations, printed and returned by the public verify lookup; the frozen evidence report in the manifest, which prints the display names of who made its runs, ensembles and nominations and of the application's applicant; the reproduction bundle (the manifest and both runs' inputs: the model's farm and node names, as the manifest already holds them; no account or email) | `evidence_pack` (`created_by`, `issued_by`, `manifest`), `signoff`; the bundle in the packs bucket (`packs/<project>/<pack>/<sha256>.zip`, 122) | Once issued, until the licence record's closing date (as sign-offs, 161) | Who drafted and issued cleared (SET NULL, allowed past the pack's guard only when the account is gone); a signer's typed name stays, as on any sign-off; the names printed in the manifest and the bundle stay, because they are hashed (the verify lookup and the signatures rest on the hash) | Refused while a pack is past draft (`project_pack_guard`, 112) |
| Evidence that names its maker: a project or team created, a run, a nomination, an ensemble, a scenario or licence application, an import. The scenarios a person owns (their licence applications and modelling scenarios) are in "Download my data" as metadata (`scenarios`: name, origin, status, outcome, dates, and an application's notice details, `scenario.objection_address` and closing date, which the applicant typed and which is often their own address, 415; 396, `app_subject_scenarios()`, kept after they leave the project or lose the role that reads them), never the ops or description, the project's model record (reviewed for #906: an application names its applicant, so it is theirs to see) | `project`, `team`, `model_run`, `run_nomination`, `run_uncertainty`, `scenario`, `project_import` | With the project (runs are pruned as above) | Kept, maker cleared (SET NULL, 138): the API shows no name, the History "Deleted user". Never reassigned (that would make the record false, s16). Removed with the account: an ensemble they started and never completed, and their **draft** applications with those drafts' runs (unless the project keeps the draft: public comments, a pack, or a pinned, nominated or cited run). A submitted, withdrawn or decided application stays, applicant cleared *(confirm the rule, #90)* | Deleted, unless nominated (`project_evidence_guard`) |
| The Map's records of who made them: a map import, a feature, a delineation proposed or decided (175) | `geo_source.imported_by`, `map_feature.created_by`, `delineation_proposal.created_by` and `decided_by` | With the project (superseded and rejected proposals past the newest 50 a project are pruned) | Kept, maker cleared (SET NULL); a proposal's polygon, dataset and method hold nothing about the person; its decision stays final (175 `delineation_proposal_final`, only the foreign key clears `decided_by`) | Deleted |
| A model proposed from the map (178): who proposed and decided it | `start_proposal.created_by` and `decided_by` | With the project (superseded and discarded ones past the newest 50 a project are pruned) | Kept, maker cleared (SET NULL); the plan (units, areas, outlines from the project's map) and the decision hold nothing about the person; the decision stays final (178 `start_proposal_final`) | Deleted |
| Logs: request logs, database logs | CloudWatch | 30 days (`lambda_log_retention_days`, `db_log_retention_days`) | Not searchable by person, except a page crash's `client_error` line, which names the user's id (§ Client error reports); it ages out with the log group | – |
| Backups | RDS automated backups | 7–35 days (`db_backup_retention_days`) | A deleted account stays in backups until they age out, never restored into use without re-applying erasures: a restore re-reads `erasure_log` and the audit log's revocations on the old instance and deletes them again before traffic is back ([deployment.md § Restoring the database](./deployment.md#restoring-the-database), step 6a). The old instance's final snapshot, which never expires, is taken only if needed and deleted within 30 days | Same |
| Teardown snapshot | The final RDS snapshot `terraform destroy` takes (`water-management-final-<suffix>`, infra/README.md § Tearing down) | Only when the whole service is shut down: 90 days after the shutdown notice, so an organisation can ask for its projects back, then deleted (Privacy §7, operator agreement 10.2) | Stays in it | Stays in it |

**Billing records: the operator's decisions (issue #953, 2026-12-02).**
The release that starts keeping the billing tables above ships the privacy
notice that describes them (Privacy §3, §4 and §7: plan records, the
assistant's daily cost, the billing figures, the trial fingerprint;
`LEGAL_VERSION` 2026-12-02, with its re-acceptance entry), rather than
holding the metering and backfills back. Three retention and export
positions were decided with it:
- **`reverse_trial_claim` is kept for good**, as the table says, and the
  notice now says so and why: the rule is one trial per canonical address
  ever, so deleting the hash with the account would hand a second trial to
  whoever deletes and signs up again. It stays a pseudonymous SHA-256 with
  no link to any account (Privacy §3 says it is pseudonymous, not
  anonymous). *For counsel:* "for good" against s14; a fixed period (for
  example 3 years) is the alternative (billing-terms-draft.md § 3).
- **`billing_event` and `billing_conflict` stay out of "Download my data".**
  Both are the operator's operational logs of what the payment provider
  sent, owner-only (RLS on with no policy, no grant to `water_app`), and
  short-lived: a webhook event 90 days, a conflict 90 days once resolved
  (open ones are an action for the operator, not a record kept about the
  person). Neither holds anything about the person that the export doesn't
  already carry in a better form: the subscriptions, plan emails and grants
  those events set are exported under `billing`; the rows themselves are
  provider ids, event types and amounts. Neither has a foreign key to
  `app_user`: they name the billing account (`billing_event`'s is set null
  when it goes, `billing_conflict` is deleted with it), and
  `billing_conflict.resolved_by` (the operator's own audit trail) is listed
  as excluded in `auth/export.ts` `PERSON_COLUMN_COVERAGE`.
- **`usage_counter` and `first_manual_run` have no cut-off yet.** The
  monthly report and evidence pack counts are what the plans' limits count
  against, and the first manual run is the billing metrics' activation
  signal (it survives the run cap's trimming on purpose, 407); both are
  wanted for as long as the account exists, and both go
  with the account (`usage_counter` by cascade from `billing_account`,
  `first_manual_run` from `app_user`). Privacy §7 says they are kept until
  the account is deleted. **Revisit before `BILLING_ENFORCED` is turned
  on:** a rolling window for `usage_counter` (for example 13 months, as
  `assistant_usage` keeps) is the likely cut-off.

**Kept only in the browser, never on the server.** The assistant's past
chats (issue #610, `lib/components/assistant/history.ts`): the questions,
the answers' text, the tool lines and each recommended change as it was
shown (never its apply payload), in the browser's IndexedDB
(`wm-assistant-history`), keyed by the signed-in user's id and the
project's. The newest 20 a project and about 2 MB a person; the person
deletes one or clears a project's from the panel. Nothing of it is sent to
the server except as the conversation a new message carries (the same as
before), so it is not in "Download my data" and an account deletion has
nothing of it to delete on the server. **Cleared on sign-out**: every
sign-out path (`lib/auth/signOut.ts` `forgetSession`, which Sign out, Sign
out everywhere, the farm view's Sign out and Delete my account all end in,
and the terms page's Sign out) deletes the whole database
(`historyClear.ts`), and so does the root layout when `/auth/me` answers
401 (a session that expired or ended on another device), so the next
person on a shared computer finds none. Another user's chats are deleted
as soon as a different person's are read, and the list only ever shows the
signed-in person's own. Without storage (a private window, blocked site
data) history is off and the panel says so. Privacy §3 and §8 say it. The
farm view's saved copy of a farm's figures is the other thing kept on the
device (`farm/savedCopy.ts`, docs/design/farmer-view.md §9), cleared the
same way.

**Data-subject requests.**
- **Access / export: self-service.** Account → Your data → **Download my
  data** (`GET /auth/me/export`, [api.md § Auth](./api.md)) saves one JSON
  file: the account (never the password hash), a pending change of address
  (`pendingEmailChange`: the new address and when its link lapses, never the
  link's hash, 347), memberships, the applications they were added to as a
  co-worker (`scenarioMemberships`) and the scenarios they own (`scenarios`, metadata), whether their address had the reverse trial (`reverseTrialClaim`), when their first manual run was saved (`firstManualRun`, 407), farm links with
  those farms' current published figures (as the farm page shows them) and
  the registered volumes and holder names matched to them, notes written,
  sign-offs, invites to their verified address, alert and report choices,
  alert mails sent, their "Was this useful?" answers and comments on alert emails (`alertFeedback`, 151), evidence pack emails sent (`packNotices`, 133), known engine bug emails sent (`erratumNotices`, 153), their display preferences (the sections they hid), and every audit event they made or that names them.
  The rows RLS hides from the person (the audit log for a farmer, invites,
  anything in a project they've left) come through `app_subject_export()`
  (052; and 396's `app_subject_scenario_memberships()`,
  `app_subject_scenarios()` and `app_subject_reverse_trial()`), a `SECURITY DEFINER` reader with no user argument that reads only
  the caller's own rows. Nothing about another farm or person beyond what
  those records name (the actor who linked them, the people named in events
  they made). One export a minute per account. Every foreign key to
  `app_user` is classified as exported or left out, with why, in
  `auth/export.ts` `USER_FK_COVERAGE`, and every column reaching a person
  through a composite key to `project_member` or `team_member` (`farm_link`,
  `scenario_member`) in `MEMBER_FK_COVERAGE`, and every column that can
  hold a person with no such key (an address typed as text, ids in an
  array, a jsonb subject, a name as written), found by its name and type,
  in `PERSON_COLUMN_COVERAGE` (all three guarded by `export.db.test.ts`; `personal-data.security.db.test.ts` checks each exported key's section holds exactly the person's rows, and every exported `app_user` column its stored value; a jsonb copy under another name is beyond a name test, and its deletion scan is what finds one): the
  project's own records that name the person only as their maker (runs,
  revisions, keys, publications…) are left out, because the act is in the
  audit events. The project exports (`export.json`, CSV, the farm CSV)
  remain project data, not a data-subject export
  ([deployment.md § Runbooks](./deployment.md#runbooks), item 8).
- **Deletion: self-service, or on request.** Account → **Delete my
  account** (`DELETE /auth/me`, issue #112, [api.md § Auth](./api.md#auth))
  says what goes, what stays without the name and what keeps it, asks for
  the password again (through the sign-in lockout, as a password change
  does; with a second factor on, from a session that signed in or stepped
  up with a code, else `403 mfa_step_up` before the password is checked,
  `requireCodeIfEnrolled`), and deletes the account straight away. It runs as the person under
  RLS: the up-front refusal reads their own memberships, the audit events
  (one per project and team they belonged to, `accountDeleted: true`) are
  written as them while they are still a member, and the row goes through
  `app_delete_my_account()` (143), a `SECURITY DEFINER` function with **no
  user argument** that deletes only `app_current_user_id()`'s row and
  refuses a transaction with no user; water_app still has no `DELETE` on
  `app_user` (068). The keys and triggers that act on the deletion are the
  same as the operator's, so the table above holds for both paths
  (`personal-data.security.db.test.ts` sweeps the schema after a deletion
  through this route; `account-deletion.db.test.ts` checks the operator's).
  The person gets an email of what was done (s24(4)): what was deleted,
  the projects and teams they left, what stays without the name and what
  keeps it. A request may also come by email or any other expedient way
  (POPIA s24 and Regulation 3's Form 2): the operator then deletes the
  `app_user` row as the schema owner ([deployment.md §
  Runbooks](./deployment.md#runbooks), item 7), as soon as reasonably
  practicable, and tells the person what was done. The rule for evidence
  (138): **keep the evidence, remove the name**. The one refusal is an
  account that is the only owner of a project or the only admin of a team:
  ownership is handed to someone else first, by the person or the project's
  other members. Self-service answers `409 account_sole_holder` naming them:
  read up front with the project's owner rows and the team's admin rows
  locked (`FOR UPDATE`, since the deferred checks take no lock and two
  co-owners deleting at once would otherwise each see the other and both
  pass), and fired again inside the request by `SET CONSTRAINTS ALL
  IMMEDIATE` (`delete-me.db.test.ts` runs two at once). The operator's path
  is refused at commit. **A paid plan at the payment provider:** before
  the rows go, self-service cancels the person's own plan at the provider
  (every live subscription of their `user` billing account, and any other
  open one of their Stripe customer), now and with no refund; if the
  provider can't, it answers `503 account_plan_not_cancelled` and deletes
  nothing, so a card is never left charging for an account that is gone.
  Under Stripe it first expires the customer's open Checkout sessions, so
  none can start a subscription after the account is gone, and it reads
  the live subscriptions again inside the deleting transaction, refusing
  if a checkout completed meanwhile. A refused deletion may already have
  ended the plan; retrying is safe. While a live provider subscription
  exists and no provider that can cancel it is configured, every attempt
  is refused: that blocks a POPIA s24 erasure, so the operator cancels in
  Stripe's dashboard and deletes by the runbook below (item 7) instead
  (billing.md § Deleting an account). A team's plan stays with the team
  (deleting the team cancels it the same way, and checks again the same
  way). The operator's SQL path can't reach Stripe, so its runbook cancels
  the subscription in Stripe's dashboard first ([deployment.md §
  Runbooks](./deployment.md#runbooks), item 7). **The Stripe customer
  (`cus_…`) and its invoices are kept at Stripe** after the deletion, as
  the record of the sale that tax law requires (5 years under the Tax
  Administration Act s29 once registered; the US period otherwise; counsel
  to confirm, billing-terms-draft.md § 6 item 9). Our customer holds only
  the billing account's random id in its metadata; Stripe's Checkout and
  invoices add the name, email, address and card Stripe collected. Nothing
  here links that customer back to a person once `billing_account`
  cascades away ([billing.md § Deleting an
  account](./billing.md#deleting-an-account)). A responsible party
  that is DWS or a CMA keeps the name in its own record: the National
  Archives and Records Service of South Africa Act 43 of 1996 s13(2)(a)
  forbids erasing a governmental body's public record without the National
  Archivist's authorisation, which is a law requiring retention (POPIA
  s14(1)(a)). The operator sets `team.public_records` (161; the app can't)
  only on the client's written confirmation (operator agreement 3A.2): then
  account deletion still deletes the account, but the audit log of that
  team's projects keeps the person's name, and the team and its projects
  can't be deleted until the client confirms it holds its records or has a
  disposal authority (`team.records_disposal_confirmed_on`; the delete
  routes answer `409`). Off for every team; a WUA is not treated as a
  governmental body unless it says it is (counsel question). Provisional
  position (pre-counsel research, 2026-10-01). Privacy §7's sentence for
  such a team, and its `LEGAL_VERSION` bump, wait until such a client signs
  ([followups.md §
  POPIA](./followups.md#popia-and-the-step-2-release-wp-216)).
- **Correction:** a person edits their own name (Account); an owner fixes
  anything else in the project.

### Client error reports

A page that crashes in the browser (an exception while it loaded or
rendered, or a 5xx; never a 404) is reported by the SPA's `handleError` hook
(`frontend/src/hooks.client.ts`) to `POST /client-errors` ([api.md § Client
error reports](./api.md#client-error-reports)), so the operator can see what
threw from the error id the error page shows the user ([ui.md § Error
page](./ui.md#error-page)).

- **What is sent:** the error id, the status, the error's name, message
  (500 characters) and stack (4000), the page's path and query string (500)
  and the web build's version. No form data, no page content, no request or
  response bodies, no cookies or headers. The message is the exception's own
  text, which can quote a value the code was handling (a field's text, a
  catchment name), and the query string is the page's own address, so treat
  the line as personal information about the user.
- **Who can send:** signed-in users only (`requireUser`, `401` signed out;
  a report renderer's session is refused, `403`). The server adds the user
  id from the session, never from the body. The body is `.strict()`, every
  string length-capped, read through `readJson`, and a refusal echoes
  nothing back.
- **Where it goes:** one `client_error` line in the API Lambda's log group
  (`logEvent('error', …)`), nothing in the database. It ages out with the
  log group (`lambda_log_retention_days`, 30 days), and an erased account's
  lines are not deleted early. Not in "Download my data", which reads the
  database only.
- **Abuse:** a signed-in user could send made-up reports; they can only add
  log lines under their own user id, at most 5 a page load from the app and
  otherwise under the WAF's per-IP rate limit. The `client-error` alarm
  (`infra/alarms.tf`, essential tier) pages on any line, so a flood is seen.

## Public repo hygiene

**This repository is public.** Anything committed, including history, is
readable by anyone. The rules:

- **No secrets, not even encrypted ones.** Production values (DB credentials,
  `AUTH_JWT_SECRET`, anything that grants access) live only in the private
  `jaredhoward-dev/infra-secrets` repo under `water-management/`, SOPS-encrypted
  under `alias/water-management-sops`. Bootstrap:
  `infra-secrets/bin/sops-init.sh --project water-management --region <region>`.
  Terraform gets them as ephemeral variables through `infra/scripts/tf.sh`
  (`sops exec-env`), never from a tfvars file.
- **No client data.** Workbooks (kept outside the repo in `../project-water-management-source/`; `*.xlsm`, `*.xlsx` are gitignored) and
  everything extracted from them (`data/`) are gitignored. Committed test
  fixtures are **synthetic**: made-up farm names, made-up numbers. Never paste
  real farm names, owners, dam sizes or series into fixtures, test names, code
  comments, commit messages or docs examples. The one tracked workbook,
  `scripts/wbt-import/fixtures/synthetic_b023.xlsx` (a narrow `.gitignore`
  exception), is synthetic too: `make_synthetic_workbook.py` builds it from an
  invented catchment (NATO-alphabet farm names, seeded random series), and only
  its layout follows b023. Regenerate it; never edit it by hand or paste client
  values into it ([scripts/wbt-import/README.md](../scripts/wbt-import/README.md#the-synthetic-workbook)).
- **No personal information in Actions inputs.** A `workflow_dispatch`
  run's inputs are submitted to GitHub, and in a public repo we can't rule
  out GitHub showing them to anyone (the run page, the API, a run name, a
  later change), so a person's address or name there would be personal
  information published (POPIA). Masking hides it from the log only. So a
  workflow names people, teams, billing accounts and projects by UUID, never
  by address or name: `billing-admin.yml` refuses any input containing `@`
  before anyone is asked to approve (`scripts/release/owner-action.mjs`), and
  the migrate Lambda refuses an `email` field in a payload marked `via:
  "workflow"` (`backend/src/ops/ownerActions.ts`). Turning an address into an
  id is the operator's own `aws lambda invoke` from their SSO session, which
  never touches GitHub ([deployment.md § Owner
  actions](./deployment.md#owner-actions)). The same goes for free-text
  inputs (a grant's reason, a letter's reference): no address in them.
- **Client terms guard.** The client's catchment, farm and workbook names
  (and the gauge and quaternary codes that pinpoint it) are listed in
  `../infra-secrets/water-management/client-terms.txt`, outside this repo,
  because the list itself names the client. In the repo the client's model is
  "the client catchment", its farms "Farm A", "Farm B" and so on, and the extracted fixtures
  live in `data/client-catchment/`. `scripts/guards/check_client_terms.mjs`
  checks against the list: pre-commit (staged changes) and commit-msg hooks,
  `pnpm check:terms` for every tracked file and path, and `--history` for
  every ref. The hooks are the repo's own (`.githooks/`): every `pnpm install`
  (outside CI) points `core.hooksPath` at them (`scripts/git-hooks/install.mjs`,
  the root `prepare` script), so they run in the main checkout and every
  worktree, for a person's commits and a Claude session's alike, with nothing
  else to install, and fail closed when `node` is missing. Until 2026-11 they
  were wired only through `pre-commit install`, which nothing ran (and
  pre-commit wasn't installed on the dev laptop), so no local commit met the
  guard and figures from the client catchment reached `main` (PRs #689, #690,
  #694); `core.hooksPath` naming somewhere else is left alone, with a warning
  at install. It looks for the list beside the
  checkout and, in a linked git worktree (including one under
  `.claude/worktrees/`), beside the main checkout too. It is a no-op without
  the list (CI, outside contributors, cloud sessions) and never prints a
  term, only the file, line and term number; a printed path that itself
  contains a term shows `[term #N]` in its place. Add a term to the list the moment a new client name turns up.
  The history was rewritten once (2026-09, `git filter-repo --replace-text`)
  to take the names out of every past commit, and the GitHub repo recreated
  from it, because GitHub keeps a PR's commits under `refs/pull/*` forever.
  If a name slips in again, rewrite *before* anyone opens a PR on it.
  Once a term is on `main`, taking it out of HEAD never takes it out of the
  history; whether to rewrite is the operator's call. Names warrant it (as in
  2026-09); numeric figures of the catchment's shape (its node and crop
  counts, its record's length) on their own don't, and the 2026-11 ones were
  only reworded at HEAD.
- **Released migrations can't be reworded.** A migration in the newest
  `backend@*` release has run in production and the runner checksums every
  applied file (`backend/scripts/migrate.ts`), so a term in one can't be
  edited out (CLAUDE.md rule 2). The full scan reports a hit in a migration
  byte-identical to that file at the newest `backend@*` tag as a
  `::warning` (still no term or line text) and passes; one the tag lacks, or
  that differs from it, still fails, as does any hit with no `backend@*` tag
  to compare against. `--staged` and `--message` fail on every hit. A hit
  that is a name, not a shape figure, is still a history-rewrite incident:
  the warning only stops the guard failing forever.
- **Local defaults only.** The committed `.env.development` files hold throwaway
  docker credentials and a dev-only JWT secret. That is safe because they grant
  nothing outside a local container. `pnpm check:env` (CI job
  `env-isolation`) enforces it: only `*.env.development`, `*.env.example` and
  `frontend/.env.production` may be tracked, no sops file may be, every host a
  dev default names must be local, and the dev-only placeholders must stay
  placeholders.
- **gitleaks** runs as a pre-commit hook (through `.githooks/` when
  `pre-commit` is on PATH, above; never `--no-verify`). In CI, TruffleHog
  (`secret-scan.yml`) scans every push and PR (ci.yml `secret-scan`, part of
  the `CI gate`) and, weekly, the whole history (`secret-scan-sweep.yml`,
  which opens a `secret-scan` issue when it fails); a verified or unknown
  finding fails it, and a reviewed unverified false positive gets a
  `trufflehog:ignore` comment on its line. A synthetic value whose host
  doesn't resolve (a fixture's `db.example.org`) comes back unknown, since
  TruffleHog's check tried to connect: tag its line in the change that adds
  it. A tag can't reach a commit already pushed, so a finding the weekly
  sweep keeps reporting from history is listed, after reading the line, by
  its exact commit, file, line and detector in
  `.github/secret-scan-reviewed.txt` and reported as `reviewed` (a notice);
  a verified finding fails even when listed, an entry whose commit isn't in
  the history fails, and no path or detector is excluded from the scan
  (issue #818; the step is `scripts/ci/secret_scan_report.py`, tested by
  `pnpm test:guards`). For the gitleaks hook, reviewed false positives are
  allowlisted by their exact value in `.gitleaks.toml` (m³/day field names,
  fake test tokens, the mocked-provider Terraform tests' synthetic secrets),
  never by path; add one only after checking the match isn't real.
  `.gitleaksignore` (by fingerprint: commit, file, rule and line) is for a
  one-off match only: a fingerprint breaks when its line moves or the
  history is rewritten, as the 2026-09-28 recreation showed (issue #435). Before pushing a branch, check the diff
  for client names as well as for keys.
- If something slips in: **don't push**. Rewrite the history locally, then tell
  the operator (see the incident playbook below).

## Secrets management

- **Production secrets live outside this repo**, in
  `infra-secrets/water-management/prod.sops.yaml`, SOPS-encrypted under
  `alias/water-management-sops`. Decryption is gated by IAM (`kms:Decrypt`) and
  logged in CloudTrail. The key rotates yearly. `infra/scripts/tf.sh` runs
  Terraform under `sops exec-env`, which decrypts in memory, so nothing is
  written to disk, and hands the values over as ephemeral variables, so
  nothing is written to Terraform state either ([§ Runtime
  secrets](#runtime-secrets)). See `../infra-secrets/README.md`.
- This app's production secrets: `AUTH_JWT_SECRET`, the `water_app` DB
  password and the alert unsubscribe-token secret, all in sops, and, once
  station API feeds are on, the fetcher's `feed_credential_private_key`
  (generated by the operator with `pnpm gen:feed-credential-key`). The owner
  (`water`) password is managed and rotated by RDS in Secrets Manager
  (`manage_master_user_password`), read only by the migrate Lambda at run
  time. The CloudFront shared secret is generated by Terraform
  (`random_password`).

### Runtime secrets

No secret sits in a Lambda's environment variables (issue #126). Those are
returned in plain text by `lambda:GetFunctionConfiguration`, which the deploy
role holds (to deploy code) and AWS's `ReadOnlyAccess` grants, so a session
key there would let any read-only principal forge any user's session.

- **Where they are.** `infra/secrets.tf` writes one Secrets Manager secret per
  Lambda that needs any (`water-management/runtime/<role>`), a JSON object
  with exactly that Lambda's keys:

  | Lambda | Keys |
  | --- | --- |
  | API | `AUTH_JWT_SECRET`, `DATABASE_URL` (the `water_app` password), `CLOUDFRONT_SHARED_SECRET`, `CLOUDFRONT_PRIVATE_KEY` (signs report downloads, § Reports), `APP_ENCRYPTION_KEY` (seals two-step sign-in's secrets, § Two-step sign-in) |
  | worker | `AUTH_JWT_SECRET` (run stamps), `DATABASE_URL`, `ALERTS_TOKEN_SECRET` |
  | migrate | `WATER_APP_PASSWORD` |
  | fetcher | `FEED_CREDENTIAL_PRIVATE_KEY` (opens station API feeds' keys, § Station API feeds), and only while `station_api_feeds` is on; otherwise no secret. Never a database or a session |
  | model (the assistant's model proxy, only while `assistant_enabled`) | `ANTHROPIC_API_KEY` (sops `anthropic_api_key`, § Assistant). Never a database or a session |
  | renderer | none: no database, no session |

  One secret per Lambda rather than one shared, so each role reads only what
  it uses: the worker can't read the CloudFront secret, the API can't read
  the unsubscribe-link key. The environment holds only `RUNTIME_SECRET_ARN`
  and `RUNTIME_SECRET_VERSION`.
- **Who can read them.** Each Lambda role has `secretsmanager:GetSecretValue`
  on its own secret's ARN and nothing else. The VPC Lambdas reach Secrets
  Manager through its interface endpoint, whose policy names each secret with
  its one role, and whose security group admits only the API, worker and
  migrate Lambdas. The fetcher and the model proxy, outside the VPC, read
  their secrets over the public endpoint (the fetcher through the NAT with
  `fixed_egress_enabled`), and the private endpoint's policy names neither. The deploy role has no Secrets Manager permission.
  Encryption is the AWS-managed `aws/secretsmanager` key.
- **How they are loaded.** `backend/src/config/runtimeSecrets.ts`, called
  first by `lambda.ts`, `lambda-worker.ts`, `lambda-migrate.ts`,
  `lambda-assistant.ts`, `lambda-model.ts` and `lambda-fetcher.ts` (the fetcher reads its
  secret only with `STATION_API_FEEDS=on`, `runtimeSecretKeys`; a
  top-level `await`, before the production config check): one
  `GetSecretValue` per cold start, never per request, pinned to
  `RUNTIME_SECRET_VERSION`, and the values go into `process.env`, where the
  code has always read them (lazily, inside functions, so they are there by
  the time anything runs). It fails closed: the Lambda refuses to start if the
  secret can't be read, isn't a JSON object, lacks a key, holds a key its role
  shouldn't have, or if a secret key is also set in the environment (a
  regression). Its errors name keys, never values, and it logs nothing. Off
  Lambda it does nothing, so local dev reads `.env.development` as before and
  needs no AWS.
- **Guards.** `config/runtimeSecrets.test.ts` (the loader);
  `config/production.security.test.ts` (Terraform's secret keys match
  `RUNTIME_SECRETS`, every required setting is in the environment or the
  secret, a denylist keeps secret names out of every environment block, and
  each entry point loads its secret before its checks); the `runtime_secrets`
  tftest (the keys, each role's grant scoped to its ARN, the endpoint policy
  and security groups, no Secrets Manager access for the deploy role, every
  version write-only, the values ephemeral).
- **Out of Terraform state.** The sops values reach Terraform only as
  ephemeral variables (`infra/scripts/tf.sh`, `sops exec-env` → `TF_VAR_*`),
  and flow only into `secret_string_wo`, the write-only argument of each
  secret's version. Terraform stores neither an ephemeral value nor a
  write-only one, in state or in a saved plan, so reading the state bucket no
  longer yields the session key, the `water_app` password or the unsubscribe
  key. The `runtime_secrets` tftest checks that no version uses
  `secret_string` and that the values are ephemeral (`ephemeralasnull`, with
  the CloudFront secret as the positive control). The price: Terraform can't
  see a changed sops value by itself; `infra/scripts/tf.sh` sets
  `runtime_secret_version` from the sops file's plaintext `sops.lastmodified`,
  so every sops edit rewrites the secrets
  ([deployment.md § Rotating a secret](./deployment.md#rotating-a-secret)).
- **What remains.** The CloudFront shared secret is still in Terraform state
  (the `random_password` and the distribution), because CloudFront's origin
  `custom_header` isn't a write-only argument, and in the distribution's
  configuration, which `cloudfront:GetDistributionConfig` returns. Either
  lets a caller past the WAF to the Function URL, where the app's own
  authentication still applies; neither lets anyone forge a session. The state
  bucket is private, SSE-encrypted and versioned.
- **Committed local defaults are non-sensitive by design.**
  `backend/.env.development` holds the docker-compose throwaway passwords
  (`water`/`water`, `water_app`/`water_app`) and a dev-only JWT secret. They
  grant access to nothing outside a local container. Never reuse them anywhere
  real. Machine-local real values go in a gitignored `.env.development.local`.

## Infrastructure

- **CI/CD uses GitHub OIDC.** There are no long-lived AWS keys. The deploy
  role's trust policy is pinned to `repo:<owner>/<repo>:environment:production`,
  and that environment has a required reviewer. A workflow can only assume the
  role after a human approves the run. The environment deploys only from
  `main` and the `backend@*`/`web@*` tags, and a tag ruleset stops those tags
  being created, moved or deleted by anyone but an admin, so an approved run
  can only ship a commit the preflight checked (the release preflight refuses
  to deploy until both are set; [deployment.md § The production environment's
  branch and tag policy](./deployment.md#the-production-environments-branch-and-tag-policy)).
  The workflow guard refuses any job that grants `id-token: write` outside
  `environment: production` (one allowlisted exception, Scorecard's signing
  job) and any `pull_request_target` workflow that checks out the PR's head.
- **The one prebuilt thing a release build reads is pinned by digest.** The
  renderer image's deps stage (build tools and `npm ci`) may come from this
  repository's GHCR package instead of being rebuilt (issue #987). It is not
  a cache: the build reads the `sha256` digest in
  `backend/renderer-deps/image.json`, which only a reviewed PR moves, and
  only for the inputs that image was built from. Of the workflows on `main`, only `renderer-deps.yml`
  may push the package, with the run's own token (workflow
  guard rule `packages`; `check:pins` holds the pin's shape). The guard
  constrains what is merged, no more: someone who can push a branch to this
  repository can run a changed workflow there with `packages: write` and
  push a tag. A build still reads only the pinned digest, and nothing
  checks by machine that the pinned digest was built from the pinned inputs:
  the pin PR's reviewer compares it with the `main` run's summary. A pinned
  image that can't be read fails the build; it does not fall back to
  building the stage. What that
  leaves, and why not ECR: [deployment.md § Reports](./deployment.md#reports),
  the prebuilt deps image.
- **CI's dependency cache is not trusted by release builds.** Every job in
  `ci.yml` restores pnpm's store through `actions/setup-node`'s `cache: pnpm`; both deploy
  workflows, `load-reference.yml` and `billing-admin.yml` restore no cache at all, setup-node's
  implicit `packageManager` cache included (`package-manager-cache: false`;
  `check_workflows.mjs` rule `no-cache`, [deployment.md § What each deploy
  does](./deployment.md#what-each-deploy-does)).
  That split is the control, because **pnpm's store-integrity check would
  not reject a doctored store** (checked 2026-09-29 against pnpm 10.33.2,
  issue #126):
  - `verify-store-integrity` (default `true`) checks a stored file "before
    linking it … if a file in the store has been modified"
    ([pnpm.io/settings/store](https://pnpm.io/settings/store#verifystoreintegrity)).
    "Modified" means an mtime more than 100 ms after the `checkedAt` the
    package's index file records; only then is the file re-hashed, and only
    against the hash that same index file holds (`verifyFile` /
    `checkFile` in `@pnpm/store.cafs`'s `checkPkgFilesIntegrity`, in
    pnpm's bundled `dist/pnpm.cjs`). The lockfile's tarball `integrity`
    only locates the index file; a package already in the store is not
    re-downloaded or re-derived from its tarball.
  - A cache is a tar archive its writer controls end to end: the content
    files (named by their own hash, so a doctored file simply gets a new
    name), the index files that map a package to them, and every mtime.
    A poisoned entry can therefore point an index at doctored files with
    a `checkedAt` that says "unmodified", and pnpm links them without
    re-hashing; even a re-hash would pass, against the forged index.
    pnpm's own docs say the store "is intended to be shared only between
    mutually trusted users, jobs, and processes".
  - So the check guards against a corrupted store, not a hostile one, and
    no pnpm setting fixes that. **Release builds are sufficient as they
    are**: they install cold from the registry against the lockfile's
    tarball hashes, and they are the only builds that ship or hold deploy
    credentials. A poisoned cache could still change what a CI job on
    `main` or a PR runs (a false green or red, or code run with that job's
    read-only token), which is why no CI job that restores the cache holds
    a secret, and why the release preflight's trust in `CI gate` is a gate
    on the commit, not on the bytes CI built. Nothing to set in non-release
    CI: setting `verify-store-integrity` explicitly would change nothing
    (it is already the default and the forged index satisfies it). If a
    cache-restoring job ever needs a secret, drop the cache from it
    instead.
- **Each Lambda role writes to its own log group only** (`infra/iam.tf`,
  issue #126): `logs:CreateLogStream` and `logs:PutLogEvents` on
  `/aws/lambda/<its function>`, no `logs:CreateLogGroup` (Terraform makes
  every group), and no AWS-managed policy, whose logs grants are on `*`. So
  a compromised fetcher or renderer (the two with internet access) can't
  forge the lines the API's and worker's log alarms count. The VPC Lambdas'
  EC2 ENI actions are denied to their own code (`lambda:SourceFunctionArn`),
  leaving them to the Lambda service. The SQS endpoint admits `SendMessage`
  only; the deploy role reads nothing from the frontend bucket and can't
  change the renderer's repository policy (`tests/iam.tftest.hcl`).
- **S3** blocks all public access. Only CloudFront (OAC) reads it. The
  frontend bucket also lets that distribution `s3:ListBucket`, so a missing
  key is `404` rather than `403`; no listing can be requested through
  CloudFront (every path ending in `/` becomes `/index.html`, dot segments
  get a 404, no query string reaches S3; infra/README.md, "Missing files are 404").
  The reports bucket keeps `GetObject` only.
- **The public landing page** (`/`, signed out, and the prerendered
  `/welcome` and `/welcome/af`, issues #57 and #137; the pricing page, `/welcome/pricing[/af]`, #641), the legal pages (`/privacy`, `/terms`,
  [legal-status.md](./legal-status.md)), the methods page (`/methods`) and the data sources' credits (`/data-sources`) are static: it calls no API but `/auth/me` (the
  layout's session check, which it doesn't wait for), shows only invented
  example data built into the bundle, loads nothing from a third party (no
  fonts, scripts, analytics or embeds), sets no cookie and stores nothing but
  the language choice already kept by the sign-in pages. Its prerendered HTML
  carries the same hashed meta CSP as every page (`check-csp.mjs` scans every
  `.html` in the build). The route guard's allowlist test covers it
  (`lib/auth/redirect.test.ts`).
- **Lambda Function URL**: the backend rejects any request without the
  CloudFront shared-secret header, so the WAF and CloudFront can't be bypassed
  by calling the Function URL directly. The check is skipped when the secret is unset (local
  dev), so the Lambda entry point (`lambda.ts`, `assertEdgeSecret`) refuses to
  start without a secret of at least 32 characters: a deploy missing it fails
  loudly instead of opening the Function URL (`app.security.test.ts`).
  A refused request still reached the Lambda past the WAF and held API
  concurrency for a moment, so each refusal logs
  `{"event":"origin_secret_rejected","reason":"missing"|"mismatch"}` (no path,
  address or header value) and the `origin-secret-rejected` alarm fires above
  20 in an hour (`infra/alarms.tf`). **Decision (issue #126): keep the shared
  secret.** CloudFront OAC for Lambda would make the Function URL refuse
  unsigned callers at AWS's edge instead, but it needs `AWS_IAM` auth on the
  URL, the viewer to send a SHA-256 of every PUT/POST body
  (`x-amz-content-sha256`), and the one-click unsubscribe (a mail client's
  POST without that header) moved to a GET. **Revisit trigger:** the alarm
  firing outside a secret rotation, or API throttles/concurrency the WAF's
  metrics don't account for; then move to OAC (tracked in
  [followups.md](./followups.md), § Infrastructure edge). The
  CloudFront→Function URL hop is `https-only` (TLSv1.2), and the header's
  value is the one the API's runtime secret carries
  (`infra/tests/edge.tftest.hcl`).
- **Production configuration fails closed** (`backend/src/config/production.ts`).
  Every setting falls back to the local stack when unset (`STORAGE=local`,
  `REPORT_DOWNLOADS=presigned`, `FEED_SOURCE=fixtures`, `MAIL_TRANSPORT=log`, `JOB_TRANSPORT=inprocess`,
  localhost links), so a Lambda missing one would quietly serve synthetic data
  or email localhost links rather than fail. All five entry points (`lambda.ts`,
  `lambda-worker.ts`, `lambda-fetcher.ts`, `lambda-renderer.ts`,
  `lambda-migrate.ts`) call `assertLambdaEnv(role)` at init: in Lambda (the
  runtime always sets the reserved `AWS_LAMBDA_FUNCTION_NAME`) they refuse to
  start on a missing or local-default setting, a `dev-only-`/`test-only-`
  placeholder anywhere (the committed dev JWT secret), a non-https or localhost
  URL, a `DATABASE_URL` without `sslmode=verify-full` or with a short (dev)
  password, `VITEST`, a `FEED_SOURCE` other than `live` on the API, worker or
  fetcher (on the API and worker it picks the CHIRPS cell cache a run reads,
  so the fixtures' default would read rows production never fills), no
  explicit `ALERTS_ENABLED` on the worker, or a
  `DB_POOL_MAX` on the API or the worker that is missing or not a whole
  number of at least 1 (the database's connections are sized on it,
  infra/README.md § Connections). The error
  names settings, never values. `config/production.security.test.ts` bundles
  each entry point and fails on any `process.env` read that `SETTINGS` doesn't
  classify, checks each Lambda's Terraform environment block (or, for a secret,
  its runtime secret, [§ Runtime secrets](#runtime-secrets)) sets every
  required setting, sweeps every `backend/.env.development` value, and starts
  each entry point's bundle with a production-shaped env (the positive control).
  Terraform also refuses a placeholder `auth_jwt_secret` at plan time
  (`infra/lambda.tf` precondition, `rejects_dev_placeholder_jwt_secret`).
  Billing (issue #641): the API refuses a `BILLING_PROVIDER` that is unset,
  `mock` or unknown (only `manual` or `stripe`; Terraform's
  `billing_provider` defaults to `manual` and refuses anything else at plan
  time, `tests/guardrails_baseline.tftest.hcl`), and with `stripe` a
  `BILLING_WEBHOOK_SECRET` shorter than 32 characters or a `dev-only-`
  placeholder, or a `STRIPE_SECRET_KEY` that isn't a live key (`sk_live_…`
  or `rk_live_…`: a test-mode key in production would take no real
  payments). Terraform refuses the same at plan time, and writes both into
  the API's runtime secret only with `stripe` (never its environment;
  deployment.md § Turning on Stripe). The committed dev key is a `dev-only-` value `check:env` pins
  (`scripts/guards/check_env_isolation.mjs`), and `pnpm dev:billing:replay`
  signs only with such a key, only to localhost.
- **WAF:** five per-IP rate limits on CloudFront: a tight 100-requests-per-5-minutes
  limit scoped to `/api/auth/*`, the elevation-model routes
  (`waf_dem_rate_limit_per_ip`, default 300, scoped by a regex to
  `/api/projects/<id>/map/` `delineation`, `start`, `divide`,
  `subcatchments` and its `save`, `channels`, `dem-grid` and `dam-trace`:
  each reads DEM or water-occurrence tiles on the API, so costs more than
  the rest of it; collection paths only, so a waiting request's 2-second
  polls, accept, reject, apply and discard don't count; one person mapping
  hard is ~200 in a busy 5 minutes, mostly the DEM grid's views while
  panning; these count against the API's limit too, and sit on top of the
  per-account caps in the app, [§ Map uploads](#map-uploads)), the API's limit (`waf_rate_limit_per_ip`,
  default 1000 per 5 minutes) scoped to `/api/*`, the map's tiles
  (`waf_tiles_rate_limit_per_ip`, default 1000, scoped to `/tiles/*`: each
  may be a 2 MiB range, so this is the egress bound per address, with the
  `cloudfront-bytes` alarm across addresses), and a site-wide backstop
  on every path (`waf_site_rate_limit_per_ip`, default 5000). The API's
  limit doesn't count the SPA's cached files, so a cold visit (~150 of
  them) or the report renderer, which loads the SPA in a fresh Chromium for
  every PDF from a few shared Lambda addresses, doesn't eat it; the
  backstop still caps one IP pulling the static site (a request the WAF
  blocks isn't billed by CloudFront, one it allows is), at the
  `cloudfront-requests` alarm's own default. Both API-path rules match the
  decoded, normalised, lowercased path (`infra/waf.tf`,
  `waf_rate_rules_scope`, `waf_dem_rule`, which also checks the regex against
  every DEM route and a list of paths it must not match). A renderer the WAF blocks gets a plain `403`
  without the API's `render_token_refused` code, so the render is retried
  with backoff rather than failed (§ Render tokens).
- **Ambiguous paths are refused by the API** (`backend/src/http/rawPath.ts`,
  issue #126). The WAF matches rules on the raw path and Hono routes on a
  decoded one (`decodeURI`), so `/api/%61uth/login` is `/auth/login` to the
  router; building a `Request` also resolves dot segments, `%2e%2e`
  included. Before anything reads the path (the router, the CSRF and
  body-limit exemptions, a render session's scope), the app answers
  `400 { error: "bad request path" }` for an escaped unreserved character
  (`A–Z a–z 0–9 - . _ ~`, which no client needs to encode), an escaped `/`,
  `\` or `%` (double encoding), an escaped control character, a malformed
  escape, or a raw `.`/`..` segment or `\`. It checks the path as the runtime
  received it (the Function URL event's `rawPath`, the Node server's request
  target) as well as the `Request` URL, since only the former still shows a
  dot segment. Other escapes pass: a space (`%20`), non-ASCII (`%C3%A9`) and
  reserved characters such as `%3A` stay usable in a path parameter (every
  current one is a UUID). Tests: `http/rawPath.test.ts` (the rule),
  `http/rawPath.security.test.ts` (through the app, a real Node server and
  the Lambda adapter, with positive controls). **Operator check after the
  first deploy:** send one `GET /api/%61uth/me` through CloudFront and confirm
  CloudFront and the Function URL pass the escape through (the API answers
  `400 bad request path`, not `401`) and the WAF's auth rule counts it (its
  sampled requests).
- **Response headers** (CloudFront, both behaviours): CSP (`default-src
  'self'`, `object-src 'none'`, `frame-ancestors 'none'`, no third-party
  origins; `default-src 'none'` on `/api/*`), HSTS 2 years, nosniff,
  `X-Frame-Options: DENY`, Referrer-Policy (`no-referrer` on `/api/*`),
  `X-XSS-Protection: 0`, Permissions-Policy, COOP (`infra/security_headers.tf`).
- **Caching: every API answer is `Cache-Control: no-store`** unless its
  route sets its own (`backend/src/http/noStore.ts`, first in `app.ts`, so
  refusals, 404s and the error handler's answers get it too; no route sets
  another value today). Nearly every answer carries someone's data (an
  account, a project, a share link's catchment, an invitation's address).
  CloudFront caches nothing under `/api/*` (`Managed-CachingDisabled`), but
  that tells the browser nothing, and without the header it may keep a
  response in its disk cache for the next person on a shared computer.
  Tests: `http/noStore.test.ts` (a route's own value wins; signed-out
  answers of the public routes are marked).
- **Email (SES):** the API role may only `ses:SendEmail` as
  `no-reply@<domain>` through one identity and configuration set, over a VPC
  endpoint. DKIM + SPF-aligned MAIL FROM + DMARC; TLS required to the
  receiving server; bounces and complaints suppressed.
- **Deploy role trust:** the plan fails if the bootstrap role's trust policy
  is not pinned to this repo's `environment:production` subject
  (`infra/oidc.tf` postcondition, tested).
- **Database** (`infra/rds.tf`, not yet applied): RDS in private subnets, no
  public endpoint, encryption at rest (a customer-managed KMS key by default,
  `rds_customer_managed_key`, usable only through RDS; deployment.md § Decide
  before the first apply; disabling it, scheduling its deletion, changing
  its policy or revoking a grant pages the alerts topic through CloudTrail
  and EventBridge, `kms.tf`), TLS enforced (`rds.force_ssl`),
  automated backups + PITR (7–35 days; single-AZ recovery point about
  5 minutes), deletion protection and `prevent_destroy`, a final snapshot on
  teardown (kept until deleted), and an RDS event subscription to the alerts
  topic. Only the API and
  migrate Lambdas' security groups can reach it (and the job worker's).
- **The fetcher Lambda** (data feeds, `infra/feeds.tf`) is the only Lambda
  with internet access and the only one outside the VPC. It has no database
  URL or secret; its role can receive from `fetch-requests` and send to
  `ingest-results`, nothing else (guardrail tests pin both). The SQS endpoint
  policy lets the worker, and only the worker, reach those two queues. What
  it is asked to fetch is bounded upstream: feeds run daily only, and "Run
  now" is a token bucket per feed (6, then one every 10 minutes;
  111_feed_daily_only, `app_feed_take_run_now`), so an editor can't turn a
  feed into a request loop.
- **Blast radius:** Lambda reserved concurrency is capped (the API at 25,
  which with its pool of 2 also caps its database connections at 50;
  infra/README.md § Connections), and `-1` (unreserved) is refused. There are monthly
  and daily budgets and Cost Anomaly Detection (off until the operator turns
  it on after the first apply; deployment.md § Budget alerts), and alarms on Lambda errors, throttles, the API's unhandled 500s
  (`unhandled_error`) and CloudFront 5xx. Both alert topics admit only this
  account's services (`aws:SourceAccount`, and `aws:SourceArn` for CloudWatch
  and Budgets), so another account can't publish fake alerts through them.
- **Model integrity:** `executeRun` (backend/src/runs/execute.ts) logs a
  structured `{ event: "self_check_failed", projectId, runId, checks }` line
  — failed check ids only, never a farm name, date or value — when a saved
  run fails one of the engine's self-checks (docs/model.md § Verification).
  A CloudWatch log metric filter + alarm on that line (`infra/alarms.tf`,
  `self_check_failed`), on both the API's log group and the worker's (whose
  automatic re-runs and forecast runs save runs too), notifies the same
  alerts SNS topic as every other alarm, so a model bug in production is
  paged, not just shown as a warning on the one run.


### The map's data in production

`infra/map_data.tf` ([deployment.md § The Map tab](./deployment.md#the-map-tab)):

- **Tiles are public by design.** The basemap, relief and glyphs are served
  to every viewer at `/tiles/*` (no session: the browser's range reads
  can't carry one through CloudFront to S3), same-origin, so the CSP stays
  `connect-src 'self'` and no third-party tile host sees a user's map view.
  The bucket policy lets only this distribution read `tiles/`; nothing
  else is granted. The `tiles_range` function refuses whole-file and
  open-ended reads of an archive (a 2 MiB cap per request) and answers 404
  for every other path, so a public 2 GB file can't be pulled in one
  request; the WAF's `RateLimitTilesPerIP` (1 000 per 5 minutes) bounds one
  address at ~2 GB per 5 minutes, and the `cloudfront-bytes` alarm watches
  egress across addresses (the cost side: deployment.md § Map tiles). The
  bucket is versioned, so an archive overwritten or deleted by mistake
  (the DEM the API reads among them) can be restored for 14 days.
- **Delineation's DEM read** (`delineation_dem`): the API role may
  GetObject one key, `tiles/terrain.pmtiles`, and the S3 endpoint's policy
  allows the same; off by default.
- **Tracing a dam's water read** (`dam_trace_water`, #326 C2): the same
  for one other key, `tiles/water.pmtiles` (`api_water`); off by default.
  The file sits under `tiles/`, so `/tiles/*` serves it by bounded ranges
  like the other archives; GSW's terms allow redistribution.
- **Owner actions run as the schema owner** (issue #641; [deployment.md §
  Owner actions](./deployment.md#owner-actions)): a staff grant, its revoke,
  the grant list, the monthly billing report and the operator's authority
  confirmation, through `billing-admin.yml`, gated exactly like a reference
  load (`production` environment, `main` only, the `preflight` job, the
  session narrowed to invoking the migrate function). The event is a fixed,
  named action whose every field a strict schema checks before anything
  connects (`backend/src/ops/ownerActions.ts`); it never carries SQL. The
  run's log is public, so no input is put in a step's environment or a
  command (the payload is built from the event file by
  `scripts/release/owner-action.mjs`), and the job summary prints ids,
  plans, dates and counts only: the Lambda's answer carries no address or
  name, and the workflow leaves out grants' reasons and the report's email
  domains too. Its **inputs are ids only** (§ Public repo hygiene, "No
  personal information in Actions inputs"): the address forms and the
  `billing-account` lookup run only through the operator's own `aws lambda
  invoke`, and so does `billing-invoice`, whose PO number may identify a
  client (its answer leaves the PO out).
- **Reference loads run as the schema owner**, so they are gated like a
  deploy: `load-reference.yml` reaches AWS only in the `production`
  environment (a required reviewer, then OIDC), from `main` only, after a
  `preflight` job (no environment, no AWS) has confirmed that environment
  exists with its reviewer and branch policy, since naming a missing one
  would create it unprotected (`preflight.mjs environment`; the workflow
  guard's `preflight` rule makes every production-gated job need it). The
  job's session is narrowed by an inline session policy to
  `lambda:InvokeFunction` on the migrate function, so none of the deploy
  role's other grants (the frontend bucket, the Lambdas' code, ECR) reach
  it. The migrate Lambda reads one object from the private reference
  bucket (GetObject on `reference/*`, nothing else), refuses it unless it
  hashes to the SHA-256 in the approved run (so the approver approves those
  bytes), caps it (200 MiB, and 200 MiB unzipped: a gzip bomb is cut off; the
  evaporation grid 32 MiB and 128 MiB, a DWS flow table 8 MiB and 16 MiB), and
  parses it with the same code as the local loaders (JSON, a GeoNames dump
  or a DWS daily table; no archive formats, no external references). A DWS
  table is written through `gauge_record_write` with its bounds, in one
  transaction with its `reference_load` row, and its station never reaches
  the public log (the workflow prints counts; the station goes to
  CloudWatch). The kinds whose licence isn't
  confirmed are refused in the workflow and again in the Lambda, by name,
  and so is an A-pan evaporation grid, except the WRC Atlas's under its one
  label (`Atlas-Apan-2007`, stored with its recorded lines, no `source`;
  dPET's reference ET loads under any label). No S-pan (Symons) grid loads:
  the release gate refuses any evaporation load that names one, and the
  Lambda reads no `span` kind (removed in 318, issue #738).
  The run's optional `originals` and `upstream_version` inputs are text
  the Lambda only records (`reference_load`, 248): they reach the scripts
  through the environment, never the shell's text, and are held to a
  folder under `originals/<kind>/` for the load's own kind and to one line
  of printable ASCII, in the check job and again in `parseLoadRequest`
  (the boundary that counts). The Lambda never reads or lists
  `originals/`; its role can't.
  **Why the migrate role may not read `originals/`.** That folder holds
  files `reference/` does not: a surface received from a client, an archive
  whose licence is recorded as unclear
  ([data-sources.md § wrc-atlas](./data-sources.md#wrc-atlas)), and source
  files kept for other projects that this app never loads. `reference/`
  holds only pre-processed files of the kinds the code allows. The migrate
  Lambda holds the database owner's credentials and parses files an
  operator supplied, so its read is kept to objects a reviewer approved by
  hash, and raw downloads stay out of that process: a bug in the load path
  can't reach them. Size is not the reason, and nothing records personal
  information being kept there. Reading or listing `originals/` would need a wider role and
  endpoint policy (`infra/map_data.tf` `migrate_reference`,
  `infra/packs.tf`), which `infra/tests/guardrails_map.tftest.hcl` refuses.
  **The originals manifest is a second approved read of `reference/*`,**
  not a way round that. A table load may name a manifest
  (`originals_manifest` with `originals_manifest_sha256`,
  `bin/upload-originals.sh`'s file under `reference/<kind>/`): the Lambda
  reads it under the same grant, at most 64 KiB, before anything is
  replaced, refuses it unless it hashes to the SHA-256 in the approved run,
  and takes only 1 to 50 `{key, sha256, bytes}` entries whose keys sit
  under `originals/<kind>/` for the load's own kind (no `..`; under the
  `originals` folder too when the run names one), with fixed-text refusals
  (`parseTableOriginals`). Both inputs are given or neither, and `tiles`
  takes neither. The keys are recorded, never read. **The limit:** the
  record proves what the operator hashed at upload and what the approver
  approved, not what is in the bucket now; nothing re-hashes the originals.
  The operator's session can (`aws s3 cp … - | sha256sum` against the row),
  and the bucket keeps old versions for a year. The run's summary prints
  the count of files, never a key.
  Its answer and its failure summary carry counts, codes and fixed text
  only, since the Actions log is public; the file's problems go to
  CloudWatch.
- **Read-only production checks** (deployment.md § Read-only production
  checks) go through the same function, invoked by the operator's SSO
  session: an event `{ "check": "<name>" }` runs one query of a reviewed
  registry (`backend/src/checks/readOnlyChecks.ts`). The event takes no SQL
  and no other field (refused before anything connects), the query runs in
  a `READ ONLY` transaction that is always rolled back, and the answer
  carries ids, engine versions, modes, dates and flags only (a unit test
  holds the column allowlist; a DB test shows a write inside fails), plus
  the two named exceptions: `series-pick-moves`' series names and
  `dws-coverage`'s station codes, which stay off public issues.
- **No role can write either bucket** but the operator's own SSO session;
  the deploy role touches neither, and a guardrail test (`guardrails_map.tftest.hcl`) fails if any other role policy names either bucket. Uploading to the tiles bucket is itself
  publishing (the behaviour serves what is there), so the licence steps come
  before the upload (deployment.md § Map tiles).

### Accepted IaC findings

CI's Trivy config scan (`terraform.yml`, Terraform and
`backend/renderer.Dockerfile`, HIGH/CRITICAL to the Security tab) flags these
on purpose-built resources. Each carries a `#trivy:ignore:<ID>` with its reason
beside the resource; a new ignore needs a line here too. The Trivy version
is pinned in the workflow (`version:`), not left to the action's default:
an older Trivy silently skips any check whose minimum version it is below.

| Finding | Resources | Why it stays |
| --- | --- | --- |
| AWS-0095 SNS topic not encrypted with a customer-managed key | `aws_sns_topic.alerts`, `.alerts_us_east_1` (alarms.tf), `.ses_events` (ses.tf) | Budgets, Cost Anomaly Detection, CloudWatch alarms and SES publish to an encrypted topic only through a CMK whose key policy grants each service (the AWS-managed `alias/aws/sns` refuses them). The messages are threshold notices and bounce events, with no client data. |
| AWS-0132 S3 bucket not encrypted with a customer-managed key | `aws_s3_bucket_server_side_encryption_configuration.reports` (reports.tf), `.packs` (packs.tf), `.frontend` (s3_cloudfront.tf), `.tiles` and `.reference` (map_data.tf), `.mirror` (ingest.tf) | All are SSE-S3 encrypted. `frontend` is the public static site, and `tiles` the map's public tiles (served to every viewer through CloudFront). `reports` and `packs` are private (public access blocked, written only by the renderer role, read only by CloudFront's origin access control for short signed URLs): a CMK would need a key policy for CloudFront and a grant for the renderer without changing who can read a PDF. `reference` is private, read only by the migrate role and written only by the operator's SSO session; its files are the operator's downloads and what was pre-processed from them: mostly openly licensed data, but also a surface received from a client and one archive whose licence [data-sources.md § wrc-atlas](./data-sources.md#wrc-atlas) records as unclear, used by the operator's recorded decision ([maps.md § Sources](./maps.md#sources)). `mirror` (issue #604) is private, written only by the mirror ingest role and read only by the worker's; it holds a copy of openly licensed rainfall grids. |

Revisit AWS-0132 for `reports` and `packs` if a client contract asks for
customer-held keys or key-level audit of report or pack reads.

Below CI's HIGH/CRITICAL threshold, so it carries no ignore, but accepted on
purpose: **AWS-0089, no S3 server access logging**, on every bucket. The
tiles are public map data served through CloudFront (whose WAF metrics and
sampled requests show who pulls them), the reference files are openly
licensed data with one reader (the migrate role, whose loads are logged in
CloudWatch and gated by the `production` approval), and the reports and
packs buckets are read through signed URLs the API mints and logs. A log
bucket would add storage and a lifecycle to run for no question it would
answer. If key-level audit is ever needed, CloudTrail data events on the
prefix in question (e.g. `reference/*`) cost almost nothing at this volume.

## Assistant

The project assistant (issue #610; [architecture.md §
Assistant](./architecture.md#assistant), [api.md § Assistant](./api.md#assistant))
sends project data to a model. What goes, and what keeps it bounded:

- **Who.** Viewers and above, as themselves (`requireRole(…, 'viewer')`,
  so farmers and contributors are refused; RLS backs it in the counter
  functions too). The assistant only reads; applying a proposal is the
  normal settings Save, which needs an editor and validates the patch
  again.
- **What reaches the model.** The fixed system prompt (`assistant/prompt.ts`,
  nothing personal), the conversation the page sends (its own text, capped
  at `ASSISTANT_MAX_INPUT_CHARS`), and the results of the tools the model
  calls. Each tool runs in a read-only transaction as the caller, so RLS
  applies, and goes through the same readers and withholding as the run
  routes (a member who can't read registered volumes gets none through the
  assistant). Tool results leave out member and farmer accounts, names and
  emails, registered users' names, the run's label and notes and who made it,
  and the calibration rules' signer (`get_settings` sends model inputs picked
  by name, `MODEL_INPUT`, and the sign-off only as signed and its date);
  farm, unit, dam, gauge and crop names stay as written, as the model's own
  labels (a unit named after its owner goes too, which the privacy notice
  says). A result is cut to
  `ASSISTANT_MAX_TOOL_RESULT_CHARS`. A tool's or provider's error text never
  reaches the model, the client or the log: fixed words go back, and the log
  gets only the error's name and frames (`safeError`).
  Ids in a result are replaced by the names they stand for before the model
  reads it (`tools/names.ts`), from the names the caller's own transaction
  can read; no value is read for it.
- **Prompt injection.** Text in the project (a node name, a note) can reach
  the model through a tool result. It can't widen what the assistant does:
  every tool reads, as the caller, under RLS, and `propose_settings` only
  returns a patch the person still has to review and save, or scenario ops an
  editor still has to make a scenario of and run (issue #640). Its card's
  title is built by the server from the changes it accepted, never the
  model's words, so injected text can't make the card claim a change it
  doesn't make.
- **What reaches the page.** An answer is the model's text, which a tool
  result's project text can steer, so the panel treats it as untrusted: it
  parses a small Markdown subset (paragraphs, lists, bold; `answerText.ts`)
  into a tree of strings and renders each as a Svelte text node, never
  `{@html}` (`rawHtml.test.ts`) and never a link, so HTML, entities or a
  `javascript:` URL in an answer show as written (`answerText.test.ts`,
  `AssistantPanel.test.ts`). The parser matches each mark with one forward
  search, so a long or hostile answer can't make it backtrack.
- **The model proxy** (`backend/src/lambda-model.ts`,
  `water-management-assistant-model`; issue #965). The assistant Lambda
  stays in the private subnets, which have no route to the internet, and
  hands each model call to this Lambda through a Lambda interface VPC
  endpoint (`InvokeWithResponseStream`). The proxy is the only thing that
  holds the Anthropic key, in its own runtime secret (`model`,
  `ANTHROPIC_API_KEY`, never its environment; § Runtime secrets). It sits
  outside the VPC, so it reaches no database and no other secret: its role
  has its logs and `secretsmanager:GetSecretValue` on its own secret, and
  nothing else. It calls one model, its own `ASSISTANT_MODEL`: the request
  carries no model field, so a caller can't pick another. It checks the
  request with zod (bounded sizes, at most its own
  `ASSISTANT_MAX_OUTPUT_TOKENS`) and refuses anything else, runs no tools,
  and streams the provider's events back as NDJSON; an upstream failure
  comes back as its HTTP status and error class only. The assistant's role
  is the only one granted `lambda:InvokeFunction` on it, and the Lambda
  endpoint's policy admits only that role and that one function (the
  function has no resource policy, so an account administrator could still
  invoke it from outside the VPC). The key, the prompt and the
  answer are never logged or put in an error. A stolen assistant role can
  therefore spend the workspace's budget through the proxy, never read the
  key; the workspace's monthly spend limit at Anthropic bounds even that.
- **Nothing kept.** No transcript, prompt or answer is stored or logged; the
  server keeps only token and message counts (`assistant_usage`,
  `assistant_rate`, 262), and a running turn's reservation
  (`assistant_reservation`, 264, minutes). The usage rows are in "Download my data"
  (`assistantUsage`) and kept 13 months; an account deletion clears their
  name. The rate rows go once their hour is over. Anthropic keeps a call's
  input and output as [§ Personal information](#personal-information-popia)
  records (deleted within 30 days unless flagged), not as a transcript
  anyone here can read back. Past chats stay in the person's browser only, cleared on
  sign-out ([§ Personal information](#personal-information-popia), "Kept
  only in the browser"); a reopened chat's recommended change is kept
  without its apply payload and shown read-only, so a patch or scenario
  built against an older project can never be applied, and anything sent
  again goes through the same caps and checks as a new turn.
- **Cost.** Tokens count weighted, input + 5 × output (output costs five
  times input on the Anthropic API, so each cap is money at the input price). Three
  token budgets per UTC month: the project's (`ASSISTANT_TOKENS_PER_MONTH`,
  2 M), the person's across projects (`ASSISTANT_TOKENS_PER_USER_MONTH`,
  1 M) and the deployment's in all (`ASSISTANT_TOKENS_PER_MONTH_TOTAL`,
  derived in Terraform from `assistant_budget_monthly_usd`), so neither more
  projects nor more accounts get past the last. None is ever passed: a turn
  reserves its budget before it starts (the least of
  `ASSISTANT_MAX_TURN_TOKENS`, 150 K, and what each cap has left after the
  month's spend and every other running turn's reservation; 264), keeps
  within it hop by hop (each hop's output cap cut to what is left, input
  estimated high), and settles the reservation with its real tokens after;
  one never settled is charged in full when it expires. The only residual
  is a provider counting more input tokens than UTF-8 bytes plus a fixed
  framing allowance, or writing past the output cap it was given
  (architecture.md § Assistant). Each turn's cost in micro-USD, priced per
  model with the cache apart, is recorded on its usage row too (324,
  `assistant/pricing.ts`), but no cap reads it yet (issue #641 Phase 1). A message cap per
  person per hour across projects (`ASSISTANT_MESSAGES_PER_HOUR`, 30; 429
  with `Retry-After`). All counted in Postgres under advisory locks taken in
  one order (the deployment's, the project's, then the person's row), so
  parallel turns count one by one. Per turn at most `ASSISTANT_MAX_HOPS` (6)
  model calls of `ASSISTANT_MAX_OUTPUT_TOKENS` (1024) each, at most
  `ASSISTANT_MAX_TOOL_CALLS_PER_HOP` (4) tool calls a call, within
  `ASSISTANT_TURN_SECONDS` (100); a tool's statements stop at 10 s. Each turn
  logs one `assistant_turn` line with its token counts (no text), which an
  hourly spend alarm sums, and a failed charge logs `assistant_charge_failed`,
  which alarms on one. The counter functions refuse a caller who isn't a
  viewer of the project, so no one spends another project's budget.
- **Off by default.** `ASSISTANT_PROVIDER=off` shows no panel and calls
  nothing; no dev server needs a key.

## Liability

Roadmap WP-3.13. How far a report can be trusted, and who stands behind it.

- **Disclaimer.** Every report ends with the disclaimer (engine
  `DISCLAIMER`, versioned). Version `2026-09-28` is agreed: the operator
  accepted it after a pre-counsel review, not an external legal adviser
  (decision D10). A wording marked `draft` shows a bold draft line beside
  it on every surface.
- **Known limitations can't be left out quietly.** The report's validation
  statement lists every open engine-audit.md item, generated from the doc;
  a test fails when the committed list and the doc differ. The same holds for
  the **errata** (known bugs per engine version, `docs/engine-errata.md`):
  the statement lists those of the run's engine version.
- **Methodology statement.** `docs/methodology/v<N>.md`, cited by version and
  the SHA-256 of its bytes. A published version is never edited: a test pins
  every published hash, so an edit fails and has to become a new version,
  and a hash cited by an old sign-off or pack stays checkable.
- **Sign-off.** A registered professional signs a run
  ([data-model.md § Sign-offs](./data-model.md#sign-offs-036_signoffsql)).
  - *Who:* editors and owners, as themselves only (RLS `user_id =
    app_current_user_id()`); viewers read; farmers see nothing.
  - *What:* the server rebuilds the statement (the ten confirmations of
    `signoff-4`, the
    limitations, the errata of the run's engine version, the methodology
    statement's version and hash, the notes, the disclaimer version, the run's id and engine
    version) and refuses a sign-off whose SHA-256 isn't that statement's, so
    a signature is bound to the words shown. Every confirmation must be
    ticked. The registration is fixed choices (engine
    `liability/registration.ts`, 092): SACNASP or ECSA, a category and a
    field or discipline. A candidate, certificated or specified category is
    refused (400): they work under a professional's supervision (NSP Act
    s 22(2); Engineering Profession Act s 18(4)), so the supervising
    professional signs. An unusual category or field only warns. A legacy run (a stored run from before engine 1.0.0, which
    removed that model) can't be signed (audit H1), nor can a run whose
    server stamp is missing or no longer matches its rows
    ([§ Run stamps](#run-stamps)).
  - *Immutable:* `water_app` has no `UPDATE` or `DELETE` on `signoff` and no
    policy allows either (catalogue guard); the signed run is cited, so it
    can't be deleted or trimmed, and `water_app` may change only its notes
    and pin. A scenario with a signed-off run can't be deleted either (409;
    the `scenario_signed_run_guard` trigger, 072, refuses it in SQL too,
    which is what stops an applicant, who can't read the assessor's
    sign-off of their withdrawn application's run),
    since the run's `scenario_id` would go NULL and the signed scenario run
    would pass for a run of the project's own inputs. Deleting the whole
    project still takes its sign-offs with it (cascade), unless it has an
    evidence nomination (035). Each sign-off is in the audit log.
  - *A pack sign-off* (112) signs an evidence pack rather than a run: the
    same checks, with the pack statement (`pack-signoff-1`, the run
    statement's confirmations plus one naming the pack's manifest hash), on a
    draft only ([§ Evidence packs](#evidence-packs)).
  - *Limits, stated on the report and in the dialog:* the registration
    details are the **signer's own declaration** (not checked against the
    ECSA or SACNASP register, and printed "self-declared"; the report prints
    the chosen register's address beside each signature); dam
    safety (NWA Chapter 12, DW793) isn't covered; the sign-off makes no
    finding on lawfulness and doesn't verify the app's software. Signing a
    pack always needs two-step sign-in and a code from the last 10 minutes;
    signing a run does where the project requires two-step sign-in (opt-in,
    204_mfa_opt_in; § Two-step sign-in), and otherwise a run's sign-off is
    as strong as the signer's password. The typed name and registration are personal data: the
    data-subject export lists them (`signoffs`), and deletion keeps the row
    with the account cleared, until the closing date of the licence record it
    supports (161; [§ Personal information](#personal-information-popia)).

## Evidence packs

Roadmap WP-3.14, 112_evidence_pack and 122_pack_bundle ([evidence-pack.md](./evidence-pack.md),
[data-model.md § Evidence packs](./data-model.md#evidence-packs-112_evidence_packsql)).
An issued pack is what an applicant attaches to a licence application, so it
must not change, disappear or be forged, and its public check must give away
nothing else.

- **Immutable once drafted, whoever writes.** `evidence_pack_guard` (BEFORE
  INSERT OR UPDATE, `SECURITY DEFINER`) freezes the manifest, its SHA-256,
  both runs, the scenario, the version and its predecessor from the insert,
  for the schema owner too. The status moves only forward (draft → issued →
  superseded or withdrawn; a draft may be withdrawn); the issue stamp is set
  by the trigger from the session, never by the caller; the reason and the
  successor are set once, with their move; the PDF and the bundle hashes once.
  The manifest must name the row's own id, version, project and versions, and
  a new version must be of the same application as its predecessor.
  `water_app` has no grant on the PDF and bundle columns at all: those hashes
  are printed by verify, so only a `SECURITY DEFINER` setter may write them.
  The PDF's is `app_record_pack_pdf` (119_pack_render): it records only for
  a pack that was issued, only from a *running* `pack_render` job of that
  pack whose acting user is the caller (so from the job handler's
  transaction, never a route's), under the key it derives itself
  (`packs/<project>/<pack>/<sha256>.pdf`, never one a caller names), and
  only once: a second recording changes nothing and returns false.
  The server's re-run outcome isn't a pack column: it is
  `pack_reproduction` (154_pack_reproduce), which `water_app` only reads,
  written by `app_record_pack_reproduction` from a *running*
  `pack_reproduce` job of that pack as its acting user, for the bundle the
  pack records, once per engine, so no member can mark a pack reproduced.
  A re-run in parts (302) is recorded the same way by
  `app_finish_pack_reproduce`, from a *running* `pack_reproduce_part` job
  of that re-run, every part stored by its own running job
  (`app_pack_reproduce_part_done`) and the parts fanned out only from the
  pack's running `pack_reproduce` job (`app_pack_reproduce_fan_out`);
  `water_app` only reads `pack_reproduce_gathering` and `pack_reproduce_part`.
  It is never on verify: the app's own claim, not something the hash covers.
  The bundle's is `app_record_pack_bundle` (122_pack_bundle): the caller
  must be an editor of the project and the pack issued by the caller *in
  the same transaction* (`issued_at = now()`), so only the issue route
  records it, never a later call; the key is derived in SQL from the ids and
  the hash (`packs/<project>/<pack>/<sha256>.zip`), never named by the
  caller, and the route checks it stored the object under that very key.
  `water_app` can't even name a frozen column in an `UPDATE` (column grants;
  catalogue `COLUMN_ONLY_UPDATE`).
- **Never deleted once issued.** RLS lets an editor delete a draft only, and
  a signed draft is held by its sign-off's foreign key (it is withdrawn
  instead). No trigger refuses the delete, so the project's own cascade
  still works; instead the **project is kept**: `project_pack_guard` (BEFORE
  DELETE on `project`) refuses deleting a project with a pack past draft, for
  every role and path, and the project `DELETE` route answers `409` first
  (operator decision, 2026-09-29). A project with a pack has nominated a run,
  so 035's guard holds it too. The operator's out-of-band removal is as for
  035 ([§ Tamper evidence](#tamper-evidence)), disabling both triggers.
- **Its runs and scenario are kept.** Both runs are cited
  (`model_run_cited`), so the storage cap, the unpin and the run `DELETE`
  keep them; the scenario can't be deleted (`scenario_signed_run_guard`, now
  with the pack clause; the route answers `409`).
- **Bound to its signers, and they to it.** A pack is issued only with a
  sign-off whose statement (`pack-signoff-1`) names the pack's manifest hash;
  the route requires a sign-off of the *current* statement, and the trigger
  refuses an issue with no sign-off at all. A sign-off of a pack is made only
  on a draft (`signoff_pack_draft`, which locks the pack row `FOR SHARE`, so
  one sent during an issue waits for it and is refused, 288). The statement kinds can't be mixed: a
  `pack-` version signs a pack and any other a run (`signoff_statement_target`).
- **The hash survives storage.** The server hashes the manifest's RFC 8785
  text when it drafts, re-reads it from `jsonb` and hashes it again (a
  mismatch aborts the draft), and does so again before issuing; `GET …/packs/:packId`
  says `manifestMatches`.
- **One issued pack per application** (or per project's baseline evidence):
  the issue route refuses a second (`409`), and the deferred exclusion
  constraint `evidence_pack_one_issued` holds it at commit, so the version
  chain can't fork into two current packs.
- **Issue re-checks the evidence.** The frozen report must be issuable, the
  live one still (the nomination, the declared rule, the cited ensemble), and
  both runs' server stamps must still match their rows ([§ Run stamps](#run-stamps)).
  A full reproduction of both runs isn't run in the request (it takes as
  long as the runs): the reproduction bundle carries it. Issue builds the
  bundle from what is stored, checks it as `reproduce:pack --no-run` does
  (every file, the manifest's hash, the inputs and stored results against
  the manifest), stores it with its SHA-256 as the upload's checksum
  (checking the checksum the store answers with before recording it), and
  records it, all in the issue's transaction: no bundle, no issue. A put
  followed by a rollback leaves an object nothing records, which the bucket's
  Object Lock holds for the retention period: it is named by its own hash,
  so it never stands in for a recorded bundle, and the put is conditional
  (`If-None-Match: *`), so issuing again writes no second version
  ([evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)).
- **The bundle is for the project's readers.** `GET …/packs/:packId/bundle`
  answers a viewer who reads the pack (RLS), with a one-minute signed URL,
  as a report PDF ([§ Reports](#reports)); the bundle holds every input
  series and setting, so it isn't public. Anyone it is handed to checks it
  against the public `bundleSha256` and the manifest hash, offline.
- **Who.** Editors and owners draft, sign, issue, supersede, withdraw and
  delete drafts; viewers read a baseline pack, and an application pack when
  they read its scenario (`app_scenario_readable`, 045); editors read every
  pack. Farmers read none; contributors act on none (operator decision,
  2026-09-29: issuing stays with the project's editors) and read no pack
  row. An editor shares an issued pack by link, and an applicant their own
  application's ([§ Pack links](#pack-links-wp-315-128_pack_share_notessql)).
  The pack routes' bodies are strict where they create or issue.
- **An applicant's packs** (131_applicant_packs). An application's parties
  (`app_scenario_party`: its owner and whoever they shared it with, as a
  contributor or above) read its packs that were issued (issued,
  superseded, withdrawn after issue; never a draft or a pack withdrawn
  before issue) through `GET …/scenarios/:sid/packs[/:packId]`, and only
  through `SECURITY DEFINER` functions (`app_applicant_packs`,
  `app_applicant_pack_meta`, `app_applicant_pack`, search path pinned,
  `EXECUTE` for `water_app`). There is deliberately **no RLS read policy
  for contributors on `evidence_pack`**: the manifest is the whole report,
  every unit's names and figures, and RLS picks rows, not columns, so a row
  policy would hand an applicant every farm. The functions return an
  allowlist built in SQL, D2's recommended default (pending the client):
  verify's own object, a pack link's figures (`app_share_pack_projection`,
  the `k` rule on volumes), and the units (`app_applicant_pack_units`, not
  callable by `water_app`): their own units, the application's owned nodes
  its owner *still* links (`app_application_own_nodes`, so a link removed
  since the draft turns that unit anonymous) and the nodes its proposals
  add, by name with their supply and reliability; every other farm or
  water user **downstream of the application only** (135_pack_security,
  after a security audit of #269 and #270), under the anonymous
  name the applicant already sees on `/base` and the results view ("Farm
  3", `projectBaseForApplicant`), with its change in share of demand
  supplied in whole percentage points. The database hands the route those
  units' node ids for the server only (never in the answer): the route
  keeps the units downstream of the application's own and added nodes in
  the application run's stored model (`app_application_run_results`, 118;
  `downstreamOf`, the results view's rule, `scenarios/applicantResults.ts`)
  and names them from that run's published base for the application's
  own units now, exactly as the results view does. So the pack shows the
  applicant no unit, and no link between a name and a place, that they
  don't already have; upstream and side-branch units never appear. The
  frozen manifest holds no network, so the downstream set comes from the
  run's stored model and the names from the current own units, as in the
  results view; when that run's base is no longer a published run the
  names can't be the results view's, and no other unit is shown
  (`others: null`, the page says why). No other unit's
  name, id, demand, volume or reliability, no holder, allocation, other
  application, flag, question, setting, model, diff, series hash, warning
  or applicant statement, and no person but the signers. No units at all
  when the report changed a baseline assumption (118's rule). The route
  maps the answer field by field again (`evidence/applicantPacks.ts`),
  answers `404` alike for a pack not theirs, not issued or of another
  application, and never offers the PDF, manifest or bundle, which carry
  the whole report (the assessors' copy). Their printable copy (165) is
  this same projection printed as them in a render session scoped to that
  one page ([§ Render tokens](#render-tokens)), stored with its own hash. Tests:
  `evidence/applicant-packs.db.test.ts` (each "cannot" with its control:
  another applicant, a non-party editor, a draft, a pack never issued, the
  baseline's; the string scan for every other unit's name and id; the
  anonymiser's grant; the pack-link rights, a demoted editor's included),
  `evidence/applicant-pack-units.db.test.ts` (the other units' names equal
  the results view's and `/base`'s, and no upstream or side unit appears),
  `evidence/applicantPacks.test.ts`
  (the TypeScript allowlist against a row with planted extras), the role
  ladder and the applicant route sweep.
- **Who is emailed about a pack** (133_pack_notices, [evidence-pack.md §
  Notices](./evidence-pack.md#notices)). Only the issue and withdraw routes
  queue notices, through `app_pack_notice_queue`, which refuses anyone but
  an editor of the pack's project and a pack not in that state; `water_app`
  holds only `SELECT` on `pack_notice` (135) and there is no write policy, so no
  caller chooses a recipient (`catalogue.db.test.ts` pins the grant).
  The recipients are fixed by `pack_notice_audience`: the project's editors
  and owners and the application's own scenario owner at any role above
  farmer (an owner ranked viewer included: they are the application's
  party). Never another viewer, a farmer, another applicant or a
  non-member, at most once per pack,
  person and event. Each email is built as its recipient under RLS, with
  their role and address checked again at send (a member removed or
  demoted since, or an address SES suppressed since, gets nothing), and it
  carries only what verify already answers anyone (version, short code,
  withdrawal reason) plus the application's and catchment's names as the
  recipient reads them: never a figure, and no link a recipient can't use
  (an editor gets the pack's page; the applicant the public verify page and
  their own copy, 131's projection, never the editors' pack page).
  `evidence/notices.db.test.ts` checks each refusal beside its control.
- **Who is emailed about a known engine bug** (153_erratum_notices,
  [legal/known-defect-procedure.md](./legal/known-defect-procedure.md)).
  Only the worker's own context sweeps (`app_erratum_sweep`, refused under a
  user or an API key), and the errata it sweeps come from the engine's
  generated list, never a request. Recipients are the affected project's
  owners (project owner or team admin) with a confirmed, unsuppressed
  address; `water_app` holds only `SELECT` on `erratum_notice` and there is
  no write policy. Each email is built as its recipient under RLS, the role
  and address checked again at send, and carries the erratum's published
  text, the project's name and a count of runs: never a figure.
  `errata/notices.db.test.ts` checks each refusal beside its control.
- **The public verify lookup** (`GET /verify/:code`, one of the few
  `withoutUser` callers besides pre-sign-in auth, the share links and the
  job queue: it reads nothing but through `app_verify_pack`; in the route
  inventory's public allowlist) takes a short code or a full manifest hash,
  which are printed on the pack and not secrets (unlike a share link's
  token). `app_verify_pack` (`SECURITY DEFINER`, `search_path` pinned,
  `EXECUTE` for `water_app` only) returns only the printed fields: status,
  version, issue date, catchment name, engine and report versions, the
  manifest, PDF and bundle hashes, the successor's hash, a withdrawal reason, the
  methodology cited, the errata recorded, and the signers' names and
  registrations, with the version of the statement each signed and whether
  it was earlier than the one the issue rested on (314: a version name and a
  flag, never the statement's hash); and the runs' engine versions and their fits' (132), which
  the route maps field by field (`toVerify`) into the errata found since
  issue and never returns. The withdrawal reason is the editor's own words and is
  public too: the withdraw action must say so (it is printed where the pack
  was). No ids, inputs, results, accounts or emails. A draft, a
  pack never issued, an unknown code and a malformed one are the same `404`.
  `Cache-Control: no-store`, so a withdrawal shows at once. It is
  rate-limited only by the WAF's rule on the whole API; enumerating 12-hex
  codes (2⁴⁸) through it is not practical.
- **The PDF is kept for good, and is the bytes hashed.** The renderer
  hashes the PDF it printed, stores it under that hash in the packs bucket,
  and the upload carries the SHA-256 (`x-amz-checksum-sha256`), so S3
  refuses bytes that aren't the ones hashed. The bucket (infra/packs.tf) is
  private, versioned and under an Object Lock default retention
  (GOVERNANCE, `pack_retention_days`, 10 years by default; operator
  decision, 2026-09-30) with no lifecycle, and the renderer's role may only
  put under `packs/`: so the object a verify hash names can't be deleted or
  overwritten by anything in the app, and a second render is a second key,
  never a replacement. Governance, not compliance: the account's
  administrator can still remove an object with
  `s3:BypassGovernanceRetention` (which no role here holds), for a court
  order or a data-subject request the retention can't override. Downloads
  are as a report's (§ Render tokens, the PDFs): `GET …/packs/:packId/pdf`
  checks the reader (viewers of the pack; contributors and farmers `403`,
  strangers `404`) and `302`s to a 60-second CloudFront signed URL on
  `/packs/*`, which only that behaviour, its own OAC and the report key
  group serve (`check_reports_path.mjs` keeps the SPA off `/packs`). The
  renderer's answer (`render-results`) carries the hash and pages only; the
  key is derived, never taken from a message (`transport.ts`,
  `PackRenderResultMessage`). **The answer's hash is checked against the
  stored object before it is recorded**: the worker HEADs the hash's key in
  the packs bucket with checksum mode on (`reports/storage.ts`
  `headPackPdf`) and records only when the object exists and S3's stored
  SHA-256 checksum (verified by S3 at upload) is that hash; a missing object
  or another checksum refuses the answer for good and records nothing
  (`evidence/packs.db.test.ts` forges both). So a buggy or compromised
  renderer, which could otherwise fix any hash on a pack forever (the
  recording is write-once and verify publishes it), can only fail a render.
  The worker's role may `s3:GetObject` under `packs/` (HEAD needs it; the
  code never reads the bytes), through an S3 interface endpoint whose policy
  allows nothing else.
- **Personal data.** The signers' typed names and registrations are public
  on verify, as they are printed on the pack (a professional signature is
  made to be read by others; the pack sign-off dialog, with the pack view,
  must say so: [followups.md § Evidence report](./followups.md#evidence-report-issue-71)). Who drafted and issued a
  pack is the project's record; an account deletion clears it (the guard
  allows only that change, only once the account is gone). The signer's
  data export lists their pack sign-offs (`packId`); the drafting and issue
  are exported as their audit events. The pack's PDF prints the sign-offs as
  the pack page shows them (the signers' names and registrations, as on
  verify) and is kept under Object Lock for `pack_retention_days`: an account
  deletion clears the database's record of who drafted and issued it, not the
  printed PDF, which stays as the copy filed with the application did. A
  request that must reach the PDF is the operator's, through the governance
  bypass ([deployment.md § Evidence packs](./deployment.md#evidence-packs)).

## Known gaps (tracked in [plan.md](./plan.md))

- **CSP `style-src 'unsafe-inline'` (accepted risk).** The CloudFront CSP
  (`infra/security_headers.tf`) is strict on scripts: the header's
  `script-src 'self' 'unsafe-inline'` is narrowed by SvelteKit's per-build
  `<meta>` CSP to `'self'` plus the hash of its one inline bootstrap script
  (and the sign-in CAPTCHA SDK's two origins once configured, § Sign-in CAPTCHA),
  and the frontend deploy refuses a build without that meta policy
  (`infra/scripts/check-csp.mjs`). This needs `csp.mode = 'hash'` in
  `frontend/vite.config.ts`'s `sveltekit({…})`. Styles keep `'unsafe-inline'`, because Svelte
  templates and uPlot set inline `style` attributes, and the prerendered pages
  (`/welcome`, the legal pages) and the SPA's `index.html` carry the app's CSS
  in a `<style>` block (`inlineStyleThreshold`, issue #92: linked, its
  stylesheets blocked the landing's first paint); Kit adds no `style-src` to its
  `<meta>` policy, since none is configured. CSS injection can't run
  script; Svelte's escaping and the ban on `{@html}` with user data remain the
  first XSS defence.
- Registration is open to anyone who can reach the site. Registering grants no
  access to existing projects, but decide with the client whether sign-up
  should be invite-only (plan question 11).
- Any editor may sign off the calibration rules; restricting it to a role
  waits on the client (#90; [§ Calibration rules sign-off](#calibration-rules-sign-off)).
- POPIA: self-service deletion keeps the evidence and removes the name
  (issue #112); the rule, a deleted note's body, backups after an erasure,
  D12 and the lawful bases wait on the information officer's answers (#90),
  [§ Personal information](#personal-information-popia).

## Incident playbook

Where personal information may have been seen or taken, the technical steps
below run alongside [legal/incident-procedure.md](./legal/incident-procedure.md)
(who decides, the 48-hour notice to clients, the Regulator's report and the
notice to data subjects).

1. **Suspected secret leak:** rotate the secret at its source.
   `AUTH_JWT_SECRET` rotation logs every user out and leaves every stored
   run unverified until re-run ([§ Run stamps](#run-stamps)). DB passwords: `ALTER ROLE`
   and update the secret. Then update `infra-secrets/water-management/prod.sops.yaml`
   and apply through `infra/scripts/tf.sh` (the edit moves
   `sops.lastmodified`, which rotates the runtime secrets). The operator runs
   these steps by hand.
2. **Suspected cross-project data exposure:** check the RLS policies and the
   `water_app` role flags (`\du`, `pg_policies`). Add a failing DB test that
   reproduces it before fixing.
3. **IAM credential leaked:** deactivate it immediately, check CloudTrail
   (especially `kms:Decrypt`), and rotate every secret if decryption was
   possible.
4. **Client workbook committed by mistake:** don't just delete it in a new
   commit. Rewrite the history before any push, and tell the operator. If it was
   already pushed, it's a data incident for the client.
5. **AWS account compromised:** recover the account through the org
   management account, rotate everything, and re-provision.
