SESSION_STATE.md — IziCoach

# Loading animation with the Z (2026-12-31): published; iPhone check of the white strip pending

- Branch `feat/loading-animation`: `loadingScreen` in `App.jsx` now shows the Z mark (option B, no wordmark, three dots kept);
  `:root` background added while loading against the white strip seen on iPhone.

# Website (landing): DONE — live at https://www.izicoach.app (2026-12-30)

- Vercel project `izicoach-web` (same repo, Root Directory `landing`, preset Other); pushes to `main` redeploy it.
- `izicoach.app` still redirects to `app.izicoach.app` with the query string (invites keep working).
- Open: Vercel team is on Hobby (non-commercial) — upgrade before charging; hero phone screens are hand-drawn mockups.

# Previous task — Error reporting with Sentry: DONE (merged and deployed 2026-12-30)

- Branch `feat/error-monitoring` from `main` `4e06b30`. Owner chose Sentry (free Developer plan).
- DSN set; a test event was accepted and the owner received the email alert (2026-12-29). Next: owner turns on
  «Prevent Storing of IP Addresses», then authorizes merge / deploy.
- PR menawebmail-hub/izicoach#12 merged as `7f0ab2c`; production serves `index-DRWsqgLB.js` (sha256 = local build of main).
- Pending: IP storage setting in Sentry not confirmed by the owner.
- Before publishing the legal pages (`feat/legal-pages`): name Sentry as a provider in docs/legal/PRIVACIDAD.md.

# Previous task — Student portal password check: DONE (merged and deployed 2026-12-29), real login not confirmed

- Branch `fix/student-password` from `main` `64cad44`. Details in docs/BUGS.md (BUG-PORTAL-PASS-01).
- PR menawebmail-hub/izicoach#11 merged as `4e06b30`; production serves `index-WJSkHyUH.js` (sha256 = local build of main).
- Pending: the owner has not confirmed a change with a real student login.

# Previous task — Resize photos on upload: DONE (merged and deployed 2026-12-29), real upload not confirmed

- Branch `fix/resize-photos` from `origin/main` `d8c3f64`. Details in docs/BUGS.md (BUG-PHOTO-01).
- PR menawebmail-hub/izicoach#10 merged as `64cad44`; production serves `index-BRUVlkiB.js` (sha256 = local build of main).
- Pending: the owner has not confirmed a real photo upload (iPhone).
- Open: photos already stored are not shrunk (separate task, needs authorization: it rewrites real data).
- Legal pages are paused in local commit on `feat/legal-pages` (not pushed, do not merge). That commit also holds the
  notes that password recovery is merged and tested by the owner; the section below is older than that.

# Current task — «Olvidé mi contraseña»: PR open, not merged / not deployed (2026-12-26)

- Branch `feat/password-recovery` from `origin/main` `069b6f0`. Details in docs/BUGS.md (FEATURE section).
- Owner authorized commit + PR. Next: owner authorization for merge / deploy, then a real recovery email test.
- Supabase (2026-12-26): redirect `https://app.izicoach.app/**`; custom SMTP via Resend (`mail.izicoach.app`, 30 emails/h);
  Spanish confirm and reset templates; real sign-up email delivered and confirmed; Confirm email ON; Free plan.
- A Vercel Preview origin must also be in the Supabase redirect list, or the recovery link lands on production.

# Previous task — BUG-SETTINGS-01 coach Configuración: DONE (merged and deployed 2026-12-26)

- PR menawebmail-hub/izicoach#8 merged into `main` as `069b6f0` (`138f4e9`); production serves `index-DEzFaI2P.js`
  (sha256 = local build of main). The owner tested the password change on the Vercel Preview: works.
- Open (not started): student portal password form ignores «Contraseña actual».

# Previous task — BUG-INVITE-01 Home «INVITAR ALUMNOS» → student picker + real QR: DONE (merged and deployed 2026-12-12), final registration test pending

- PR menawebmail-hub/izicoach#7 merged into `main` as `816782c` (branch `feat/home-invite-student-qr`: `6e7ca1d` picker +
  QR, `9da2847` CÓDIGO box wraps on phones); production serves `index-B50diMQS.js` on app.izicoach.app (izicoach.app
  redirects there; sha256 = local build of `816782c`). Details in docs/BUGS.md BUG-INVITE-01.
