# Oridag logo

| File | Use it for |
|---|---|
| `oridag-color.svg` | The main logo: the app icon, the app's sidebar, the browser tab, the README, anywhere it sits on a plain light or dark background. |
| `oridag-monochrome.svg` | Single-colour places: the empty state in the app (drawn in the text colour there), tray or menu-bar icons, print, and below about 20 px where the colour logo loses its detail. Change the `fill` to recolour it. |
| `favicon.png` | The square 96 px website favicon, rendered from the colour SVG for browser tabs and search results. |
| `social-preview.png` | The card shown when the repository link is shared. Upload it in the repository's Settings → General → Social preview. |

Generated from these files:

- `apps/desktop/resources/icon.png`: the desktop app icon, 1024 px. The colour logo on a light rounded tile, on the macOS icon grid (an 824 px tile with transparent margins).
- `packages/ui/public/logo.svg` and `favicon.svg`: copies of `oridag-color.svg` for the app.
- `packages/ui/src/components/Logo.tsx`: the monochrome paths, drawn in the surrounding text colour.
