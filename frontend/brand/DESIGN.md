# Verdict design system

This is the art direction for everything Verdict shows: the landing page, the brand sheet and the app. The values live in `tokens.css`, the fonts in `fonts.ts` and the mark in `mark.ts` and the SVG files beside it. Change a value there, not in a page.

## Point of view

**Subject.** Verdict runs conditional-token markets on Cardano. One unit of collateral becomes one YES and one NO. A resolver proposes the answer and a public challenge window follows, in which the market's guardian can veto it (on markets whose guardian is the dispute script, any holder can, by locking a bond). Unless vetoed, the result becomes final when the window closes. The winning side then redeems for the whole unit.

**Audience.** Cardano DeFi builders and traders, and judges who read like auditors.

**The page's one job.** Make that mechanism click at a glance, then hand the visitor the live markets.

**The world we borrow from.** Rulings and seals. Bronze dies that strike tokens (minting). Ledgers and records. Proposals, windows and bonds. It is not a casino, a trading terminal, or a neon crypto site.

**Concept: "Sealed."** A verdict is a seal. Our seal is a bronze die embossed with the mark. Splitting it into two pieces is minting a YES and a NO, and the winning piece made whole again is redemption.

**Signature: the seam.** The one loud thing is a 3D bronze seal you can split by dragging its seam. The two pieces resize to the price you set, and the YES and NO prices always add up to one unit. That sum is the protocol's invariant. Everything else stays quiet: ink, vellum, hairlines and type.

**The one aesthetic risk.** Real-time WebGL bronze in a DeFi product. It has to look like a museum object, not a game asset.

## Colour

| Token | Chamber (dark, default) | Vellum (light) | Use |
|---|---|---|---|
| `--ink` | #0E0D0B | #F2ECDF | page ground |
| `--chamber` / `--chamber-2` | #171512 / #1E1B17 | #FBF8F1 / #F6F1E6 | raised surfaces (cards, inputs) |
| `--rule` | #2B2823 | #DDD4C3 | hairlines: structure only |
| `--edge` | #746C60 | #857B69 | borders of controls (≥ 3:1) |
| `--vellum` | #EEE7D8 | #1A1814 | primary text |
| `--ash` | #9D9587 | #5F584C | secondary text, labels |
| `--verdigris` | #43B3AE | #1F6E6A | **the one accent** |
| `--ochre` | #D9A441 | #8A5A00 | warning, challenge window |
| `--cinnabar` | #E5634D | #B3361F | error, dispute |

Rules:
- **Verdigris** is the patina of bronze seals and the echo of "verd-". It means one of four things: a link, keyboard focus, the primary action on a screen, or the YES side of the seam. It is never a decorative fill, a background wash behind text blocks, or a gradient.
- **Ochre and cinnabar** are status pigments. They appear only where something needs attention (a challenge window running, a dispute, an error), as text, a 1px border or a 12% wash. They never appear as a brand colour.
- **Bronze** #A9824E and **patina** #3E8C78 exist only in the 3D scene and illustrations.
- **Film.** A static grain (`--grain`) sits over the page at about 4% (`body::after`, fixed, `pointer-events: none`). No animated noise, and no gradient meshes. One soft radial vignette behind the seal on the landing is the only gradient.
- Every text pair is ≥ 5:1 in both themes, measured. If you add a pair, measure it.

## Type

Three faces, each in its own voice. All are OFL and self-hosted.

| Role | Face | Voice | Where |
|---|---|---|---|
| Display | **Bodoni Moda** (variable: opsz, wght 400–900, italic) | the ruling | the landing's thesis line and chapter titles; app page titles (h1); a market's question (the case name) |
| Body | **Public Sans** (variable 400–700) | the public record: neutral, institutional | all running text, buttons, nav, form labels |
| Utility | **IBM Plex Mono** 400/500 | the ledger | numbers, prices, hashes, times, counts (`font-variant-numeric: tabular-nums`); small labels in upper case |