- Verified: unit tests 238/238, build, oxlint 364; local harness `home-invite-tile.jsdom.test.mjs` 5/5; Vercel Preview
  in Rodri QA (picker, QR Home = QR ficha, Copiar link, `/?invite=` shows «Invitado por Rodri» without session); in
  production (Rodri QA, 2026-12-12) the QR for «TEST QR Portal» from Home and from the ficha is identical and decodes to
  `https://app.izicoach.app/?invite=367d381e…041c`; full code in 2 lines at 320/375/430 px; no writes (`students` rev 85,
  `invites` 20, TEST invite `used:false`).
- PENDING: final registration test in production with Rodri's TEST student «TEST QR Portal» (id 1797128411152, email
  `menawebmail+rodri@gmail.com`): scan the QR on a phone → Crear cuenta with that email → confirm email → Student Portal
  linked to Rodri → card shows «APP ACTIVA», invite `used:true`. Real phone camera scan not yet verified.
- Keep the TEST student until that test is done. Cleanup later, each step authorized: Supabase Auth user, `invites` row
  (SQL; no client delete policy), student in the app.

# Pending (independent) — 25 pre-existing failures in the local harness `.local-tests/` (found 2026-12-12)

Same 25 failures (447/472) with `origin/main` `8f93dec` src and with BUG-INVITE-01, so not caused by it. Not fixed on
purpose (owner: separate task). Groups:
- PGlite migration pre/post checks (`migration-c.pglite`, `pending-invite-prod-sql.pglite`):
  pre-check / functional / post-check / apply rows.
- Parity vs the old reference bundle 56210bb (`portal-mensual-parity`): coach PaymentCard + Historial (13 students),
  portal non-mensual students (Martina, Individual Test).
- Corrupt class days (`combo-pago-ui.jsdom`, `class-days-real-components`): «[combo UI 10]», «[combo UI 13]», «[jsdom, real PagoModal]
  clase con days corruptos».
Likely harness drift (stale reference bundle / migrations moved on), not verified.

# Previous task — BUG-COBROS-08 Renovar Combo counters: DONE (merged and deployed 2026-11-27)

- PR menawebmail-hub/izicoach#6 merged into `main` as `8f93dec` (branch `fix/combo-renewal-counters`, `d2e2fbc`);
  production serves `index-BGKOPp9e.js` on izicoach.app and app.izicoach.app (sha256 = local build of main). Details in
  docs/BUGS.md BUG-COBROS-08.
- Not verified signed in with real data (Gaby Garelli).

# Previous task — BUG-AGENDA-07 grey "Sin pagar" from another class's combo: DONE (merged and deployed 2026-11-26)

- PR menawebmail-hub/izicoach#5 merged into `main` as `b7a0a94` (branch `fix/agenda-grey-class-combos`, `630ff7c`);
  production serves `index-Du1o6QCI.js` (sha256 = local build of main). Details in docs/BUGS.md BUG-AGENDA-07.
- Not verified signed in with real data (Competencia / Camila).

# Previous task — Cobros «Próxima mensualidad» badge: DONE (merged and deployed 2026-11-26)

- PR menawebmail-hub/izicoach#4 merged into `main` as `ca8c177` (branch `fix/next-mensual-pending-badge`, `6185a1c`);
  production serves `index-DCOF_ZbZ.js` (sha256 = local build of main). In the Cobros PaymentCard «Próxima mensualidad»
  box an unpaid next month shows no badge (was «⏳ Pendiente»); paid in advance keeps the green «✓ Pagado» badge. Box
  background/text/amount, `buildMensualSummary` and the Student Portal (still «Pendiente») untouched.
- Verified: unit tests 209/209, build, oxlint unchanged; local jsdom `.local-tests/next-mensual-badge` 4/4. Not checked
  signed in with real data.

# Previous task — BUG-COBROS-07 Historial de Pagos dates / Detalles counters / final-date badges: DONE (merged and deployed 2026-11-24)

- PR menawebmail-hub/izicoach#3 merged into `main` as `44976b8` (branch `fix/payment-history-dates`, `aff2d4f`);
  production serves `index-CDnJPXpX.js` (sha256 = local build of main). Details in docs/BUGS.md BUG-COBROS-07.
