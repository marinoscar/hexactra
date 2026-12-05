# Promo video source

Everything that builds the files in [`docs/promo/`](../README.md).

## Build

```bash
cd docs/promo/source
bash build.sh        # about 3 minutes; writes ./out
```

Copy what changed from `out/` to `docs/promo/` and commit it. `out/` and the other build folders are ignored by git.

Needs:

- Node with Playwright and its Chromium;
- `ffmpeg`;
- `python3` with `numpy`;
- `xvfb-run` on a machine without a desktop.

The frames are captured in **headful** Chromium (`headless: false`), under a virtual display where there is no desktop. Never render them headless (AGENTS.md, "Never a headless browser").

## Files

| File | What it is |
|---|---|
| `promo.html` | The 72 s landscape promo: every scene, its styles and its timeline. `render(t)` draws the frame at second `t`. |
| `vertical_scenes.js`, `build_vertical.py` | The 24 s vertical teaser. The script builds `promo-v.html` from `promo.html`'s styles and sign-in scene. |
| `render.js` | Captures frames: `node render.js frames <first> <last> <folder>`, or `node render.js stills 3,12.5` for check images. `FILE`, `W` and `H` choose the page and size. |
| `music.py` | Generates the music bed (original, nothing to license): `music.py out.wav <total> <beat starts> <last chord>`. One bar is 2.3 s, to match the scene changes. |
| `footage/browser.mp4` | The browser recording of a real run, cropped to the page's main column, with the owner's details blurred. |
| `footage/document.mp4` | The finished document, scrolled. |
| `build.sh` | Runs all of it. |

## Changing it

- **A caption or a scene:** edit `promo.html`. A scene is one `<div class="scene">` and one entry in `S` (`[start, end, draw]`).
- **Timing:** a scene's start and end are seconds in `S`. The landscape teaser is cut from the promo by the time ranges in `build.sh`; change them together.
- **Colors and type:** the brand tokens are the CSS variables at the top of `promo.html` ([brand guide](../../brand/README.md)).
- **New footage:** replace a clip in `footage/`. Crop out or blur anything personal before it is committed: this repository is public.

## What is real and what is illustration

- Real: the browser footage, the document, and the run figures (6 min 28 s, 24 steps, $0.64, 0 questions).
- Illustration: the sign-in, the one-time code, the task list, the plan panel, the controls and the fleet are drawn in HTML with invented names (`Northlake Bank`, `alex@example.com`, `home-node`).
