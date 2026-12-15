# Codex design system - components sheet

Status: written 2026-07-29 from a full audit of `src/lib/styles/` and
`src/lib/components/`; updated 2026-07-30 for the secondary surfaces pass
(the right pane's panel strip, the reading pages, one creation pattern) and
again for the public surfaces pass (the public shell, the landing figure).
This is the canonical reference for anyone (person or
agent) building a new page or changing an existing one. It says which
primitives are canon, which are legacy, and which patterns must not be
copied. When the code and this sheet disagree, fix one of them; do not let
them drift apart silently.

Companion documents: `design.md` (product intent and page semantics),
`design-pass-prompts.md` (the visual design pass briefs).

## The one-paragraph version

Use tokens for every colour, radius, and font. Wrap every page in one of the
four shells. Build controls from the canonical primitives below (`.btn`,
`.icon-btn`, `.field`/`.input`, `.popover`/`.menu-item`, `.seg`, `.badge`,
`.chip`, `.pill`, `.slider`, `.modal-panel`, `.empty-state`, `Icon.svelte`). Check all
three themes. Do not invent a new button skin, menu system, modal, or empty
state; the consolidation that removed the previous crop is described at the
end of this sheet.

## Tokens

Source of truth: `src/lib/styles/tokens.css`. Themes are selected by a
`data-theme` attribute on `<html>` (`dark`, `light`, `warm`), set before
first paint by an inline script in `src/app.html`. Density
(`data-density="compact"`) tightens `--row-h` and `--pane-pad`. The accent
is a user preference applied as an inline `--accent` on `<html>`.

Fonts:

- `--font-ui` (Hanken Grotesk) for all chrome.
- `--font-serif` (Spectral) for prose and display headings; the editor's
  content face is `--font-content`, which the user can switch.
- `--font-mono` (JetBrains Mono) for code and identifiers.

Type ramp, seven steps covering every chrome and prose size. Use a step
rather than a raw pixel value; the serif display sizes stay per-surface
decisions, because a story title is not a card title.

- `--text-micro` (11px) - segment counts, uppercase eyebrows.
- `--text-meta` (11.5px) - field hints, timestamps.
- `--text-sm` (12.5px) - small buttons, labels, secondary rows.
- `--text-base` (13.5px) - the default chrome size.
- `--text-lg` (15px) - modal titles, search fields.
- `--text-prose-sm` (14.5px) / `--text-prose` (19px) - reading surfaces.

Surfaces, from back to front:

- `--bg` - the page background.
- `--bg-elevated` - raised chrome: top bars, dropdowns, popovers.
- `--bg-panel` - the left and right sidebars.
- `--bg-card` - cards sitting on a surface.
- `--bg-canvas` - the prose canvas (editor centre column, reading views).
- `--bg-inset` - wells and recessed areas inside a surface.
- `--bg-hover` / `--bg-active` - interactive state fills; translucent so
  they work on any surface.

Text tiers: `--text` (primary), `--text-muted` (secondary), `--text-faint`
(tertiary and empty states). All three clear WCAG AA (4.5:1) on every solid
surface of their theme; `src/lib/styles/contrast.test.ts` enforces it, so a new value that
fails breaks the build. Borders: `--border` (default), `--border-strong`
(emphasis, scrollbar thumbs).

Accent family: `--accent` (the user's colour, for borders, focus rings,
dots and other non-text marks, where 3:1 is the bar), `--accent-fill` (any
accent fill that carries text: primary buttons, badges, chat bubbles,
initials avatars; the accent mixed 75% with black), `--accent-ink` (accent
as text or link colour; the same mix in light and warm, plain `--accent` in
dark), `--accent-contrast` (text on accent fills; use this, never `#fff`),
`--accent-soft` (selection, focus glow, soft fills), `--accent-line`
(focused borders). Never write `color: var(--accent)`: raw accent as text
falls under 4.5:1 on the light themes for every preset. `src/lib/contrast.ts`
mirrors the fill mix, and the account page warns when a custom accent still
leaves white text on the fill, or accent text on a light or dark surface,
under AA. The review owner colour is `--accent` like every other author
colour, darkened for text by `--ink-share` (its avatar tile takes
`--accent-fill`).

Assets and contrast:

- `--danger-fill` - the `.btn-danger` background: `--danger` in light and
  warm, darkened in dark so white text clears AA.
- `--danger-contrast` - text on a `--danger-fill` (`.btn-danger`). The
  danger twin of `--accent-contrast`; never write `#fff` on danger.
- `--status-final-ink`, `--status-draft-ink`, `--status-revised-ink`,
  `--danger-ink` - the status and danger colours as text (`.btn-accept`,
  `FormStatus`, error and "Saved." hints, warning icons and to-do counts), darkened in light
  and warm, the plain token in dark. Never write `color: var(--danger)` or
  `color: var(--status-*)`; the plain tokens are for dots, borders and fills.
- `--ink-share` - how much of a per-element colour survives when it is
  darkened for text: `color-mix(in oklab, var(--auth) var(--ink-share), black)`
  for review author colours (75% in light and warm, 100% in dark). Author
  colours under white text (avatars, the focused margin marker) mix to 65%
  in every theme. `contrast.test.ts` checks both against every category
  colour.
- `--on-color` - text and icons on any other solid colour tile: universe
  and story colours, author colours, category badges, swatches, the toggle
  knob. Never write `#fff` on a user-chosen colour.
- `--qr-bg` / `--qr-fg` - the QR code block, fixed dark-on-white in every
  theme so it scans.
- `--select-caret` - the `.select` caret, declared per theme. A data URL
  cannot read a custom property, so each theme carries its own faint stroke
  colour in the asset. `.select` is the only consumer.

Meaning colours:

- Status: `--status-outline`, `--status-draft`, `--status-revised`,
  `--status-final`. Scene and story state only.
- Danger: `--danger`, `--danger-soft`. Destructive actions and errors only.
- Category tints: `--cat-violet`, `--cat-rose`, `--cat-green`, `--cat-blue`,
  `--cat-amber`, `--cat-red`, `--cat-lime`, `--cat-teal`, `--cat-cyan`,
  `--cat-fuchsia`. Entity categories and anything the user colour-codes.

Geometry: `--radius-sm` (6px), `--radius`/`--radius-md` (9px), `--radius-lg`
(14px); spacing scale `--space-1` through `--space-10` (4 to 44px);
`--row-h` for list rows; `--content-max` for the prose column; `--left-w` and
`--right-w` for the shell side columns.

Rules:

- Never write a raw colour value. If a needed colour does not exist as a
  token, that is a design decision to raise, not a hex to inline.
- Do not write `var(--token, #fallback)`. The tokens are always defined,
  and fallbacks rot. `src/lib/styles/tokens.test.ts` fails on any hex
  fallback and on any `#fff` outside `tokens.css`.
- Do not branch on `[data-theme='...']` in CSS. Tokens carry the theme. The
  single sanctioned exception is softening a box-shadow that reads too heavy
  on light backgrounds.
- Derive transparent tints with `color-mix(in oklab, var(--token) N%,
  transparent)`, the way `--accent-soft` and `--danger-soft` are built.

## Shells

Every page uses exactly one of these five wrappers. Do not build a sixth.

| Shell | Component(s) | Used by |
|---|---|---|
| Workspace | `.app` grid + `AppBar.svelte` | Write, Plan, Notes, Review (story scope); Plan, Notes, Insights (universe scope); help; guest review |
| Page | `.page-shell` + `AppBar.svelte` | Library, print preview, a saved draft, the error page when signed in |
| Settings | `SettingsShell.svelte` + `AppBar.svelte` | Account, admin, story settings, universe settings |
| Reader | `.reader-shell` + `AppBar.svelte` (`shell="reader"`) | The public shelf, the public universe and series pages, and the public story page |
| Public | `.public-surface` + `AppBar.svelte` (`shell="public"`) + `ReaderFooter.svelte` (`shell="public"`) | The landing page, and `AuthShell.svelte` over it for sign-in, sign-up, every email-flow page, a story's report form, and the error page when signed out |

**Narrow windows.** At 960px wide and narrower the story editor and the review shell (owner
and guest) show one pane at a time: a `<nav class="seg full pane-tabs">` sits between
the bar and the `.body`, and the body carries the active pane as `data-mtab`
(`nav` for the left column, `read` for the centre, `notes` for the right).
`theme.css` owns the rules; a page only renders the bar and sets the
attribute. Each tab button carries `aria-pressed` for the pane it shows.
When code switches the pane, call `focusShownPane` (`#lib/pane-focus`) so
focus follows if the focused control was hidden; each pane takes
`tabindex="-1"`. Following a link to a scene shows the writing, and opening an
entity card shows the side panel. The Plan, Notes and Insights workspaces keep
their side columns, with the centre at least 360px and the body scrolling
sideways. Help stacks instead (`DocsShell` adds `.docs`), with the topic
list above the article below 760px so the page scrolls as one. The library grid drops to one column below 560px.

**Structure every shell carries.** Exactly one `<main id="main">` (the root
layout's skip link targets it), exactly one h1 (a `.visually-hidden` one where the
visible title lives elsewhere: Write, Plan, Notes and an empty Review use "{name} - Write"
and so on), and named side panes: every `aside.pane.left` takes
`aria-label={LEFT_PANE_LABEL}` and every `aside.pane.right`
`aria-label={RIGHT_PANE_LABEL}` from `#lib/chrome`. A `nav.side-nav` under a
`.side-nav-label` is named by it with `aria-labelledby`.
`e2e/accessibility.spec.ts` runs axe over the main pages to hold this.

The workspace shell is a three-column grid: structure left (`--left-w`),
work centre, reference right (`--right-w`). Both tokens live in `tokens.css`
and clamp with the window: left 264px to 320px, right 312px to 380px, so the
right column grows from about 1640px and the left from about 1760px, taking
the extra space from the gutters. The prose column keeps its reading
width. The settings shell reads the same `--left-w`. The writer can drag
either inner edge (`PaneResizer.svelte`, first child of each `aside.pane.left`
and `aside.pane.right` in a workspace shell): the chosen width overrides the
token on the root element, clamped between the token's floor and a share of
the window (left 30vw, right 40vw), and is stored in localStorage for the
app.html pre-paint script, which takes only the chosen width from the stored
value and applies the current floor and cap. A double-click, a double-tap or
Enter on the edge puts the default back. The settings rail follows a dragged
left width and has no handle of its own. One width per side for every tab and page. Focus mode (`.app.focus-mode`) hides both
sidebars with `visibility: hidden` so the prose column does not shift. Add
`.body.no-right` when no panel has a subject, so the centre takes the space
instead of a fixed empty column.

**Workspace or settings, and how to tell.** A page that reads or changes the
work wears the workspace shell; a page that configures the account, a story
or a universe wears the settings shell. Insights reads the work, so it moved
from the settings slot into the workspace one in the surfaces pass: mode
strip at the top of the left pane, the page's own sections as the contents
below it, the standard right pane. The question to ask of a new page is
which of those two it is doing; nothing else decides it.

Every one of them wears the same bar; see Chrome below. Nothing escapes a
shell any more: docs, print, guest review and the public reader all carry it.

**The settings column.** `SettingsShell.svelte` anchors its content column
(`.admin-main-inner`, 720px at most) right after the sidebar, so the spare
width on a wide screen sits to the right. A section that holds a wide table
or a stat grid passes `wide` for an 860px column (`.admin-main-inner.wide`):
admin Overview and Users, and universe Details.

**The admin area's shell** lives in `src/routes/admin/+layout.svelte`, so the
admin-only sections (`/admin/[[section]]`) and the moderation pages (their own
routes, such as `/admin/published`) share one sidebar. A moderator sees only
the Moderation group. A new moderation page is a route under `/admin` with its
own `requireModerator` load and actions, and a link in that group.

**Setting rows.** When the column is at least 600px wide (a container query
on `.admin-main-inner`), every `.field` in it lays out as a row: the label on
the left (13rem), the controls and their `.field-hint` on the right, and a
`.field-grid` pair as two rows. Narrower, fields stack. This comes from the
shared `.field` rules in `pages.css`, so a settings page gets it by using
`.field` with a real `<label for>`; do not build a separate row markup. A
`label.check-row` is a control and stays on the right. A group of checkboxes
with no single control to label (a `role="group"` field) takes a
`span.field-label` with an id for `aria-labelledby`; it sits where a label
would.

**"On this page".** A settings section too long for one screen (account
Security, Assistant and Usage) lists its groups as `.contents-nav.nested` anchors
directly under its active sidebar item. Build sidebar routes with
`SettingsNavItem.svelte` (account settings does; the admin layout still
writes its `a.nav-item` links by hand and should move to it when it needs
nested links) and pass the page's `contents` and the in-view id
(`trackSectionInView`); the active item then shows the nested list and a
toggle (`.nav-contents-toggle`, `aria-expanded`) that hides it. The open or
closed choice is shared by every settings page and kept in localStorage
(`#lib/settings-contents.svelte`). The nested list is part of `.admin-nav`,
so a short window scrolls the whole sidebar. Each group's `.admin-block`
carries the anchor id (with a `scroll-margin-top` that clears the sticky
bar). The list and toggle are hidden below 820px wide; the headings are a
scroll away. A parent item with `subroutes` (account Appearance, with
Display and Editor) lists its pages under it as `.nav-subitem` links; the
open page takes the active mark and `aria-current="page"`, and the parent
gets `parent-active`. Do not combine `subroutes` with `contents` on one
item: sub-pages do not carry contents, so a sub-page's sections are not
listed in the sidebar. The nested list is a `role="group"` named "On this
page", not a second `<nav>` inside the sidebar's. If a sub-page grows long enough to need anchors,
make it its own sidebar item. Split a section
into its own sidebar item instead when its groups are independent and it
keeps growing, as Assistant preferences was split out of story and universe
Details (#1548).

## Chrome

One navigation bar for every page type, defined in `chrome.css` (imported
last, so it beats the bars it replaced) and rendered by `AppBar.svelte`:
brand, then the path, then the tools, in that order, 52px, `--bg-elevated`,
one bottom border.

Four shells, one family. A shell may drop a tool; none reorders one, and
none adds a second bar.

| Shell | Brand | Path | Tools |
|---|---|---|---|
| `.appbar` (author) | links to your library | Library / Universe / Story / Page, each place a menu | Search, Help, Background jobs, Notifications, You (the theme is set under Account > Appearance > Display) |
| `.appbar.guest` | lockup, not a link | the one story they were sent, plus a "Review only" pill | Theme, Help, "Reviewing as ..." |
| `.appbar.reader` | links to Codex | the story and its author, as text | Theme, Help |
| `.appbar.public` | links home | none at all: a signed-out visitor is not anywhere in the library | Theme, Help |

The path and its crumb menus:

- The path is `Library / Universe / Story / Page`. Every crumb opens that
  place's home; the last crumb is the page you are on and does not link.
- **Crumbs go to homes.** The story crumb opens the story's Write mode; the
  universe crumb opens the universe's Plan, always, whether or not a story
  is open.
- **A place in the path is a menu; a page in the path is text.** The
  universe and story crumbs are `.crumb-menu` buttons carrying a caret. The
  menu's first item goes to the place itself ("Go to the universe", "Go to
  the story") and is ticked when you are already there; below it sit that
  place's own things. Crumbs for pages (Insights, Print preview, a help
  article) are plain current text, because nothing belongs to them.
- There is no gear anywhere in the chrome, and no icon-only destination.
- Menus compose the shared `.popover`/`.menu-item` skin, carry
  `aria-haspopup`/`aria-expanded`, tick the current page with
  `aria-current="page"`, and close on outside pointerdown or Escape through
  the shared `dismiss` action. Keyboard behaviour comes from `use:menu`
  (see Menus and popovers).
- **The drafts crumb.** On Write and on a saved draft, a story with saved
  drafts gets one more place after the story: "Working draft", or the open
  draft's name. Its menu lists the working draft, every saved draft, and
  "Save as draft...". Pass `drafts` to `storyPath`; it adds `draftCrumb` only
  when there is a saved draft or one is open, so a story without drafts keeps
  the short path. The crumb carries `keepParent`, so a narrow bar keeps the
  story's name in front of it.
- Paths are built by `#lib/chrome.ts` (`libraryCrumb`, `universeCrumb`,
  `storyCrumb`, `draftCrumb`, `pageCrumb`, `storyPath`, `universePath`), so every screen
  spells the same destinations the same way. Do not hand-roll a path.

**Narrow windows.** Below 640px the bar drops the brand name, the rule and
the byline, and keeps only the current place in the path, plus its parent
when the current crumb is a page (plain text), so there is still a way up.
`AppBar` marks the crumbs with `.narrow-hide` and `.narrow-first`. Search
shows only its icon (the button keeps its `aria-label`), and the guest's
"Reviewing as" keeps only the avatar, with the name visually hidden. The
current crumb ellipsises. Crumbs keep a 24px minimum height for touch.

Page actions are not bar actions. Anything that acts on the page (Print,
Page setup, Save, New universe) lives in the page header under the bar,
never in the bar.

Tools:

- `.tool-search` is the palette trigger: a labelled button with a `kbd`
  hint, not an icon. Ctrl+K does the same.
- The theme is one component, `ThemePicker` (Light / Warm / Dark / System,
  the current choice checked, applied through `setTheme` in `#lib/theme.ts`).
  The author bar has none: a signed-in writer sets the theme under Account >
  Appearance > Display. The guest, reader and public bars have no account
  menu, so they carry it as their own small menu button. A signed-in
  viewer's choice persists through the appearance API (so "System" is stored
  as a choice, not as a palette); a signed-out viewer's is kept in
  localStorage only. Focus mode has no theme control.
