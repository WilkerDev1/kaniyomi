#!/usr/bin/env bash
set -euo pipefail
umask 077

die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
force=false
case "${1:-}" in
  '') ;;
  --force) force=true ;;
  -h|--help) printf 'Uso: %s [--force]\n' "$0"; exit 0 ;;
  *) die "Opción desconocida: $1" ;;
esac
[[ $# -le 1 ]] || die "Uso: $0 [--force]"
for command in git realpath flock openssl keytool; do
  command -v "$command" >/dev/null || die "Falta $command."
done

signing_dir=$(realpath -m -- "${KANIYOMI_SIGNING_DIR:-$HOME/.config/kaniyomi-signing}")
parent="$signing_dir"
while [[ ! -d "$parent" ]]; do parent=$(dirname -- "$parent"); done
if git -C "$parent" rev-parse --git-dir >/dev/null 2>&1; then
  die "El directorio de claves debe quedar fuera de un repositorio Git."
fi
mkdir -p -- "$signing_dir"
[[ -O "$signing_dir" ]] || die "El directorio de claves debe pertenecer a tu usuario."
chmod 700 -- "$signing_dir"
# Serialize key generation without leaving another file to back up.
exec {lock_fd}<"$signing_dir"
flock -x "$lock_fd"

keystore="$signing_dir/kaniyomi-release.keystore"
password="$signing_dir/keystore.pass"
private="$signing_dir/kaniyomi-ed25519.pem"
public="$signing_dir/kaniyomi-ed25519.pub"
for path in "$keystore" "$password" "$private" "$public"; do
  [[ ! -L "$path" && ( ! -e "$path" || ( -f "$path" && -O "$path" ) ) ]] ||
    die "Archivo de claves inválido: $path"
done
for path in "$keystore" "$password" "$private"; do
  if [[ -f "$path" ]]; then chmod 600 -- "$path"; fi
done

stage=$(mktemp -d "$signing_dir/.keys.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if "$force" || [[ ! -f "$keystore" && ! -f "$password" ]]; then
  openssl rand -hex 32 > "$stage/keystore.pass"
  keytool -genkeypair     -storetype PKCS12 -keystore "$stage/kaniyomi-release.keystore"     -storepass:file "$stage/keystore.pass" -alias kaniyomi     -keyalg RSA -keysize 4096 -validity 10000 -dname 'CN=Kaniyomi Release' -noprompt
elif [[ ! -f "$keystore" || ! -f "$password" ]]; then
  die "Falta parte del par keystore/contraseña. Restaura tu copia de seguridad."
else
  keytool -list -keystore "$keystore" -storepass:file "$password" -alias kaniyomi >/dev/null
fi

if "$force" || [[ ! -f "$private" && ! -f "$public" ]]; then
  openssl genpkey -algorithm ED25519 -out "$stage/kaniyomi-ed25519.pem"
  openssl pkey -in "$stage/kaniyomi-ed25519.pem" -pubout -out "$stage/kaniyomi-ed25519.pub"
elif [[ ! -f "$private" ]]; then
  die "Falta la clave privada Ed25519. Restaura tu copia de seguridad."
else
  openssl pkey -in "$private" -pubout -out "$stage/derived.pub"
  if [[ -f "$public" ]]; then
    cmp -s "$public" "$stage/derived.pub" || die "La clave pública Ed25519 no corresponde a la privada."
  else
    mv -- "$stage/derived.pub" "$stage/kaniyomi-ed25519.pub"
  fi
fi

for name in kaniyomi-release.keystore keystore.pass kaniyomi-ed25519.pem kaniyomi-ed25519.pub; do
  if [[ -f "$stage/$name" ]]; then mv -T -- "$stage/$name" "$signing_dir/$name"; fi
done
printf 'Claves en %s\nHuella SHA-256 de la clave pública Ed25519 (DER):\n' "$signing_dir"
openssl pkey -pubin -in "$public" -outform DER | openssl dgst -sha256
printf '%s\n' 'Guarda una copia cifrada y sin conexión de los cuatro archivos.' \
  'Conserva las claves originales para las actualizaciones. --force las reemplaza.'
