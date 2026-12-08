# HostGuard: límites por sitio y salud de las fuentes

Esta es la referencia técnica de cómo Kaniyomi regula las peticiones a sitios de terceros: cuántas hace a la vez, qué ocurre cuando un sitio pide calma y cómo sabe si una fuente funciona sin tener que preguntárselo. Está escrita para quien opera la app o el servidor y para quien toca el código de red.

> **Dos principios que no se negocian**
>
> 1. **Kaniyomi nunca resuelve, evita ni salta un CAPTCHA, Cloudflare Turnstile ni ninguna otra barrera anti-bot.** Detecta el desafío, pausa el sitio y ofrece al usuario abrirlo en su navegador o cambiar de fuente.
> 2. **La regulación mira hosts, no contenidos.** HostGuard trata igual una fuente general y una +18. El usuario decide qué instala, activa y lee.

---

## 1. Por qué regular por host

Los sitios limitan por dirección IP y por dominio, no por «fuente de Kaniyomi». Si cada parte de la app lleva su propia cuenta, la suma puede superar el límite aunque cada una parezca prudente.

| Tráfico | Por qué es un riesgo |
|---|---|
| Comprobaciones en segundo plano | Un ping por fuente al arrancar y otro cada 60 s son miles de peticiones al día que nadie ha pedido. |
| Ráfagas de portadas | Una cuadrícula pide decenas de imágenes a la vez, a menudo al mismo dominio que la API. |
| Actualizar la biblioteca | Cien títulos de una misma fuente son, como mínimo, cien peticiones seguidas a un solo sitio. |
| Descargar muchos capítulos | Cada capítulo son decenas de páginas, y a veces una llamada a la API antes de empezar. |
| IP compartida en `anime-bridge` | Todos los usuarios del servidor salen por la misma IP. El exceso de uno lo pagan los demás. |

