import { useCallback, useMemo, useState, type DependencyList } from 'react';
import type { MediaItem } from '@shared/types';
import type { ActivityEvent, FriendRecord, SharedExtension, WatchPartyState } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { dayBucket, sortItemsAsc } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { getPreferences } from '@/lib/preferences';
import {
  SocialApiError,
  acceptFriend,
  broadcastWatchParty,
  fetchMe,
  listActivity,
  listDirectShares,
  listFriends,
  listGroups,
  listSharedExtensions,
  removeFriend,
} from '@/lib/socialClient';
import { runFullSync } from '@/views/settings/sync';

/** Server errors come in English or talk about the server itself; say the expected ones in the app's voice. */
export function friendlyError(err: unknown, byStatus: Record<number, string> = {}): string {
  if (err instanceof SocialApiError) {
    if (err.offline) return 'No hay conexión con la comunidad. Revisa tu internet y vuelve a intentarlo.';
    if (err.status && byStatus[err.status]) return byStatus[err.status];
  }
  return errorMessage(err);
}

/** `useAsync` for community requests, with errors that can go straight on screen. */
export function useCommunityData<T>(loader: () => Promise<T>, deps: DependencyList, enabled = true) {
  return useAsync(
    () =>
      loader().catch((e: unknown) => {
        throw new Error(friendlyError(e));
      }),
    deps,
    enabled,
  );
}

/* ───────────── Everything the three tabs show ───────────── */

export function useCommunity(active: boolean) {
  const friends = useCommunityData(listFriends, [], active);
  const activity = useCommunityData(listActivity, [], active);
  const shares = useCommunityData(listDirectShares, [], active);
  const extensions = useCommunityData(listSharedExtensions, [], active);
  const clubs = useCommunityData(listGroups, [], active);

  const reloaders = [friends.reload, activity.reload, shares.reload, extensions.reload, clubs.reload];
  // `reload` functions are stable.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(() => reloaders.forEach((r) => r()), []);

  const people = useMemo(() => {
    const all = friends.data ?? [];
    return {
      accepted: all
        .filter((f) => f.status === 'accepted')
        .sort(
          (a, b) =>
            (b.user.currentlyActive?.updatedAt ?? 0) - (a.user.currentlyActive?.updatedAt ?? 0) ||
            a.user.displayName.localeCompare(b.user.displayName, 'es'),
        ),
      incoming: all.filter((f) => f.status === 'pending' && f.direction === 'incoming'),
      outgoing: all.filter((f) => f.status === 'pending' && f.direction === 'outgoing'),
    };
  }, [friends.data]);

  return { friends, activity, shares, extensions, clubs, people, reload };
}

export type Community = ReturnType<typeof useCommunity>;

