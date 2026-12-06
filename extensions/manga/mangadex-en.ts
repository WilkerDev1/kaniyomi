/**
 * MangaDex (English) — official source via API v5.
 *
 * EN: All logic lives in `mangadex/mangadex-base.ts`. This subclass only
 *     selects the `en` translated language, exactly like Mihon's
 *     `MangaDexFactory` creates one source per language.
 *
 * ES: Toda la lógica está en `mangadex/mangadex-base.ts`; aquí sólo se elige `en`.
 */
import { MangaDexBaseSource } from './mangadex/mangadex-base';

export class MangaDexEnSource extends MangaDexBaseSource {
  readonly id = 'mangadex-en';
  readonly name = 'MangaDex (English)';
  readonly lang = 'en';
  readonly version = '1.0.0';
  readonly description =
    'MangaDex via the official API v5: English chapters with full-quality pages from MD@Home.';

  protected readonly mdLanguages = ['en'];
}

export default MangaDexEnSource;
