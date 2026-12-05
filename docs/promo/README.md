# hexactra promo videos

| File | Format | Length | Use |
|---|---|---|---|
| `hexactra-promo.mp4` | 1920×1080 | 72 s | The full promo |
| `hexactra-teaser.mp4` | 1920×1080 | 24 s | Social teaser, landscape |
| `hexactra-teaser-vertical.mp4` | 1080×1920 | 24 s | Social teaser, vertical |
| `hexactra-promo.gif` | 640×360 | 72 s | Silent preview of the full promo in the main README |

- The videos have burned-in captions and an original, generated music track (nothing to license).
- The sign-in, one-time code and fleet scenes are illustrations with invented names (`Northlake Bank`, `alex@example.com`, `home-node`). The browser footage and the run figures (6 min 28 s, 24 steps, $0.64) come from a real run.
- GitHub does not play a video file stored in a repository inside a README, so the main README shows the GIF and links to the video.
- Brand rules: [docs/brand/README.md](../brand/README.md).

## Source

[`source/`](source/) holds everything that builds these files: the scenes (`promo.html`, `vertical_scenes.js`), the renderer (`render.js`), the music generator (`music.py`), the footage clips and `build.sh`. See [source/README.md](source/README.md).
