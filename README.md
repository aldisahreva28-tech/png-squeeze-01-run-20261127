# PNG Squeeze — make.fun entry

[![PNG Squeeze](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/aldisahreva28-tech/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/aldisahreva28-tech/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeezes 1280×720 screenshots into the smallest possible lossless PNG.
Practice score **720,560** (house baseline fixed-paeth: 420,399).

## How it works

1. **Decode** the input PNG (stored, colour type 6) to raw RGBA.
2. **Analyse** each image: ≤256 unique colours → palette (colour type 3,
   with tRNS when any alpha < 255); all-opaque grey → type 0; grey + alpha
   → type 4; all-opaque colour → type 2; otherwise RGBA type 6.
3. **Filter per row**: tries fixed filters 0/1/2/4 plus per-row `minsum`
   (lowest signed-sum), `pairs` (fewest distinct byte pairs) and `brute`
   (deflate each row under every filter and keep the best) — the cheapest
   candidate at zlib level 6 wins.
4. **Deflate, three ways, keep the smallest**:
   - zlib level 9 (default, FILTERED, memLevel 8),
   - zlib level 9 with a `Z_SYNC_FLUSH` every 256 KiB (restarts the Huffman
     tables, adapting them to regions whose statistics change abruptly),
   - a hand-written zopfli-style deflate: hash-chain LZ77 with lazy
     matching (a match is only taken when it beats emitting its bytes as
     literals, using dynamic-table literal costs), length-limited Huffman
     tables (heap tree + overflow repair), dynamic-vs-fixed tables chosen
     per 256 KiB block by exact bit cost, and two parse passes (the second
     re-parses with the real dynamic literal costs from the first).
5. **Deterministic**: fixed work only — fixed chain depth, block size and
   candidate count, no clock, no randomness. Two runs write byte-identical
   files. About 34 s for the 8 practice images on 1 CPU (limit 60 s).

## How to run

```sh
node main.ts
```

It reads `$MAKEFUN_INPUT_DIR/<id>/image.png` and writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` (defaults: `input` / `output`),
creating the output directories itself. Node 22, built-in modules only.
