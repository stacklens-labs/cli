# Banner source

`banner.html` renders `../stacklens-cli-banner-light.png` and `../stacklens-cli-banner-dark.png` (1280×600 at 2×). The terminal shows real
output of `stacklens companies stack stripe` (09.12.2026). To re-render, put the Inter TTF files and the two
Stacklens logo SVGs next to `banner.html`, make `banner-light.html` / `banner-dark.html` by replacing `THEME`
(`light`/`dark`) and `LOGO` (the logo file name), then run `python shot.py <this folder>` (Playwright, Chromium) and copy `banner-<theme>.png` over
`../stacklens-cli-banner-<theme>.png`. GitHub and browsers cache images by URL: after a visible change, rename the
files and their links in `README.md` and `org-profile/README.md`.
