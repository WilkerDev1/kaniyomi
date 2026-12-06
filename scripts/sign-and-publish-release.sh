#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

usage() {
  printf 'Uso: %s <version-tag> [--run-id <id> | --local-dir <dir>] [--draft] [--notes <archivo>]\n' "$0"
}
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

if [[ ${1:-} == --help || ${1:-} == -h ]]; then usage; exit 0; fi
if [[ $# -eq 0 ]]; then usage >&2; exit 1; fi
tag=$1
shift
[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]] ||
  die "Etiqueta inválida: $tag (ejemplo: v0.1.0)."

run_id=
local_dir=
notes_file=
draft=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id|--local-dir|--notes)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || die "Falta el valor de $1."
      case "$1" in
        --run-id) run_id=$2 ;;
        --local-dir) local_dir=$2 ;;
        --notes) notes_file=$2 ;;
      esac
      shift 2 ;;
    --draft) draft=true; shift ;;
    *) die "Opción desconocida: $1" ;;
  esac
done
[[ -z "$run_id" || "$run_id" =~ ^[0-9]+$ ]] || die "ID de ejecución inválido."
[[ -z "$run_id" || -z "$local_dir" ]] || die "Usa --run-id o --local-dir."
[[ -z "$local_dir" || -d "$local_dir" ]] || die "Directorio de artefactos no encontrado: $local_dir"
[[ -z "$notes_file" || ( -f "$notes_file" && -r "$notes_file" ) ]] || die "No se pueden leer las notas."
for cmd in gh flock openssl python3 sha256sum; do
  command -v "$cmd" >/dev/null || die "Falta $cmd."
done

repo=WilkerDev1/kaniyomi
signing_dir=${KANIYOMI_SIGNING_DIR:-$HOME/.config/kaniyomi-signing}
private="$signing_dir/kaniyomi-ed25519.pem"
public="$signing_dir/kaniyomi-ed25519.pub"
[[ -r "$private" && -r "$public" ]] || die "Ejecuta primero scripts/generate-signing-keys.sh."
exec {lock_fd}<"$signing_dir"
flock -nx "$lock_fd" || die "Ya hay una operación de firma o generación de claves en curso."
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
release="$stage/release"
mkdir -- "$release"
openssl pkey -in "$private" -pubout -outform DER > "$stage/derived.der"
openssl pkey -pubin -in "$public" -outform DER > "$stage/public.der"
cmp -s "$stage/derived.der" "$stage/public.der" || die "El par Ed25519 no coincide."

