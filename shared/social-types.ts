import type { MediaType } from './types';

export type UserRole = 'admin' | 'member';
export type FriendshipStatus = 'pending' | 'accepted' | 'blocked';
export type GroupRole = 'owner' | 'mod' | 'member';

export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  avatarUrl?: string;
  bio: string;
  role: UserRole;
  friendCode: string;
  shareActivity: boolean;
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
  kind: 'started' | 'completed_item' | 'added_library' | 'recommended' | 'joined_group';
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
