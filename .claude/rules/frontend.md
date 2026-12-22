---
paths:
  - "src/components/**/*.{ts,tsx}"
  - "src/app/**/*.{ts,tsx,css}"
  - "src/hooks/**/*.{ts,tsx}"
  - "src/stores/**/*.ts"
  - "src/lib/**/*.{ts,tsx}"
  - "src/providers/**/*.{ts,tsx}"
  - "src/types/**/*.ts"
---

# Frontend conventions

Long-form reference: `docs/PATTERNS.md` §79 (design system) and §80.6.

## Design tokens — no raw colours at all

`yarn lint:tokens` bans every shade-numbered Tailwind palette hue (`red-500`,
`zinc-700`, `blue-400`, …) and every hex literal across `src/components`,
`src/app`, `src/lib` and `src/hooks`, at a literal-zero baseline. It is a CI
gate. Use the token families:

- **surfaces** — `bg-background` / `bg-card` / `bg-muted` / `bg-accent` (hover) /
  `bg-surface-raised` / `bg-surface-sunken`
- **ink** — `text-foreground` / `-secondary` / `text-muted-foreground` /
  `text-foreground-faint`
- **brand** — `bg-brand`, `bg-brand-subtle`, `text-brand-subtle-foreground`,
  `border-brand-border`
- **status** — `danger` / `success` / `warning` / `info` / `merged`, each with
  `-subtle` and `-subtle-foreground`
- **elevation** — `shadow-e1` rows, `shadow-e2` popovers, `shadow-e3` modals

A fixed palette that genuinely can't be a token (priority swatches, cursor
colours, accent swatches) lives in `globals.css` and is referenced from `.ts` as
a `var()` string, never inlined.

**Brand roles follow the user's accent; status roles never do.** Status encodes
data — "this failed" must mean the same thing under every accent.
`src/lib/accent.test.ts` enforces both halves, `src/lib/contrast.test.ts`
asserts the fill/ink pairs.

`--border` is decorative and deliberately unasserted; `--input` is the control
boundary held at ≥3:1 for WCAG 1.4.11. Bound an input with `border-input`.

## Styling

- TailwindCSS v4 + shadcn/ui only — no CSS Modules, no styled-components. Dark
  mode via `next-themes` (class-based); accent colour via the `accent` cookie +
  `data-accent` on `<html>` (see `src/lib/accent.ts`).
- Use `cn()` from `@/lib/utils` (clsx + tailwind-merge) for all class merging —
  never template-literal concatenation.
- **Icon-sized controls take a mobile touch target from a constant, never a
  hand-typed class string.** `TOUCH_TARGET` (from `@/lib/utils`) raises a control
  to 44px below `md` with a width *floor*, so a trigger whose label is wider than
  its icon still fits; `TOUCH_TARGET_SQUARE` pins an exact 44×44 for controls
  wrapping a fixed-size icon. These are strings rather than a `Button` variant
  because most such controls are raw `<button>`/`<Link>` elements and
  `SelectPopover` renders its own trigger, exposing only `triggerClassName`.
- A class containing `overflow-auto` / `overflow-x-auto` / `overflow-y-auto` makes the
  element `position: relative` (base layer in `globals.css`), so `sr-only` and other
  absolute children stay inside the scroller. A hand-written scroll container needs
  `relative` itself, or such a child makes the whole document scrollable.
- Typography: `--font-sans` is Instrument Sans, `--font-mono` is Geist Mono, both
  vendored under `src/app/fonts` and loaded with `next/font/local` (never
  `next/font/google` — the build must not depend on a font CDN). Identifiers,
  counts, estimates and timestamps go in `font-mono tabular-nums`.
- `/design` renders the whole token layer and every primitive across all three
  accents and both themes. Open it when changing anything in `ui/` or
  `globals.css`; this repo's CI has no visual regression suite.

## Primitives — extend these, don't hand-roll

In `src/components/ui/`:

- `Button` (CVA)
- `Badge` (CVA) — shape via `variant`: `pill` / `square`; colour via `tone`:
  `brand` / `danger` / `info` / `muted` / `none` / `outline` / `success` /
  `warning`. **There is deliberately no `solid` variant** — it hardcoded
  `text-white` over caller-supplied status fills and failed contrast (~1.4:1 on
  `--warning` in dark). Solid status chips are `tone` pills.
- `UserAvatar`, `Input`, `Textarea`, `Switch`, `EmptyState`
- `ProgressBar` — track sizing comes from `className` (`h-2`, `h-1.5 w-16`); the
  fill is `bg-brand` unless `fillClassName` overrides it (`bg-success` for the
  sub-issue completion bar).