- The `?` is a tool that is a place, not a popup: it navigates to the help
  pages, lights up with `aria-current="page"` while you are there, and takes
  you back to where you were when pressed again. There is no help modal.

The left slot is always `--left-w`, whatever fills it:

- **The mode strip is always three.** Write, Plan, Review, same order,
  same width, wherever it appears; it never resizes silently.
  `ModeSwitcher.svelte` is the only implementation. At universe scope Write
  and Review stay live and open the universe's story list. For a guest, the
  other two are `aria-disabled` and stay in place. Notes is a page beside
  the modes, not one of them (it left the strip in v3.17.0). Where a mode is unavailable,
  one `.mode-note` line under the strip says why: rendered, not a tooltip,
  so it is readable by keyboard and by screen reader. The two lines live as
  `UNIVERSE_MODE_NOTE` and `GUEST_MODE_NOTE` in `#lib/chrome.ts`.
- **Running Assistant jobs sit under the strip.** On a story page, pass
  `storyId` to `ModeSwitcher` and it lists each Assistant job still running on
  that story (`RunningJobsNote`: one `.mode-note` line with a pulsing accent
  dot, linking to Review for a review). It reads `trackedJobs` from
  `#lib/activity.svelte`, the same list the activity cards poll, so it needs
  no data of its own.
