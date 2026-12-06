/**
 * MangaDex (Español) — fuente oficial vía API v5.
 *
 * ES: Toda la lógica vive en `mangadex/mangadex-base.ts`. Aquí sólo elegimos
 *     los idiomas: `es` (España) y `es-la` (Latinoamérica). Así funciona
 *     también `MangaDexFactory` en Mihon: una clase base + una subclase por idioma.
 *
 * EN: All logic lives in `mangadex/mangadex-base.ts`. This file only picks the
 *     languages: `es` (Spain) and `es-la` (Latin America).
 */
import { MangaDexBaseSource } from './mangadex/mangadex-base';

export class MangaDexEsSource extends MangaDexBaseSource {
  readonly id = 'mangadex-es';
  readonly name = 'MangaDex (Español)';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly description =
    'MangaDex vía API oficial v5: capítulos en español (es + es-la), imágenes en alta calidad desde MD@Home.';

  protected readonly mdLanguages = ['es', 'es-la'];
}

export default MangaDexEsSource;