- Not verified signed in with real data (no production session). Possible follow-up: align the portal's Mis Clases final-date
  badges with Detalles (one-line change, touches the portal).

# Previous task — BUG-AGENDA-06 safe "Eliminar clase": DONE (merged and deployed 2026-11-24)

- PR menawebmail-hub/izicoach#2 merged into `main` as `10f39bc` (branch `fix/delete-class-safe`, `6690886`); production
  serves `index-D4CxLY4T.js` (sha256 = local build of main). Read-only smoke OK; details in docs/BUGS.md BUG-AGENDA-06.
- The owner's manual tests deleted future instances of 5 classes in Rodri's account (incl. Scapinni / Lui / Test Mensual
  UX); nothing was erased and every marker keeps `prev`, so they are restorable if needed (owner decision).
- No pending work on this task. Open items elsewhere: portal header `seriesValues` (visual), stage 3 recoveries.

# Previous task — publish BUG-AGENDA-05: MERGED and DEPLOYED (2026-11-23)

- PR menawebmail-hub/izicoach#1 merged into `main` as `ad80504` (tree = `45da7b5`); Vercel production now serves
  `index-fv4SNTk9.js` on izicoach.app and app.izicoach.app, sha256 identical to the local build of `45da7b5`; app
  loads with no console errors.
- Production smoke as Rodri (read-only, revisions unchanged: classes 99 / students 84): TEST Portal Clase shows
  19:00 - 20:00 · Cancha TEST on 02/12 and 18:00 - 19:00 · Cancha 1 on 09/12 and 30/11; the 30/11 card marks both
  notices; Asistencia 30/11 shows "📣 Avisó" for both, "Fecha futura" note, "Guardar avisos" (closed with Cancelar);
  the card menu has no "Avisar ausencia". Portal in production not opened (same bundle verified on 5180 with the same
  database; would need signing Rodri out on app.izicoach.app).

# Previous step — publish preparation (PR opened)

- Migration D (`supabase/migrations/20261122120000_student_portal_notices_overrides.sql`) is APPLIED in production
  `eerocqdoawrciatvqnof` (2026-11-22) with `supabase/ops/20261122-migration-d/`: preflight 32/32, history repair of
  the 4 hand-applied migrations (history now 19 rows), D in one guarded transaction, post-check 36/36. Details and
  verification in docs/BUGS.md (BUG-AGENDA-05 → Student portal — Migration D).
- End-to-end portal check done on Rodri's TEST Portal fixtures (TEST Portal Alumno 1795396069752 with a portal login,
  TEST Portal Compañero 1795396093709, TEST Portal Clase 1795396217104; notice 30/11, override 02/12): payload has only
  the student's own notice and that date's time/court; counters = Cobros; non-TEST data unchanged.
- Remaining: merge to `main` (= Vercel production deploy) and production smoke, each with authorization. Merging
  publishes 14+ commits (stages 0 → 2.2 and the Asistencia UI), not only 29381a5/85d0630.
- Pending decision (visual): Mis Clases header / Mi Familia summary should read `seriesValues`.
- Not verified: the previous production frontend (main 9a26124) with the TEST student (compatibility covered on PGlite).

# Previous step — simplified Asistencia (BUG-AGENDA-05 stage 2.1 UI, branch `fix/agenda-edit-scope`)

- Committed locally (2026-11-22) on top of `29381a5`; not pushed, not merged, not deployed. Owner decision: the separate
  "Avisar ausencia" menu entry and modal were removed; on a FUTURE date Asistencia saves only the absences as advance
  notices (`saveAbsenceNotices`, same validation; Presente is not recorded and withdraws an existing notice, history
  kept); today and past keep the definitive attendance flow. Cycle unchanged: Presente → Ausente – No dada → Ausente –
  Dada → Presente (mensual: Presente ↔ Ausente). Details: `docs/BUGS.md` stage 2.1.
- NOT publishable until the student portal reads `occurrenceOverrides` and `attendanceNotices`.

# Previous step — BUG-AGENDA-05 stage 2.2: time and court of one occurrence (branch `fix/agenda-edit-scope`)