- `ColorDot` — `sm` (8px, labels) / `md` (10px, workflow states). Backs
  `LabelDot` / `StatusDot`. The colour is entity data from the DB, so it stays an
  inline `backgroundColor`, not a token.
- `SegmentedControl` — the small bordered toggle used by the analytics sections.
- `SimpleSelect` (from `ui/select`) — its accessible name is "label: value"; match
  on a regex in tests, not on the label alone.
- `Skeleton` + `LoadingRegion` / `RowsSkeleton` / `PageSkeleton` /
  `IssueListSkeleton` / `IssueSkeleton` / `DetailPanelSkeleton` /
  `SidebarSkeleton` (from `ui/skeleton`)
- `SelectPopover`, `SearchableSelectPopover` (generic searchable dropdown — see
  `CycleSelect` / `ProjectSelect` for usage). `POPOVER_ITEM_CLASS` (exported from
  `ui/select-popover`) is the shared class for a single option row in any popover
  panel — a constant rather than a component, because the primitive's roving-focus
  query walks the real buttons each call site renders. Panels open in the browser's
  top layer and `usePopoverPlacement` picks the side, the edge and the maximum
  height, so no scroller or transformed ancestor clips them: pass `align`, never
  `top-full` / `bottom-full` / `left-0` in `panelClassName`.
- `ModalDialog` + `ModalHeader` / `ModalFooter` (native `showModal()` — real
  focus trap; Escape arrives as the `cancel` event)
- `PageHeader` / `Toolbar` — the single page-chrome header and its control strip.
  Never hand-roll a page header.

