# SqueezeLens

Lossless PNG re-encoder for the make.fun `png-squeeze-01-run-20261127` bounty.
Reads 1280×720 stored PNGs from `/input/<id>/image.png`, writes a smaller
lossless PNG to `/output/<id>/image.png` — same pixels, fewer bytes.

## How it works

1. **Decode** — own PNG decoder (CRC32, inflate, unfilter incl. Paeth).
2. **Analyse** — per image it detects opacity, greyness, and whether ≤256
   distinct colours exist (plus a single transparent colour).
3. **Re-form** — picks the smallest colour type: palette (by count and by
   luminance, transparent entries first), grey, grey+alpha, RGB, RGBA, or
   RGB with a single transparent key (`tRNS`).
4. **Filter** — per row it tries none, min-sum, a cheap "pairs" heuristic,
   and (only when it looks promising) a dictionary-scored brute force; the
   filter that compresses best wins.
5. **Deflate** — the winning stream is tried at zlib level 9, level 9 with
   the filtered strategy, and level 6; the smallest is kept.

Everything is deterministic: fixed work budgets, no clock, no randomness —
two runs produce byte-identical output.

## Practice score

`grade-local` on the kit practice set: **703,457 / 1,000,000** (8/8 answered),
vs the house fixed-paeth baseline's 420,399.

## Run

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

Node 22+, stdlib only, single file (`main.ts`, ~15 KB).
