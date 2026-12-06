# Publicación y firma de Kaniyomi

GitHub Actions construye los paquetes a partir de una etiqueta `v*` o de una ejecución manual del workflow **Build unsigned release artifacts**. Los paquetes de CI quedan en la sección **Artifacts** de la ejecución. La firma y la publicación se hacen desde la laptop que tiene las claves privadas.

## Preparar la laptop

Instala Bash y las utilidades habituales de Linux, Git, GitHub CLI (`gh`), OpenSSL 3 o posterior, Python 3 y un JDK con `keytool`. Para Android, instala Android SDK Build-Tools 35 o posterior con `apksigner` y `zipalign`. Los scripts buscan esas herramientas en `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `~/Android/Sdk` y `PATH`.

```bash
gh auth login
./scripts/generate-signing-keys.sh
```

El directorio predeterminado es `~/.config/kaniyomi-signing`. Puedes elegir otro directorio fuera de Git mediante `KANIYOMI_SIGNING_DIR`. Para la copia de seguridad, guarda estos cuatro archivos juntos en un medio cifrado y sin conexión.

| Archivo | Uso |
| --- | --- |
| `kaniyomi-release.keystore` | Clave de firma Android en un almacén PKCS12. |
| `keystore.pass` | Contraseña del almacén. |
| `kaniyomi-ed25519.pem` | Clave privada Ed25519 para paquetes y manifiesto. |
| `kaniyomi-ed25519.pub` | Clave pública y referencia para verificar firmas. |

Anota la huella SHA-256 que imprime el generador y conserva las claves originales al publicar nuevas versiones. Android exige el mismo certificado para actualizar un APK ya instalado. `--force` reemplaza los dos pares de claves. Usa las copias originales al recuperar el acceso. Mantén el almacén, su contraseña y la clave privada fuera de GitHub, incluidos los secretos de Actions.

## Compilar y publicar

Alinea las versiones de `package.json` y `src-tauri/Cargo.toml` antes de crear la etiqueta. Por ejemplo, para un commit con la versión `0.2.0`:

```bash
git tag -a v0.2.0 -m 'Kaniyomi v0.2.0'
git push origin v0.2.0
```

También puedes iniciar el workflow manualmente. La entrada opcional `version` valida la versión de `package.json` del ref elegido. Para firmar los artefactos de una ejecución manual, publica la etiqueta de esa versión apuntando al mismo commit.

| Artefacto de Actions | Archivos |
| --- | --- |
| `kaniyomi-linux-unsigned` | AppImage, DEB y `kaniyomi-linux-x86_64.tar.gz`. |
| `kaniyomi-windows-unsigned` | Instaladores NSIS (`.exe`) y MSI. |
| `kaniyomi-android-unsigned` | APK de Tauri para ARM64 sin firma. |

Al finalizar los tres builds, el resumen de Actions muestra el comando con la etiqueta y el ID de ejecución. Ejecútalo desde la laptop con una cuenta que pueda publicar releases en `WilkerDev1/kaniyomi`.

```bash
./scripts/sign-and-publish-release.sh v0.2.0 --run-id 123456789 --notes packaging/RELEASE_NOTES_v0.2.0.md
```

Sin `--run-id`, el script selecciona la ejecución exitosa más reciente de `release.yml` para el commit de la etiqueta. Si ya compilaste los paquetes en la laptop, reúne los archivos que quieres publicar en un directorio dedicado y usa `--local-dir`. Para conservar el manifiesto de un release existente, incluye un paquete para cada plataforma que ya figura en él.

```bash
./scripts/sign-and-publish-release.sh v0.2.0 --local-dir ./release-local --draft
```

`--draft` permite revisar el release antes de publicarlo. Repite el comando sin esa opción para publicar el borrador. Al actualizar un release existente, GitHub reemplaza los archivos del mismo nombre con `--clobber`. Interrumpir esa carga puede dejar archivos pendientes. Repite el mismo comando con el conjunto completo para terminarla. En Android, usa un APK de release sin firma y conserva el mismo identificador, el mismo certificado y un código de versión creciente para cada actualización.

## Verificar descargas

El script alinea el APK con `zipalign` cuando está disponible y verifica su firma con `apksigner`. Los paquetes y `SHA256SUMS.txt` tienen firmas Ed25519 en archivos `.sig` con base64 estándar. Si GPG tiene una clave secreta disponible, el script agrega firmas ASCII `.asc`. `latest.json` contiene la versión, las notas, la fecha UTC, la clave pública en formato DER/SPKI codificado en base64 y una entrada por plataforma disponible. `latest.json.sig` firma los bytes exactos del manifiesto.

La clave pública Ed25519 oficial está embebida directamente en `src-tauri/src/updater.rs` (`DEFAULT_PUBLIC_KEY`) para que todas las compilaciones verifiquen automáticamente las firmas locales (huella SHA-256 DER: `d8ec6da7fe0cefcda74f6572b721723a769715030223b0d6d9d7d52406665128`). Puede sobrescribirse en compilación mediante `KANIYOMI_UPDATE_PUBKEY`.

Para verificar un release, usa una copia autenticada de `kaniyomi-ed25519.pub` y comprueba su huella con la que registraste al generar las claves. Por ejemplo, en un directorio con las descargas:

```bash
openssl pkey -pubin -in ./kaniyomi-ed25519.pub -outform DER | openssl dgst -sha256
base64 -d SHA256SUMS.txt.sig > SHA256SUMS.sig.bin
openssl pkeyutl -verify -rawin -pubin -inkey ./kaniyomi-ed25519.pub \
  -in SHA256SUMS.txt -sigfile SHA256SUMS.sig.bin
