#!/usr/bin/env bash
# Regenerate every app icon and splash image from the SVG sources in assets/icon.
# Requires inkscape and ImageMagick (convert). Outputs are committed, so CI does not need them.
set -euo pipefail
cd "$(dirname "$0")/.."
src=assets/icon
res=android/app/src/main/res

DEFS='<defs>
<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d2754"/><stop offset="1" stop-color="#0b0f1f"/></linearGradient>
<linearGradient id="mk" gradientUnits="userSpaceOnUse" x1="250" y1="320" x2="790" y2="740"><stop offset="0" stop-color="#8fb4ff"/><stop offset="1" stop-color="#ad8bff"/></linearGradient>
<radialGradient id="glow" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#7a8cff" stop-opacity="0.28"/><stop offset="1" stop-color="#7a8cff" stop-opacity="0"/></radialGradient>
</defs>'
MARK='<g fill="none" stroke="url(#mk)" stroke-width="88" stroke-linecap="round" stroke-linejoin="round" transform="translate(10 -20)"><polyline points="262,372 402,512 262,652"/><path d="M712 336 V586 C712 680 650 726 578 726 C536 726 504 710 480 686"/></g>'
svg() { echo "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1024 1024\">$DEFS$1</svg>"; }

svg "<rect width=\"1024\" height=\"1024\" rx=\"230\" fill=\"url(#bg)\"/><circle cx=\"512\" cy=\"512\" r=\"420\" fill=\"url(#glow)\"/><rect x=\"3\" y=\"3\" width=\"1018\" height=\"1018\" rx=\"227\" fill=\"none\" stroke=\"#fff\" stroke-opacity=\"0.07\" stroke-width=\"6\"/>$MARK" > $src/icon.svg
svg "<rect width=\"1024\" height=\"1024\" fill=\"url(#bg)\"/><circle cx=\"512\" cy=\"512\" r=\"420\" fill=\"url(#glow)\"/>$MARK" > $src/icon-square.svg
svg "<rect width=\"1024\" height=\"1024\" fill=\"url(#bg)\"/><circle cx=\"512\" cy=\"512\" r=\"420\" fill=\"url(#glow)\"/>" > $src/background.svg
# Adaptive icons show the middle 72 of 108 units, so the mark is scaled down to stay in the safe zone.
svg "<g transform=\"translate(512 512) scale(0.68) translate(-512 -512)\">$MARK</g>" > $src/foreground.svg
svg "$MARK" > $src/mark.svg

png() { inkscape "$1" -w "$2" -h "$2" -o "$3" >/dev/null 2>&1; }

# Android launcher icons (legacy, round, adaptive layers).
for pair in mdpi:48 hdpi:72 xhdpi:96 xxhdpi:144 xxxhdpi:192; do
  density=${pair%%:*}; size=${pair##*:}; layer=$((size * 108 / 48))
  dir=$res/mipmap-$density
  png $src/icon.svg "$size" "$dir/ic_launcher.png"
  png $src/icon-square.svg "$size" "$dir/ic_launcher_round.png"
  convert "$dir/ic_launcher_round.png" \( +clone -alpha extract -fill black -colorize 100 -fill white -draw "circle $((size/2)),$((size/2)) $((size/2)),0" \) -alpha off -compose copy_opacity -composite "$dir/ic_launcher_round.png"
  png $src/foreground.svg "$layer" "$dir/ic_launcher_foreground.png"
  png $src/background.svg "$layer" "$dir/ic_launcher_background.png"
done

# Splash screens: dark background with the mark centred, at each existing size.
png $src/mark.svg 1024 /tmp/jcode-mobile-mark.png
for file in $res/drawable/splash.png $res/drawable-*/splash.png ios/App/App/Assets.xcassets/Splash.imageset/*.png; do
  dims=$(identify -format '%w %h' "$file"); width=${dims% *}; height=${dims#* }
  mark=$(( (width < height ? width : height) * 30 / 100 ))
  convert -size "${width}x${height}" xc:'#0b0f19' \( /tmp/jcode-mobile-mark.png -resize "${mark}x${mark}" \) -gravity center -composite "$file"
done
rm -f /tmp/jcode-mobile-mark.png

# iOS (opaque, the system rounds the corners).
png $src/icon-square.svg 1024 ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png
convert ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png -alpha off ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png

# Web app.
cp $src/icon.svg public/icon.svg
png $src/icon.svg 192 public/icon-192.png
png $src/icon.svg 512 public/icon-512.png
png $src/icon-square.svg 512 public/icon-maskable-512.png
echo "Icons regenerated."
