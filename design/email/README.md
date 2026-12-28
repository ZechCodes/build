# Email images

Every Build email links to PNGs in `skriftapp/buildapp/landing/email/`, which the app serves at
`/landing/email/<file>` with a one-year cache (`RootController.landing_asset`). The template
(`skriftapp/buildapp/email_template.py`) builds each URL from the deployment's public base URL and
declares each image's display size.

| File | Shown at | Source |
| --- | --- | --- |
| `brand-mark.png` | 80 × 32 (1x, `srcset`) | `skriftapp/buildapp/landing/brand-mark.svg` |
| `brand-mark@2x.png` | 80 × 32 (the `src`) | the same SVG |
| `laptop-front.png` | 560 × 339, the layout's full width | `laptop-screen.png` on the laptop in `build-devices.blend` |

The images are cached for a year under stable names. A replacement image may not show on a
client that has already fetched the old one until that year runs out. If the change must reach
everyone straight away, give the file a new name and update `email_template.py`.

Every image ends with a lossless recompression, which leaves each pixel as it was and keeps no
metadata chunks. [oxipng](https://github.com/shssoichiro/oxipng) runs through mise, with no
system install:

```sh
mise exec aqua:shssoichiro/oxipng@10.2.1 -- \
  oxipng -o max --strip safe --zopfli skriftapp/buildapp/landing/email/*.png
```

## Brand mark

The mark is 32 px tall and sits at the left of a transparent 80 × 32 box. A client that
blocks images shows the alt text "Build" in that box, and at 27 px wide the mark alone
would cut it to "Bui". From the repository root:

```sh
for scale in 1 2; do
  suffix=$([ "$scale" = 2 ] && echo "@2x")
  rsvg-convert -h $((32 * scale)) skriftapp/buildapp/landing/brand-mark.svg \
    | magick png:- -background none -gravity west -extent $((80 * scale))x$((32 * scale)) \
      -strip PNG32:skriftapp/buildapp/landing/email/brand-mark$suffix.png
done
```

Then recompress both with oxipng, as above.

## Laptop

The renderer needs two files in this directory. Both are independent of the website.

- `laptop-screen.png` is the original 3024 × 1964 dark Changes view of the
  `archive-search` demonstration workspace. To update the screen, supply a new
  app capture of the same dimensions with sample data.
- `build-devices.blend` contains Build’s original device geometry, materials and
  packed textures. Keep the scene intact. The script hides the tablet and phone,
  replaces the laptop display in memory and sets the camera and studio lights.
  The screen faces the viewer with a 4° lid tilt.

1. Render the laptop with Blender 4.5 LTS from the repository root. This leaves
   the source scene unchanged.

   ```sh
   blender --background design/email/build-devices.blend \
     --python design/email/render_laptop.py -- \
     --screen design/email/laptop-screen.png --out /tmp/laptop-render.png
   ```

2. Compose the email image. This crops the render to the hardware, lays it on the email's
   `#030604` background, scales it to 1200 px wide and remaps it to a dithered 256-colour
   palette (about 120 KB, about 106 KB after oxipng; the budget is 250 KB):

   ```sh
   skriftapp/.venv/bin/python design/email/compose_laptop.py \
     /tmp/laptop-render.png skriftapp/buildapp/landing/email/laptop-front.png
   ```

3. Recompress it with oxipng, as above.

If the composed height changes, update `LAPTOP_IMAGE` in `email_template.py`.
`test_email_assets.py` fails when a file's aspect ratio no longer matches its declared size.