Scale (from `tokens.css`):
- `--step-5`: hero, line-height 0.92, tracking −0.025em, weight 460, opsz 96.
- `--step-4`: section and chapter titles, line-height 1.0, tracking −0.02em.
- `--step-3`: app h1, line-height 1.05.
- `--step-2` / `--step-1`: market question titles and sub-titles, line-height 1.15.
- `--step-0`: body, line-height 1.6. Running text is limited to `--measure` (62ch).
- `--step--1`: secondary text. `--step--2`: mono labels in upper case, tracking +0.1em, weight 500, colour `--ash`.

Rules:
- Bodoni's hairlines are its engraving. Set it at opsz 72–96 for anything above 1.4rem, and never below 1.1rem. Never set it in all caps and never letter-space it.
- Italic Bodoni marks an outcome or the brand word: *Yes.* *No.* *Void.* *verdict.* Use one italic per heading at most.
- Use mono only for data and labels. A sentence in mono is a mistake.
- Numbers in tables and stats are right-aligned in mono and tabular.

## The mark

The mark is a seal split by a V-shaped seam into two pieces: the pair a unit becomes. The wedge carries the accent.
- **Files:** `mark-on-dark.svg`, `mark-on-light.svg`, `mark-mono.svg` (`currentColor`) and `favicon.svg` (switches with the system theme). `mark.ts` holds the paths for inline use, with the seam as a 4-unit mask on a 64-unit square.
- **Wordmark:** "Verdict" set in Bodoni Moda italic, weight 500, opsz 96, tracking −0.01em, beside the mark. The gap between them is 0.35 × the mark's height, and the wordmark's cap height is 0.62 × the mark's height.
- **Clear space:** half the mark's width on every side. Minimum size is 16 px for the mark and 72 px for the lockup.
- **Don't:** recolour the wedge in anything but verdigris or the mono colour; add a container, shadow or gradient; rotate it; or use the wordmark without the mark at sizes under 24 px.

## Layout

- A 12-column grid, max width 1320 px, gutters `--gutter`. Pages are left-aligned: the eye reads a record, not a poster. Break the grid in one place per page at most (on the landing, the seal stage overlaps the headline).
- Surfaces are documents: `--chamber` fill, `--hairline` border, `--radius` 3 px, and no shadow in dark (a whisper in light). Cards are separated by space, not boxes inside boxes.
- Section heads: a mono label (`--step--2`, upper case, `--ash`) above a Bodoni or body heading, with a hairline above the section.
- Number things only when they are a true sequence. The market lifecycle (01 Lock, 02 Trade, 03 Resolve, 04 Settle) is one; a list of features is not.
- Phones are designed, not shrunk. At 375 px the grid is one column with 20 px gutters, the seal sits above the copy at 72vw, hit targets are at least 44 px, and nothing scrolls sideways. The app header must stay one row (76 px or less) with a connected wallet.

## Components (app)

- **Buttons:**
  - *Primary:* verdigris fill, `--verdigris-ink` text, weight 600, radius 3 px, padding 0.7em 1.1em.
  - *Secondary:* transparent with a 1px `--edge` border and vellum text.
  - *Quiet:* text only, underlined on hover.
  - All buttons press to `scale(0.97)` over `--dur-press`.
  - A primary click runs one "strike": a narrow light band crosses the button once, as a transform on a pseudo-element, over 500 ms with `--ease-out`.
  - Disabled buttons are `--ash` text on `--chamber-2`, never just faded.
- **Phase stamps** (Trading, Closed, Challenge window, Disputed, Final · Yes, Timed out, Expired): mono, upper case, `--step--2`, a 1px border and text in the phase pigment, radius 2 px, padding 0.2em 0.5em. The pigments are:
  - Trading: verdigris.
  - Challenge: ochre.
  - Disputed: cinnabar.
  - Final: vellum.
  - Closed, Timed out and Expired: ash.
  
  They read as rubber stamps on a docket.
- **Tags** (DAO, Attestors): mono, upper case, `--ash` with a 1px `--rule` border.
- **The seam bar** (implied YES):
  - A 4 px bar. The YES part is verdigris and the NO part is `--rule`, with a 2 px `--ink` gap at the split.
  - Beside it, mono: `YES 35%`.
  - When the bar has no price it is all `--rule`, with "—" and the existing explanation as its title.