- Committed as `29381a5` (2026-11-22) on top of `98fe7c6`; not pushed, not merged, not deployed. Per-date time/court in
  `class.occurrenceOverrides`, applied by `expandClasses` to that date's card only; "Solo esta clase" saves them for that
  date and applies directly (prompt keeps its 3 original options; restore = series values back); Reprogramar saves the
  chosen destination time keeping the duration; a card's own values never reach the series. Details: `docs/BUGS.md`.
- NOT publishable until the student portal reads `occurrenceOverrides` and `attendanceNotices`.

# Previous step — BUG-AGENDA-05 stage 2.1: advance absence notices (branch `fix/agenda-edit-scope`)

- Committed as `8408d19` and pushed to `origin/fix/agenda-edit-scope` (2026-11-21), on top of `98b7778`; not merged, not deployed: "Avisar ausencia" (card menus + modal),
  `class.attendanceNotices` (class row only, history kept), reading priority attendance → notice → nothing, Dada notice
  consumes only after the class, No dada never; Asistencia prefilled and correctable, no definitive attendance for a
  future date; Inicio shows a No dada notice only after the class. Details: `docs/BUGS.md` stage 2.1.
- Verified: `npm test` 164/164; snapshot unchanged; build clean; oxlint 364; new jsdom Agenda test (3) passes.
- Final validation done (2026-11-21): coach-facing Inicio message; no double counting of `used` (recount, stored
  value, later attendance, payment, mixed notices); 176/176, build clean, oxlint 364, jsdom 9 stage-2.1 UI tests pass.
- Review fixes (included in the commit): Inicio never reprograms the whole class for an individual absence (message
  instead; whole-class absences unchanged); `used` unified with the notice rule (recount + export / package checks /
  mora / payment count read due Dada notices; No dada never). 171/171, build clean, oxlint 364, jsdom Inicio test (2).
- NOT publishable: the student portal must be updated (SQL RPC whitelist + client) and validated first.
- Before publishing (merge to `main` = automatic Production deploy): repair the Supabase migration history, update the
  student portal RPC + client to read notices (filtered per authorized student), validate the portal, controlled test on
  an authorized TEST account, explicit authorization. Stage 2.2 not started.

# Previous step — BUG-AGENDA-05 stage 2.0: attendance read in each slot's own class (branch `fix/agenda-edit-scope`)

- Committed as `f879be2` and pushed to `origin/fix/agenda-edit-scope` (2026-11-21); not merged, not deployed. On top of `7402d18`: `src/schedule/attendanceRead.js` (single
  reading: explicit attendance of that class and date -> [2.1 notice] -> nothing), fixed `resolveSlotGiven`, reader,
  history rows, `isComboClosed`, `PagoModal`. No notices, overrides, guests, recoveries, Reprogramar change, SQL or
  portal change. Details: `docs/BUGS.md` stage 2.0.
- Verified: `npm test` 151/151; snapshot unchanged; build clean; oxlint 364; harness unchanged + new jsdom PagoModal test;
  real account (read-only): 0 differences, no student with two classes on one day.
- Follow-up committed as `5201fbc` and pushed (2026-11-21); not merged, not deployed: (1) rows per combo + date with `comboIndex`/`sourceClassId`
  and every consumer reading the row of its own class (Agenda chip + replacement detection, Mis Clases per class card,
  release readings); (2) the paused-dates extension reads the combo's own class. 156/156, build clean, oxlint 364,
  new jsdom Mis Clases test (passes here, fails on `72cf5d4`), snapshot changed only by the two added row fields.
  Details: BUGS.md stage 2.0.
- Next: stage 2.1 (advance notices) only with separate authorization.

# Previous step — BUG-AGENDA-05 / BUG-AGENDA-03 stage 1d: reading per-student slot moves (branch `fix/agenda-edit-scope`)

- Committed as `608532b` and pushed to `origin/fix/agenda-edit-scope` (2026-11-21); not merged, not deployed. On top of `eca0224`: `src/schedule/slotMoves.js` (read-only support for
  `combo.slotMoves`, validity rules, per-combo `used`, unused planner), reader overlay + `allClasses`, `handleAttendance`
  recount through `countUsedForCombo` (+ guests with a move into the class/date). Nothing writes slotMoves; no UI, SQL
  or portal change. Without slotMoves everything reads as before (snapshot, harness, 0 differences on real data).
