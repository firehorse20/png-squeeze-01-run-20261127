# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![entry rank](https://make.fun/badge/png-squeeze-01-run-20261127/firehorse20/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![entry reward](https://make.fun/badge/png-squeeze-01-run-20261127/firehorse20/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

An entry for the [make.fun bounty "Squeeze screenshots into the smallest PNG"](https://make.fun/bounty/png-squeeze-01-run-20261127): one program, `main.ts`, that reads eight 1280×720 RGBA screenshots and writes each one back as a PNG, losslessly, in as few bytes as it can.

## How it squeezes

- **Colour reduction first.** A palette when the image holds at most 256 colours (entries ordered by luminance, transparent entries first so `tRNS` stays short), grey or grey+alpha when every pixel is grey, RGB/RGBA otherwise, and a single transparent value keyed by `tRNS` instead of a whole alpha channel when the image allows it.
- **Per-row filter choice by trial.** Each row is filtered all five ways and the way that deflates smallest, given the 32 KiB written before it, is kept; a fixed filter throughout is also weighed, because on a flat or transparent background no filter at all can beat every filtered row.
- **A DEFLATE encoder of its own.** Hash-chain longest-match search, optimal parsing priced with the exact Huffman code lengths of the block, iterated from a greedy first parse, and blocks split where splitting pays. A plain zlib level 9 stream of the same filtered data is the safety net; the smaller of the two ships.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22, no dependencies, no network, no clock, no randomness: two runs write the same bytes.
