# Registro de cambios

Todos los cambios relevantes de Kaniyomi se documentan aquí.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el proyecto usa [Versionado Semántico](https://semver.org/lang/es/).

## [Sin publicar]

## [0.5.1] - 2026-12-21

### Añadido

- **Elige qué guardar en una copia de seguridad**: biblioteca, progreso, marcadores, seguimiento, categorías, repositorios, ajustes de la app, ajustes de las fuentes e inicios de sesión. Kaniyomi recuerda la elección.
- **Elige qué restaurar.** Al abrir una copia de Kaniyomi, Aniyomi, Mihon o Anikku ves de qué app y de qué día es, qué contiene y qué fuentes te faltan, antes de cambiar nada.
- **Los inicios de sesión solo se guardan si los marcas**, y la opción empieza siempre desactivada.

### Cambiado

- **El lector empieza en página única y de derecha a izquierda** en todos los títulos, con la página entera a la vista. Si ya elegiste otro modo, se conserva.
- **Kaniyomi se adapta al ritmo de cada web**: si una fuente avisa de demasiadas peticiones, va más despacio y se recupera poco a poco.
- **«Protegida por su web»** distingue las fuentes que piden una comprobación de las que están caídas. Al migrar se consultan al final.
- **Buscar para migrar ya no espera** a que terminen las descargas de esa misma web.

### Corregido

- **En Android, las copias y las exportaciones ya se guardan de verdad.** Kaniyomi pregunta dónde guardar el archivo; antes decía que estaba creado y no aparecía en el dispositivo.
- **Cambiar de cuenta con una biblioteca grande** es mucho más rápido, y los títulos conservan la fecha en que los añadiste.
- **Un cambio de cuenta interrumpido** continúa solo al volver a abrir la app, y la biblioteca avisa de que está llegando.
- **Al migrar**, un piloto o una antología ya no se toman por la obra normal, y la lista enseña el título nuevo cuando no es idéntico.
- **Los avisos se ven** también con un diálogo abierto.
- **Dos cuentas en un dispositivo**: AniList, MyAnimeList y los marcadores van con la cuenta de cada persona. Al unir las bibliotecas nadie escribe en la lista de otro.
- **Cerrar sesión** también retira en el servidor el acceso de ese dispositivo.
- **Las categorías** conservan su orden, y las ocultas y vacías no se pierden, al volver a una cuenta.
- **Estadísticas** cuenta todos los capítulos y episodios, no solo el último de cada obra.
- **«Red local» en Android** ya conecta por `http://` con el nombre del equipo.
- **«Restablecer las preferencias»** también devuelve el modo y el sentido de lectura a los de fábrica.
- **Los repositorios de una copia** vuelven con su dirección exacta, también los que terminan en `.pb.gz`.
- **Texto grande**: el título de un campo ya no tapa lo que se escribe, y «Más», la barra inferior, las pestañas y los diálogos en horizontal se leen enteros.

## [0.5.0] - 2026-12-21

### Añadido

- **«Migrar», rehecho.** Desde un título, la biblioteca o un aviso de sincronización se abre directamente la búsqueda de ese título en las fuentes de tus idiomas, con la mejor coincidencia arriba.
- **Elige qué llevarte al migrar**: progreso con la página exacta, marcadores, categoría y seguimiento. Antes de escribir nada, Kaniyomi dice cuántos capítulos tiene la fuente nueva y qué se quedaría fuera.
- **Migración masiva**: selecciona varios títulos y Kaniyomi busca cada uno por orden de prioridad de fuentes. Lo dudoso, como otra temporada, otra edición o menos capítulos, queda aparte para que lo revises.
- **Un título migrado es el mismo en todos tus dispositivos.** Funciona también si migraste sin sesión iniciada o si dos dispositivos lo llevaron a fuentes distintas: gana la migración más reciente y se conserva lo leído en ambos.
- **Entrar con otra cuenta en el mismo dispositivo ya no mezcla las bibliotecas.** Kaniyomi pregunta antes de sincronizar: usar solo lo de esa cuenta, con una copia de seguridad de lo que había, o unir las dos.
- **Ajustes → Avanzado → Registros de diagnóstico**: qué ha fallado en las últimas 48 horas, para verlo o exportarlo en JSON. Las contraseñas, los tokens y las cookies se ocultan antes de guardarse.
- **Restaurar una copia dañada** recupera todo lo que está sano y enumera lo que no se pudo leer.
- Al añadir un título que ya tienes desde otra fuente, Kaniyomi ofrece migrarlo.

### Cambiado

- **Bibliotecas de miles de títulos**: la lista solo dibuja lo que se ve, y la sincronización sube los cambios por partes y continúa donde se quedó si se corta la red.
- **Ajustes más claros**: textos sencillos, una acción principal por pantalla y «Seguimiento» en lugar de «Trackers», con lo menos habitual en «Opciones avanzadas».
- **Accesibilidad**: zonas táctiles más grandes, textos al 200 %, lector de pantalla, foco del teclado y movimiento reducido.
- **Servidor**: la versión nueva necesita mucha menos memoria con bibliotecas grandes y puede exigir una versión mínima de la app. Actualiza el servidor antes que la app.

### Corregido

- **Restaurar una copia y sincronizar después ya no deshace lo restaurado**, y una base de datos perdida nunca borra lo que hay en la nube.
- **«Borrar historial» se mantiene borrado** al sincronizar.
- **Un dato dañado ya no detiene la sincronización**: se queda en el dispositivo, se anota en los registros y el resto se sincroniza.
- Cambiar de cuenta en mitad de una sincronización ya no mezcla los datos de las dos.
- Un ajuste cambiado justo antes de cerrarse la app ya no se pierde.
- **Android: la app ya no se cierra si el sistema termina el proceso que dibuja la pantalla.** Se recarga sola y ofrece seguir con el capítulo, el episodio o la sincronización.
- **Historial y Estadísticas** ya no se quedan vacíos en Anime cuando hay más de 500 mangas leídos después, ni al revés.
- Los cortes de red de Android con la app en segundo plano ya no cuentan como fallos de las fuentes.
- La copia de seguridad lee todo el historial, no solo los 1.000 títulos más recientes.

## [0.4.2] - 2026-12-08

### Añadido

- **Capítulos continuos en el lector.** En modo vertical, el siguiente capítulo aparece al seguir bajando, sin la pantalla de «Fin del capítulo». Viene activado y se cambia en los ajustes del propio lector o en Ajustes → Lector.
- **El lector guarda el capítulo mientras lees.** Carga las páginas más cercanas y adelanta unas pocas más con cada página que lees. Si te paras, deja de pedir páginas al sitio. Elige hasta dónde llega: el capítulo entero, la mitad o solo las páginas cercanas.
- **Desliza el dedo para cambiar de categoría** en la Biblioteca, Explorar, el catálogo de cada fuente y Extensiones.

### Cambiado

- El siguiente capítulo se prepara antes de terminar el actual, también al leer página a página.
- Una página cercana que falla se vuelve a pedir sola, hasta tres intentos y con esperas cada vez más largas.

### Corregido

- **«Saltar intro» ya no se queda en pantalla todo el episodio.** Solo aparece al principio, se oculta con los controles y desaparece al usarlo. También en el reproductor de Android.
- **Linux: la pantalla ya no parpadea en negro al saltar por la línea de tiempo** en el reproductor integrado. Mantener pulsada una flecha agrupa los saltos en lugar de pedir decenas por segundo.
- Las páginas que ya están cargadas se muestran al instante, sin el indicador de carga ni el fundido.

## [0.4.1] - 2026-12-07

### Añadido

- **Anime Bridge: extensiones de anime de Aniyomi también en el PC.** Las ejecuta tu servidor de Kaniyomi y sus fuentes aparecen en todos los dispositivos con sesión iniciada. El vídeo se reproduce directamente desde cada sitio.
- **Android: «¿Dónde instalar?» también para anime.** Elige entre el APK local y el servidor, y añade después la extensión en el otro sitio si quieres.
- **Ajustes → Sincronización → Anime Bridge**: activarlo, cambiar su dirección, ver qué permite tu cuenta y probar la conexión.
- **Desactivar o desinstalar**: cualquiera puede desactivar en su dispositivo una extensión de Anime Bridge; solo los administradores la instalan o la quitan del servidor.
- **Insignias de origen en Explorar** (`APK`, `Anime Bridge`, `Suwayomi`), para distinguir una misma fuente instalada en dos sitios.

### Cambiado

- **Sin sesión iniciada no se contacta con los puentes del servidor de Kaniyomi**, que solo responderían con un error 401. Una obra que los necesita ofrece «Iniciar sesión» en lugar de decir que el servidor no responde. Los servidores propios sin cuenta, como un Suwayomi en la red local, funcionan igual que antes.
- Al instalar en el servidor se avisa de que la extensión estará disponible para todas sus cuentas.
- La política de privacidad explica qué ve el servidor cuando usas Suwayomi o Anime Bridge.

### Corregido

- **Las descargas de manga desde Suwayomi ya no fallan con `HTTP 401 Unauthorized`.** Si la sesión ha caducado, o un servidor propio rechaza el token, el mensaje dice qué revisar.
- **Android: instalar y cargar extensiones APK vuelve a funcionar en la versión publicada.** El verificador de ART rechazaba una clase (`HostGuard.waitUntil`) y la app se cerraba. La publicación comprueba ahora el código DEX de cada APK para que no se repita.
- Si un repositorio ha cambiado de sitio el APK de una extensión (error 404), Kaniyomi vuelve a leer su índice y lo reintenta.

### Seguridad

- **El proxy local ya no añade la sesión a lo que piden las extensiones** (`/fetch` y `/stream`). En `/image` solo la añade a las portadas, páginas e iconos de Suwayomi.
- **Cambiar la dirección de un puente borra su token en el mismo paso**, para que nunca llegue a otro servidor.

## [0.4.0] - 2026-12-06

### Añadido

- **Android: extensiones APK de Aniyomi y Mihon sin servidor.** Se instalan con un toque y sus fuentes funcionan dentro de Kaniyomi.
- **Android: ajustes de cada extensión.** Dirección del servidor, usuario, calidad, idiomas y lo demás que ofrezca la extensión, desde Extensiones o desde el catálogo de la fuente. Si una fuente falla porque le falta configuración, el error lleva directamente a sus ajustes.
- **Android: las páginas y portadas de extensiones APK se cargan con el cliente de la propia fuente**, que aplica sus cabeceras, cookies y transformaciones de imagen (por ejemplo, MANGA Plus).
- **Android: elige dónde instalar cada extensión de manga** si usas Suwayomi: en el teléfono (funciona sin el servidor) o en Suwayomi (disponible también en el PC).
- **Sincronización que no pierde nada**: gana el avance más reciente, lo terminado sigue terminado y las obras eliminadas no reaparecen. Solo pregunta cuando ninguna regla puede decidir.
- **Obras de otro dispositivo**: si su fuente no está instalada, Kaniyomi usa la equivalente. Si no hay ninguna, la ficha avisa y ofrece cómo resolverlo.
- **Ajustes → Sincronización**: cuenta, servidor, puente Suwayomi, asuntos por revisar y registro de lo resuelto, en una sola pantalla.
- **Token propio para Suwayomi**: se guarda junto a la dirección de tu servidor y nunca se envía a otro.
- **Novedades a un toque** desde la campana de la biblioteca en el móvil.
- **Regulador de dominios (`HostGuard`) y salud pasiva**: adiós al ping automático cada 60 s; el estado de cada fuente se deduce de tu uso real (con comprobación manual opcional), respetando límites por dominio, `Retry-After`, `X-RateLimit-Retry-After` y pausas automáticas (*cooldown*) ante `429` o retos de Cloudflare/MangaDex, con botón «Reintentar ahora» y «Limpiar enfriamiento» en Ajustes avanzados.
- **Descargas y Novedades reguladas al estilo Mihon/Komikku**: máximo 1 capítulo activo por dominio (2 páginas a la vez), reanudación conservando páginas ya descargadas, *single-flight* en portadas (`/image`) y corte rápido (*circuit breaker*) en Novedades si un sitio entra en pausa.
- **Documentación SRE y de desarrollo**: nuevas guías en `docs/` sobre `HostGuard` y regulación de dominios, mantenimiento para agentes y creación de extensiones con filtros avanzados.

### Cambiado

- **Android: el botón Atrás cierra una sola cosa cada vez** (diálogo, reproductor, ficha, pantalla y pestaña). En la pantalla inicial pide una segunda pulsación para salir.
- **Android: la instalación de una extensión dice qué está haciendo**: descargar (con el tamaño, si el servidor lo indica), verificar la firma y cargar las fuentes.
- **Comunidad rediseñada** con tres pestañas: Inicio, Amigos y Clubes.
- La sincronización automática también trae los cambios de tus otros dispositivos.
- Seguimiento se centra en AniList y MyAnimeList, y Explorar en fuentes y repositorios: la configuración del servidor y de Suwayomi está ahora en Sincronización.

### Corregido

- Las obras y los avances recibidos de otro dispositivo conservan su fecha en el historial.
- «Marcar como no leído» ya no se deshace con la siguiente sincronización.
- Las extensiones instaladas en Suwayomi ya no aparecen también en Disponibles.
- Un dispositivo con la biblioteca recién perdida recupera sus obras de la nube aunque solo tuviera una.
- **Android: JKAnime, AnimeAV1 y WEBTOON vuelven a funcionar** (fallaban con sitios que envían varias cookies).
- Los sitios protegidos por una comprobación de Cloudflare lo indican con un mensaje claro en lugar de un error genérico; siguen sin poder abrirse.
- **Android: abrir una obra de una extensión de manga ya no falla** con un error al pedir a la vez sus datos y sus capítulos.
- Android: el reproductor conserva las cookies y los valores de cabeceras repetidas de las extensiones de anime.
- Android: las extensiones de manga que requieren Protobuf, como MANGA Plus, cargan sus catálogos.
- **Android: Kaniyomi tiene su propio icono** en el lanzador, también con los iconos temáticos de Android 13 o posterior.
- **Android: la hora, la batería y los botones del sistema se ven en todos los temas**, y la barra de navegación ya no queda debajo de la del sistema.
- Sin sesión iniciada, instalar en Suwayomi aparece desactivado, con el motivo y un acceso para entrar.
- Las vistas previas de los temas cambian al momento cuando el sistema pasa de claro a oscuro.
- Textos con más contraste en los temas Midnight Dusk, Lavender, Nord, Teal y Monocromo.
- Los lectores de pantalla pueden recuperar los controles ocultos del lector y del reproductor, y usar la barra de tiempo del vídeo.
- **Android: el botón Atrás y los márgenes de pantalla siguen funcionando** tras cambiar el tamaño de texto o la paleta del sistema, y el teclado en pantalla ya no tapa el botón «Guardar» en los diálogos.
- **Reabrir un capítulo ya terminado ya no lo marca como no leído.**
- **Biblioteca +18**: si el filtro +18 oculta obras añadidas a tu biblioteca, ahora se muestra un aviso claro con acceso directo para mostrarlas (preservando la libertad total de elegir tus fuentes).
- **Fechas anteriores a 2001** (como títulos antiguos en AniZone) ya se muestran con el año correcto.
- **Comunidad**: el feed distingue «creó el club» de «se unió», las notas usan coma decimal (`9,5`), la tarjeta de sesión en directo no se corta en móvil y la barra del líder llena el 100 %.

### Seguridad

- **Android: solo se ejecutan extensiones APK firmadas por Keiyoushi o Yuzono**, y solo se descargan por HTTPS. Las de otros repositorios se rechazan con un aviso.
- **Puente de anime del servidor**: exige iniciar sesión, y solo el administrador puede instalar o quitar extensiones.

## [0.3.0] - 2026-12-06

### Añadido

- **Copias de seguridad de Aniyomi y Mihon**: restaura y crea archivos `.tachibk` con biblioteca, categorías, progreso e historial.
- **Reproductor nativo**: `mpv` por IPC en Rust en el escritorio y Media3 ExoPlayer en Android, con el reproductor integrado como alternativa.
- **Cuatro fuentes nuevas, 13 en total** (8 de manga y 5 de anime): MANGA Plus (ES/EN), WEBTOON (EN) y AnimeHeaven (EN).
- **Cuatro fuentes en Rust puro**, sin WebView ni proceso de extensiones: MangaDex (ES/EN) y MANGA Plus (ES/EN).
- **Descargas sin conexión en Rust**, con cola, progreso y reintentos, más una **caché de imágenes en disco**.
- **Pantallas nuevas**: Actualizaciones, Descargas, Categorías, Estadísticas y Migrar fuente.
- **Ajustes completos al estilo Aniyomi**: las 11 secciones principales y las 8 pantallas de Ajustes del reproductor.
- **Marcadores de capítulos y episodios**, sincronizados al instante entre la ficha y el lector.

### Cambiado

- **Rediseño con Material Design 3 + Expressive**: fiel a Aniyomi en el móvil y a Mangayomi en el escritorio, con 9 temas, modo claro, oscuro y negro puro.
- Los avisos aparecen arriba y centrados, sin tapar los botones flotantes ni la barra de navegación.
- El botón «Empezar» de la ficha ya no tapa los botones de descarga y marcador de los capítulos.
- Las pestañas de Explorar se difuminan en los bordes cuando hay más secciones a los lados.
- Los APK sin motor nativo indican «Requiere Suwayomi» y ofrecen información en lugar de un botón «Instalar».

### Corregido

- **Android**: el ping de las fuentes y la instalación de extensiones vuelven a funcionar.
- Marcar un capítulo en el lector ya no puede borrar los marcadores hechos en la ficha, ni al revés.
- Comunidad ya no muestra el título dos veces.
- El texto secundario del modo claro supera el contraste 4,5:1 (WCAG AA) en todos los temas.
- El foco del teclado ya no se escapa de los paneles de filtros.

### Seguridad

- **Android**: las extensiones importadas o compartidas por la Comunidad no se ejecutan hasta que pulsas «Confiar». Si su código cambia, Kaniyomi vuelve a pedir permiso.

## [0.2.0] - 2026-12-05

### Añadido

- **Kaniyomi para Android** (Rust + Tauri v2), con una interfaz fiel a Aniyomi/Mihon. El Taller Dev se queda en el escritorio.
- **Comunidad multiusuario sin chat**: perfiles (Profile Studio), favoritos, comparación de estadísticas y opción de compartir extensiones y mangas con amigos y clubes.
- **Ajustes al estilo Aniyomi**, reorganizados por secciones.
- **Puente Suwayomi autenticado**: token *Bearer* que solo se envía al host y la ruta del puente configurado, más instalación de APKs con un clic.
- **Actualizaciones automáticas dentro de la app**, con un aviso de novedades al estilo Mihon/Aniyomi.
- **Firma criptográfica local de releases** (`scripts/sign-and-publish-release.sh`).
- **Integración con el escritorio Linux**: lanzador `.desktop`, metainfo de AppStream (`com.ishiroart.kaniyomi`) y `scripts/install-linux-desktop.sh`.
- Comprobación de estado de las extensiones cada 60 segundos.
- README, registro de cambios y notas de release.

### Cambiado

- Las portadas de la cuadrícula se cargan de inmediato (*eager*) para que la biblioteca y Explorar aparezcan sin huecos.
- Las pestañas inactivas se ocultan con `display: none`, lo que evita que se transparenten y reduce el uso de GPU.
- Suwayomi de `naski` configurado por defecto.

### Corregido

- Las portadas y páginas de MangaDex vuelven a cargar (cabeceras corregidas).
- Condición de carrera en el proxy de portadas y en la caché de portadas.
- Portadas con altura cero por un fallo de cascada `relative`/`absolute` de Tailwind v4.
- Lag con DMABUF y desenfoque en WebKitGTK (Linux). Se restauró la aceleración DMABUF por GPU.

## [0.1.0] - 2026-12-05

### Añadido

- **Kaniyomi Desktop** para Linux y Windows (Rust + Tauri v2, React 19, Tailwind v4), empaquetado como AppImage, `.deb`, NSIS y MSI.
- Biblioteca, Explorar, ficha, historial, lector de manga y reproductor de anime con `hls.js`.
- **9 extensiones ES/EN integradas**:
  - Manga: MangaDex (ES/EN), ManhwaWeb (ES), Mangapill (EN), MangaKatana (EN)
  - Anime: AnimeAV1 (ES), JKAnime (ES), TioAnime (ES), Miruro (EN)
- Extractores de vídeo: Streamtape, Mixdrop, Mp4upload, YourUpload, VOE, Streamwish y HLS genérico.
- **Repositorios externos**: tiendas Mihon `index.pb` (Keiyoushi) y repos clásicos `index.min.json` (Yuzono).
- SDK de extensiones en TypeScript (`packages/extension-sdk`) y Extension Studio para crearlas.
- Seguimiento con **AniList** y **MyAnimeList**.
- **Sync Server** multiusuario autoalojado (Rust + Docker) para sincronizar biblioteca y progreso.
- SQLite integrado y TLS con rustls: no hacen falta libsqlite3 ni OpenSSL del sistema.
- Guía de desarrollo de extensiones y auditoría de Aniyomi con la hoja de ruta hacia Rust.

[Sin publicar]: https://github.com/WilkerDev1/kaniyomi/compare/v0.4.2...HEAD
[0.4.2]: https://github.com/WilkerDev1/kaniyomi/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/WilkerDev1/kaniyomi/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/WilkerDev1/kaniyomi/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/WilkerDev1/kaniyomi/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/WilkerDev1/kaniyomi/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/WilkerDev1/kaniyomi/releases/tag/v0.1.0