- Verified: `npm test` 142/142; build clean; oxlint 364. Details and pending adaptations: `docs/BUGS.md` stage 1d.
- Next (each with separate authorization): writers (recovery UI, advance notice, extension), `isComboClosed` and the
  other direct `combo.dates` readers, Agenda guest cards and the portal RPC are later stages.

# Previous step — BUG-AGENDA-05 stage 1: shared slot reader (branch `fix/agenda-edit-scope`)

- Committed as `6848b19` and pushed to `origin/fix/agenda-edit-scope` (2026-11-21); not merged, not deployed.
  `src/schedule/slotStatus.js` (helpers moved verbatim +
  `createSlotReader`), consumers switched (Cobros rows, counters, Por dar, PagoModal status). No visible change:
  characterization snapshot identical, 128/128, build clean, oxlint 364, harness failure set unchanged, 0 differences
  on the account's 81 real slots (read-only). Divergent "given" rules left as they are (see BUGS.md stage 1).
- Next: stage 1d (dormant slotMoves + per-combo used recount) only with separate authorization; merge/publication of
  stages 0-1 only with explicit authorization (no recoveries enabled).

# Previous step — BUG-AGENDA-05 phase 1 + stage 0 (branch `fix/agenda-edit-scope`, from `main` `9a26124`)

- Committed as `5db25f9` (code + tests) and `81c3bf8` (docs); pushed to `origin/fix/agenda-edit-scope` 2026-11-21; not merged,
  not deployed.
  No SQL, no data written.
  - Phase 1: "Solo esta clase" refuses days/time/court/title/students and writes only the occurrences.
  - Stage 0: 0.1 dates regenerated from the selected date (or today), no invented past dates, temporary block when a
    weekday change would leave future combo/individual dates without a card; 0.2 a student with payments, paid months,
    attendance or class history cannot be removed (no combo is cut or deleted); 0.3 edits never carry card state, never
    run Pausar/Cancelar, and "A Todas" merges only series fields. Details: `docs/BUGS.md` → BUG-AGENDA-05.
- Verified: `npm test` 119/119; `vite build` clean; `oxlint` 364 (baseline).
- Browser (2026-11-21, owner logged in, "Clase test", nothing saved): refusals and messages OK, revisions unchanged (83/158).
- Combo weekday block verified in the real Agenda UI with synthetic TEST data in the local jsdom harness (5/5, mutation
  check fails as expected); no account data used. Not verified: any real save.
- Approved rules for later stages (2026-11-21): per-student attendance and balance; Ausente – No dada recoverable;
  recoveries linked to one pending slot, pending until explicit Presente / Ausente – Dada; no publication of recoveries
  before the student portal shows them. Stages 0 and 1 may be published separately after validation and explicit
  authorization. Not now: `slotMoves`, `resolveStudentSlot`, recoveries, SQL.
- Next: push/merge/publication of stage 0 only with explicit authorization; then stage 1 (shared slot reader, no visible change).
- The docs corrections from 2026-11-20 (branch merged/deployed statuses) are in the same uncommitted diff.

# Last closed task — Agenda: used, released dates, fused chains, add a day (branch `fix/combo-used-release-date`)

- Branch from `main` `79ea17c`; no SQL, no migration. Integrated: `main` fast-forwarded to `9a26124` (= the
  branch tip; the merge date was not recorded) and reported deployed to Production by Vercel's automatic
  deployment. Check on 2026-11-20 (read-only): `app.izicoach.app` serves `assets/index-B3tA1xVw.js`, which
  contains "Agregar día al combo", "Separar clases fusionadas" and the BUG-CHAT-03 group notice; the Vercel
  deployment record itself was not checked (CLI token not authorized). No Production smoke of these features yet.
  - `ca54ba0`: BUG-COMBO-01 (`used` by original date) and BUG-AGENDA-04 (release of a single-hop reprogrammed
    original date; renewal from it in Agenda and Cobros).
  - `070c582`: BUG-AGENDA-03 prevention (no reprogramming onto a date that would fuse two classes) and the
    "Separar clases fusionadas" repair in Detalles de Pagos (preview + confirmation, class row only, audit record).
  - `c5a0fa0`: pause/resume checks made precise (only this class and its students, only the involved dates, a
    planned resume only if it could take a freed date), dated messages.
  - `eb303e5`: FEATURE-AGENDA-01 "Agregar día al combo" — validated locally by the owner with a test coach account.
