[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/bagusin03/png-squeeze-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/bagusin03/png-squeeze-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

# PNG Squeeze — smallest lossless PNGs for drawn screenshots

An adaptive lossless PNG encoder for the make.fun **Squeeze screenshots into the smallest PNG** bounty. One program (`main.ts`, Node 22, built-ins only) answers all 8 instances of a set in a single run, deterministically, within the 60-second wall.

## How it works

Per screenshot it:

1. **Decodes** the stored RGBA PNG and analyses the pixels: opaque / grey / colour count (≤ 256) / a single fully-transparent key colour.
2. **Reduces the colour type**: palette (type 3, tried in count order and luminance order) for flat images, grey (type 0) or grey+alpha (type 4) for grey images, RGB (type 2) with a `tRNS` key when the only transparency is one exact colour, RGBA (type 6) otherwise. Fully transparent pixels keep their exact RGB values, as the rules require.
3. **Chooses the filter per row**: every fixed filter (0–4), the minimum-sum heuristic, the fewest-distinct-pairs heuristic, and brute force (each filter's row compressed by zlib level 4 after the previous 32 KiB of context). Candidates are screened with zlib level 6; the best two are re-checked over a small grid of zlib settings (levels 6/9 × memLevel 8/9 × default/filtered strategy), because zlib is not monotone in those settings on this data.
4. **Writes** the winning form as a strict checker-valid PNG: bit depth 8, no interlace, only IHDR / PLTE / tRNS / IDAT / IEND chunks, one zlib stream.

Everything is deterministic — no clock, no randomness, no network, no environment-dependent choices — so two runs write byte-identical outputs.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Layout

- `main.ts` — the whole encoder (decode, analyse, colour-type forms, filters, zlib grid, PNG writer)
- `LICENSE` — MIT
