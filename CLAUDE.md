# CLAUDE.md

## ⚠️ CRITICAL: TypeScript Source Files

**NEVER edit compiled JavaScript files!**

- ✅ Edit TypeScript sources in `/public/js/**/*.ts`
- ❌ NEVER edit compiled files in `/public/js/**/*.js`
- ✅ Run `npm run build:frontend` after editing TypeScript
- ✅ Use `npm run watch:frontend` for auto-recompilation

## Common Commands

```bash
# Frontend (after editing .ts files)
npm run build:frontend      # Compile TypeScript
npm run watch:frontend      # Auto-compile on changes

# Backend (Firebase Functions)
cd functions && npm run serve    # Local emulator
firebase deploy --only functions # Deploy functions
firebase deploy                  # Deploy all

# Checks (esbuild does NOT typecheck; run these before you believe a change)
npm run check                    # design-system drift check + typecheck + i18n validate + i18n tests
npm run sync:design-system       # copy design-system.css + css-snapshot.mjs from ../wildcat-design-system
npm run typecheck:frontend       # tsc over public/tsconfig.json
npm run i18n:extract             # re-annotate the HTML, regenerate en catalogs
npm run i18n:validate            # every catalog, every referenced key

# CSS (see the CSS Architecture section)
npm run css:baseline             # snapshot computed styles before a CSS change
npm run css:check                # diff against the baseline after it
```

## Project Overview

WildcatTTS TTS bot management web application with:

- **Frontend**: Static site in `/public/` with TypeScript sources
  - Main pages: `index.html`, `dashboard.html`, `auth-complete.html`, `auth-error.html`
  - TypeScript compiles to JavaScript (edit `.ts` only!)

- **Backend**: `/functions/index.ts` (compiled to `functions/lib/index.js`, with routes in `functions/src/`) - Express.js app as Cloud Function (Node.js 24)
  - JWT sessions + Twitch OAuth with token refresh, or AltStream sign-in with a bot token
  - Routes: `/auth/*`, `/api/bot/*`, `/api/auth/*`

- **Database**: Firestore collections
  - `managedChannels` - Bot status, OAuth tokens (managed by this app)
  - `ttsChannelConfigs` - TTS settings (managed by main TTS app)
  - Both are keyed by the broadcaster's ID: the Twitch user ID, or `as:<id>` for an AltStream channel

## CSS Architecture (shared with chatsage-web-ui)

Sister project: **chatsage-web-ui** (WildcatSage) shares the same design system
and the same Post-Industrial theme. Bootstrap is **not loaded** (neither its CSS
nor its JS; toasts and dialogs are hand-rolled, and the tabs use the shared
`wc-tabs.js`). The `.btn`, `.card`,
`.form-*`, `.row`, `.mb-*` class names in the markup are Bootstrap naming only.
Stylesheets are bundled by `scripts/build-frontend.js` into
`public/css/app.min.css` in this order:

| Layer | File | Role |
|-------|------|------|
| 1 | `public/css/reset.css` | normalize |
| 2 | `public/css/base.css` | the element and component bases Bootstrap used to supply (headings, buttons, cards, lists, fields, tabs, toasts), in Bootstrap's values |
| 3 | `public/css/custom.css` | theme: tokens, Post-Industrial look, component re-theming |
| 4 | `public/css/design-system.css` | **shared** Wildcat design system: `--wc-*` tokens, `wc-*` components, utility shim (section 14) |
| 5 | `public/css/chatvibes-specific.css` | app layer: markup only WildcatTTS has (dashboard container, loading overlay) |

Rules:

- **`design-system.css` is a synced copy; its source is the sibling repo
  `../wildcat-design-system`.** Do not edit the copy here. Edit the source,
  then run `npm run sync:design-system` in this repo and in
  `../chatsage-web-ui` (it also syncs `public/js/vendor/wc-tabs.js` and
  `scripts/css-snapshot.mjs`), and verify
  each with `npm run css:check`. `npm run check` fails while a copy has
  drifted. Rules for markup only this app has go in `chatvibes-specific.css`.
  A settings section is the same markup in both apps: `.card.wc-card >
  .card-header > h2.wc-card-title` then `.card-body` holding a `p.wc-card-desc`
  lead and the row stacks.
- `!important` is reserved for the utility shim, the `[hidden]` rule, and the
  colour rules in the shared file that must beat a `.text-*` utility (all
  documented inline). Do not add more.
- Edit source CSS, then `npm run build:frontend`; `app.min.css` and its map are
  committed.
