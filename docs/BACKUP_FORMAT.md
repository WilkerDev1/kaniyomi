# Copias de seguridad: qué guardan y cómo se leen

Referencia del archivo `.tachibk` de Kaniyomi y de los que hacen Aniyomi, Mihon y Anikku. El código está en `src-tauri/src/backup.rs` (leer y escribir), `src-tauri/src/backup_contents.rs` (mirar sin escribir), `src-tauri/src/db.rs` (restaurar) y, en la interfaz, `src/lib/backupParts.ts`, `src/lib/backupExtras.ts` y `src/views/settings/backupScreens.tsx`.

## 1. Qué se elige

El usuario elige al crear y al restaurar. Las mismas reglas están en `BackupParts` (Rust) y en `src/lib/backupParts.ts`: lo que no se marcó no se escribe, aunque el archivo lo traiga.

| Opción | Qué lleva | Necesita |
|---|---|---|
| `library` | Títulos de la biblioteca, sin su categoría si `categories` no va | |
| `progress` | Progreso e historial: son las mismas filas | `library` |
| `outside` | Obras leídas o vistas que no están en la biblioteca | `progress` |
| `bookmarks` | Capítulos y episodios marcados | `library` |
| `tracking` | Enlaces con AniList y MyAnimeList, nunca la cuenta | `library` |
| `categories` | Categorías, también las vacías | |
| `settings` | Preferencias de la app y ajustes del núcleo | |
| `repos` | Repositorios de extensiones | |
| `sourceSettings` | Lo que el usuario cambió en cada fuente, sin contraseñas | |
| `logins` | Cuentas de AniList y MyAnimeList y contraseñas de las fuentes | |

- Sin elección (copias automáticas y las de cambio de cuenta) va todo menos `logins`.
- Un ajuste de una fuente cuenta como contraseña por su clave, por su título, por ser un campo oculto o porque su valor es una dirección con usuario (`https://usuario:clave@…`). Entonces solo va en `logins`.
- Las direcciones de los ajustes de la app se guardan sin usuario ni contraseña. Al restaurar, si la de aquí es la misma, se conserva con los suyos.
- La elección se recuerda, salvo `logins`, que siempre empieza sin marcar.
- El `.json` de Kaniyomi pasa por la misma pantalla y las mismas reglas; no lleva `sourceSettings` ni `logins`.
- Restaurar añade: nunca quita títulos, progreso ni categorías. Los ajustes sí sustituyen a los que hay, y la pantalla lo dice.

**Nunca van en un archivo, se marque lo que se marque:** la sesión y las claves de la sincronización de Kaniyomi, la clave del dispositivo, las del puente de anime y de Suwayomi, el PIN y el bloqueo de la app, y las cookies. Se quitan dos veces: en `backupExtras.ts` y en `clean()` de `backup.rs`, que también las descarta al leer un archivo preparado a mano.

## 2. Campos propios de Kaniyomi

Un `.tachibk` es un mensaje protobuf comprimido con gzip. Lo que solo entiende Kaniyomi va en campos altos: las otras apps se saltan los que no conocen, y ninguna usa el 7000 o superior.

| Campo | Contenido |
|---|---|
| 7000 | Marca: el archivo es de Kaniyomi. Sin ella, los demás no se leen |
| 7001 | Fecha de creación, en milisegundos |
| 7002 | Ajustes de la app: JSON `{ preferences, settings }` |
| 7003 | Ajustes de las fuentes: JSON `{ <fuente>: { name, values } }` |
| 7004 | Inicios de sesión: JSON con `anilist`, `mal` y `sources` |
| 7005 | Repositorios de manga |
| 7006 | Repositorios de anime |
| 7007 | Nombres de las fuentes, para decir cuáles faltan |

Los repositorios **no** van en los campos 106 y 505 de las otras apps: ellas confían en un repositorio por la huella de su firma, y Kaniyomi no la conoce, así que no podría darles un repositorio válido.

## 3. Lo que hacen las otras apps

