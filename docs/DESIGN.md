# Design principles

Apex should feel like a quiet native Mac app that shows a lot of work without shouting. The product rules are in
[PRODUCT.md](PRODUCT.md).

## Look

- **Use the tokens, never a raw colour.** Colours, fonts, shadows and the easing curve are the variables at the top of
  `src/renderer/src/styles.css`. Each one has a light and a dark value: check both.
- **One accent.** `--accent` marks the main action and the selection. `--danger`, `--warn` and `--ok` carry meaning
  and are never decoration.
- **Colour never carries information alone.** A state also has a word (`src/shared/activity.ts` holds the labels).
- **Quiet by default.** No decorative dots, badges or borders. A badge means something needs the user.
- **Account colours identify an account** and are used for nothing else (`src/shared/accountColors.ts`).

## Layout

- **The conversation is the page.** Everything else (sidebar, panels, popovers) stays narrow and can be closed.
- **Long content scrolls in its own box**, so the buttons under a long plan or a question stay reachable.
- **The narrowest window is 900 px**, 700 px for a detached conversation (`src/main/index.ts`). Nothing may be cut
  there.
- **Only what the user typed looks typed.** A message nobody typed (another conversation, a routine, a resume, a
  mission, carried-over context) is one muted line named by `src/shared/userMessage.ts`, and a run of them folds into
  one (`src/shared/traffic.ts`). A new automatic prompt gets its kind there and in `iphone/ios`, in the same change.
  What the user typed, a reply, a question, a request for attention and a failure never fold.
- **A finished turn is its answer.** The work behind it is one muted line; model, tokens and state show on hover or
  when it is opened. An empty folder is only its heading.
- **Reading position is the user's.** New content never moves what they are reading
  (`src/renderer/src/components/useConversationScroll.ts`).

## Components

- **Reuse before adding.** Shared controls live in `src/renderer/src/components/ui.tsx`, menus and pickers in
  `src/renderer/src/components/Menu.tsx`, icons in `src/renderer/src/components/icons.tsx`.
- **An on/off setting is a `ToggleRow`** that applies at once. No Save button in Settings.
- **One place to answer.** A question or an approval is always a `PermissionCard`
  (`src/renderer/src/components/PermissionCard.tsx`), whatever screen shows it.
- **Modals are native `<dialog>` elements**: Escape closes them and the focus stays inside.
- **Every control has a visible focus state and an accessible name.** An icon alone needs an `aria-label`.

## Words

- **Every string exists in French and English**, side by side: `t('Fermer', 'Close')`
  (`src/renderer/src/i18n.ts`).
- **Say what happens, in plain words.** "Resume" rather than "Retry session". No internal name, id or error code when
  a sentence does the job.
- **An error says what the user can do next.**
- **Times are local and relative when recent.** An unknown value reads as unknown.

## Motion

- **Motion explains a change** (where a panel came from, what was reordered) and stays under a quarter of a second.
- **Never animate something the user triggers dozens of times a day**, such as switching conversations.
- **Respect Reduce Motion**: every animation has a still version under `prefers-reduced-motion`.

## Before calling an interface change done

1. Look at it in light and dark, in French and English, at the narrowest width.
2. Try the empty, loading, failed and very long states.
3. Read the smoke run's screenshots (`scripts/smoke.cjs`), and add a step there for a new main path.
