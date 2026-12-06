#!/usr/bin/env bash
set -euo pipefail

die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
usage() { printf 'Uso: %s [--portable-dir <directorio-extraído>]\n' "$0"; }
[[ "$(uname -s)" == Linux ]] || die "Este instalador requiere Linux."
[[ "$EUID" -ne 0 ]] || die "Ejecuta este instalador con tu usuario de escritorio."

source_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
binary="$source_root/src-tauri/target/release/kaniyomi"
case "${1:-}" in
  '') ;;
  --portable-dir)
    [[ $# -eq 2 && -d "$2" ]] || die "Indica el directorio de la distribución extraída."
    source_root=$(cd -- "$2" && pwd -P)
    binary="$source_root/kaniyomi" ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 1 ;;
esac

[[ -f "$binary" && -x "$binary" ]] ||
  die "No se encontró el ejecutable $binary. Compila con npx tauri build --no-bundle o usa --portable-dir."
for resource in runtime/dist/ext-host.mjs assets/icon-512.png assets/kaniyomi-crab.svg; do
  [[ -r "$source_root/$resource" ]] || die "Falta el recurso $resource."
done
for directory in assets extensions packages shared; do
  [[ -d "$source_root/$directory" ]] || die "Falta el directorio $directory."
done

bin_dir="$HOME/.local/bin"
data_dir="$HOME/.local/share"
root="$data_dir/kaniyomi"
icons="$data_dir/icons/hicolor"
apps="$data_dir/applications"
# Tauri's Linux resource lookup checks ../lib/<productName> relative to the executable.
tauri_resources="$HOME/.local/lib/Kaniyomi"
if [[ -e "$tauri_resources" || -L "$tauri_resources" ]]; then
  [[ -L "$tauri_resources" && "$(realpath -m -- "$tauri_resources")" == "$(realpath -m -- "$root")" ]] ||
    die "La ruta de recursos de Tauri está ocupada: $tauri_resources"
fi
mkdir -p -- "$bin_dir" "$root" "$icons/512x512/apps" "$icons/scalable/apps" "$apps" "$(dirname -- "$tauri_resources")"
resource_stage=$(mktemp -d "$root/.install.XXXXXXXX")
bin_stage=
desktop_stage=
cleanup() {
  rm -rf -- "$resource_stage"
  if [[ -n "$bin_stage" ]]; then rm -f -- "$bin_stage"; fi
  if [[ -n "$desktop_stage" ]]; then rm -f -- "$desktop_stage"; fi
}
trap cleanup EXIT
bin_stage=$(mktemp "$bin_dir/.kaniyomi.XXXXXXXX")
desktop_stage=$(mktemp "$apps/.kaniyomi.XXXXXXXX")

install -m 755 -- "$binary" "$bin_stage"
install -Dm 644 -- "$source_root/runtime/dist/ext-host.mjs" "$resource_stage/runtime/dist/ext-host.mjs"
if [[ -x "$source_root/runtime/bin/node" ]]; then
  install -Dm 755 -- "$source_root/runtime/bin/node" "$resource_stage/runtime/bin/node"
  install -Dm 644 -- "$source_root/runtime/bin/NODE-LICENSE" "$resource_stage/runtime/bin/NODE-LICENSE"
fi
cp -a -- "$source_root"/{assets,extensions,packages,shared} "$resource_stage/"
cat > "$desktop_stage" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Kaniyomi
Comment=Lector de Manga y Reproductor de Anime
Exec=sh -c "export KANIYOMI_ROOT=\\"\\$HOME/.local/share/kaniyomi\\"; if test -x \\"\\$KANIYOMI_ROOT/runtime/bin/node\\"; then export KANIYOMI_JS_RUNTIME=\\"\\$KANIYOMI_ROOT/runtime/bin/node\\"; fi; exec \\"\\$HOME/.local/bin/kaniyomi\\""
Icon=kaniyomi
Categories=AudioVideo;Graphics;
Terminal=false
StartupNotify=true
DESKTOP
chmod 644 -- "$desktop_stage"

# Replace only the installed resource trees and preserve other app data.
mkdir -- "$resource_stage/previous"
for directory in runtime assets extensions packages shared; do
  if [[ -e "$root/$directory" || -L "$root/$directory" ]]; then
    mv -T -- "$root/$directory" "$resource_stage/previous/$directory"
  fi
  if ! mv -T -- "$resource_stage/$directory" "$root/$directory"; then
    if [[ -e "$resource_stage/previous/$directory" || -L "$resource_stage/previous/$directory" ]]; then
      mv -T -- "$resource_stage/previous/$directory" "$root/$directory"
    fi
    die "No se pudo instalar $directory."
  fi
done
install -m 644 -- "$root/assets/icon-512.png" "$icons/512x512/apps/kaniyomi.png"
install -m 644 -- "$root/assets/kaniyomi-crab.svg" "$icons/scalable/apps/kaniyomi.svg"
if [[ ! -L "$tauri_resources" ]]; then
  ln -sT -- ../share/kaniyomi "$tauri_resources"
fi
mv -Tf -- "$bin_stage" "$bin_dir/kaniyomi"
mv -Tf -- "$desktop_stage" "$apps/kaniyomi.desktop"

if command -v update-desktop-database >/dev/null; then
  update-desktop-database "$apps" || printf 'No se pudo actualizar el índice de aplicaciones.\n' >&2
fi
if command -v gtk-update-icon-cache >/dev/null; then
  gtk-update-icon-cache -f -t "$icons" || printf 'No se pudo actualizar la caché de iconos.\n' >&2
fi

printf 'Kaniyomi instalado en %s\nAbre Kaniyomi desde el menú o ejecuta %s\n' "$bin_dir/kaniyomi" "$bin_dir/kaniyomi"
