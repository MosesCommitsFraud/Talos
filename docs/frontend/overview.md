# Frontend overview

The UI in `web/` is the **only** frontend — a React 19 + Vite + TypeScript app styled
with Tailwind v4 and Radix primitives. It's built to `web/dist` and served by the
FastAPI app at `/`.

!!! info "History"
    The legacy vanilla-JS UI was removed from `main`; a snapshot lives on the `legacy`
    branch. The brand accent stays `#3d87cb` and the design intentionally avoids the
    default shadcn look.

## Stack

| Concern | Choice |
|---------|--------|
| Framework | React 19 |
| Build | Vite |
| Language | TypeScript |
| Styling | Tailwind CSS v4 (`@tailwindcss/vite`) |
| Primitives | Radix UI (`dialog`, `dropdown-menu`, `tooltip`, `context-menu`) |
| Server state | TanStack Query (`@tanstack/react-query`) |
| Client state | Zustand (`web/src/state/`) |
| i18n | i18next / react-i18next |
| Markdown | react-markdown + remark-gfm + rehype-highlight |
| Icons | own set, `src/lib/icons.tsx` (16 px grid, 1 px lines) |
| Fonts | Inter, IBM Plex Mono (`@fontsource*`, bundled) |

## Layout

```
web/src/
  api/          # client.ts (fetch wrapper) + types.ts (API types)
  state/        # Zustand stores: chat.ts, prefs.ts, ui.ts
  components/   # feature components + ui/ (primitives), settings/, auth/
  lib/          # helpers
  i18n/         # translations
  styles/       # Tailwind / global CSS
```

- **`api/client.ts`** is the single place API calls go through; **`api/types.ts`** holds
  the request/response types (kept in sync with the backend's Pydantic models).
- **`state/`** holds Zustand stores split by concern — chat session, user prefs, and UI.
- **`components/ui/`** are the low-level reusable primitives; the files directly under
  `components/` are feature-level pieces (Composer, Messages, Sidebar, …).

## Look

- **Colours, sizes, shadows** are tokens in `styles/tokens.css`; components use the
  Tailwind names made from them (`bg-layer-1`, `text-muted-foreground`, `shadow-raised`,
  `text-2xs`). No hex values in components.
- The one hue is `--brand-accent`. A branding profile sets it (`"accent"` in `brand.json`).
- Type is 13 px for the interface and 14 px for reading. Everything is in rem, so the
  density setting scales it.
- Something that is on or off is an `OnOff` in a settings row, a `Checkbox` in lists and
  tables, and a tick (`MenuCheck`) in menus.
- Ask with `askConfirm` / `askText` (`components/ui/ask.tsx`), not with the browser's
  `confirm` and `prompt`.

## What loads when

The start bundle holds the chat only. Pages, dialogs and side panels are chunks of their
own (`lazyNamed` in `lib/lazyNamed.ts`), as are the second language, formulas, code
colours and the logo animation (`lib/lazyModule.ts`).

## Running it

```bash
cd web
pnpm install
pnpm dev          # Vite dev server (proxies /api to the backend)
pnpm dev:mock     # dev server against mocked API responses
pnpm build        # type-check + production build → web/dist
pnpm typecheck    # tsc -b only
```

See the [component catalog](components.md) for the main components and where they live.