- Verifying a CSS change: `npm run css:baseline` on a clean checkout, then
  `npm run css:check` after the change (exit 1 on any difference). The script,
  `scripts/css-snapshot.mjs` (Playwright; `npx playwright install
  chromium-headless-shell` once on a fresh machine), rebuilds the bundle, serves
  `public/`, loads every page in `scripts/css-snapshot.config.json` at 1440px
  (above the `--wc-page-w` cap), 1100px and 400px in both themes (`dashboard.html?test` and `viewer-settings.html?test`
  render without auth), disables transitions, and records `getComputedStyle`
  for every element. Expect zero differences unless the change is meant to be
  visible; re-save the baseline when markup changes on purpose. `.css-baseline/`
  is not committed. The script is synced from `../wildcat-design-system` like
  the stylesheet; only the config is local.

## Code Style

- Use 2nd gen Cloud Functions patterns
- Handle Twitch API rate limiting in token refresh
- Bind the OAuth `state` to the browser with the one-use `__session` cookie set
  in `functions/src/auth/state.ts`. The cookie is not signed and needs no key.
  It holds an opaque nonce compared in constant time, plus the routing payload
  (`t`, `c`) that previously traveled in `state`. A client can send any cookie,
  so do not put a value in the payload that grants access. The import flow
  puts a signed ticket (`k`) there, and the callback verifies the ticket again
  before it writes to a channel. The cookie must stay host-only with no
  `Domain`. Keep `CALLBACK_URL` on the Hosting origin so that the cookie
  returns. Firebase Hosting drops every cookie except `__session`.

## Platforms (Twitch and AltStream)

- `functions/src/services/platform.ts` is a hand mirror of `tts-twitch/src/lib/platform.js`. Change
  both together, and the other repos that use the same scheme. Twitch keys stay bare. AltStream keys
  have the prefix `as:`: channel document key `as:<id>`, channel name `as:<login>`, viewer ID
  `as:<id>`, and ignore-list key `altstream:<id>`. A `managedChannels` document carries `platform`
  and `platformUserId`, and `channelName` stays the bare login. Use `platformOf`, `withPlatform`,
  `stripPlatform`, `ignoreKey`, and `hasCapability`, not a test on the digits of an ID.
- The session JWT carries a `platform` claim only for AltStream. A token with no claim is Twitch.
  Only `auth/session.ts` signs a session. Each platform has an auth provider (`auth/providers.ts`).
- AltStream signs in at `POST /auth/altstream/token` (`auth/altstreamLogin.ts`) with a pasted bot
  token. The provider has AltStream look up the token. The token must not be revoked, and the owner
  of the channel must have the `broadcaster` role. A first sign-in needs the document
  `altstreamApprovals/{login}` (`tts-twitch/scripts/approve-altstream-channel.js` writes it). Then it
  creates `managedChannels/as:<id>`, deletes the approval, and seeds `ttsChannelConfigs`, all in one
  transaction. An approval works one time. To remove a channel, delete its `managedChannels`
  document. To let it in again, approve it again. The token goes to
  `users/{as:<id>}/private/altstream`. Never log it. The limits are 5 a minute for each IP and 20 a
  minute for the whole service.
- The viewer sign-in issues a session with `scope: "viewer"`. It skips the allow-list, so it must not
  manage a channel. `authorizeChannelAccess` refuses it, and each other streamer route has
  `requireBroadcasterSession` after `authenticateApiRequest`. The answer is `403` with
  `code: "broadcaster_session_required"`. Add `requireBroadcasterSession` to each new streamer route.
  The viewer routes (`/api/viewer/*`, `/api/auth/status`, `/api/shortlink`, `/api/tts/test`) accept
  both sessions.
- `/api/auth/status` returns `platform` and `capabilities`. For AltStream it also checks the stored
  token with AltStream (cached five minutes) and returns `credentialStatus`. The page shows what a
  platform has with `data-requires="<capability>"` and `data-platform-only` (`public/js/dashboard/platform.ts`).
- A route that needs a Twitch feature calls `platformUnsupported` (`api/utils.ts`). It answers 400, not 401
  or 403, with `code: "platform_unsupported"`, so the client does not sign the user out or read a mute.
  `services/settingCapabilities.ts` lists the settings that need a capability. The settings route and
  the Twitch import both use it.