# Resolve an existing remote tag, peeling annotated tags to the actual commit.
read -r object_type tag_sha < <(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object | [.type,.sha] | join(" ")') ||
  die "La etiqueta $tag debe existir en $repo."
while [[ "$object_type" == tag ]]; do
  read -r object_type tag_sha < <(gh api "repos/$repo/git/tags/$tag_sha" --jq '.object | [.type,.sha] | join(" ")') ||
    die "No se pudo resolver la etiqueta anotada."
done
[[ "$object_type" == commit && "$tag_sha" =~ ^[0-9a-f]{40}$ ]] || die "La etiqueta no apunta a un commit."

if [[ -n "$local_dir" ]]; then
  input=$(realpath -- "$local_dir")
else
  if [[ -z "$run_id" ]]; then
    run_id=$(gh run list --repo "$repo" --workflow release.yml --commit "$tag_sha" --status success \
      --limit 1 --json databaseId --jq '.[0].databaseId // empty')
    [[ -n "$run_id" ]] || die "No hay una ejecución exitosa de release.yml para $tag."
  fi
  workflow_id=$(gh api "repos/$repo/actions/workflows/release.yml" --jq .id)
  read -r actual_workflow conclusion head_commit head_repo < <(
    gh api "repos/$repo/actions/runs/$run_id" --jq '[.workflow_id,.conclusion,.head_sha,.head_repository.full_name] | join(" ")'
  ) || die "No se pudo consultar la ejecución $run_id."
  [[ "$actual_workflow" == "$workflow_id" && "$conclusion" == success &&
    "$head_commit" == "$tag_sha" && "$head_repo" == "$repo" ]] ||
    die "La ejecución $run_id debe ser exitosa, de release.yml y corresponder al commit de $tag."

  input="$stage/downloads"
  mkdir -- "$input"
  gh run download "$run_id" --repo "$repo" --dir "$input" \
    --name kaniyomi-linux-unsigned --name kaniyomi-windows-unsigned --name kaniyomi-android-unsigned
  shopt -s nullglob
  for pattern in 'kaniyomi-linux-unsigned/*.AppImage' 'kaniyomi-linux-unsigned/*.deb' \
    'kaniyomi-linux-unsigned/kaniyomi-linux-x86_64.tar.gz' 'kaniyomi-windows-unsigned/*.exe' \
    'kaniyomi-windows-unsigned/*.msi' 'kaniyomi-android-unsigned/kaniyomi-android-arm64-unsigned.apk'; do
    # Expand the trusted patterns with the input directory kept quoted.
    # shellcheck disable=SC2206
    matches=("$input"/$pattern)
    (( ${#matches[@]} )) || die "Falta un artefacto de CI: $pattern"
  done
  shopt -u nullglob
fi

find_android_tools() {
  local sdk directory
  local -a tool_dirs=()
  apksigner=
  zipalign=
  for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Android/Sdk"; do
    [[ -n "$sdk" && -d "$sdk/build-tools" ]] || continue
    mapfile -d '' tool_dirs < <(find "$sdk/build-tools" -mindepth 1 -maxdepth 1 -type d -print0 | sort -zVr)
    for directory in "${tool_dirs[@]}"; do
      if [[ -x "$directory/apksigner" && -x "$directory/zipalign" ]]; then
        apksigner="$directory/apksigner"
        zipalign="$directory/zipalign"
        return
      fi
      if [[ -z "$apksigner" && -x "$directory/apksigner" ]]; then apksigner="$directory/apksigner"; fi
      if [[ -z "$zipalign" && -x "$directory/zipalign" ]]; then zipalign="$directory/zipalign"; fi
    done
  done
  if [[ -z "$apksigner" ]]; then apksigner=$(command -v apksigner) || die "Instala Android SDK Build-Tools (apksigner)."; fi
  if [[ -z "$zipalign" ]]; then zipalign=$(command -v zipalign || true); fi
}

find "$input" -type f \( -name '*.AppImage' -o -name '*.deb' -o -name '*.tar.gz' -o -name '*.exe' -o -name '*.msi' -o -name '*.apk' \) \
  -print0 | sort -z > "$stage/inputs"
artifacts=()
apksigner=
while IFS= read -r -d '' source; do
  name=${source##*/}
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "Nombre de artefacto incompatible con GitHub: $name"
  if [[ "$name" == *.apk ]]; then
    [[ "$name" != *-signed.apk ]] || die "Se requiere un APK sin firmar: $name"
    stem=${name%.apk}
    name="${stem%-unsigned}-signed.apk"
  fi
  target="$release/$name"
  [[ ! -e "$target" ]] || die "Nombre de artefacto duplicado: $name"

  if [[ "$source" == *.apk ]]; then
    if [[ -z "$apksigner" ]]; then
      find_android_tools
      keystore="$signing_dir/kaniyomi-release.keystore"
      password="$signing_dir/keystore.pass"
      [[ -r "$keystore" && -r "$password" ]] || die "Falta el keystore Android o su contraseña."
    fi
    if "$apksigner" verify "$source" >/dev/null 2>&1; then die "El APK ya está firmado: $source"; fi
    apk_input=$source
    if [[ -n "$zipalign" ]]; then
      apk_input="$stage/aligned.apk"
      # Current Build-Tools align uncompressed native libraries to 16 KiB pages.
      "$zipalign" -f -P 16 4 "$source" "$apk_input"
    else
      printf 'zipalign no está disponible. Se firmará el APK con su alineación actual.\n' >&2
    fi
    "$apksigner" sign --ks "$keystore" --ks-key-alias kaniyomi --ks-pass "file:$password" \
      --v4-signing-enabled false --out "$target" "$apk_input"
    "$apksigner" verify --verbose "$target"
    if [[ -n "$zipalign" ]]; then "$zipalign" -c -P 16 4 "$target"; fi
  else
    cp -- "$source" "$target"
  fi
  artifacts+=("$name")
done < "$stage/inputs"
(( ${#artifacts[@]} > 0 )) || die "No se encontraron artefactos de release."

existing=$(gh api --paginate "repos/$repo/releases?per_page=100" \
  --jq ".[] | select(.tag_name == \"$tag\") | .draft")
if "$draft" && [[ "$existing" == false ]]; then
  die "$tag ya está publicado y no se puede actualizar con --draft."
fi
if [[ -n "$notes_file" ]]; then
  cp -- "$notes_file" "$stage/notes"
elif [[ -n "$existing" ]]; then
  gh release view "$tag" --repo "$repo" --json body --jq '.body // ""' > "$stage/notes"
else
  printf 'Kaniyomi %s\n' "$tag" > "$stage/notes"
fi

gpg_sign=false
if command -v gpg >/dev/null &&
  gpg --batch --list-secret-keys --with-colons 2>/dev/null | awk -F: '$1 == "sec" { found = 1 } END { exit !found }'; then
  gpg_sign=true
fi
sign_file() {
  local name=$1
  openssl pkeyutl -sign -rawin -inkey "$private" -in "$release/$name" -out "$stage/signature.bin"
  openssl pkeyutl -verify -rawin -pubin -inkey "$public" -in "$release/$name" \
    -sigfile "$stage/signature.bin" >/dev/null
  openssl base64 -A -in "$stage/signature.bin" -out "$release/$name.sig"
  printf '\n' >> "$release/$name.sig"
  if "$gpg_sign"; then
    gpg --armor --detach-sign --output "$release/$name.asc" "$release/$name"
  fi
}

(cd "$release" && sha256sum -- "${artifacts[@]}") > "$release/SHA256SUMS.txt"
for name in "${artifacts[@]}" SHA256SUMS.txt; do sign_file "$name"; done
python3 - "$release" "$tag" "$repo" "$stage/notes" "$stage/public.der" <<'PY'
import base64
import datetime
import json
import sys
import zipfile
from pathlib import Path

release, tag, repo, notes, key = sys.argv[1:]
release = Path(release)
checksums = {}
for line in (release / "SHA256SUMS.txt").read_text().splitlines():
    checksum, name = line.split("  ", 1)
    checksums[name] = checksum

def arm64_apk(name):
    if not name.endswith("-signed.apk"):
        return False
    with zipfile.ZipFile(release / name) as apk:
        return any(path.startswith("lib/arm64-v8a/") and path.endswith(".so") for path in apk.namelist())

preferences = {
    "linux-x86_64": [
        lambda name: name == "kaniyomi-linux-x86_64.tar.gz",
        lambda name: name.endswith(".AppImage"),
        lambda name: name.endswith(".deb"),
    ],
    "windows-x86_64": [lambda name: name.endswith(".exe"), lambda name: name.endswith(".msi")],
    "android-arm64": [arm64_apk],
}
platforms = {}
for platform, predicates in preferences.items():
    for preferred in predicates:
        name = next((name for name in sorted(checksums) if preferred(name)), None)
        if name is not None:
            platforms[platform] = {
                "name": name,
                "url": f"https://github.com/{repo}/releases/download/{tag}/{name}",
                "sha256": checksums[name],
                "signature": (release / f"{name}.sig").read_text().strip(),
                "size": (release / name).stat().st_size,
            }
            break
if not platforms:
    sys.exit("Error: no hay artefactos compatibles con el manifiesto de actualizaciones.")

manifest = {
    "version": tag[1:],
    "notes": Path(notes).read_text(encoding="utf-8"),
    "publishedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
    "publicKey": base64.b64encode(Path(key).read_bytes()).decode("ascii"),
    "platforms": platforms,
}
(release / "latest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
if [[ -n "$existing" ]]; then
  gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name' > "$stage/existing-assets"
  if grep -Fxq latest.json "$stage/existing-assets"; then
    gh release download "$tag" --repo "$repo" --pattern latest.json --dir "$stage"
    python3 - "$stage/latest.json" "$release/latest.json" <<'PY_CHECK'
import json
import sys
from pathlib import Path

previous, current = [json.loads(Path(path).read_text(encoding="utf-8")) for path in sys.argv[1:]]
missing = previous["platforms"].keys() - current["platforms"].keys()
if missing:
    sys.exit("Error: incluye artefactos para las plataformas ya publicadas: " + ", ".join(sorted(missing)))
PY_CHECK
  fi
fi
sign_file latest.json

prerelease=false
if [[ "$tag" == *-* ]]; then prerelease=true; fi
payload=()
for name in "${artifacts[@]}" SHA256SUMS.txt; do
  payload+=("$release/$name" "$release/$name.sig")
  if "$gpg_sign"; then payload+=("$release/$name.asc"); fi
done
manifest_assets=("$release/latest.json.sig")
if "$gpg_sign"; then manifest_assets+=("$release/latest.json.asc"); fi
manifest_assets+=("$release/latest.json")

if [[ -z "$existing" ]]; then
  gh release create "$tag" --repo "$repo" --verify-tag --draft="$draft" --prerelease="$prerelease" \
    --title "$tag" --notes-file "$stage/notes" "${payload[@]}" "${manifest_assets[@]}"
else
  gh release upload "$tag" --repo "$repo" --clobber "${payload[@]}"
  gh release upload "$tag" --repo "$repo" --clobber "${manifest_assets[@]}"
  edit_flags=()
  if [[ -n "$notes_file" ]]; then edit_flags+=(--notes-file "$stage/notes"); fi
  if [[ "$existing" == true && "$draft" == false ]]; then edit_flags+=(--draft=false --prerelease="$prerelease"); fi
  if (( ${#edit_flags[@]} )); then gh release edit "$tag" --repo "$repo" "${edit_flags[@]}"; fi
fi
printf 'Release %s: https://github.com/%s/releases/tag/%s\n' "$tag" "$repo" "$tag"
