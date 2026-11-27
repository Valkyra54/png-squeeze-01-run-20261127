# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Valkyra54/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Valkyra54/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG squeezer: it reads each 1280×720 RGBA screenshot from
`/input/<id>/image.png` and writes the same pixels in as few bytes as possible
to `/output/<id>/image.png`.

How it works, per instance, all decisions derived from the pixels:

- decode the input with an original PNG decoder (bit depth 8, colour types
  0/2/3/4/6, CRC-checked, single zlib stream);
- analyse the pixels: opaque, grey, distinct-colour count, one transparent
  key colour;
- build the forms the analysis supports: palette (count order and luminance
  order), grey, RGB, grey+alpha, RGBA;
- filter each form with single filters and with per-row adaptive choices
  (least signed sum, fewest distinct byte pairs, brute force with a level-4
  deflate trial after 32 KiB of context);
- screen every filtered candidate cheaply at zlib level 6, then encode the
  best two with zlib level 9 (memLevel 8 and 9, default and filtered
  strategies) and with banded deflate — one zlib stream, `Z_SYNC_FLUSH`
  between bands of 45/90/180/360 rows — and keep the smallest complete file;
- verify by decoding the written file and comparing every pixel; on any
  mismatch the input file is written instead.

Deterministic: no clock reads, no randomness, no environment reads, fixed
work per instance, so two runs produce byte-identical outputs.