MangaDex muestra bien por qué insistir empeora las cosas. [Su documentación](https://api.mangadex.org/docs/2-limitations/) describe tres pasos:

1. **`429`**: has superado el límite. Afecta a todo `*.mangadex.org`.
2. **`403`**: si sigues, la IP queda bloqueada durante un tiempo.
3. **Silencio**: si aun así continúas, el servidor deja de responder por completo.

El último paso parece una caída de internet. Un cliente que reintenta a ciegas llega ahí solo y no entiende por qué. La respuesta correcta a un `429` es parar, y que pare **toda** la app.

---

## 2. Salud pasiva en lugar de pings

### 2.1 Qué cambió

Antes, la app comprobaba todas las fuentes al arrancar y después cada 60 s. Los dos mecanismos se han eliminado. Ahora la salud se deduce del uso normal: si una búsqueda funciona, la fuente funciona.

La preferencia `pingInterval` pasó a ser `healthProbeMinutes` ([preferences.ts](../src/lib/preferences.ts)), con los valores `0`, `30`, `60` o `180` minutos. El nombre nuevo es intencionado: así no se hereda ningún intervalo agresivo guardado por versiones anteriores. El valor por defecto es **`0`, «Solo manual (recomendado)»**, y se cambia en **Ajustes → Explorar → Comprobar el estado de las fuentes**.

### 2.2 Cómo se deduce el estado

La lógica está en [sourceHealth.ts](../src/lib/sourceHealth.ts). La función `observed()` de [api.ts](../src/lib/api.ts) le comunica el resultado de cada operación real.

| Lo que ve el usuario | Qué significa |
|---|---|
| «Activa» | La última operación funcionó. |
| «Con errores» | El sitio responde, pero algo falla: un `500` o un cambio en la web que rompe el parser. |
| «En pausa · N min» | El host está en enfriamiento por exceso de peticiones. |
| «Bloqueo Cloudflare» | El sitio pide una verificación que solo una persona debe resolver. |
| «Restringida» | El sitio rechaza el acceso. |
| «Sin conexión» | No se pudo llegar al sitio. |
| «Sin datos todavía» | Nadie ha usado la fuente hace poco. No es un error. |

Cuatro protecciones evitan conclusiones falsas:

| Protección | Regla |
|---|---|
| **Resultados tardíos** | Un fallo de una petición que empezó antes del último éxito no lo tapa, y un éxito que empezó antes de una pausa no la levanta. |
| **Caducidad** | Un dato vale 30 min (`HEALTH_TTL_MS`). Después vuelve a «Sin datos todavía». |
| **Dispositivo sin red** | Estar sin conexión no marca las fuentes como caídas. Si varios hosts distintos fallan en menos de 15 s (`OUTAGE_WINDOW_MS`), el problema se atribuye al dispositivo. |
| **Contenido de terceros** | Que falle un CDN de imágenes o un servidor de vídeo no significa que falle la fuente. |

### 2.3 La comprobación manual

El botón de comprobar sigue existiendo, pero cuesta muy poco:

- **Una petición por host**, no por fuente. MangaDex ES y EN comparten el resultado.
- Primero `HEAD`. Solo se repite con `GET` si el servidor contesta `405` o `501`.
- El resultado se reutiliza durante 5 min (`PROBE_TTL` en Rust, `PROBE_FRESH_MS` en la interfaz). Un fallo de conexión, solo 30 s (`UNREACHABLE_TTL`).
- Máximo 3 comprobaciones simultáneas, con 6 s de espera cada una.
- Se usan rutas ligeras cuando existen, como `https://api.mangadex.org/ping`.
- Para las fuentes de Suwayomi se comprueba **solo el servidor Suwayomi**, nunca los sitios que hay detrás.
- Un host en pausa no se comprueba: ya se sabe cómo está.

---

## 3. HostGuard en los cuatro entornos

Las peticiones salen de procesos y lenguajes distintos, así que hay una implementación por entorno con un vocabulario común.

```mermaid
flowchart TB
  UI["Interfaz<br/>src/lib/sourceHealth.ts · hostGate"]

  subgraph App["App en el dispositivo"]
    Rust["1 · Núcleo Rust<br/>src-tauri/src/host_guard.rs"]
    Host["2 · ext-host de escritorio<br/>runtime/hostGuard.ts"]
    Apk["3 · Host de APK en Android<br/>HostGuard.kt"]
  end

  subgraph Srv["4 · Servidor autoalojado"]
    Sync["sync-server (Rust)<br/>reenvía Retry-After y X-Kaniyomi-Cooldown"]
    Bridge["anime-bridge (JVM)<br/>HostGuard.kt, la misma copia"]
    Sync --> Bridge
  end

  Rust -- "syncHostCooldowns" --> Host
  Host -- "hostCooldown · hostCleared" --> Rust
  Apk -- "lista de pausas" --> Rust
  Rust -- "evento kaniyomi:host-health" --> UI
  UI --> Sync
```

| Entorno | Archivo | Qué regula |
|---|---|---|
| **Núcleo Rust** | [host_guard.rs](../src-tauri/src/host_guard.rs) | Fuentes nativas, proxy local (`/image`, `/stream`, `/fetch`), descargas y comprobaciones. Es el dueño de la lista de pausas de la app. |
| **ext-host de escritorio** | [hostGuard.ts](../runtime/hostGuard.ts) | El `fetch` de todas las extensiones TypeScript, tanto integradas como del usuario. |
| **Host de APK (Android)** | [HostGuard.kt](../src-tauri/android-plugin/android/src/main/java/com/ishiroart/kaniyomi/installer/extensions/HostGuard.kt) | El OkHttp de las extensiones Mihon y Aniyomi. Tiene su propio archivo de pausas. |
| **Servidor** | [HostGuard.kt](../sync-server/anime-bridge/src/main/kotlin/com/ishiroart/kaniyomi/bridge/HostGuard.kt) y [suwayomi_proxy.rs](../sync-server/src/suwayomi_proxy.rs) | `anime-bridge` regula las extensiones que ejecuta. `kaniyomi-sync` no decide nada: reenvía al cliente la espera que le indican. |

Detalles que conviene conocer:

- **En Android, las extensiones TypeScript no pasan por un segundo regulador.** Se ejecutan en el WebView y piden todo a `/fetch`, que ya está regulado por Rust.
- **Un proceso ext-host nuevo no empieza de cero.** Su primer mensaje es `syncHostCooldowns`, con las pausas vigentes y los servidores propios del usuario.
- **`anime-bridge` no tiene pantalla de ajustes ni navegador.** Ante una pausa contesta `429` con `Retry-After`, `retryAfterSec` y `X-Kaniyomi-Cooldown`, y la app muestra el motivo.

### 3.1 El formato compartido

Todos los entornos describen una pausa con el mismo prefijo, al principio del mensaje de error:

```
[cooldown host=mangadex.org until=1796640000000 reason=rate_limited] …mensaje para el usuario…
```

`until` es un instante UNIX en milisegundos y `reason` es `rate_limited`, `challenge` o `blocked`. La interfaz lo lee con `parseCooldownError` y lo quita con `stripCooldownPrefix` antes de enseñar el texto.

### 3.2 Cómo se nombra un host

`normalize_host` convierte una dirección en una clave: minúsculas, sin `www.`, con el puerto solo si no es el habitual. Todo `*.mangadex.org` se agrupa en `mangadex.org`, porque MangaDex aplica su límite al conjunto.

Los servidores de imágenes MD@Home (`*.mangadex.network`) son máquinas distintas y conservan su propia clave. La cola de descargas es la excepción: para repartir turnos los cuenta como parte de MangaDex.

---

## 4. Políticas

### 4.1 Cuánto tráfico se permite

Valores del núcleo Rust, por host:

| Clase | Simultáneas | Inicios por segundo | Uso |
|---|---|---|---|
| `Document` | 3 | 4 | HTML y JSON: listados, fichas, capítulos |
| `Image` | 5 | Sin límite | Portadas y páginas del lector |
| `Download` | 2 | Sin límite | Páginas que se guardan en disco |
| `Probe` | 1 (3 en total) | 4 | Comprobación de estado |
| `Media` | Sin límite | Sin límite | Vídeo: un reproductor hace muchas peticiones cortas y limitarlas lo cortaría. Sí respeta una pausa activa. |

**Presupuesto de MangaDex `/at-home/server`:** 30 peticiones por minuto, cuando la API permite 40. El margen es para otros dispositivos de la misma red. La espera se hace **fuera** de los turnos normales, así que una cola de descargas no impide navegar por MangaDex.

Además, el proxy `/image` evita trabajo repetido: dos peticiones simultáneas de la misma imagen se resuelven con una sola descarga, y un `404` o `410` se recuerda 60 s (`MISSING_IMAGE_TTL`).

**El lector pide páginas al ritmo de la lectura**, no con un temporizador ([pageQueue.ts](../src/lib/pageQueue.ts)). Carga las páginas cercanas, hasta 3 a la vez, y con cada página leída repone una y adelanta 2 más, de una en una. Pararse, hojear deprisa o saltar con la barra no adelanta nada más allá de las cercanas. Si falla una página adelantada, la cola espera a que el usuario cambie de página. Una pausa fija entre páginas se descartó: baja la velocidad, pero sigue descargando un capítulo que quizá nadie lea.

### 4.2 Qué provoca una pausa

| Señal | Motivo | Duración |
|---|---|---|
| `429` | `rate_limited` | La que pida el sitio. Si no dice nada: 1, 2, 5, 15 y 30 min en bloqueos sucesivos |
| `503` con `Retry-After` | `rate_limited` | La que pida el sitio |
| `cf-mitigated: challenge`, página de Cloudflare («Just a moment…», «Attention Required!») o ruta `/edge/challenge` de MangaDex | `challenge` | 10 min, que se duplican hasta 2 h |
| `403` con código Cloudflare `1006`, `1007`, `1008`, `1106` o `1020` | `blocked` | 30 min, que se duplican hasta 6 h |
| `403` o `503` de `Document` sin esas señales, aunque lleve `Server: cloudflare` (un JSON «login required», una página de mantenimiento) | `blocked` / `rate_limited` | Solo tras **3 en un minuto**; después, la misma escala que el `429` |

**Cabeceras de espera.** Se entienden tres formas y gana la más larga:

```http
Retry-After: 120
Retry-After: Mon, 07 Dec 2026 10:40:00 GMT
X-RateLimit-Retry-After: 1796640000
```

La primera son segundos, la segunda una fecha HTTP y la tercera un instante UNIX en segundos, el formato de MangaDex. El resultado se limita siempre a entre 5 s y 6 h: ni una espera de cero, ni un sitio perdido una semana por una cabecera mal escrita. En un desafío o un bloqueo, la cabecera solo se usa si alarga la pausa.

### 4.3 Qué no provoca una pausa, y por qué

| Caso | Motivo |
|---|---|
| **`404`** | El sitio contesta: esa obra o página ya no está. Pausar el host por un enlace roto dejaría sin servicio al resto. |
| **`500`, `502`, `504`…** | Es una avería del sitio, no una petición de calma. No empeora la situación del host ni la mejora. |
| **`403` simple en una imagen o un vídeo** | Casi siempre falta el `Referer` o el enlace ha caducado. Es un fallo de ese archivo, no un bloqueo de la IP. |
| **Sin conexión, tiempo agotado o cancelación** | No hay respuesta, así que no hay nada que aprender del sitio. En Rust, un `Permit` que se suelta sin llamar a `observe` no cambia nada. |

Un `429` o un desafío **reconocible** sí cuentan aunque lleguen en una imagen.

### 4.4 Vida de una pausa

```mermaid
stateDiagram-v2
  [*] --> Abierto
  Abierto --> Pausa: 429, desafío o bloqueo
  Pausa --> Prueba: vence el plazo o «Reintentar ahora»
  Prueba --> Abierto: responde bien, se olvidan los avisos
  Prueba --> Pausa: vuelve a bloquear, pausa más larga
  Pausa --> Abierto: «Limpiar enfriamiento de fuentes»
```

- **Una ráfaga es un solo aviso.** Si cinco peticiones en vuelo reciben un `429`, la pausa sube un escalón y no cinco. Si alguna respuesta pide esperar más, la pausa se alarga.
- **Al vencer, pasa una sola petición.** Es el estado semiabierto: las demás esperan su resultado en vez de salir todas de golpe.
- **Los avisos se olvidan** con un éxito, o 6 h después de terminar la pausa (`STRIKE_MEMORY`).
- **Las redirecciones también se vigilan.** `redirect_policy` se detiene antes de entrar en `/edge/challenge` o en un host en pausa.

### 4.5 Persistencia y cambios de reloj

Las pausas de más de 1 min (`PERSIST_OVER`), o de hosts reincidentes, se guardan en `host-cooldowns.json`. Cerrar y abrir la app no es una forma de saltarse la espera.

Como el plazo es una hora del reloj, un cambio de hora podría estropearlo. `fix_clock` conserva la duración prevista si el reloj retrocede, y ninguna pausa puede terminar más allá de 6 h desde ahora. Así, un reloj mal puesto no bloquea un sitio durante meses.

### 4.6 Los dos botones

| | «Reintentar ahora» | «Limpiar enfriamiento de fuentes» |
|---|---|---|
| **Dónde** | Tarjeta de la fuente en pausa | Ajustes → Avanzado |
| **Modo** | `trial` | `reset` |
| **Alcance** | Ese host | Todos |
| **Qué hace** | Termina la espera y deja pasar **una** prueba. Recuerda los avisos. | Olvida pausas y avisos. Pide confirmación. |
| **Si el sitio sigue bloqueando** | La pausa siguiente es más larga | Empieza otra vez por el primer escalón |
| **Cuándo usarlo** | Casi siempre | Al cambiar de red o de IP, cuando el historial ya no vale |

Ambos usan el comando `clear_host_cooldown`. Junto al primero está **«Abrir en el navegador»**, para que el usuario visite el sitio por su cuenta. Kaniyomi no copia cookies ni sesiones de ese navegador. Para cambiar de fuente está **Explorar → Migrar**.

### 4.7 Servidores propios y red local

Tu Jellyfin, Kavita o Suwayomi no necesita que lo protejan de ti. No se regulan:

- Direcciones de bucle local, privadas y de enlace local, y el rango `100.64.0.0/10` que usa Tailscale.
- Nombres sin punto y los terminados en `.localhost`, `.local`, `.lan`, `.home.arpa` o `.internal`.
- El servidor Suwayomi configurado en la app, aunque sea público.

> **Nota:** cualquier otro servidor propio publicado en internet, como `https://jellyfin.midominio.com`, se regula como un sitio normal. HostGuard no puede saber que es tuyo.

---

## 5. Actualizar la biblioteca y descargar

### 5.1 Actualización de la biblioteca

[UpdatesView.tsx](../src/views/UpdatesView.tsx) reparte el trabajo **por host, no por título**:

- Hasta 5 hosts en paralelo (`MAX_PARALLEL_HOSTS`) y un solo título a la vez en cada uno.
- Entre dos títulos del mismo host hay una pausa aleatoria de 300 a 900 ms (`hostGate`).
- Si un host entra en pausa, sus títulos restantes se **aplazan** y se cuentan aparte: «N aplazados (en pausa)». No son errores.
- Si un host deja de responder varias veces seguidas (`MAX_SILENT`), no se insiste con el resto de sus títulos.
- Con muchos títulos de un mismo sitio (`MANY_TITLES`, 60) la app avisa de que tardará.
- Si no se pudo llegar a ningún sitio, la actualización no se da por hecha.

La búsqueda en varias fuentes de [MigrateView.tsx](../src/views/MigrateView.tsx) usa el mismo `hostGate`.

### 5.2 Descargas

[downloads.rs](../src-tauri/src/downloads.rs) combina varios topes:

| Constante | Valor | Efecto |
|---|---|---|
| `ACTIVE_SITES` | 5 | Sitios descargando a la vez, con un solo elemento por sitio |
| `ACTIVE_VIDEOS` | 3 | Vídeos a la vez en total |
| `PAGES_AT_ONCE` | 2 | Páginas simultáneas de un capítulo |
| `RETRIES` | 3 | Reintentos con 2, 4 y 8 s de espera, más una parte aleatoria de hasta el 50 % |
| `MAX_RETRY_WAIT` | 5 min | Espera máxima dentro de un intento |
| `MIN_FREE_BYTES` | 200 MB | Espacio libre mínimo para empezar |

Solo se reintentan los fallos de red, los `5xx` y los `408`, `425` y `429`. Si el host entra en pausa, la descarga **vuelve a la cola** y sigue sola cuando el sitio se reabre, hasta `MAX_IDLE_COOLDOWNS` (6) pausas seguidas sin avanzar.

Las páginas terminadas se guardan en una carpeta `_tmp`. Tras un fallo, el siguiente intento pide **solo las que faltan**. Cancelar sí las borra.

---

## 6. Comparación con otras apps

Comparación hecha en diciembre de 2026 con el código público de cada proyecto. Todos evolucionan, así que conviene volver a comprobarla antes de citarla.

| Proyecto | Cómo regula | Qué añade Kaniyomi |
|---|---|---|
| **Mihon** | 5 fuentes y 5 páginas en paralelo en descargas, configurables, con reintentos progresivos. El límite de peticiones lo declara cada extensión. | Un límite general por host, aunque la extensión no declare ninguno, y una pausa que comparten lectura, portadas y descargas. |
| **Komikku** | Los mismos ajustes de paralelismo que Mihon. | Lo mismo que en el caso anterior. |
| **Kotatsu** | Convierte el `429` en un error con el tiempo de espera y puede añadir 1,6 s entre descargas de una fuente. | Pausa persistente que sobrevive al reinicio, escalado por reincidencia y prueba única al reabrir. |
| **Suwayomi-Server** | 6 fuentes en paralelo por defecto y trabajo en serie dentro de cada una. Admite FlareSolverr, desactivado de fábrica. | Agrupa por host y no solo por fuente. **No integra ni recomienda FlareSolverr** ni herramientas parecidas. |

De Mihon se conservan a propósito varias ideas que funcionan: la carpeta `_tmp`, los reintentos progresivos y el mínimo de 200 MB libres.

El coste es que Kaniyomi puede ser más lento cuando toda la biblioteca vive en un mismo sitio. Se prefiere terminar más tarde a que el sitio bloquee la IP del usuario.

---

## 7. Diferencias conocidas entre implementaciones

Kotlin no es una traducción exacta de Rust. Estas diferencias existen hoy; tenlas en cuenta al depurar y no des por hecho que un valor de una tabla anterior vale en Android o en `anime-bridge`.

| Tema | Rust y ext-host | Kotlin (APK y `anime-bridge`) |
|---|---|---|
| Documentos simultáneos por host | 3 | 5 |
| Memoria de avisos | 6 h | 24 h |
| `403` o `503` sin señales de Cloudflare | Pausa tras 3 en un minuto | Se ignora |
| `403` o `503` HTML con `Server: cloudflare`, sin más señales | Pausa tras 3 en un minuto | Se trata como un desafío; un JSON o una imagen se ignoran |
| Al vencer la pausa | Pasa una sola prueba | Se reabre para todos; la prueba única solo se aplica con «Reintentar ahora» |
| Presupuesto de `/at-home/server` | 30 por minuto | No tiene |
| `Retry-After` y `X-RateLimit-Retry-After` a la vez | Gana la más larga | Gana la primera |
| `Retry-After` en un desafío o bloqueo | Se usa si alarga la pausa | Se ignora |
| Servidor propio con dominio público | Exento si es el Suwayomi configurado | Solo se reconocen nombres e IP locales |

---

## 8. Diagnóstico rápido

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| «En pausa · N min» en varias fuentes a la vez | Comparten host | Esperar. Es el comportamiento correcto. |
| La pausa es más larga cada vez | El sitio sigue bloqueando cada prueba | Dejar de reintentar y abrir el sitio en el navegador |
| «Bloqueo Cloudflare» permanente | El sitio exige verificación a todos los clientes | Migrar los títulos a otra fuente |
| Todo aparece «Sin conexión» | Red del dispositivo, DNS o VPN | Revisar la red. No hace falta limpiar nada. |
| Las imágenes dan `403` y la fuente está «Activa» | Falta el `Referer` | Corregir la extensión, no HostGuard |
| `429` al usar `anime-bridge` con un solo usuario conectado | La IP del servidor es compartida, o la pausa viene de antes | Mirar `X-Kaniyomi-Cooldown` en la respuesta |

Los tests que fijan este comportamiento no salen a internet:

```bash
npx tsx tests/host-guard.test.mts
npx tsx tests/source-health.test.mts
KANIYOMI_OFFLINE=1 cargo test --manifest-path src-tauri/Cargo.toml host_guard
```

---

## Documentación relacionada

- [Manual de mantenimiento para agentes](AGENT_MAINTENANCE_GUIDE.md): cómo cambiar estas reglas sin que los entornos se separen.
- [Guía de desarrollo de extensiones](EXTENSION_DEV_GUIDE.md): cómo escribir una extensión que conviva bien con HostGuard.
- [Arquitectura](ARCHITECTURE.md) · [Operación y despliegue](OPERATIONS_AND_DEPLOYMENT.md)
