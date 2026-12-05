#!/usr/bin/env bash
# Builds the three promo videos and the README preview into ./out. Needs: node with playwright (Chromium), ffmpeg, python3 with numpy, xvfb-run.
set -euo pipefail
cd "$(dirname "$0")"
AF="loudnorm=I=-16:TP=-1.5:LRA=11"
ENC="-c:v libx264 -preset slow -crf 17 -pix_fmt yuv420p -movflags +faststart -ar 48000 -c:a aac -b:a 192k -shortest"
XVFB="xvfb-run -a -s"
SCREEN="-screen 0 2000x2100x24"

npm install --no-audit --no-fund
mkdir -p rec doc out

# 1. Footage clips to frame sequences (rec starts at 0095: the page reads frames by source time).
ffmpeg -v error -y -i footage/browser.mp4 -start_number 95 -q:v 3 rec/%04d.jpg
ffmpeg -v error -y -i footage/document.mp4 -q:v 2 doc/%04d.jpg

# 2. Music beds: total seconds, the time the beat starts, the time the last chord starts.
python3 music.py hero.wav 72 4.6 67.4
python3 music.py teaser.wav 24 4.6 19.4

# 3. Frames, in headful Chromium on a virtual display.
$XVFB "$SCREEN" node render.js frames 0 2160 fr
python3 build_vertical.py
W=1080 H=1920 FILE=promo-v.html $XVFB "$SCREEN" node render.js frames 0 720 frv

# 4. Encode. The landscape teaser is three ranges of the promo.
ffmpeg -v error -y -framerate 30 -i fr/%05d.jpg -i hero.wav -af "$AF" $ENC out/hexactra-promo.mp4
ffmpeg -v error -y -framerate 30 -i fr/%05d.jpg -i teaser.wav \
  -filter_complex "[0:v]select='lt(t,9.2)+between(t,16.8,26.99)+gte(t,67.4)',setpts=N/30/TB[v]" \
  -map "[v]" -map 1:a -af "$AF" $ENC out/hexactra-teaser.mp4
ffmpeg -v error -y -framerate 30 -i frv/%05d.jpg -i teaser.wav -af "$AF" $ENC out/hexactra-teaser-vertical.mp4
# The silent preview the main README shows: the full promo.
ffmpeg -v error -y -i out/hexactra-promo.mp4 \
  -filter_complex "fps=8,scale=640:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle" \
  out/hexactra-promo.gif
ls -la out