- Real case (Pato Ojeda): classes 3 and 7 fused on 02/10; the owner ran "Separar clases fusionadas" from localhost
  on 2026-10-25 (result OK: class 3 28/09→02/10, class 7 12/10→19/10, 26/10 freed). Owner's follow-up: register
  the 19/10 attendance and renew from 26/10 in Cobros (not confirmed here).
- Verified on `eb303e5`: `npm test` 92/92; `vite build` clean; `oxlint` 364 = main. Details: `docs/BUGS.md`.
- Pending, not implemented: BUG-AGENDA-05 (Editar clase "Solo esta clase" changes the whole class; a weekday
  change leaves the combo behind and drops past dates from the Agenda) — postponed by the owner.
- Still to do by the owner on Production (test fixtures only): a smoke of "Agregar día al combo", the
  fused-chain prevention and "Separar clases fusionadas"; Pato Ojeda's 19/10 attendance and renewal from 26/10.
- The branch `fix/combo-used-release-date` is fully in `main`; it can be deleted (separate authorization).

# Previous task — account isolation (device storage), closed

- Branch `fix/iso-device-storage` (from `main` `c241570`): BUG-ISO-01 (Chat groups per coach)
  and BUG-ISO-02 (legacy local copies: writes removed, `clearLegacyBusinessCaches()`
  implemented but not called). Details: `docs/BUGS.md`.
- Owner's manual check on the Mac (2026-10-25, `localhost:5173`, branch at `83df8a5`):
  - R1 validated: each coach's groups are stored under `izi_chat_groups:<coach uuid>` (two
    test coaches, two different keys); they survive logout/login; coach B never sees coach A's
    group and A sees only its own. (An earlier failed test ran `validate/cobros-01-02`, the old
    code.)
  - R2 validated: `izi_groups` is no longer written. Code check (2026-10-25, `c35da97`):
    in the production bundle the six legacy keys (`izi_students`, `izi_classes`, `izi_courts`,
    `izi_packages`, `izi_families`, `izi_expenses`) appear only in the preserved-keys list; no
    write and no read uses them (the old files `src/1App.jsx`, `6.jsx`, `7.jsx`,
    `8_funcional1.jsx`, `izicoach.jsx` still mention them but are not imported or bundled).
    Browser check on the Mac (2026-10-25, `c35da97`, read-only console snapshot + write
    watcher, nothing deleted): none of the six keys nor `izi_groups` existed before; after
    browsing Alumnos/Agenda/Cobros/Finanzas/Chat with coach A, logout and the same with coach
    B, all seven still do not exist. R2 validated for loading, browsing and logout/login; data
    edits were not exercised (Production accounts) and are covered by the code check and
    `localCaches.test.js`.
- Chat improvement (`c35da97`, pushed to the branch for validation): group chats show
  "N integrantes · Ver" in the header; "Ver" opens the member names in selection order (a
  deleted student reads "Alumno no disponible") with a close button; if saving the group on
  the device fails, the coach is warned on the confirm screen and the group is not added.
  Individual chats and the per-coach isolation are unchanged. Helper `src/chat/groupMembers.js`.
  Validated by the owner on the Mac (2026-10-25, `localhost:5173`).
- BUG-CHAT-03 mitigated (option D, `a0ffa53`): group chats hide the text field,
  send and 📢 buttons and show "El envío a grupos todavía no está disponible. Podés escribirle a
  cada alumno desde su chat individual."; no message query, Realtime subscription or
  mark-as-read call is made with a group id. Group creation, per-coach storage and members view
  kept; individual chats unchanged. No SQL. Future option (not implemented): broadcast to the
  members' individual chats (details in `docs/BUGS.md`). Validated by the owner on the Mac
  (2026-10-25, `localhost:5173`): group chat shows the notice with no input, send or 📢 button;
  members view works; individual chats unchanged.