- **The mode strip may have nothing lit.** `ModeSwitcher` takes `active: Mode
  | null`; a universe page that is not one of the three (insights) passes null,
  keeps all three live, and says why in its `.mode-note`
  (`INSIGHTS_MODE_NOTE`). A strip that lies about where you are is worse than
  a strip with nothing lit.
- Where there is no mode at all (settings, print, help) the same slot holds
  that page's own section list: `.side-nav`, with `.side-nav-label` group
  headings, `.side-head` for the identity block, and `aria-current="page"` on
  the open item.
- **`.side-nav` means routes, and only routes**, to the sibling pages of a
  settings family. A list of anchors inside the page you are already on is
  `.contents-nav` (same visual treatment, `aria-current="true"` on the
  section in view, from `trackSectionInView` in `#lib/section-tracker.svelte`). Insights and the Security and Assistant account sections use it;
  the two must not be confused, because one navigates away and the other
  does not.

The command palette stays the fast path to everything, but it is a shortcut
to this model, never a substitute for it: anything reachable only from the
palette is a bug.

## The right pane: panels about the document

The left strip is routes and never changes shape. The right pane is panels
about whatever the centre holds, so it changes with the mode. Five panels,
one order, one label each - **Reference, Comments, Assistant, History,
Notes** - and nothing is ever renamed per page.

| Panel | Subject | Write | Plan | Notes | Review | Insights | Guest |
|---|---|---|---|---|---|---|---|
| Reference | what the prose or entry mentions | yes | entry open | - | - | - | - |
| Comments | comments and suggestions on this text | - | - | - | yes | - | yes |
| Assistant | the text, read against story settings | yes | yes | - | yes | yes | - |
| History | versions of what you are editing | yes | entry open | yes | - | - | - |
| Notes | notes on this scene, story or universe | yes | yes | - | - | - | - |