- **Inputs:** `--chamber-2` fill, 1px `--edge` border, radius 3 px, vellum text, with a mono suffix for units ("tUSD"). Focus is a 2 px verdigris outline at a 2 px offset; the border is not recoloured.
- **Tabs:** body weight 500, `--ash`. The active tab is vellum, with a 2 px verdigris indicator that slides between tabs (transform only, `--dur-hover`, `--ease-inout`).
- **Tables:** hairline rows, mono numbers right-aligned, header labels as mono labels. No zebra stripes.
- **Order book:** mono ladder. Bids sit on a `--verdigris-wash` depth bar and asks on a neutral vellum 8% wash. Asks are not red: red means error here.
- **Notices (toasts):** chamber surface with a hairline border and a 2 px left rule in the status pigment.
  - When "Confirmed in a block" arrives, the mark stamps onto the notice: it goes from scale 1.5 and rotate −14° at opacity 0 to rest, over 450 ms with `--ease-out`, followed by one 2 px settle.
  - This is the app's single celebratory moment.
- **Modals:** chamber with a hairline border, radius 6 px. They enter from `scale(0.98)` with a fade over `--dur-hover`. The backdrop is ink at 70%.
- **Focus:** every interactive element shows a 2 px verdigris outline at a 2 px offset on `:focus-visible`. Never remove it.

## Motion

One choreographed moment per surface. Everything else holds still.

| Where | Moment | Values |
|---|---|---|
| Landing load | The seal rises out of the dark; the headline reveals line by line inside masks; then the lede, then the actions | 1200 ms, `--ease-out`, stagger 80 ms; text `translateY(100%)` → 0 inside `overflow: hidden` lines |
| Landing scroll | One pinned scene of four chapters (below) | driven by scroll progress through Lenis (lerp 0.1); no scroll-jacking: the page always scrolls at the visitor's pace |
| App route change | View Transitions: the old main fades out and the new main rises 12 px into place; the header does not move | 450 ms `--ease-out`; a market's question is a shared element from list row to page title |
| Landing → app | Cross-document view transition; the app's boot screen shows the same mark | `@view-transition { navigation: auto; }` in both documents |
| Press | `scale(0.97)` | 120 ms |
| Hover | colour or underline only; a row may shift 2 px | 240 ms |
| Confirmation | the mark stamps onto the notice | 450 ms |

Rules:
- Animate `transform` and `opacity` only, at 60 fps. Each reveal plays once, when it is about 85% into the viewport.
- **Reduced motion:** no smooth scroll and no pinning. Chapters are stacked and appear with a 200 ms opacity fade. No view-transition animation and no strike. The stamp becomes a fade. The 3D seal is replaced by its still poster.
- Ambient loops are allowed in two places only: the landing seal's slow idle turn and the boot screen's seam. Both are linear or sine, and both stop when off screen.

## The landing page

**Route.** `/` (its own small build). The app lives at `/app/`. A head script sends old `/#/…` links to `/app/#/…` before paint.

**Structure** (one column of record and one stage; hairlines between sections):

