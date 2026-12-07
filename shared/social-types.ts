import type { LibraryEntry, MediaType } from './types';

export type UserRole = 'admin' | 'member';
export type FriendshipStatus = 'pending' | 'accepted' | 'blocked';
export type GroupRole = 'owner' | 'mod' | 'member';

export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  avatarUrl?: string;
  bannerColor?: string;
  bio: string;
  role: UserRole;
  friendCode: string;
  shareActivity: boolean;
  shareFavorites?: boolean;
  shareStats?: boolean;
  shareExtensions?: boolean;
  stats: UserStats;
  currentlyActive?: {
    type: MediaType;
    title: string;
    itemName: string;
    thumbnailUrl?: string;
    updatedAt: number;
  };
  createdAt: number;
}

export interface UserStats {
  mangaInLibrary: number;
  animeInLibrary: number;
  chaptersCompleted: number;
  episodesCompleted: number;
  animeMinutesWatched: number;
  favoritesCount: number;
}

export interface AuthSession {
  serverUrl: string;
  token: string;
  user: UserProfile;
}

export interface FriendRecord {
  friendshipId: string;
  status: FriendshipStatus;
  direction: 'incoming' | 'outgoing';
  user: UserProfile;
  createdAt: number;
}

export interface ActivityEvent {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  avatarUrl?: string;
  kind:
    | 'started'
    | 'completed_item'
    | 'added_library'
    | 'recommended'
    | 'created_group'
    | 'joined_group'
    | 'shared_extension'
    | 'shared_media';
  mediaType?: MediaType;
  mediaId?: string;
  mediaTitle?: string;
  itemName?: string;
  thumbnailUrl?: string;
  note?: string;
  rating?: number;
  createdAt: number;
}

export interface SocialGroup {
  id: string;
  name: string;
  description: string;
  inviteCode: string;
  ownerId: string;
  memberCount: number;
  myRole: GroupRole;
  createdAt: number;
}

export interface GroupMember {
  user: UserProfile;
  role: GroupRole;
  joinedAt: number;
}

export interface GroupRecommendation {
  id: string;
  groupId: string;
  userId: string;
  username: string;
  displayName: string;
  mediaType: MediaType;
  sourceId: string;
  mediaUrl: string;
  title: string;
  thumbnailUrl?: string;
  comment: string;
  rating?: number;
  createdAt: number;
}

export interface GroupMessage {
  id: string;
  groupId: string;
  userId: string;
  username: string;
  displayName: string;
  avatarUrl?: string;
  body: string;
  createdAt: number;
}

export interface WatchPartyState {
  groupId: string;
  hostUserId: string;
  hostDisplayName: string;
  sourceId: string;
  mediaUrl: string;
  mediaTitle: string;
  episodeUrl: string;
  episodeName: string;
  positionSecs: number;
  isPlaying: boolean;
  updatedAt: number;
}

/** Shared custom Kaniyomi extension (.ts/.js code) OR Keiyoushi/Yuzono extension reference. */
export interface SharedExtension {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  groupId?: string;
  extId: string;
  name: string;
  type: MediaType;
  lang: string;
  version: string;
  baseUrl: string;
  description?: string;
  /** 'native-code' = installable TypeScript/JS Kaniyomi plugin; 'suwayomi-pkg' = Mihon/Keiyoushi pkgName; 'repo-url' = external repo link */
  kind: 'native-code' | 'suwayomi-pkg' | 'repo-url';
  code?: string;
  pkgName?: string;
  repoUrl?: string;
  createdAt: number;
}

/** Direct Manga or Anime recommendation sent from one friend to another. */
export interface DirectMediaShare {
  id: string;
  fromUserId: string;
  fromUsername: string;
  fromDisplayName: string;
  fromAvatarUrl?: string;
  toUserId: string;
  toUsername: string;
  mediaType: MediaType;
  sourceId: string;
  mediaUrl: string;
  title: string;
  thumbnailUrl?: string;
  note: string;
  rating?: number;
  createdAt: number;
}

/** Full friend/member public profile view (favorites, stats, shared extensions, recent activity). */
export interface PublicProfileBundle {
  profile: UserProfile;
  favorites: LibraryEntry[];
  sharedExtensions: SharedExtension[];
  recentActivity: ActivityEvent[];
}