- Closed 2026-10-25: `main` fast-forwarded to `79ea17c` and deployed by Vercel (Production success);
  no SQL, migration or data cleanup; R4 and the outbox untouched.
- Verified on the branch vs `main` `c241570`: `npm test` 41/41 (main 15/15); `vite build` clean
  on both; `oxlint` 364 problems on both, same warnings (no new one).
- Open risks (in Production since `79ea17c`):
  - Chat groups remain device-local (not in Supabase): another device or browser, or cleared
    site data, shows no groups. Same as before.
  - Existing `izi_groups` on a device: a group is adopted only if every member is one of the
    coach's current students; a group with a deleted or foreign member stays hidden (kept,
    not deleted). Adoption runs when Chat opens: if the students list is still empty then,
    it waits for the next opening.
  - Group messages: sending is disabled (BUG-CHAT-03, option D); a coach who used groups loses
    nothing that worked, but cannot message a group until a broadcast is decided.
  - Individual `send` still ignores insert errors (separate, not changed).
  - The six legacy caches stay on devices that have them (not read, not removed) until
    `clearLegacyBusinessCaches()` is authorized.
  - Server-side identity check (R4) and outbox isolation tests are not done.
  - No SQL in this branch; do not run any migration while the migration history is out of
    sync (see below).
- Production RLS/grants/functions/trigger verified read-only (2026-10-25): they match the
  repository. Difference: `supabase_migrations.schema_migrations` stops at `20260915120000`
  although the effects of `20260929230000`, `20260930120000`, `20260930150000` and
  `20261001120000` are present (applied manually). Reconcile the history (migration repair)
  before any new migration — separate step, owner's authorization.
- Next, each separately authorized: outbox isolation tests (coachData with a mocked Supabase),
  the migration history repair, a separate Supabase test project (D5), R4 (CAS with
  `p_expected_coach_id`: SQL first, then client), and calling `clearLegacyBusinessCaches()`.
- BUG-CHAT-03: mitigated by option D; real group messages (broadcast) pending a product decision.

# Previous state

## 1. Last closed task — Cobros bugs (2026-10-24)

- BUG-COBROS-01 (Detalles de Pagos stepper blocked at 0) and BUG-COBROS-02 (rescheduled dates
  showing two badges, plus the approved visual adjustment: "Reprogramada" in the class-state
  column, in the app's existing orange) are in `main` at `83740a4` (fast-forward from
  `15b572d`) and deployed to Production by Vercel's automatic deployment (success).
- Verified on `main` before the push: `npm test` 15/15; `vite build` clean; `oxlint` 366 =
  previous `main`, no new warning. Details: `docs/BUGS.md` → BUG-COBROS-01, BUG-COBROS-02.
- Owner's local validation approved. Still to do by the owner on Production: check Alexia
  Monzon and Pato Ojeda in Cobros and in the Student Portal, and Alexia's real payment
  (expected after paying the 10: No pagadas 0, Pagadas 10, Realizadas 10).
- The branches `fix/cobros-stepper-no-calendar`, `fix/cobros-reprog-badges`,
  `validate/cobros-01-02` and `fix/iso-device-storage` remain on `origin` and are already in
  `main`; they can be deleted.

## 2. Open items

- BUG-AGENDA-05 (Editar clase "Solo esta clase" changes the whole class; a weekday change leaves
  the combo behind and drops past dates from the Agenda): diagnosed, three corrections proposed
  in `docs/BUGS.md`, not implemented; postponed by the owner.
- BUG-AGENDA-03 (rescheduling another class of the same series into a vacated original date
  merges both classes): prevention and the "Separar clases fusionadas" repair are in `main`
  (`070c582`). The full fix (solution B: slot identity = original date, explicit reschedule
  `path` per slot, staged rollout behind a coach allowlist) is planned and waits for the
  owner's decisions before Stage 0. Separate branch; not implemented.
- BUG-ACCOUNT-01 … 04 (`docs/BUGS.md`): pending, on hold for the PaymentCard presentation
  decision.
- `PagoModal` reads the weekly calendar from `myClasses[0]` only; projections/renewals for
  students with several classes may be affected. Separate task.
- Next: keep identifying IziCoach bugs to fix before publishing a new version.