1. **Header.** Mark and wordmark (links to `/`); Markets (`/app/#/`), How it settles (`#settle`), Protocol (`/app/#/protocol`), Attacks (`/app/#/attacks`); and the primary action "Open the markets" (`/app/#/`). The header is transparent over the hero and becomes an ink bar with a hairline after the visitor scrolls 40 px. Below 1024 px the links move into a Menu dialog; below 480 px the primary action moves there too, so the bar keeps one row.
2. **Hero** (100svh):
   - **Eyebrow** (mono label), built from committed data: `PREPROD · {n} STAGED MARKETS · 3 WAYS TO RESOLVE · NOT AUDITED`, where n counts the distinct markets in the stage records (`deployments/preprod.stage.json` and `preprod.dispute-demo.json`: the staged markets and staged disputes of `docs/preprod-evidence.md`). A bare "{n} markets" would undercount: more markets were opened on preprod than the stage records list (the keeper, DAO and attestor runs in `docs/preprod-evidence.md`, among others).
   - **Headline** (Bodoni, `--step-5`), three lines: "One unit." / "Two answers." / "One *verdict*."
   - **Lede:** "A market asks a yes-or-no question. Lock 1 tUSD and you hold one YES and one NO. When the answer is final, the winning token redeems for the whole unit." (The app's Create page opens ADA/USD threshold markets only, so the lede does not invite visitors to ask about "the world"; and a winning token redeems once the answer is final, not when it is proposed.)
   - **The seal** is on the right, overlapping columns 6–12. Under it is the readout (mono): `YES 0.35 · NO 0.65 · together 1.00 tUSD` with the hint "Drag the seam".
   - **Actions:** "Open the markets" (primary) and "See how a market settles" (quiet, with ↓, links to `#settle`).
3. **How it settles** (`#settle`): a pinned stage on the right and four chapters scrolling on the left. Each chapter has a mono numeral, a Bodoni title, two or three lines of body, and one mono fact line:
   - **01 Lock: "One unit becomes a pair."** Lock one unit of collateral in the market's pool, plus a small mint fee, and you receive one YES and one NO. Hand both back at any time before the claim deadline and the pool returns the unit. Fact: `mint · 1 tUSD → 1 YES + 1 NO` (spec §1: a mint locks the unit plus the mint fee.)
   - **02 Trade: "The price is the seam."** YES and NO are ordinary native tokens, traded on Verdict's own order book or anywhere tokens trade. A pair always burns back for one unit, so their prices add up to about one unit, and the YES price reads as the market's chance of Yes. To buy YES, the app compares the asks with minting a pair and selling the NO, and builds the cheaper in one transaction. Fact: `YES 0.35 + NO 0.65 = 1 tUSD` (Nothing enforces the sum: arbitrage keeps it near one unit. The buy route is the SDK's `buyParts`: the asks, or minting sets and selling the other side into its bids.)
   - **03 Resolve: "A proposal, then a window."** After the event, the market's resolver proposes the answer: a key, a DAO poll of stakers, or a 3-of-5 attestor group signing together. Inside the challenge window the market's guardian can veto it. On new markets anyone can, by locking a 50 tADA bond, and an arbiter decides. Fact: `propose → challenge window → final` (Only markets whose guardian is the `dispute` script take bonds: on preprod, the markets created since the committee made it the guardian. The group size and the bond are read from the committed records at build time.)
   - **04 Settle: "The winning half is made whole."** If nobody vetoes, the answer is final when the window closes, by time alone: no transaction is needed. Each winning token redeems for the full unit and the other side pays nothing. If the market resolves Void, or nobody proposes before the timeout, every token pays half. Fact: `YES → 1 tUSD · NO → 0 · Void → ½ each` (A vetoed proposal is not final by time; Void is a resolver's or guardian's answer, and a timeout without a proposal also pays half.)
4. **Three ways to decide:** three plain columns: a resolver key (on the ADA/USD markets, a keeper that attaches the Kraken and Coinbase closes as evidence, which the app fetches again in the browser), a DAO poll of stakers (a ContractsLibrary poll whose options are the market's three answers), and a 3-of-5 attestor group (one BLS signature, checked on chain with one pairing and again in the browser). Below them is one line on open disputes: on markets whose guardian is the dispute script, anyone can veto a proposal by locking a bond, and an arbiter decides. An overturned proposal returns the bond; a confirmed one sends it to the Cardano treasury, less a 2 ADA tip for the settler (spec DB3).
5. **Built on the tools:** cardano-init's scaffold, ContractsLibrary v0.2.0 (name exactly the modules used, from the README), Aiken and Mesh. One sentence each, linking to the repository.
6. **Checked in public:**
   - Two large mono numbers read from the committed reports at build time: `{433} validator tests`, `{47} attack transactions refused` (counted from `reports/attacks/` with the same parser as the app's Attacks page).
   - One short paragraph: the validator tests come in pairs (a valid transaction accepted, then single-field changes to it rejected), each refused transaction is listed with its attack, rule and script, and CI rebuilds the report and fails if it differs from the committed copy.
   - "See every attack" links to `/app/#/attacks`.
   - The line "The author's own review, not an audit."
7. **Live on preprod:** three markets from the stage record (the question in Bodoni, phase and dates in mono), each linking to `/app/#/market/{id}` for its live price, followed by "Open the markets".
8. **Footer:** mark; "Verdict · conditional-token markets on Cardano · preprod"; links to the repository, the brand sheet (`/brand`), Protocol and Attacks; and "Experimental. Not audited. tUSD is a test asset with no value."

### The 3D seal

- **Object.** A bronze disc (radius 1, thickness 0.18, bevel 0.03).
  - **Face:** the mark's V seam pressed into it, as a groove from a canvas-drawn height or normal map.
  - **Rim:** a ring of engraved microtext between 0.86r and 0.95r, reading "LOCK ONE UNIT · MINT ONE YES AND ONE NO · THE WINNING SIDE REDEEMS THE WHOLE ·".
- **Material.** `MeshPhysicalMaterial`, colour `--bronze`, metalness 1, roughness about 0.3, raised areas polished. Patina (`--patina`) settles in the recesses (groove and microtext) through a procedural colour map. Light comes from `RoomEnvironment` through PMREM, plus one warm key light and one cool rim light. No HDR file is downloaded.
- **The split.**
  - The disc is two extruded pieces divided by a straight chord. The YES piece has exactly a fraction *p* of the face area: solve the chord offset by bisection on the circular-segment area.
  - Pieces separate along the chord's normal: 0 when whole, about 0.12 when open.
  - The pieces are labelled by HTML overlays positioned from the 3D projection, not by 3D text.
- **Hero.**
  - The seal is shown at three-quarters, with a slow idle sway (±8° yaw, sine, about 9 s) and a 0.02 bob.
  - Dragging horizontally on the stage moves *p* within 0.05–0.95.
  - A visually hidden `<input type="range">` labelled "YES price" drives the same value from the keyboard (arrows ±0.01, Page Up/Down ±0.10), and its `aria-valuetext` reads "YES 35 percent, NO 65 percent".
  - The readout updates live, and the sum always reads `1.00`.
- **The scene in #settle** (scroll progress 0 → 1 across the pinned stage):

  | Progress | Chapter | What happens |
  |---|---|---|
  | 0–0.25 | 01 Lock | The seal turns face-on and is struck: a 4% press and release at 0.18. The readout shows the unit. |
  | 0.25–0.5 | 02 Trade | The seam opens at p = 0.35, the pieces part, and the YES and NO labels with their prices appear. |
  | 0.5–0.75 | 03 Resolve | A thin verdigris ring draws around the pair (the challenge window), and a small bronze bond disc settles beside it. |
  | 0.75–1 | 04 Settle | The NO piece sinks and fades, and the YES piece grows back to the whole seal (p → 1). The ring closes. The Void footnote appears: "Void: both pieces pay ½." |

- **Performance.** Render on demand: the idle sway runs only while the hero is visible, and the scene runs only while #settle is visible. Pause in hidden tabs. Device pixel ratio is min(dpr, 2), dropping to 1.5 if frames run long. Throttle geometry rebuilds to one per frame. The landing's JS is under 250 KB gzipped.
- **Fallback.** Without WebGL, or with reduced motion, show the seal's still poster (pre-rendered from the scene into `landing/public/`), and leave the chapters as plain stacked sections. The drag readout still works through the range input.

## Copy

- Write from the visitor's side, in plain verbs and sentence case. Be specific ("Lock 1 tUSD") rather than clever.
- Say what is true and no more. The code is not audited, tUSD is a test asset with no value, and everything runs on preprod. No superlatives, no claims of priority, and nothing a casino would say.

## Quality floor

Check every page before calling it done:
- It works at 375 px, 768 px, 1280 px and 1440 px, in light and dark (app) or dark (landing).
- Semantic landmarks and headings are in order. Tab order is logical, and focus is always visible.
- `prefers-reduced-motion` is fully honoured.
- No layout shift on load: fonts have metric fallbacks, and images and canvases have fixed dimensions. Images are lazy, except the hero.
- No console errors. Contrast meets the table above.
- One signature moment per surface, and nothing decorative that does not serve the subject. Before shipping, take one thing off.
