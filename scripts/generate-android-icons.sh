#!/usr/bin/env bash
# Draws the Android launcher icon from assets/kaniyomi-crab.svg into src-tauri/icons/android, which
# release.yml copies over the Tauri icons of the project that `tauri android init` generates.
# Only needed after changing the artwork. Requires rsvg-convert and ImageMagick 7.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
out="$root/src-tauri/icons/android"
background='#FFF1E3'
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# The artwork fits in a circle of radius 126 around (124, 115.5). Launchers may crop a 108dp layer to
# any shape, but always keep the circle of radius 33dp in its center.
{
  echo '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108" fill="none">'
  echo '<g transform="translate(54 54) scale(0.2619) translate(-124 -115.5)">'
  sed -e '1d' -e '$d' "$root/assets/kaniyomi-crab.svg"
  echo '</g></svg>'
} > "$work/foreground.svg"

# Themed icons only use the alpha channel: the dark outlines become gaps between the shapes.
monochrome() {
  magick "$1" \
    \( -clone 0 -alpha extract \) \
    \( -clone 0 -background black -alpha remove -colorspace Gray -level '12%,24%' \) \
    \( -clone 1,2 -compose multiply -composite \) \
    -delete 1,2 \( -clone 0 -alpha off -fill white -colorize 100 \) -delete 0 +swap \
    -alpha off -compose CopyOpacity -composite -strip "PNG32:$2"
}

mkdir -p "$out/mipmap-anydpi-v26" "$out/values"
for entry in mdpi:2 hdpi:3 xhdpi:4 xxhdpi:6 xxxhdpi:8; do # density in half-dp steps
  dir="$out/mipmap-${entry%:*}"
  half=${entry#*:}
  mkdir -p "$dir"
  layer=$((54 * half))
  size=$((24 * half))
  rsvg-convert -w "$layer" -h "$layer" "$work/foreground.svg" -o "$work/layer.png"
  magick "$work/layer.png" -strip "PNG32:$dir/ic_launcher_foreground.png"
  monochrome "$work/layer.png" "$dir/ic_launcher_monochrome.png"

  # Flat versions for what does not draw adaptive icons: the 72dp a launcher would show.
  visible=$((36 * half))
  magick -size "${layer}x${layer}" "xc:$background" "$work/layer.png" -composite \
    -gravity center -crop "${visible}x${visible}+0+0" +repage -resize "${size}x${size}" "$work/flat.png"
  radius=$((size / 5))
  for shape in "ic_launcher:roundrectangle 0,0 $((size - 1)),$((size - 1)) $radius,$radius" \
    "ic_launcher_round:circle $((size / 2)),$((size / 2)) $((size / 2)),0"; do
    magick "$work/flat.png" \( -size "${size}x${size}" xc:black -fill white -draw "${shape#*:}" \) \
      -alpha off -compose CopyOpacity -composite -strip "PNG32:$dir/${shape%%:*}.png"
  done
done

for name in ic_launcher ic_launcher_round; do
  cat > "$out/mipmap-anydpi-v26/$name.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />
</adaptive-icon>
XML
done
cat > "$out/values/ic_launcher_background.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">$background</color>
</resources>
XML