sha256sum --check SHA256SUMS.txt
```

Para verificar solo el paquete que descargaste, sigue el mismo procedimiento con su nombre y su archivo `.sig`. En Windows, el instalador lleva una firma Ed25519 externa. Windows comprueba Authenticode por separado y puede mostrar un aviso de editor desconocido.

## Instalar en Linux, Windows y Android

**Linux desde el proyecto.** Con Rust estable, Node.js 22 y las dependencias de compilación de Tauri instaladas:

```bash
npm ci
npx tauri build --no-bundle
./scripts/install-linux-desktop.sh
```

El instalador de usuario deja el ejecutable en `~/.local/bin/kaniyomi`, los recursos en `~/.local/share/kaniyomi` y registra los iconos y la entrada de menú. Funciona sin sudo con las bibliotecas de ejecución instaladas por la distribución, entre ellas GTK 3 y WebKitGTK 4.1. Para cargar extensiones en una instalación compilada desde el proyecto, deja Node.js 22 o Bun disponible en el entorno de escritorio.

**Linux desde un release.** En Arch, CachyOS, Debian o Fedora, puedes usar el tarball portátil x86-64. Extráelo y ejecuta `./run-kaniyomi` desde el directorio extraído. El tarball incluye Node y los recursos de la aplicación. Para integrarlo en el menú, ejecuta el instalador del repositorio con `--portable-dir /ruta/al/directorio-extraído`. También puedes ejecutar el AppImage con permiso de ejecución o instalar el DEB mediante el gestor de paquetes compatible. Para el binario instalado en un directorio de usuario, conserva el acceso de escritura al ejecutable y sus recursos para aplicar las actualizaciones.

**Windows x86-64.** Abre el instalador NSIS `.exe` o el `.msi` del release. Para las extensiones de escritorio, instala Node.js 22 o Bun y reinicia Kaniyomi.

**Android ARM64.** Descarga el APK `-signed.apk` y ábrelo en el instalador del teléfono. Si Android lo solicita, permite la instalación desde la aplicación que abre el archivo. También puedes usar `adb install -r kaniyomi-android-arm64-signed.apk`. Mantén el mismo canal de firma al actualizar una instalación existente.

## Referencias

- [Requisitos de Tauri v2 por plataforma](https://tauri.app/start/prerequisites/)
- [Publicación de releases con GitHub CLI](https://cli.github.com/manual/gh_release_create)
- [Opciones de firma y verificación de Android](https://developer.android.com/tools/apksigner)
