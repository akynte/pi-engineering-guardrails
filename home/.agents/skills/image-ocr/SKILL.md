---
name: image-ocr
description: Mandatory OCR-first workflow for reading text in images on this machine — the piocr CLI (RapidOCR), the crop/tiling recipe that works around the local vision model's small image-token budget, and the confidence rules that stop invented names, issue numbers, URLs and identifiers. Use whenever an image is attached, pasted from the clipboard, screenshot-verified, or when UI/text evidence is needed.
disable-model-invocation: true
---

# Image text reading (OCR-first)

The local model (`strata/qwen3.8-flash-next-iq3_xxs`, 8 GB RTX 4060 Laptop) reads a
picture through a **fixed image-token budget**, not at native resolution. Measured on
this machine, 2026-11-01:

| What was sent | prompt tokens | Result |
|---|---|---|
| one 1703x1310 GitHub screenshot, one request | 371 total (~340 for the image) | garbled: invented repo name, wrong issue numbers, then a repetition loop (`Closed #2137` x24) |
| the same screenshot as 3 horizontal bands | 930 (3 x ~300) | coherent: correct repo, correct issue numbers, correct Go 1.22 ServeMux wording |
| the same screenshot again, after the reader was raised to 1024 tokens | 1094, 29.3 s (no slower) | near-complete correct transcription |
| a 4x zoomed crop of one commit line, OCR first then vision model | 1133 | OCR and the vision model agreed on the username `cmdaltctr`; three earlier whole-page reads had rendered it three different ways |
| `piocr` on the same screenshot | 0 model tokens | 67 lines, mean confidence ~0.97, exact URL, exact issue/commit identifiers, 4.4 s |

So: **the vision model is a layout/visual judge here, not a text reader.** OCR is the
text reader. Never transcribe from the vision model when OCR is available.

## Order of operations for any image with text

1. **OCR first.** `piocr <image>` (about 1–5 s, no model tokens). Trust lines with
   `score >= 0.9`.
2. **Need more fidelity?** `piocr --upscale 2.0 <image>`, or OCR a crop of the region
   that matters. `piocr` exits **3** when any line fell below its confidence floor:
   that means names/numbers/identifiers in this image are *unconfirmed*.
3. **Ask the vision model only in crops** when you need layout, colour, ordering or
   "does this look broken" judgement:
   ```
   piocr --tiles 1x3 --save /tmp/tiles <image>     # 1x3 = 3 horizontal bands
   ```
   then `read` each tile file. Each crop gets the whole image-token budget, so small
   text becomes legible. Use `2x2` for wide/dense pages, `1x4`/`1x6` for tall pages.
4. **Cross-check every identifier** you are about to assert — repo owner/name, issue or
   PR number, commit hash, file path, function name, error string, URL — against the
   OCR text. If OCR and the vision model disagree, OCR wins; if OCR is missing it, say
   it is unconfirmed and re-read a crop. Do not present a guess as read-from-image.
5. **Quote, do not paraphrase**, when the exact string matters (code, config, error
   messages, button labels).

## piocr

```
piocr IMAGE [IMAGE...]                    layout-ordered text + confidences
piocr --json IMAGE                        machine-readable
piocr --min-score 0.6 IMAGE               drop icon/glyph noise (default 0.60)
piocr --upscale auto|2.0|off IMAGE        small images are grown to >=1600 px long side
piocr --no-refine IMAGE                   skip the per-line re-recognise pass
piocr --tiles 1x3 --save /tmp/t IMAGE     write crops for the vision model to read
piocr --raw IMAGE                         every line, unfiltered
```

- Venv: `~/.venvs/ocr` (RapidOCR + onnxruntime + Pillow). Binary: `~/.local/bin/piocr`.
- `*` after a score means that line was re-recognised on its own crop, which is how the
  tool recovers the spaces the page-wide pass drops on dense code/log lines.
- Known weakness: RapidOCR merges visually adjacent UI labels into one line
  (`√Done  Unsubscribe  Mark as unread  Save`). Use a crop when sidebar/column text must
  stay separated.
- RapidOCR is CPU-only and single-instance: ~3–5 s per full screenshot. Do not OCR a
  large batch of images in one call when a few regions matter.

## Config that is already applied here (do not silently undo it)

- `~/.local/state/strata/launch/iq3_xxs-256k.json` → `vision.max_tokens: 1024`,
  `vision.min_tokens: 1024`. Without these, Strata's CPU picture reader caps every
  picture at **300 image tokens**, which is the single biggest cause of bad image text.
  The engine's own log says it out loud: `Qwen-VL models require at minimum 1024 image
  tokens to function correctly on grounding tasks ... try adding --image-min-tokens 1024`.
- `~/.pi/agent/models.json` → `inputLimits.images.resize` for the strata model:
  `maxWidth/maxHeight 2000`, `maxBytes 12000000`, `jpegQuality 95`. Pi's default
  (`images.autoResize: true`, 2000x2000, JPEG quality ladder 80→40) otherwise
  JPEG-compresses large screenshots and destroys small text before it reaches the server.
- The picture reader runs on CPU because the 8 GB card is already at 7.5/8.0 GiB.
  Raising the token budget cost almost nothing here (29.3 s vs 31.5 s for the same request):
  prefill is ~260 tok/s and the CPU encoder handles 1024 tiles fine. But `min_tokens: 1024`
  means **even a small crop costs ~1024 image tokens**, so tile only the regions you need
  instead of sending a pile of whole screenshots.

## When OCR is not enough

- Handwriting, stylised/low-contrast text, rotated photos: OCR confidence collapses.
  Ask the vision model on an upscaled crop and state the uncertainty.
- UI verification of *appearance* (alignment, overlap, dark-mode contrast, truncation):
  use the `ui-verify` skill with a real browser; OCR cannot judge that.