export function useFriendActions(friends: Community['friends']) {
  const { toast } = useApp();
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (f: FriendRecord, action: () => Promise<void>, done: string) => {
    setBusy(f.friendshipId);
    try {
      await action();
      toast(done, 'success');
    } catch (e) {
      toast(friendlyError(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return {
    busy,
    accept: (f: FriendRecord) =>
      run(
        f,
        async () => {
          const rec = await acceptFriend(f.friendshipId);
          friends.setData((prev) => (prev ?? []).map((x) => (x.friendshipId === f.friendshipId ? { ...x, ...rec, status: 'accepted' } : x)));
        },
        `${f.user.displayName} y tú ya sois amigos`,
      ),
    remove: (f: FriendRecord, done: string) =>
      run(
        f,
        async () => {
          await removeFriend(f.friendshipId);
          friends.setData((prev) => (prev ?? []).filter((x) => x.friendshipId !== f.friendshipId));
        },
        done,
      ),
  };
}

/* ───────────── Feed ───────────── */

export type FeedItem =
  | { kind: 'event'; id: string; at: number; event: ActivityEvent; finished: number }
  | { kind: 'extension'; id: string; at: number; ext: SharedExtension };

export interface FeedDay {
  day: string;
  items: FeedItem[];
}

/**
 * Friends' activity, newest first, grouped by day. Several chapters of one title on the same day
 * fold into one line; direct shares are left out because they have their own section.
 */
export function buildFeed(events: ActivityEvent[], extensions: SharedExtension[], myId: string): FeedDay[] {
  const items: FeedItem[] = extensions
    .filter((e) => e.userId !== myId)
    .map((ext) => ({ kind: 'extension', id: `ext-${ext.id}`, at: ext.createdAt, ext }));

  const folded = new Map<string, Extract<FeedItem, { kind: 'event' }>>();
  for (const event of [...events].sort((a, b) => b.createdAt - a.createdAt)) {
    if (event.userId === myId || event.kind === 'shared_media' || event.kind === 'shared_extension') continue;
    const finished = event.kind === 'completed_item' ? 1 : 0;
    const reading = finished || event.kind === 'started';
    const key = reading ? `${event.userId}|${event.mediaId ?? event.mediaTitle}|${dayBucket(event.createdAt)}` : event.id;
    const known = folded.get(key);
    if (known) known.finished += finished;
    else folded.set(key, { kind: 'event', id: event.id, at: event.createdAt, event, finished });
  }
  items.push(...folded.values());
  items.sort((a, b) => b.at - a.at);

  const days: FeedDay[] = [];
  for (const item of items) {
    const name = dayBucket(item.at);
    const day = name.charAt(0).toUpperCase() + name.slice(1);
    const last = days.at(-1);
    if (last?.day === day) last.items.push(item);
    else days.push({ day, items: [item] });
  }
  return days;
}

/** `${sourceId}::${url}` → detail target. */
export function splitMediaId(mediaId?: string): { sourceId: string; url: string } | null {
  const i = mediaId?.indexOf('::') ?? -1;
  return mediaId && i > 0 ? { sourceId: mediaId.slice(0, i), url: mediaId.slice(i + 2) } : null;
}

/* ───────────── Library ───────────── */

/** Which recommended titles are already saved, and one tap to save the rest. */
export function useSaveToLibrary(active: boolean) {
  const { toast, bumpData, dataVersion } = useApp();
  const library = useAsync(() => api().getLibrary(), [dataVersion], active);
  const saved = useMemo(() => new Set((library.data ?? []).map((l) => l.mediaId)), [library.data]);
  const [saving, setSaving] = useState<string | null>(null);

  const save = async (media: MediaItem) => {
    setSaving(media.id);
    try {
      const category = getPreferences().defaultCategory;
      await api().addToLibrary(media, category === 'Por defecto' ? undefined : category);
      toast(`«${media.title}» añadido a tu biblioteca`, 'success');
      bumpData();
    } catch (e) {
      toast(friendlyError(e), 'error');
    } finally {
      setSaving(null);
    }
  };

  return { isSaved: (id: string) => saved.has(id), saving, save };
}

export function useLibrarySync(onDone?: () => void) {
  const { toast, bumpData } = useApp();
  const [syncing, setSyncing] = useState(false);

  const sync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await runFullSync();
      if (res.asked) return;
      if (res.ok) {
        toast(res.text === 'Todo al día' ? 'Biblioteca sincronizada' : `Sincronizado: ${res.text}`, 'success');
      } else {
        toast(`No se pudo sincronizar: ${res.text}`, 'error');
      }
      bumpData();
      void fetchMe().catch(() => undefined);
      onDone?.();
    } catch (e) {
      toast(`No se pudo sincronizar: ${friendlyError(e)}`, 'error');
    } finally {
      setSyncing(false);
    }
  };

  return { syncing, sync };
}

/* ───────────── Watch party ───────────── */

const PARTY_STALE_MS = 6 * 3600_000;

/** Parties nobody has touched for hours are over, even if the host never stopped them. */
export function currentParty(party?: WatchPartyState | null): WatchPartyState | null {
  return party?.isPlaying && Date.now() - party.updatedAt < PARTY_STALE_MS ? party : null;
}

export function useWatchParty(me: { id: string; displayName: string }, onChange: (party: WatchPartyState) => void) {
  const { toast, openDetail, openPlayback, player } = useApp();
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      toast(friendlyError(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  /** Shares the episode open in the player, or else the last one watched. */
  const start = (groupId: string) =>
    run(async () => {
      const host = { groupId, hostUserId: me.id, hostDisplayName: me.displayName, isPlaying: true, updatedAt: Date.now() };
      let next: WatchPartyState;
      if (player) {
        const ep = player.items[player.index];
        const progress = (await api().getProgressForMedia(player.media.id)).find((p) => p.itemUrl === ep.url);
        next = {
          ...host,
          sourceId: player.media.sourceId,
          mediaUrl: player.media.url,
          mediaTitle: player.media.title,
          episodeUrl: ep.url,
          episodeName: ep.name,
          positionSecs: progress?.position ?? 0,
        };
      } else {
        const last = (await api().getHistory(1, 'anime')).at(0);
        if (!last) {
          toast('Empieza a ver un episodio y vuelve aquí para compartirlo con el club.', 'info');
          return;
        }
        next = {
          ...host,
          sourceId: last.sourceId,
          mediaUrl: last.mediaUrl,
          mediaTitle: last.mediaTitle,
          episodeUrl: last.itemUrl,
          episodeName: last.itemName,
          positionSecs: last.completed ? 0 : last.position,
        };
      }
      onChange((await broadcastWatchParty(groupId, next)) ?? next);
      toast(`El club ya puede ver «${next.mediaTitle}» contigo`, 'success');
    });

  const stop = (party: WatchPartyState) =>
    run(async () => {
      const next = { ...party, isPlaying: false, updatedAt: Date.now() };
      onChange((await broadcastWatchParty(party.groupId, next)) ?? next);
      toast('Sesión terminada');
    });

  const join = (p: WatchPartyState) =>
    run(async () => {
      const media: MediaItem = { id: `${p.sourceId}::${p.mediaUrl}`, sourceId: p.sourceId, type: 'anime', url: p.mediaUrl, title: p.mediaTitle };
      const items = sortItemsAsc(await api().getChaptersOrEpisodes(p.sourceId, p.mediaUrl));
      const index = items.findIndex((i) => i.url === p.episodeUrl);
      if (index < 0) {
        openDetail({ sourceId: p.sourceId, url: p.mediaUrl, seed: media });
        toast('Tu fuente no tiene ese episodio. Elige uno en la ficha.', 'info');
        return;
      }
      // Catch up with the time that passed since the host last reported.
      openPlayback(media, items, index, Math.floor(p.positionSecs + Math.max(0, (Date.now() - p.updatedAt) / 1000)));
    });

  return { busy, start, stop, join };
}

export type WatchParty = ReturnType<typeof useWatchParty>;