In `src/components/shared/`: `ConfirmDialog` (destructive confirmations — always
prefer over `window.confirm`), `PromptDialog` (one short string before an action
runs — always prefer over `window.prompt`), `InlineRetry` (a failed fetch must offer a retry,
never render as an authoritative empty state), `SettingToggleRow`,
`SyncErrorState`, `UpdateFormFields`, `CreateUpdateForm` / `EditUpdateForm`,
`DeleteUpdateButton`, `SectionHeader` + `SectionAddButton` (the uppercase
subsection header and its "+ Add X" control — pass `as` to keep the heading
level right; `SectionAddButton` is usable standalone where the surrounding row
isn't a `SectionHeader`). Add cross-feature building blocks here.

Feature-local shared pieces stay in their feature directory: `ReactionEmojiOptions`
(`issues/reaction-emoji-options.tsx`) is the QUICK_EMOJIS grid rendered inside a
reaction `SelectPopover`, shared by the issue reaction bar and comment cards.

Loading states shimmer **and** announce: a `Skeleton` is `aria-hidden`, so wrap
it in `LoadingRegion` (`role="status"` + `aria-busy` + sr-only text). Never
hand-roll an `animate-pulse` block. A pulsing *dot* is the exception — there a
pulse means "live" (connection status, pending write), not "loading".

## File layout

- Component files live in `src/components/<feature>/` — feature-grouped,
  kebab-case filenames. Interactive components are `'use client'`; pages and
  layouts are server components.
- Large client-only widgets use `dynamic(..., { ssr: false })` with a `.lazy.tsx`
  suffix (e.g. `tiptap-editor.lazy.tsx`, `issue-detail-panel.lazy.tsx`).

## MobX

- Wrap components with `observer()` from `mobx-react-lite`.
- Use the `useStore()` hook (from StoreProvider context) to access RootStore —
  never import `getRootStore()` directly. No Redux/Zustand/React Query/SWR; use
  `useState` for ephemeral local UI state only.
- Use `store.pool.size` as a `useMemo` dependency, not the Map itself — and only
  when the result depends on membership alone. A field edit, a re-parent and
  an optimistic row being confirmed keep the size constant, so anything that filters
  or sorts on row fields must be computed inline under `observer()`.
- `TransactionQueue` instances share a singleton in-memory FIFO backed by an
  IndexedDB `pendingTransactions` table. `new TransactionQueue()` per component
  mount with `useMemo(() => new TransactionQueue(), [])` is still the convention
  — every instance enqueues into the shared queue. Pending transactions survive a
  page reload, scoped to the session that enqueued them (`orgId`/`userId` from
  the JWT). `SyncProvider` calls `TransactionQueue.setActiveSession(...)` then
  `TransactionQueue.hydrate(session)` once at app boot; rows from other sessions
  are deleted, not replayed.
- A layout-level effect that fills a store a page renders from on load goes through
  `afterHydration()` (`src/lib/after-hydration.ts`). The page is a separate Suspense
  boundary that hydrates later than the layout; writing earlier is React error #418.
  `<PageHydrated />` inside that boundary releases the callbacks.
- An optimistic row uses the id it is created with (client UUID, also sent as
  `input.id`), never a placeholder id. See PATTERNS.md §12.

## Hooks and interaction contracts

- Fetch-on-mount goes through `useRetryableFetch` — it owns the `reloadKey` /
  cancelled-flag state machine and pairs with `InlineRetry`. Pass
  `{ silent: true }` for post-mutation background refreshes so they don't
  re-flash the skeleton. It returns `cause` — the thrown error itself —
  alongside the `error` boolean. A missing row is data (it never trips `error`); a
  refusal *does* trip `error`, so check `isPermissionError(cause)` **before** the
  `error` branch or a non-admin gets a Retry that can never succeed. Render
  `getErrorMessage(cause, …)` only under `(admin)/admin/**`, where the server's
  own text is the diagnostic; workspace pages show the localized fallback. A page that seeds form
  fields from the response passes `options.onData`; a one-shot toast or log on
  failure passes `options.onError`. Neither goes inside the fetcher, which stays
  pure. See PATTERNS.md §80.6.
- **Values a page must render correctly on first paint come from the root
  layout, not from a fetch.** The accent cookie, the collab config and the
  product name (`BrandingProvider` / `useAppName()`) are all resolved in
  `app/layout.tsx` — a server component — and handed to a client provider. A
  bootstrap payload or a client fetch means a flash of the wrong value, and
  goes stale on a cache-warm boot that never re-bootstraps.
- **A custom TipTap command is declared, not cast.** Each node that adds one
  carries its own `declare module '@tiptap/core' { interface Commands<ReturnType> }`
  block next to the node (`details-node.ts`, `embed-node.tsx`, `mermaid-node.tsx`).
  The augmentation does reach `RawCommands` despite `@tiptap/core` shipping
  bundled types — verified, not assumed. Without it `addCommands()` only
  type-checks behind `as never`, and every call site has to cast its way to a
  command the compiler cannot see.
- Issue mutations from components: use `useIssueCreate(team, states)` and
  `useIssueUpdate()` — they own the optimistic apply, TransactionQueue enqueue,
  rollback and failure toast. Map store models with `toIssueUsers` /
  `toIssueLabels` from `@/lib/issue-mappers`; don't hand-roll the mapping.
- Emoji reactions: `useReactionCounts(reactions, viewerId)` returns the per-emoji
  `{ count, reacted }` map. Don't re-roll the reducer — it lived twice, verbatim,
  in the issue reaction bar and comment cards before it was extracted.
- Issue creation UI: there is exactly one create modal — `GlobalCreateIssueModal`,
  mounted in `WorkspaceClient` and driven by `uiStore.openCreateIssueModal()`.
  Open it via the store; never mount a second `CreateIssueModal`.
- **A popover panel that should open focused on a form control marks it
  `data-autofocus`.** `usePopoverPanel` otherwise focuses the selected option,
  then the first focusable element in document order — which is the wrong element
  whenever a clear/reset button precedes the field (the due-date picker's first
  Enter used to wipe the date). Do not add a self-focusing effect inside the
  panel: a child effect runs before its parent's, so the panel wins and the two
  fight.
- Dropdown/popover state: use `usePopover({ open?, forceOpen?, onClose?,
  closeOnEscape? })` from `@/hooks/use-popover` — returns `{ open, setOpen, ref }`.
  `open` is fully controlled; `forceOpen` is a one-shot uncontrolled open. For
  outside-click only, use `useOutsideClick` directly.
- **Escape contract:** whichever surface consumes an Escape must claim it
  (`preventDefault` + `stopPropagation` — `useOutsideClick` does this for
  popovers, capture-phase). Window-level Escape listeners on parent surfaces must
  ignore handled events (`if (e.defaultPrevented) return`). One Escape closes
  exactly one surface.
- Toasts: use the `@/lib/toast` wrapper, never import sonner directly. It exposes
  `error` / `info` / `success` / `warning` plus `undo(message, label, onUndo)`,
  `loading`, `promise`, and `dismiss(id)`. `TransactionQueue` permanent failures
  with no per-call `onError` fall through to a default toast registered by
  `SyncProvider` — never rely on that as the primary UX for a known failure path.