| | Mihon | Aniyomi | Anikku |
|---|---|---|---|
| Manga y categorías | 1, 2 | 1, 2 | |
| Fuentes de manga | 101 | 101 | |
| Ajustes de la app y de las fuentes | 104, 105 | 104, 105 | 104, 105 |
| Repositorios | 106 | 106 (manga), 505 (anime) | 505 |
| Anime, sus categorías y fuentes | | 501, 502, 503 | 501, 502, 503 |
| `isLegacy` | | 500 | 500 |
| Extensiones (con su APK) | | 504 | 504 |
| Botones del reproductor | | 506 | 506 |
| Otros | | | 600 (búsquedas), 610 (Novedades) |

- **Copias antiguas de Aniyomi y Anikku**: el anime va en 3, 4 y 103, y el 106 son APK, no repositorios. Se distinguen porque falta el 500 y hay algo en el 103.
- **Anikku** solo tiene anime, pero lo escribe con el modelo de manga de Mihon.
- **Opciones**: capítulos, seguimiento, historial y leídos dependen de la biblioteca; las categorías van aparte. Las claves privadas y las extensiones empiezan sin marcar.
- **Claves privadas**: una preferencia es privada por el prefijo de su nombre, y solo va si se pide. Las del estado de la app no van nunca.
- **Nombre del archivo**: `<paquete>_AAAA-MM-DD_HH-mm.tachibk`. Es lo único que dice la app y la fecha.
- **Fuentes que faltan**: el archivo trae sus nombres (101 y 503). Cuando la app que lo hizo no los sabía, escribe «-» o un número. Kaniyomi usa entonces el nombre de una copia anterior, o dice cuántas no tienen.

De esas copias Kaniyomi no ofrece los ajustes (sus claves no corresponden a las nuestras), los botones del reproductor (usan su propia API de Lua) ni las extensiones (los APK se instalan desde su repositorio).

### Archivos consultados

- Mihon (`e432937`): [BackupOptions](https://github.com/mihonapp/mihon/blob/e432937015fd6a8ba91f9cfec4e1692e6a265c3c/app/src/main/java/eu/kanade/tachiyomi/data/backup/create/BackupOptions.kt), [RestoreOptions](https://github.com/mihonapp/mihon/blob/e432937015fd6a8ba91f9cfec4e1692e6a265c3c/app/src/main/java/eu/kanade/tachiyomi/data/backup/restore/RestoreOptions.kt), [Backup](https://github.com/mihonapp/mihon/blob/e432937015fd6a8ba91f9cfec4e1692e6a265c3c/app/src/main/java/eu/kanade/tachiyomi/data/backup/models/Backup.kt), [BackupFileValidator](https://github.com/mihonapp/mihon/blob/e432937015fd6a8ba91f9cfec4e1692e6a265c3c/app/src/main/java/eu/kanade/tachiyomi/data/backup/BackupFileValidator.kt)
- Aniyomi (`9741444`): [BackupOptions](https://github.com/aniyomiorg/aniyomi/blob/97414446b8a95994c72dd33c41c971a89d4d25b8/app/src/main/java/eu/kanade/tachiyomi/data/backup/create/BackupOptions.kt), [Backup](https://github.com/aniyomiorg/aniyomi/blob/97414446b8a95994c72dd33c41c971a89d4d25b8/app/src/main/java/eu/kanade/tachiyomi/data/backup/models/Backup.kt), [BackupDecoder](https://github.com/aniyomiorg/aniyomi/blob/97414446b8a95994c72dd33c41c971a89d4d25b8/app/src/main/java/eu/kanade/tachiyomi/data/backup/BackupDecoder.kt), [PreferenceBackupCreator](https://github.com/aniyomiorg/aniyomi/blob/97414446b8a95994c72dd33c41c971a89d4d25b8/app/src/main/java/eu/kanade/tachiyomi/data/backup/create/creators/PreferenceBackupCreator.kt)
- Anikku (`aa06a88`): [Backup](https://github.com/komikku-app/anikku/blob/aa06a888a732f1c0c76577bda7b373771a012298/app/src/main/java/eu/kanade/tachiyomi/data/backup/models/Backup.kt), [BackupRestorer](https://github.com/komikku-app/anikku/blob/aa06a888a732f1c0c76577bda7b373771a012298/app/src/main/java/eu/kanade/tachiyomi/data/backup/restore/BackupRestorer.kt)
