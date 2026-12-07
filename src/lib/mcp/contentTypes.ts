export const ENTITY_TYPES = ['NPC', 'CHARACTER', 'THREAT', 'LOCATION', 'OBJECT', 'CLUE', 'PUZZLE'] as const;

export const FILE_TYPES = [
  'CAMPAIGN',
  'NPC',
  'CHARACTER',
  'THREAT',
  'PUZZLE',
  'DOCUMENT',
  'CLUE',
  'OBJECT',
  'EVENT',
  'SESSION',
  'MAP',
  'IMAGE',
  'AUDIO',
  'VIDEO',
  'NOTE',
  'LOCATION'
] as const;

export const RELATIONSHIP_KINDS = ['GENERIC', 'LEADS_TO', 'BELONGS_TO', 'CONTAINS', 'BLOCKS', 'UNLOCKS'] as const;
export const RELATIONSHIP_IMPORTANCES = ['CRITICAL', 'IMPORTANT', 'NORMAL', 'OPTIONAL'] as const;
export const RELATIONSHIP_VISIBILITIES = ['GM', 'ALL', 'P1', 'P2', 'P3', 'P4'] as const;
export const FILE_VISIBILITIES = ['GM', 'PLAYERS'] as const;
export const MAP_MARKER_VISIBILITIES = ['PRIVATE', 'PUBLISHED'] as const;
export const MEDIA_PURPOSES = ['PRIMARY', 'COVER', 'GALLERY', 'MARKER'] as const;

export type EntityType = (typeof ENTITY_TYPES)[number];
export type McpFileType = (typeof FILE_TYPES)[number];
export type RelationshipKindValue = (typeof RELATIONSHIP_KINDS)[number];
export type RelationshipImportanceValue = (typeof RELATIONSHIP_IMPORTANCES)[number];
export type RelationshipVisibilityValue = (typeof RELATIONSHIP_VISIBILITIES)[number];
export type FileVisibilityValue = (typeof FILE_VISIBILITIES)[number];
export type MapMarkerVisibilityValue = (typeof MAP_MARKER_VISIBILITIES)[number];
export type MediaPurposeValue = (typeof MEDIA_PURPOSES)[number];
