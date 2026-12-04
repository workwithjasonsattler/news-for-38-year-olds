# SOURCE! brand spec

Machine-readable summary of the logo system. Source of truth for visuals: the SVG files in this folder. Last updated December 2026.

## Mark

A magnifying glass that is also a head. Solid white round lens, thin round-capped handle running to the lower right at 45 degrees, and a tapered orange "!" tilted 28 degrees clockwise about the lens center. Set on an ink tile.

Geometry, on a 100-unit grid (corner radius 22 on the rounded tile):
- Lens: circle, center (44, 44), r = 29.
- Handle: line from (65.5, 65.5) to (82, 82), stroke 8, round caps.
- "!" bar: polygon (38,25) (50,25) (47,50) (41,50), stroke-linejoin round, stroke 2 in the same color.
- "!" dot: circle, center (44, 61), r = 6.5.
- "!" group: rotate(28 44 44).

## Color tokens

| Token | Hex | Use |
|---|---|---|
| ink | #14161B | tile, app header, text |
| paper | #F3F0E8 | feed background, light variants |
| white | #FFFFFF | lens and handle |
| orange | #FF3E1D | the "!" and signals only |

Do not use #FF6719 (Substack orange) or any large orange field.

## Files

- `source-icon.svg`: primary, rounded tile. Stores, site, social.
- `source-icon-fullbleed-square.svg`: same, with no corner radius. Use as the iOS master; the OS applies the mask.
- `source-icon-mono.svg`: ink "!" version, for tinted and dark icon modes, favicons, one-color use.
- `source-glyph-on-ink.svg`: no tile, for the in-app header. Transparent background.
- `source-glyph-on-paper.svg`: no tile, ink lens, for light backgrounds and print.
- `android-foreground.svg`, `android-monochrome.svg`: Android adaptive icon layers, see below.
- `loader-layer-lens.svg`, `loader-layer-bang.svg`, `loader-settled-frame.svg`: separate layers for the loader, and its rest frame.

Android adaptive icons (checked against Android's adaptive icon documentation): every layer is 108 x 108 dp, and a 66 x 66 dp safe zone in the center is never clipped by the device mask. There are separate foreground and background layers, plus an optional monochrome layer for themed icons.
- `android-foreground.svg`: the glass (white lens, orange "!") scaled to sit inside the safe zone. The glyph's bounding box is about 71 units wide on the 100-unit grid, so it is scaled by 0.87 and centered at (54, 54), which makes it about 62 dp.
- Background layer: solid ink #14161B, full bleed. No file needed.
- `android-monochrome.svg`: the lens and handle as one solid shape with the "!" knocked out, so it stays readable in a single color.

## In-app rules

- Header: ink (#14161B) with white controls. The small glyph sits beside the wordmark.
- Feed: paper (#F3F0E8).
- Orange appears only as a signal: the "new since you last opened" dot, unread bars, headline dots, the "+ Add" chip outline, and the "!" itself. Never a header, a button fill or a heading.
- "Top Stories" and other headings are ink. No rust red.
- Dark mode: not designed yet. The header will need a hairline to separate it from an ink feed.

## Motion

Reduced motion: when the user has reduced motion on, show the static settled frame instead of animating.

Loader, primary ("scan, then land"). The "!" stays still. The lens layer translates, ease-in-out between keyframes, looping, in a 100-unit space where the lens rests centered on the "!":
- Duration 3s.
- Translate (x, y) at keyTimes 0, .28, .5, .72, 1: (-18, 3), (18, -6), (-10, -8), (0, 0), (0, 0).
- Spline for each segment: 0.45 0 0.25 1.
- Lens ring stroke 5 at large sizes, 6 under about 40 px.
- Over a white background the lens ring is ink. On the ink header the ring is white.
- When loading finishes, let the lens finish its move to (0, 0) and stop.

Loader, alternate: the "!" rotates a full turn (28 to 388 degrees) about the lens center, 1.5s, linear, inside the static lens.

Other motion, all small and optional:
- Peek on open: the "!" rotates 0, 38, 24, 28 degrees about the lens center over about 0.9s, then holds at 28.
- Idle look-around: the "!" sways 28, 16, 40, 28 degrees over 5s.
- New stories: the whole glyph rotates 0, -8, 8, -5, 0 degrees about (50, 50) over about 0.8s, then rests.

## Don't

- No full orange field. No gradients.
- No rays, bursts, lids or rings around the "!".
- Do not straighten the "!" or push the tilt past 28 degrees.
- Keep clear space of at least one lens radius around the glyph.

## Open

- Orange: keep #FF3E1D or move warmer.
- Wordmark typeface for the SOURCE! lockup.
- Dark-mode design.