- `POST /api/bot/add` and `/remove` for AltStream register or remove the proxy subscription (consumer
  `tts`) in `services/altstreamProxy.ts`. Add registers first, then sets `isActive`. Remove removes the
  subscription first. If the proxy refuses, the answer is 502 `altstream_proxy_failed` and `isActive` does
  not change. An AltStream channel picks its TTS reward in AltStream. The dashboard stores it as
  `altstreamTtsRewardId`.
- Import from Twitch (`POST /api/auth/twitch-import/start`, `services/twitchImport.ts`) copies a fixed list of
  `ttsChannelConfigs` fields (`IMPORT_FIELDS`) after the owner signs in with Twitch with no scopes. It never
  copies these: the OBS token, the ignore list, muted rewards, channel point rewards, viewer preferences,
  and the YouTube fields. It also skips a setting that needs a capability AltStream lacks. If the channel already has
  settings, the route answers 409 `import_needs_confirmation` until the body has `overwrite: true`.
- AltStream settings are `ALTSTREAM_API_BASE`, `ALTSTREAM_PROXY_URL`, and `ALTSTREAM_PROXY_ADMIN_SECRET`.
  The last one comes from the Secret Manager secret `altstream-proxy-admin-secret`, which
  `firebase.json` maps in `secretEnvironmentVariables`. Create that secret before you deploy. Without the
  URL or the secret, the proxy calls are skipped with a warning.

## Internationalization (`public/i18n/`, `public/js/common/i18n.ts`)

The dashboard ships in the 40 languages the TTS model supports. Catalogs are
generated at build time and committed; nothing is translated at runtime.

- **The English catalogs are generated from the markup, not hand-written.**
  `npm run i18n:extract` parses each page with parse5, splices `data-i18n`
  attributes into the *original source* at the reported offsets, and writes
  `public/i18n/<page>-en.json`. Splicing rather than re-serializing is what keeps
  the diff to the attributes actually added; a parse5 round-trip would reformat
  all six files. It is idempotent, so a page that already carries annotations
  keeps its keys.
- **`msg.*` and `err.*` are hand-authored and the extractor preserves them.**
  Everything else in a catalog is regenerated on every run, so do not hand-edit
  it — change the markup instead. `msg.*` is copy rendered from TypeScript, which
  has no element to hang an attribute on; `err.*` matches the API's error codes.
- **A key defined identically on more than one page is hoisted to `common`**, so
  the app bar and footer wording cannot drift between pages. The validator
  rejects a key that exists in both `common` and a page catalog: the page copy
  silently wins, so editing the common one would change nothing.
- **English is a layer under every locale, and a hit on it warns.** `t()` looks
  in the active locale, then in English, and logs the offending key the first
  time it has to. The layers are kept separate rather than merged precisely so
  that warning is possible: an English string substituted silently looks correct
  to whoever is testing in English and is wrong in the other thirty-nine. Both
  layers load up front — repairing on the first miss meant re-running
  `applyTranslations`, which overwrites whatever the page's modules have already
  rendered (on the sign-in error page it put the generic "Authentication failed"
  back over the "Login canceled" the module had just written).
- **A key missing from every layer renders as the key**, not as an English
  literal held at the call site — a call-site fallback makes a key that never
  reached the catalog look correct in English forever.
- **Structured API errors.** `apiError(res, status, code, prose, params?, extra?)`
  sends a stable `code` alongside the English `error`, and the client resolves it
  through `apiErrorMessage()` to `err.<code>`. The prose is the fallback, so an
  endpoint that has not been migrated degrades to English rather than to a bare
  key. `fetchWithAuth` resolves the code once, centrally, which is what gets the
  whole failure path out of English — but keep its `API Error: <status> ` prefix:
  `voice-preview.ts` and `displayError` strip it for display. To react to a
  status, test `error.status` on the `ApiError`, as `opt-out.ts` does for a
  moderator mute (403).
- **A validator whose message is composed returns a code, not prose.**
  `validateSay` in `services/pronunciation.ts` and
  `validateChannelPointsTestMessage` in `api/rewards.ts` both used to return
  sentence fragments that a caller spliced into a sentence it had already
  translated, producing output that switched language halfway. Apply the same
  rule to any new validator.
- **`i18n-format.ts` is a hand-port of the bot's `src/i18n/format.js`**, kept
  behaviourally identical so one translation script and one set of rules serve
  both repos. `tests/i18n-format.test.mjs` is what catches the port drifting;
  it transpiles the module with esbuild rather than adding a test runner.