On Plan, Reference and History are about the open entry and leave with it;
the Assistant and Notes are about the story (or, on the universe's Plan, the
universe), so they stay on the board. Plan's Notes panel lists notes by scope
in separate `NoteListCard`s with their own New note and All notes: "In this
story" and "In this universe" on a story's Plan, "In this universe" on the
universe's. A note's scope is the card it sits in, never a guess. Notes do not
attach to a plan entry; an entry's own "story notes" field in `EntityEditor`
is a different thing and stays where it is. Write's Notes panel does not use
`NoteListCard`: it is about the open scene first ("On this scene", with "New
note on this scene"), and its story card has no New note of its own, so with
a scene open a note made there lands on the scene. The strip's accessible name says
what the panels are about: "Panels about this entry" with an entry open,
"Panels about this story" (or "this universe") on the board, and the single
panel's `.panel-head-sub` says the same.

Rules, all of them enforced in one place (`#lib/panels.ts`):

- **A panel exists where it has a subject, and is hidden where it does not.**
  A route your role forbids is disabled in place, because permission can
  change; a panel with no subject is hidden, because a subject is not
  something a viewer can be granted. `visiblePanels()` takes the subjects and
  returns the panels in the one order; `activePanel()` keeps the viewer's pick
  while it still has a subject and otherwise falls back to the first.
- **No panels means no pane.** `activePanel()` returns null; the page does not
  render the `aside` and adds `.body.no-right`. This is Notes with no note
  open.
- **One panel left means a title, not a strip.** The pane keeps its 12px
  header and wears `.panel-head`: the panel's name in `.panel-head-title`,
  and what it is about in `.panel-head-sub` ("History" / "this note").
- **Two or more is a real tablist.** `PanelStrip.svelte` is the only
  implementation: `role="tablist"` on the `.seg.full.panel-strip`,
  `role="tab"` with `aria-selected` and a roving tabindex on each
  `.seg-btn`, arrows between panels, Home and End to the ends, and
  `aria-controls` pointing at a `role="tabpanel"`. The `.active` skin and
  `aria-selected` are set together, so the look and the announcement cannot
  drift apart. Panel wrappers always render (so `aria-controls` always
  resolves); only the open panel's contents are built.
- **A filter inside a panel is not the strip.** Open / Done in Comments is a
  `.seg` inside the panel, under the strip and under the panel's own
  `.panel-head`, so the two segmented controls in that pane are never
  mistaken for one another.
- **Tabs size to their labels.** The panel strip's buttons are `flex: auto`,
  so a long label like "Reference" gets more room than "Notes". The mode
  strip keeps its equal slots.
- **A count on a tab is a `.seg-count`**, passed as the subject
  (`visiblePanels({ notes: 3 })`); zero still shows the panel, and the badge
  itself only renders above zero.
- **No footer note under a panel.** A panel does not end with a line
  explaining what it is. When a panel needs an instruction, its empty state
  gives it (the Reference panel's "Mention a character, place, or lore
  entry from Plan in this scene and it shows up here after the scene
  saves.").

## Canonical primitives

The rule for all of them: if the control you need is close to one of these,
use or extend the primitive; if it is genuinely new, add it to the shared
CSS with a considered name and add it to this sheet.

Skip link (`primitives.css`):

- `.skip-link` - "Skip to content", the first focusable element on every
  page (rendered once in the root layout). Off screen until focused.

Forced-state hooks: every state rule in the shared CSS also matches
`.is-hover`, `.is-active`, or `.is-focus` beside the real pseudo-state.
These exist for one reason only, so the primitives sheet can render a full
state matrix from the shipped declarations instead of restating them, which
is how the drift started. Product Svelte code must never use them; if a
component needs to look hovered, that is a real state and needs a real
class. One pre-existing exception is grandfathered: `EditorToolbar` and
`ViewMenu` put `.is-active` on `.md-tool`, which predates the hooks. It
does not collide, because every hook selector is compound and needs the
primitive's own class too, but do not copy the pattern.

### Buttons

- `.btn` with `.btn-primary`, `.btn-secondary`, `.btn-ghost`, `.btn-danger`,
  `.btn-accept`, size modifier `.btn-sm`. Defined in `pages.css`. This is
  the only general button system.
- `.btn-sm.btn-tight` narrows a small text button's side padding, for an
  action row that must fit in a narrow pane (the guided pass's step
  buttons). Use it instead of overriding `.btn` padding in a component.
- `.btn-ghost.danger` is a quiet destructive action in a row of ghost
  buttons (Delete, Take down). Use it instead of inlining `--danger-ink`.
- `.btn-accept` is the affirmative decision (accept a suggestion, approve a
  pass), built on `--status-final`. It is a variant, not a second family.
- Every variant carries `:hover:not(:disabled)`, `:active`,
  `:focus-visible`, and `:disabled` at 0.45 opacity. Disabled buttons do
  not light up on hover.
- `.icon-btn` for icon-only buttons, 32px in chrome (top bars, panel
  headers). `.icon-btn.sm` is 28px, for inside cards, panel headers and
  modal headers where a 32px target would crowd the row. `.icon-btn.danger`
  tints the hover for a destructive action. Defined in `theme.css`; also
  styles `a.icon-btn`. There are two icon sizes and no third. Like `.btn`,
  `:disabled` and `[aria-disabled='true']` both dim it; use the latter for a
  busy button that must keep focus.
- Scoped exceptions that stay: `.md-tool` (editor toolbar), `.seg-btn`
  (segmented strips), `.pop-link` (the text links in an entity hover card's
  `.pop-footer`, below a divider; "Open full details" there is a button
  styled the same, since it opens the sidebar card rather than a page).
- An icon-only button always carries an `aria-label` (`src/lib/icon-buttons.test.ts`
  fails the build on one without). The formatting bar is a `role="toolbar"`
  with one tab stop and arrow keys between tools (`#lib/toolbar`).

### Forms

- Wrapper: `.field` with a `<label>`, optional `.field-hint`, laid out with
  `.field-grid` when two-up. Action row: `.settings-actions`. Under a list in
  a card, a row of compact fields with their button (add a passkey, connect a
  provider) is `.settings-actions.start`, which starts at the left and wraps;
  its fields are `.input.short`. Do not set `justify-content` or a field
  `max-width` inline.
- A group of fields under a heading: a `<fieldset class="field-set">` whose
  `<legend>` is the small uppercase heading (the review window's options, the
  Assistant preferences). Do not restyle the legend locally; set only the
  spacing between groups.
- Controls: `.input`, `.textarea`, `.select`, `.toggle` inside `.toggle-row`
  (its checkbox has no visible label of its own, so give it an `aria-label`
  matching the row title),
  `.slider`. In a settings column a `.field` is a two-column setting row
  (see "Setting rows" above). `.input.short` caps a field for a short value (a display name,
  a pen name, a handle) at 36ch instead of the full column. `.input.sm` is the
  compact field at the top of a popover (the chat list search, the command
  menu filter, the context picker search). `.select.sm` is its select twin, for a
  compact pick inside a toolbar row (the scene player's voice list). The focus ring
  (accent border plus `--accent-soft` glow) comes from the shared rule;
  never redefine it.
- `.slider` (`primitives.css`) is a range input for a bounded value that is
  judged rather than typed exactly: a temperature, a reply length. It is
  always paired with a number field carrying the same value, so an exact
  figure stays enterable and the slider never becomes the only way in. A
  value that can also be unset ("use the endpoint default") needs a checkbox
  saying so; a range input cannot express an empty value on its own.
- A settings group with more controls than its row can label is a modal, not
  a denser row. The Assistant's per-role tuning went that way: the row keeps
  the model select and a summary of what is set, and `RoleTuningModal` holds
  the rest with room for each control's own `.field-hint`. Placeholder text
  is not a label, and a control whose label is truncated to "Te" is the
  signal to move.
- Cards the Assistant puts under the chat (a split proposal, a scene or
  chapter draft): `.assist-card`, with `.assist-card-head`,
  `.assist-card-note` and `.assist-card-actions`; add `.assist-card-stack`
  when the card holds fields, so it spaces its own rows. Hints inside are
  `.field-hint` and errors are `FormStatus`; do not add per-card note, hint
  or error classes. What a run would cost is said with the sentences in
  `src/lib/cost-notes.ts` (`DraftCostNote.svelte` for a draft).
- Inline result messages: the `FormStatus.svelte` component. Pass `live` where
  the message changes without a page load (an enhanced form whose row goes
  away): the status region then stays in the page, so each new message is read
  out. In an autosaving form (`#lib/autosave-form`) whose last save errored,
  the form's first `FormStatus` shows the not-saved message in place of its
  own, and "Saving..." until a save's answer is applied, so every
  autosaving form needs one. An autosaving form's action is
  `ownAction('name')` (or an id-based address for a form that renames its
  page), never a relative `?/name`. A page with autosaving forms that reloads
  its data itself runs the reload through `reloadKeepingTyped(invalidateAll)`,
  as the forms' own saves do, so unsaved typing survives the reload. That
  includes the `update()` of any other enhanced form on the page (a button
  form): wrap it as `reloadKeepingTyped(() => update(...), landed)`, passing
  the form as `landed` when its save succeeded so its own fields show the
  reload. An autosaving form sends one save at a time and queues the rest in
  order: a plain save posts the fields as they were when it was made, and
  consecutive plain saves go as one. A queued save is resent through
  `requestSubmit` with the form's `noValidate` set, since it passed the
  browser's field checks when it was made. Each save posts an `autosave-order`
  field, and the server (`#lib/server/autosave-order`) runs a form's saves in
  the order they were made: a save waits for an earlier one still running, and
  a save older than one already seen, one that has waited 25 seconds, or one
  whose browser has gone is refused with an empty 409, which the form shows as
  not saved. This order holds within one server process only. A button that
  posts to another action (`formaction`) is a press:
  its action must save the form's fields too, and it is queued on its own,
  never merged with a save. A press waits on the saves before it on the
  server, but the saves after it do not wait for it (its `autosave-order` ends
  in `.press`). A press whose button is gone when its turn comes goes as a
  plain save. A button without `formaction` posts to the form's own action
  and counts as a plain save.
- The account Assistant forms (Identity, Endpoint, Models per role with its
  Tune window, Embeddings) and the account Voice form are the exception: they
  save with a Save button (`savedForm` in `#lib/saved-form.svelte`), because autosaving forms whose
  fields belong to a provider and base URL kept losing edits to timing races.
  A save posts only the fields edited (an `input` or `change` event) since the
  form last loaded or saved, plus the connection it was shown with in hidden
  fields (`shownProvider`, `shownEndpoint`; `#lib/edited-fields`). A control
  whose edit stands for other named fields names them in `data-edits` (one
  name, or a JSON array when a name can hold a space): each box of a price pair
  names both, so a pair is always posted whole. One save per form at a time:
  while it is on its way the form's fields sit in an `inert` `.settings-wait`
  wrapper, the Save button (`.btn-primary`, last in `.settings-actions`) says
  "Saving..." with `aria-disabled`, and another press does nothing; nothing is
  queued. Save and the form's Test button are `aria-disabled` the same way
  while the form's connection is changing. Each form with a Test or Discover
  button starts with a `.visually-hidden` submit button (`enterSaves`), so
  Enter in a text box saves rather than pressing the test; a text box that
  is not a setting (the model filter) stops Enter. An edit whose control has
  left the form (a price box of a model no longer picked), or a select pick
  whose option went, no longer counts as unsaved, and the status line says it
  was dropped. A role select keeps listing a pick not saved yet. Success
  clears the edits and reloads the page data, except the edits the answer
  names as unfinished (`unfinished`: a price pair left half typed). A 409 (the
  stored connection is not the one shown) reloads, builds the form again from
  what is stored (a `{#key}` block), empties a typed key with its hint, and
  shows the server's message; any other refusal keeps the edits and shows the
  message; no answer keeps them and says "May not have been saved. Check your
  connection and press Save again." Discard changes (shown only with unsaved
  changes) builds the form again, after reloading the page data when the last
  save had no answer. Leaving the page or the section with unsaved changes
  asks first, once for all sections together (`leaveGuard` over each section's
  `leaveState`, called before the page's autosave flush); a link that stays on
  the same path does not. A save
  carrying a key posts the connection shown when the key box was first typed
  into (`keyBox`), so a key is only stored for the connection it was typed
  under. Tune's Done hands the fields edited in the window to the Models form
  as unsaved changes (hidden fields, and "(not saved)" on the role's line);
  Cancel, Escape and a click outside ask before discarding the window's
  changes. The provider select and the custom base URL box (Assistant, Embeddings,
  and the Voice form for an OpenAI-compatible server) have no `name`: a
  change of either is its own step (`changeConnection`), posted to its own
  action (`switchAssistantConnection`, `switchEmbeddingsConnection`, `switchVoiceConnection`) with only
  the new provider and base URL and the ones the page showed (read before any
  question), and the server refuses it with a 409 if those are no longer
  stored. A base URL box applies when it loses focus or on Enter
  (`onRealChange` in `#lib/saved-form.svelte`, which waits out the moment
  kit's focus reset blurs it; `urlParts` tells a new server from a new path).
  It is turned down while the forms it clears (Endpoint and Models;
  Embeddings) hold unsaved changes or a save ("Save or discard your changes
  first."); a base URL turned down this way is not kept in the box, which goes
  back to the stored URL, and the note names the typed one ("..., then enter
  <url> again."), so every form still posts the connection the page shows. It
  asks before posting if it would clear something, counting the page data,
  posts what it counted (`mayClear`), and the server refuses it with a 409
  when it would clear anything else. The reply names everything it
  cleared. The forms it clears wait in their `inert` wrappers while it posts;
  the post and the reload after each have the save time limit, and the server
  writes nothing once the request is aborted. A Discover models answer names
  the connection it ran on, and the page drops one for a connection it no
  longer shows. "The stored connection changed" is one event on the page
  (`onConnectionChange`): whatever reload brings a new one, unsaved edits of
  the fields bound to it (role picks, typed prices and extra settings; the
  embeddings model and price) go, the form is built again and its status line
  says so, a key typed for another connection empties with its hint, and an
  open Tune window holding changes opens again on the stored settings with a
  notice. A new embeddings model saved elsewhere drops an unsaved embeddings
  price the same way, unless the model was also edited here. The model filter
  hides options (`hidden`) rather than removing them, so a pick not saved yet
  stays picked. Other unsaved edits stay, and a reload that writes over one puts it
  back. The actions write only the fields posted and check nothing against the
  page but the shown connection, so per field the last save wins. The Models
  save lays its posted picks, tuning (`patchRoleTuning`), context windows and
  prices over the stored maps under the users-row lock (`patch` in
  `SaveAccountInput`).
- The admin connection forms (asset storage, backups, email relay) save with
  Save, and their test button (Test connection, Send test email) tries the
  values in the form without saving them (`#lib/server/connection-test`): a
  blank secret uses the stored one only while the fields it was saved with
  are unchanged. They are enhanced with `connectionForm`
  (`src/routes/admin/[[section]]/connection-form.svelte.ts`), which never
  resets the fields, shows "Unsaved changes" (`.unsaved-hint`, first in
  `.settings-actions`) while they hold edits, and empties the secret box once a
  save lands. Leaving the admin page with unsaved changes asks first
  (`leaveGuard`). A new admin form with a secret or a test button follows the
  same pattern.
- In an autosaving form, while more of its saves are queued, an answer skips its reload of the
  page data, and a later success with nothing queued reloads for all of them.
  A refusal or an error never reloads, since a reload would put the stored
  values back over the failing form's changes (a box the writer unchecked) and
  kit may leave the page when the connection is gone; only an action's
  `fail(409)` (the page data is out of date) reloads first. Every answer is
  shown, except that a plain "Saved." from a save made before a press's answer
  or a save's notice was shown does not replace it, and a save's notice
  replaced by the answer to something made before the notice was shown is
  added to that answer's `message` (so every answer of the form shows its
  `message`). A save gives up after 30 seconds and a press after 5 minutes
  (`limitTime` in `#lib/submit-time-limit`, wired into `enhance`): the request
  is aborted and the form's outermost result handler gets an error, so a
  wrapper's handler runs too, and a late answer is ignored. A submit function
  that wraps `autosaveSubmit` (`AssistantPreferences`) calls it
  before any await of its own, and reads what the save posts from `formData`
  after calling it, since a queued save puts its own fields in place. A
  wrapper that reloads the page data itself checks `saveHeld(form)` in its
  result handler before calling autosaveSubmit's: while a save is queued it
  must not reload. The older `.form-error`/`.form-saved` classes remain in
  some routes; do not spread them further.
- Do not hand-roll a text field. The codebase has 15+ one-off inputs that
  each re-declare the border and focus ring; that list is frozen.

### Menus and popovers

- `.popover` panel with `.menu-item` rows (plus `.danger`, `:disabled`,
  `.is-current`). A `.danger` row is red at rest, not only on hover. Defined in `menus.css`, which documents the intent. Used
  by the row menu and view menu; every new dropdown uses it.
- The avatar dropdown (`.avatar-dropdown`) is deliberately its own richer
  skin. That exception does not license others. Like every other menu, it is
  rendered only while open, never hidden with opacity.
- Every `role="menu"` renders only while open (`{#if open}`), takes
  `use:menu` (`#lib/menu.ts`) for the keyboard and `use:dismiss` with a
  `refocus` for Escape and outside clicks. `use:menu` focuses the first item
  on open (the editor's own menus only when opened from the keyboard, so a
  mouse open does not blur the editor), moves with the arrow keys (wrapping)
  and Home/End, closes on Tab after handing focus back to the trigger,
  and opens and closes a submenu with ArrowRight/ArrowLeft. Escape returns
  focus to the trigger, or to the editor for the editor's own menus.
- A command list driven from a text field (the Assistant composer's command
  menu and context picker, the command palette) is not a `role="menu"`: it is a `role="listbox"`
  of `.menu-item` options with `.active` on the highlighted one, and the field
  keeps focus and points at it with `aria-activedescendant`. Group headings
  sit inside `role="group"` wrappers.
- A popover that is not a list of actions (the entity badge picker's swatches
  and image buttons) is not a menu: it uses `aria-haspopup="dialog"` and
  `role="dialog"`, plain buttons, and `dismiss` only.

### Modals

`.modal-backdrop` wrapping a `.modal-panel`, defined in `primitives.css`.
Two sizes and no third: 420px by default, 640px with `.modal-lg` for a list
to scan or a passage to read. The backdrop is derived from `--bg`, so all
three themes dim in their own key; there is no backdrop token and none is
needed. The panel centres by default; `.modal-backdrop.top` anchors it at
14vh for an overlay whose content height changes while open (the command
palette), so the top edge stays still as results come and go.

Structure: `.modal-head` (with `.modal-head-main`, `.modal-title`,
`.modal-sub`, `.modal-kind`), `.modal-body` (add `.rows` when it holds
`.menu-item` rows rather than prose), `.modal-foot` (with
`.modal-foot-note` on the left for a hint or shortcut legend). The close
control is an `.icon-btn.sm`; the primary action sits last in the footer.
A head can carry a `.modal-search` field instead of a title, with
`.modal-head.searching`.
A list of radio or checkbox choices in a modal uses `.choice` rows (with
`.choice-hint` under the label, tied to the input by `aria-describedby`).

The behaviour belongs to the `use:modal` action (`#lib/modal.ts`), put on
the `role="dialog"` panel with `aria-modal="true"`: focus moves into the
panel on open (or to `initialFocus`), Tab and Shift+Tab cycle inside it,
Esc calls its `close` (stopping there, so a page-level Esc such as leaving
focus mode does not also fire), and focus returns to the opener on close
unless something run from the dialog moved it on purpose. A backdrop click
closes only when nothing is unsaved. Every modal uses the action
(`CommandPalette`, `ImportStoryModal`, `ReviewModal`, `FindReplaceModal`, `RoleTuningModal`,
`ClearReviewsModal`, `ReviewDecideModal`, `NarrateModal`,
`PenNamePrompt`, and `EntityGallery`'s full-size image viewer); `QuickNote` is a floating card, not a modal, and keeps its
own focus return. A search modal keeps focus in its box and drives the
results with `role="combobox"` and `aria-activedescendant` (the options are
`tabindex="-1"`). Help is not a modal: it is a page.

Asking before a destructive or irreversible step is `ConfirmDialog`, mounted
once in the root layout and driven by `#lib/confirm.svelte.ts`: an
`alertdialog` with a title, an optional line of body, Cancel, and a button
named by its verb ("Delete scene", never "OK"), red (`.btn-danger`) when the
step destroys something, in which case Cancel takes the focus. A plain form
uses `onsubmit={confirmSubmit({...})}` (it holds the submit, asks, then
submits again with the same button); a form with `use:enhance` passes
`confirmEnhance({...})` as its enhance callback, since `enhance` does not
honour a prevented submit; anything else awaits `askConfirm({...})`. Never
call the browser's `window.confirm`. A menu whose item opens the prompt stays
open underneath it (`dismiss` ignores clicks on the prompt, marked
`data-over-menus`, and Escape inside any modal above it), so the form inside
the menu is still there to submit. The prompt has no backdrop click: it waits
for Cancel, Esc or the verb, and it cancels itself when the page navigates.

A modal that edits fields belonging to a form on the page behind it renders
inside that form, so its controls submit with it (`RoleTuningModal`). Where
the page saves on change, the modal does not: a slider passes through dozens
of values on the way to the one you want. It holds its changes back and the
page submits once on close, whichever way the modal was closed, so nothing is
lost to Escape.

### Badges, chips, pills

Three words, three meanings; keep them straight:

- `.badge` - an entity identity mark (image or initial), sized `dot`, `sm`,
  `lg`, rendered by `EntityBadge.svelte`.
- `.chip` - an interactive token: tags, removable filters, add-affordances
  (`.muted`, `.dashed`, `.link`). `.chip-x` is the remove affordance inside
  a removable chip; it only ever appears inside a `.chip`. A chip whose
  removal needs confirming is not a chip, it is a row with a danger action.
- `.pill` - a small static status label (`.pill-accent`).

A thing that is both a label and a control is a chip, not a pill.

An author's name on a review card is `.rv-who-line`: the name
(`.rv-who-name`, which is the part that truncates) and the role chip
(`.rv-role`, which never shrinks). An app's host goes on its own line under
it (`.rv-who-host`) and wraps instead of being cut. Do not put the chip
inside the truncating element.

The remaining scoped spellings (`.role-tag`, `.nav-badge`, `.tfa-badge`,
...) are legacy; do not add new ones.

### Segmented strips and filters

- `.seg` container with `.seg-btn` items (`.active`, `:disabled`,
  `:focus-visible`) - the mode strip, the right pane's panel strip, and any
  exclusive choice of two to four peers. `.seg.full` stretches
  the items to fill the row. `ModeSwitcher.svelte` is the reference use.
- `.seg-count` is a tally riding inside a `.seg-btn` (open notes, filtered
  results) at `--text-micro`. It is not a second badge family and appears
  nowhere else.
- The line: an exclusive choice is a `.seg`; a multi-select filter row is
  chips.

### Lists, rows, tables

- Real tabular data: `.admin-table` (with `.cell-*` helpers, `.num`
  columns, `.row-actions`).
  When a row has more than a couple of actions, they go behind one
  "Actions" menu button per row (`AdminUserActions.svelte` is the reference),
  so rows keep one width and the control lines up; never a long inline row
  of buttons. A table too wide for a narrow card stacks per row with a
  container query and `data-label` cells (the admin accounts table) rather
  than scrolling, since a scroll wrapper clips the row menus.
- A paged admin list (the accounts table, Published) takes a GET
  `.admin-search` form above it (field, Find, Show all) and Previous/Next
  links in a `.settings-actions` row under it, carrying `?q=` and a
  zero-based `?page=`.
- Icon-led row lists: `.list-row` with `.list-ic`, `.list-main`,
  `.list-title`, `.list-sub`, `.list-actions`. A long title (a web address,
  say) wraps anywhere, so its end is always shown.
- Destructive settings rows: `.danger-group`/`.danger-row`.
- Outline rows (chapters, scenes, entities) share the row CSS in
  `theme.css` (`.chapter-row`, `.scene-row`, `.ent-row`) at `--row-h`.

### Cards

`.story-card` (library; it always leads with a cover, and when the cover is
the tinted blank the card's `h3` is `.visually-hidden` so the title shows
once). Each card sits in a `.story-card-wrap`, so a story with saved drafts
can carry `StoryDraftsMenu` (a "Drafts" `.btn-sm` over the cover's corner,
or at the card's foot in compact view, opening the shared `.popover`) beside
the card's link rather than inside it. The table view links
to Saved drafts under the title instead, since its scrolling card would clip
a menu. The per-user library view (`users.preferences.libraryView`: covers,
compact, table) drops the cover in compact, and in table renders each
collection as an `.admin-table` inside `.admin-card.tight` instead of cards.
`.admin-card` (settings/admin sections, also used
well outside admin), `.r-card` (right-pane reference blocks), `.rv-card`
(review threads). New reference-pane content should compose `.r-card`;
new settings content composes `.admin-card`.

### Creation menus

One creation pattern: **a collection makes new things from its own header**,
with the same menu shape everywhere - make, then a rule, then import, then one
line of help. `NewMenu.svelte` is the only implementation; it composes the
shared `.popover`/`.menu-item` skin inside a `.menu-host`, carries
`aria-haspopup`/`aria-expanded`, and closes on outside pointerdown or Escape
through the shared `dismiss` action.

- `.menu-host` positions the popover under its trigger (rendered only while
  open), and `.start` opens it from the left edge for a button on the left of
  its row.
- `.menu-sep` is the rule between making and importing; `.menu-note` is the
  one help line; `.new-caret` is the 11px caret in the trigger's label.
- `.row-actions` is the action cluster a row's controls sit in (a universe row:
  Insights, Settings, New story - one cluster, one order).
- **Import is a way of making, not a link off to one side.** It is a row in the
  menu. There are no import text links under a grid.
- `.collection-empty` is the one variant: an empty collection repeats the same
  menu in the space its items would fill, with one sentence
  (`.collection-empty-text`) saying what goes there.
- **`.card-add` is legacy in a populated grid.** A dashed tile beside real
  cards was a third affordance for the same act. It survives only as the skin
  of the inline title form the menu swaps in.
- **A sidebar group adds with one `.outline-add` row.** Write has "New
  scene" and "New chapter"; the Plan sidebar has "Add character", "Add
  place", "Add <category> entry" and, at story scope, "Add a character from
  the universe". Where the new thing needs a name, the row swaps in a small
  form (a labelled `.input` or `.select` and the same row as its submit), one
  open at a time; Escape closes it. Never leave a field open for every group.
  Categories are not made in the sidebar: it links to universe settings.

### The reading pages

The outward face of the work, built from the same tokens as everything else.
`.reader-shell` wraps `AppBar` (`shell="reader"`), `.reader-main`, and
`ReaderFooter.svelte`.

- Type and colour are tokens: `.reader-prose` is `--font-content` at
  `--text-prose`/1.75 in a 37rem `.reader-col` (`.wide` is 62rem for the
  shelf). A new paragraph is an indent, not a gap.
- **Body text is `--text` and `--text-muted` only.** `--text-faint` passes
  AA, but it is a chrome colour (meta, empty states), not a reading colour,
  and does not appear on these pages.
- **Links in reading text are underlined in the body colour**, not accent:
  a custom accent can fall short of 4.5:1 even as `--accent-ink`, and an
  underline is what a book does anyway. Accent is kept for the focus ring,
  where 3:1 is the bar.
- **A cover is the story's own title**, set in `--font-serif` (`.shelf-cover`),
  until an author uploads artwork. Without artwork it is tinted in the story's
  colour (`.shelf-cover-tinted` with `--cover-tint` set inline to the
  `stories.cover_color` palette token, resolved by `storyCoverColor()`): a
  spine in the full colour, the page mixed 30% into `--bg-card`, the title in
  `--text`. The library card, the public shelf and the story settings preview
  all draw the same blank, so a book looks the same everywhere. The public
  shelf, the public universe page and Browse draw their covers with
  `ShelfGrid.svelte`; do not copy its markup into another page. Browse passes
  books that carry their own `handle` and `byline` (and `universe` and
  `series`), and the grid adds `.shelf-item-by` under each card, outside the
  card's link. A series page passes each book's `number`, shown as "Book N"
  above the title. A reading page in a series ends with `.reader-series-nav`:
  previous and next book links.
- **One footer, on both pages:** the mark and "Written in Codex", who
  published it, and three links (Reading in Codex, About Codex, Write your
  own). "Write your own" targets the app root - the library for a signed-in
  reader, the sign-in page otherwise - until a landing page exists to point it
  at.
- **The theme is the reader's.** With no choice stored on the device the page
  opens in the theme the system asks for (the pre-paint script in
  `app.html`), and `followSystemTheme()` in the root layout keeps following it
  while the page is open. The theme picker in the bar overrides and remembers;
  an author's account choice carries over, since it is the same key.
- **The author is named, not addressed.** The path crumb and the footer show
  `users.penName ?? users.displayName` (`#lib/author-name.ts`), never the raw
  handle. The handle keeps appearing where it is an address: the URL, and the
  shelf header's "@handle - N stories published" line.

### The public surfaces

Everything a signed-out visitor sees, in `public.css`, loaded last.
`.public-surface` wraps `AppBar` (`shell="public"`), the page's own main, and
`ReaderFooter` (`shell="public"`). The landing page fills it with `.public-in`;
`AuthShell.svelte` fills it with `.auth-main` and one `.auth-card`. Browse
(`/browse`) fills `.public-in` with a heading, a GET filter form (search,
genre and fandom selects, a fieldset of warnings to hide, the adult box) and
a `ShelfGrid`.

- **The public bar is the fourth reduction of the one bar**, not a second
  header: brand linking home, then theme and help, and no path, because a
  visitor is not anywhere in the library. While Browse is on
  (`page.data.browse`), the public and reader bars add a plain `.appbar-link`
  to it before the tools, and both footers add "Browse stories". `AppBar` takes `crumbs` optional for
  this shell and leaves out the rule and the path nav entirely.
- **One footer serves both public faces.** `ReaderFooter` takes
  `shell="reader" | "public"`. The public reduction says "Codex" rather than
  "Written in Codex", names no author, and links to the handbook and Reading in
  Codex. Every link on these pages points at an article that exists.
- **The landing page has a short face.** On a private instance (the default
  instance type, set in Site admin > Site settings) it shows only the hero: title, one
  line, the sign-in and sign-up buttons, and `.hero-note` saying who can get
  an account. The figure and the model grid below belong to the public
  service face.
- **The landing page shows the workspace rather than describing it.** `.ws-*`
  is a stylised rendering of the three-pane shell drawn from the same tokens as
  the product, so it is correct in dark, light and warm and stays crisp at any
  zoom. Its tools are three plain squares on purpose: a public figure must not
  invite a click on a control that is not there. The panes carry `--bg` and the
  document carries `--bg-canvas`, exactly as the real ones do. It keeps all
  three columns at every width inside `.ws-scroll`, which is focusable so a
  keyboard can scroll it.
- **`.posture-strip` is a real tablist**, the same contract as the right pane's
  `PanelStrip`: one tab stop, arrows between tabs, Home and End to the ends,
  `aria-selected` and `.active` set together, panels hidden with `hidden`.
  Switching posture changes the path, the lists and the open panel, and nothing
  about the chrome, which is the argument the figure is making.
- The game-master posture names campaign sessions. That is a writer's own
  content, not a product surface, so it does not breach the rule that the word
  "Session" names nothing in the app.
- **`.model-grid` states the model in sentences, on the page.** Four terms with
  a full sentence each; no adjectives, and nothing that the figure does not
  show or the sentences do not say.
- **Prose links are underlined body colour**, as on the reading pages. Accent is
  kept for the focus ring.
- **What the page offers depends on the sign-up mode, not a boolean.**
  `signupOffered()` in `#lib/signup-mode.ts` is the one answer: `open` and
  `approval` offer the page (labelled "Create an account" in `open`), `invite`
  and `none` do not, because a visitor with no code cannot finish one. The
  invite-mode text still links the page in prose ("Have a code already?") for
  someone who was handed a code without a link. Render conditionally from the
  mode; there is no `[data-signup]` attribute switch.

### Visually hidden

`.visually-hidden` (`primitives.css`) keeps text for assistive technology
without drawing it: a heading whose visible twin is decorative, such as the
library card title on a tinted cover. Do not use it to hide controls.

### Empty states

`.empty-state` is the primitive, defined in `primitives.css`: a centred
column at `--text-faint`, with an optional `.empty-state-icon`, a required
`.empty-state-text`, and an optional `.empty-state-action`. Add `.tight`
inside a right-panel card or a sidebar list, where the full padding would
push the panel into a scroll. An empty state is one short sentence telling
the user what to do, per the writing rules.

### Icons

`Icon.svelte`: a typed name registry (`IconName`), 24px viewBox, 1.8 stroke,
`currentColor`. Colour always comes from the parent's CSS `color`; size
comes from the `size` prop or an ancestor rule (`.btn svg`, `.icon-btn
svg`). Add new icons to the `PATHS` registry in the same style; do not
inline ad-hoc SVG in components.

### Status and feedback

- Save state: the app bar's save pill in the tools cluster (`Saving...` /
  `Saved just now` / retry on error), on the editor pages only.
- Keyboard hints: the `kbd` element (styled globally in `pages.css`).
- Tooltips: native `title` attributes plus `aria-label` for icon-only
  controls. There is no custom tooltip primitive; do not build one ad hoc.
- Banners: `.revision-banner` for the past-revision state is the reference
  pattern for a centre-column banner. `ConflictBanner.svelte` (a save
  refused because the scene, note or entry changed in another window) is
  built on it. The refused versions themselves list first in
  `RevisionHistory` (its `refused` prop) under an `.r-sub` heading, "Not
  saved: changed in another window", and preview in `RevisionPreview` with
  `refused: true`, which changes the banner title and restore endpoint.
  While the banner shows, the editor's autosave is held (`held` in
  `autosave.ts`); "Load newer version" sends the waiting edits with
  `settle()` and loads only if they were saved or refused, otherwise the
  banner's `notSent` line asks the writer to try again. Focus in a banner
  whose choice takes it away moves to the banner that replaces it (its
  `.btn-primary` first), or to the editor text. An editor that pauses its
  text (the scene and review editors) passes `paused` to each banner it
  shows, so the buttons are disabled while they cannot act. In the admin area a form result is a `.status-banner`:
  `.error` with `role="alert"` for a refusal, `.ok` (with a `.dot` and a
  `.v` line) with `role="status"` for a success, and `.warn` for a standing
  notice (a setting missing, files waiting to be copied). Do not inline
  those colours. The account area uses it too, for the provider
  confirmation panel above the Security and Apps forms (`ReauthPanel.svelte`).
  A banner that offers one step puts its button last with `.action`, which
  pushes it to the right edge; the banner can be the `<form>` itself.

### Assistant text

- Model output that is shown for reading (chat replies, Assistant review
  notes, character arcs) renders through `renderReplyMarkdown` from
  `#lib/markdown` inside a `.reply-md` element (`theme.css`). The class only
  spaces and styles the rendered blocks; the container sets the type size.
  Do not hand-roll Markdown parsing for a new surface, and do not use
  `renderMarkdown` (the prose renderer) for model text, since it allows
  images.

## Writing in the UI

From CLAUDE.md, repeated here because every screen touches it:

- Plain ASCII punctuation everywhere: no em dashes, no curly quotes.
- Help and instruction text tells a first-time user what to do, without
  explaining why the app is built the way it is.
- No jargon or slang in user-facing text.
- Section help text (`.admin-block-sub`, `.settings-group-subtitle`) sits
  under its heading and runs the width of the column, as the page lede
  (`.admin-lede`) does. Leave it out where the heading says it all, or where
  it would repeat the lede.
- User-facing functionality changes come with a check of the help articles
  in `src/lib/docs/`.
- Dates, times and numbers go through the helpers in `#lib/format`, which
  pass `DISPLAY_LOCALE` (`en-GB`) explicitly so server and browser output
  match. Lint bans `toLocale*` calls and `new Intl.*Format` outside that
  file; add a helper there instead.

## Links

Every internal link and `goto()` goes through `resolve()` from `$app/paths`,
which the `svelte/no-navigation-without-resolve` lint enforces:

- Build a path with a route id and params: `resolve('/stories/[id]', { id })`.
  A static hash can ride on the id: `resolve('/universes/[id]/[[section]]#import-story', ...)`.
- Add query parameters with `withQuery(path, { scene: id })` from `#lib/href`.
  It encodes values, drops empty ones, extends an existing query string, and
  keeps the `ResolvedPathname` type. Do not put dynamic values in the route
  id's query string, and do not build `${path}?a=${b}` templates.
- Type every prop, field and return value that carries an app path as
  `ResolvedPathname` (from `$app/types`), so the lint can follow it through
  components. A `string` breaks the chain.
- External links carry `rel="external"`. An href that arrives as data (a
  search result, a notification) is cast to `ResolvedPathname` at the
  boundary with a comment saying where it came from.
- The lint has no type information in plain `.ts` files, so a `goto()` there
  on a typed path still needs a disable with a reason.

## CSS file map

Load order in `src/routes/+layout.svelte`: `tokens.css`, `theme.css`, `board.css`,
`pages.css`, `admin.css`, `editor.css`, `review.css`, `menus.css`,
`primitives.css`, `chrome.css`, `surfaces.css`, `public.css`. All global and
unscoped, so a later file silently wins a specificity tie; check for an existing
definition before adding a class.

- `tokens.css` - tokens and base element rules only. No components.
- `theme.css` - the workspace shell and its components (outline rows,
  panels, editor chrome, entity UI).
- `board.css` - the status board (lanes and cards) shared by `SceneBoard`
  and `StoryBoard`.
- `pages.css` - the page/settings shells, buttons, forms, cards.
- `admin.css` - settings and admin surfaces (used by account pages too).
- `editor.css` - CodeMirror-specific rules (mention underlines, hover
  cards, autocomplete popup).
- `review.css` - review surfaces.
- `menus.css` - the shared popover/menu skin.
- `primitives.css` - the families that had no single owner before: the modal,
  the empty state, the chip remove affordance, and the shared focus ring.
- `chrome.css` - the one navigation bar, the mode strip's skin, `.side-nav`.
- `surfaces.css` - the right pane's panel strip and panel head,
  `.contents-nav`, the creation menus and `.collection-empty`, and the reading
  pages.
- `public.css` - loaded last, so it wins over any screen-local skin. The
  signed-out surfaces: the public shell, the hero, the `.ws-*` figure and its
  posture strip, `.model-*`, and the `.auth-*` card every signed-out form sits
  in.

Component `<style>` blocks are for genuinely local layout only. If a rule
could apply anywhere else, it belongs in the shared files. Never redefine a
shared class inside a component (this still happens for `.btn-sm` and
`.field-hint`; see below).

## New page checklist

1. Pick the shell - workspace if the page reads or changes the work, settings
   if it configures something - and wire `AppBar` with a path built from
   `#lib/chrome.ts` and the tools cluster that shell provides. A new page adds
   a crumb; it does not add a bar.
2. Compose from the canonical primitives above; extend shared CSS if a
   variant is genuinely missing.
3. On a workspace page, decide each of the five panels' subject and pass them
   to `visiblePanels()`; render the pane through `PanelStrip`, and leave the
   pane out entirely when nothing has a subject. Never rename a panel, never
   disable one, never invent a sixth.
4. If the page is a collection, it makes new things from its own header with
   `NewMenu`: make, rule, import, one help line.
5. Tokens only; no raw colours, no `[data-theme]` branches, no token
   fallbacks.
6. Check dark, light, and warm, plus compact density if the page has rows.
7. Keyboard: everything reachable, visible focus, `aria-label` on icon-only
   controls, Escape closes any overlay. One h1, one `main id="main"`, named
   side panes; add the page to `e2e/accessibility.spec.ts` if it is a main
   route.
8. Empty, loading, and error states use the shared patterns.
9. UI text follows the writing rules; help articles updated if behaviour
   changed. The word "Session" does not appear in the product.
10. Update this sheet if you added or changed a primitive.

## Known drift - do not copy, consolidation backlog

Found in the 2026-07 audit. Copying any of these into new code makes the
problem worse; fixing them is scheduled work, not drive-by refactoring.

### Removed in the primitives consolidation

These names no longer exist. They are listed so an older screenshot, branch
or design note that still mentions them can be read; do not reintroduce
them.

- Button skins folded into `.btn` and `.icon-btn`: the whole `.rv-btn`
  family, `.rv-quick-btn`, `.rb-btn`, `.btn-mini`, `.mini-btn`,
  `.tool-btn`, `.send-btn`, `.pop-open`, `.rv-scene-comment`,
  `.rv-acceptall`, `.trash-act`, `.rel-remove`.
- Tab and filter strips folded into `.seg`: `.rtabs`/`.rtab`,
  `.rv-filters`/`.rv-filter`/`.rv-filter-n`, `.rv-mtabs`/`.rv-mtab`/
  `.rv-mtab-n`, `.revision-filter-chip`.
- The three hand-rolled modals folded into `.modal-backdrop`/
  `.modal-panel`: `.palette-*`, `.review-modal*`/`.rm-title`/`.rm-actions`,
  `.help-overlay`/`.help-modal*`/`.help-close`/`.help-eyebrow`.
- Empty states folded into `.empty-state`: `.empty`, `.rv-panel-empty`,
  `.rv-empty-scene`, `.block-empty`, `.trash-empty`, `.search-empty`,
  `.note-empty`, `.bell-empty`, `.web-empty`, `.lane-empty`,
  `.insights-empty`, `.empty-body`.
- Labels and tokens folded into `.pill` and `.chip`: `.rv-type-pill`,
  `.trash-kind`, `.revision-source-kind`, `.rv-sub-chip`, `.pop-chip`,
  the `.note-tag*` family.
- Dead CSS swept at the same time: `.icon-button`, `.add-mini`, the
  `.ctx-menu`/`.ctx-item` system, `.settings-nav`, the `.note-card` block,
  the `.kbd` class (the bare `kbd` element rule stays), `.quick-select`,
  `.storage-bar`/`.usage-bar`, `.goal-bar`, `.ac-menu`/`.ac-item`/
  `.ac-name`/`.ac-kind`, `.entity-pop`.

### Removed in the surfaces pass

- `SessionPanel.svelte` and its `/api/universes/[id]/session` endpoint. The
  word "Session" named a sitting, not a panel; the stats it carried are the
  "Writing sessions" section of a universe's insights page, universe-scoped.
  Its CSS went with it: `.sess-grid`, `.sess-stat`, `.sess-n`, `.sess-l`,
  `.goal-meta`, `.streak-row`, `.streak-day`.
- `.rv-panel-title` (the review panel's own heading) folded into
  `.panel-head`; `.rv-rhead` folded into `PanelStrip`'s `.right-head`.
- `.card-add-stack` and `.card-add-import` (the dashed tile plus an import
  text link under every grid), folded into one `NewMenu` per collection.

### Removed in the public surfaces pass

- The whole `.landing-*` block: `.landing-surface`, `.landing-nav`,
  `.landing-hero`, `.landing-hero-inner`, `.landing-kicker`, `.landing-title`,
  `.landing-tagline`, `.landing-cta`, `.landing-features`, `.landing-feature`,
  `.landing-feature-marker`, `.landing-feature-body`, `.landing-foot`. It was a
  bespoke frame with its own nav and its own one-line footer, and the auth
  pages borrowed it. `public.css` owns the signed-out surfaces now, over the one
  bar and the reading pages' footer. Do not reintroduce a page-specific header
  or footer for a public page.
- `AuthShell`'s component-scoped `:global` block for `.auth-card`,
  `.auth-title`, `.auth-lede`, `.auth-note` and `.auth-links`. Those classes
  live in `public.css`, so the pages that use them and the pages that do not
  read from one file.
- The prototype's `[data-signup='closed']` attribute switch and its
  `.signup-closed` / `[data-signup-only]` rules. That is scaffolding for static
  HTML; Svelte renders from the mode.

### Removed in the duplicate and dead CSS sweep

- One home each: the assistant chat block lives in `AssistantPanel.svelte`
  (the `theme.css` copy is gone); the `.insp-*` body, `.inspector` and
  `.inspector-scroll` live in `EntityCard.svelte`; `.inspector-head`,
  `.back-btn` and `.inspector-kind` are global in `theme.css`, shared by
  `EntityCard` and the review composer (the `review.css` copy is gone);
  `.revision-dot*` and `.brand-name` live in `pages.css`; the board, lane and
  card rules shared by `SceneBoard` and `StoryBoard` live in `board.css`.
- The admin table's action cell is `.cell-actions` / `.cell-actions-inner`.
  It used to be `.row-actions`, which `surfaces.css` also defines as a flex
  cluster, so the table cell was being turned into a flex box.
- Dead CSS: the `.ctx-*` leftovers, `.trash-section/head/title/name`,
  `.settings-layout/content/section` and the `fadeIn` keyframes,
  `.storage-cap/legend/seg` and `.legend-*`, the gated admin card
  (`.is-gated`, `.gate-head`, `.gate-body`), the `[data-tfa]` state switch,
  `.qr-grid`, `.notes-wrap`, `.notes-head`, `.note-editor`, `.note-edit-*`,
  `.note-rename`, `.note-back`, `.tag-cloud`, `.tag-count`, `.quick-row`,
  `.quick-label`, `.quick-foot`, `.collapsible`, `.button-card`,
  `.md-body`, `.editor-kicker/title/body`, `.detail-title/role`,
  `.focus-foot`, `.rename-input`, `.ghost-anchor`, `.no-underline`,
  `.search-hint`, `.grip`, `.avatar-me`, `.brand`, `.text-link`, `.spacer`,
  `.avatar-dd-kbd`, `.admin-stat-ic`, `.link-ic`, `.num`, `.category-drag`,
  `.category-swatch`, `.user-row-note`, `.input-muted`, `.behavior-toggle`,
  `.modal-label`, `.rv-card-quote`, `.rv-rationale`,
  `.reader-pager`, `.insp-related`.
- `sheets.test.ts` fails when a selector gets a standalone rule in two
  places across the global sheets. A selector may still appear in a grouped
  rule next to its own.

### Still outstanding

Duplicated definitions (later file or component style wins): `.btn-sm`,
`.field-hint`, `.swatch`, `.chip-x`, `.modal-foot-note`, `.new-caret`,
`.category-delete`, `.trash-list`, `.prose`, `.r-line` and `.ent-row` are
redefined in a component's `<style>` block as well as a global sheet;
`.chapter-row`/`.scene-row`.

Hard-coded colours that bypass tokens: the `.swatch-custom` gradient hexes,
the `#000` used to darken accent gradients and hover fills, and the
`rgba(255, 255, 255, ...)` inset highlights. The `var(--token, #hex)`
fallbacks and every bare `#fff` are gone (white now comes from
`--accent-contrast`, `--danger-contrast`, `--on-color` or `--qr-bg`), and
`tokens.test.ts` keeps them out.

Parallel systems pending a decision: `.saved` vs `.save-status`;
`FormStatus.svelte` vs `.form-error`/`.form-saved`; six avatar classes.

Focus reachability is its own pass: the ring is defined and shared, but the
sidebar rows (`.ent-row`, `.scene-row`, `.chapter-row`) are only reachable
once the drag handlers stop swallowing keyboard events.

## Component index

Reusable primitives: `Icon`, `EntityBadge`, `EntityQuickCard`, `FandomSuggest` (a text box with
fandom-list suggestions as a combobox; new universe and universe settings), `TagInput` (chips; optional
`suggestions` for the browser's completion list, used by story fandoms and tags; optional
`splitOnComma`, off by default so a comma stays part of a value such as an alias "Smith, John",
on for story tags so a typed or pasted comma ends a chip while a picked suggestion stays whole;
`inputId` for a `<label for>` outside),
`ModeSwitcher`, `PanelStrip`, `NewMenu`, `ThemePicker`, `CrumbMenu`,
`SidebarSearch`, `HelpLink`, `FormStatus`, `ReviewAvatar`, `ReviewReplyForm`,
`ReviewReplyRow`, `ReviewMarginRail`, `ReviewSelectionToolbar`.

Shared composites: `AppBar`, `SettingsShell`, `SettingsNavItem`, `DocsShell`, `AuthShell`,
`ReaderFooter`, `ShelfGrid`, `StoryLabels`,
`UserMenu`, `NotificationBell`, `BackgroundJobs`, `ActivityCenter`, `ViewMenu`,
`EditorToolbar`, `SelectionMenu`, `NotesWorkspace`, `NotesSidebar`, `NoteListCard` (one scope's notes in
a Notes panel, with its own New note and All notes), `PlanSidebar`,
`StoryOutline`, `StoryRowMenu`, `StoryDraftsMenu`, `RevisionHistory`, `EntityBadgePicker`, `EntityGallery`,
`EntityRelationships`, `ReviewSurface`, `ReviewPanel`, `ReviewCommentCard`,
`ReviewSuggestionCard`, `ReviewSceneHead`, `AssistantProposal`, `AssistantDraft`, `AssistantChapterDraft`, `DraftCostNote`,
`SearchIndexAsk` (the estimate question before a large search index, with its refusal line; driven by
`SearchIndexFlow` in `#lib/search-index.svelte.ts`, on the account page and the universe page),
`ConnectionPicker` (which connection profile a use runs on: a select of the writer's profiles of one
type saved on change through the account page's `useConnection` action, with "Add a connection"
opening `ConnectionCreateForm` in place; with no profile of the type it shows the create form at once and
the new profile is the one in use, so first-time setup is one step; holds its own forms, so never sits
inside another form).

Single-purpose surfaces: `Landing`, `CommandPalette`,
`SceneEditor`, `StoryPreview`, `NoteEditor`, `RevisionPreview`,
`ExportPanel`, `AssistantPanel`, `AssistantCommandMenu`, `AssistantModelMenu`, `ScopeModels`, `ScopeVoice`, `AssistantContextPicker`, `CoauthorPanel`,
`ReviewWorkspace`, `ReviewEditor`, `ReviewModal`, `FindReplaceModal`, `RoleTuningModal`, `NarrateModal`,
`EntityEditor`,
`EntityCard`, `RelationshipWeb`, `SceneBoard`, `StoryBoard`.