- **RTL.** `i18n.ts` sets `dir` on `<html>` for `ar`, `he` and `fa`. The CSS uses
  logical properties (`padding-inline-start`, `inset-inline-end`,
  `border-inline-end`, `text-align: start`) so the layout mirrors. Physical
  `left`/`right` survives only where direction is genuinely irrelevant —
  full-viewport backgrounds, `left: 50%` centering, `left: 0; right: 0` pairs,
  and the spinner's rotating `border-right-color`.
- **Do not add a catch-all Hosting rewrite.** `firebase.json` rewrites only
  `/api/**`, `/auth/**` and `/s/**`, so a missing catalog returns a real 404 and
  `fetchJson` sees `res.ok === false`. Under a catch-all it would get `index.html`
  with a 200 instead, and the fallback would survive only by accident, on
  `response.json()` throwing. (That is exactly the shape wildcat-docs is in.)
- **The switcher reloads the page rather than re-applying in place.** Re-running
  the applier fixes the markup only; every string a module rendered from
  TypeScript would keep the old language until something redrew it, which for
  most of them is never. A reload is complete by construction and the choice
  survives it in `localStorage`.
- **The 40-language list has one source of truth**, `locales.json` in the bot
  repo, copied here by `npm run sync-constants` *there*. It is fetched at runtime
  rather than generated into a constant, and it is what fills both language
  pickers with endonyms — a Japanese streamer picks 日本語, not "Japanese".
- **Translation is a manual, paid, non-deterministic step and never runs in CI.**
  From the bot checkout:
  `node scripts/translate-catalogs.js --config ../chatvibes-web-ui/i18n.config.json`.
  It is incremental (a per-key hash of the English plus a global hash of the
  prompt), refuses to write a catalog that would fail validation, and flushes its
  bookkeeping after each catalog so a run killed partway through does not redo
  work already on disk. Expect to re-run it; Gemini returns sustained 503s under
  load. CI runs `npm run i18n:validate` over the committed result instead.
- **Markup that JavaScript overwrites needs translating twice.** `updateSidebarMeta`
  on both pages rewrote the sidebar readout with `'Auto'`, `'Automatic'`,
  `'On'`/`'Off'` and a capitalized raw enum value, putting English back over
  strings the applier had just translated. Anything written from TS into an
  element that also carries `data-i18n` has to go through `t()` — and a value
  rendered from an enum needs a key per member, not `charAt(0).toUpperCase()`.
- **Never branch on displayed text.** `readRenderedEntry` in `ignore-list.ts`
  decided provenance by comparing a badge's words to `'Opted out'`; translating
  the badge would have silently demoted every self opt-out to moderator in all
  39 other locales, making a viewer's own mute unremovable. It reads a data
  attribute now. The same rule killed the URL string-match in `bot.ts`.
- **The three auth/landing pages run from modules, not inline scripts.** An
  inline classic `<script>` cannot import, so its strings could not reach the
  catalogs — `auth-complete.ts`, `auth-error.ts` and `index-page.ts` exist for
  that reason, and the sign-in error copy a locked-out user reads is the most
  important text on the site to get right.
- **A brand name inside translatable markup carries `data-i18n-skip`.** The
  extractor then translates its siblings one by one instead of as a block. A
  block would carry the brand markup into every locale catalog, so changing the
  markup later (the lockup's `wildcat.chat` link, a new Quick link) would mean
  editing 40 catalogs, and until then the other 39 would put the old markup
  back.
- **Do not translate:** voice IDs and names, and brand names. The voice samples in
  `public/assets/voices/gemini/` are audio, and each voice says its phrase in its own
  language (`public/assets/voices/README.md`).
- The reward title and prompt placeholders in `dashboard.html` carry `data-i18n-skip`. They
  preview a default that is sent to Twitch in English, and Twitch shows it in its own UI.

## Written Documentation

All written documentation must pass through the Simple English skill: https://github.com/AminBlg/SimpleEnglish. Documentation includes docs pages, READMEs, `CLAUDE.md` files, help text in the UI, and commit messages.

1. Before you write documentation, read `skills/simple-english/SKILL.md` in that repository. If the skill is not installed, clone the repository first.
2. Write the English text, then translate it. A translation follows the English text and does not get its own rewrite.
3. Before you commit, lint the English text with `python3 evals/ste_lint.py --type descriptive <file>` from the skill repository. For steps, use `--type procedural`.
4. If the linter reports a violation, correct the text and lint it again.

The rules do not apply to code, identifiers, or the chat messages that the bot writes in its own voice. The skill does not cover brand writing, and those messages are brand writing.
