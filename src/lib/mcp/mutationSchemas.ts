import { z } from 'zod';
import {
  FILE_TYPES,
  FILE_VISIBILITIES,
  MAP_MARKER_VISIBILITIES,
  MEDIA_PURPOSES,
  RELATIONSHIP_IMPORTANCES,
  RELATIONSHIP_KINDS,
  RELATIONSHIP_VISIBILITIES
} from './contentTypes';

const MAX_ID = 64;
const MAX_CONTENT = 200_000;
const MAX_ALIAS = 40;
const REF_PATTERN = /^ref:[a-z][a-z0-9_-]{0,39}$/i;
const ALIAS_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/i;

export const mcpId = z.string().trim().min(1).max(MAX_ID);
export const mcpRef = z.string().trim().regex(REF_PATTERN, 'Referência temporária inválida (use ref:alias).');
export const mcpIdOrRef = z.union([mcpId, mcpRef]);
export const mcpAlias = z.string().trim().regex(ALIAS_PATTERN, 'Alias inválido.');

export const mcpDate = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Data inválida.');

const nullableText = (max: number) => z.string().max(max).nullable().optional();

const planItem = z
  .object({
    id: z.string().trim().max(80).optional(),
    label: z.string().trim().min(1).max(240),
    done: z.boolean().optional()
  })
  .strict();

const dataRecord = z.record(z.unknown());

const createFileOperation = z
  .object({
    kind: z.literal('create_file'),
    as: mcpAlias.optional(),
    type: z.enum(FILE_TYPES),
    name: z.string().trim().min(1).max(200),
    description: nullableText(4000),
    content: z.string().max(MAX_CONTENT).nullable().optional(),
    data: dataRecord.optional(),
    tagIds: z.array(mcpId).max(30).optional(),
    visibility: z.enum(FILE_VISIBILITIES).default('GM')
  })
  .strict();

const updateFileOperation = z
  .object({
    kind: z.literal('update_file'),
    fileId: mcpIdOrRef,
    expectedUpdatedAt: mcpDate.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(4000).nullable().optional(),
    content: z.string().max(MAX_CONTENT).nullable().optional(),
    data: dataRecord.optional(),
    dataMode: z.enum(['merge', 'replace']).default('merge'),
    tagIds: z.array(mcpId).max(30).optional(),
    visibility: z.enum(FILE_VISIBILITIES).optional()
  })
  .strict();

const archiveFileOperation = z
  .object({
    kind: z.literal('archive_file'),
    fileId: mcpIdOrRef,
    expectedUpdatedAt: mcpDate.optional()
  })
  .strict();

const restoreFileOperation = z
  .object({
    kind: z.literal('restore_file'),
    fileId: mcpIdOrRef,
    expectedUpdatedAt: mcpDate.optional()
  })
  .strict();

const relationshipTypeFields = {
  typeId: mcpId.optional(),
  typeKey: z.string().trim().min(1).max(64).optional(),
  relationshipKind: z.enum(RELATIONSHIP_KINDS).optional()
};

const createRelationshipOperation = z
  .object({
    kind: z.literal('create_relationship'),
    as: mcpAlias.optional(),
    fromId: mcpIdOrRef,
    toId: mcpIdOrRef,
    ...relationshipTypeFields,
    label: z.string().max(120).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
    importance: z.enum(RELATIONSHIP_IMPORTANCES).optional(),
    visibility: z.enum(RELATIONSHIP_VISIBILITIES).optional()
  })
  .strict();

const updateRelationshipOperation = z
  .object({
    kind: z.literal('update_relationship'),
    relationshipId: mcpId,
    expectedUpdatedAt: mcpDate.optional(),
    ...relationshipTypeFields,
    label: z.string().max(120).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
    importance: z.enum(RELATIONSHIP_IMPORTANCES).optional(),
    visibility: z.enum(RELATIONSHIP_VISIBILITIES).optional()
  })
  .strict();

const deleteRelationshipOperation = z
  .object({
    kind: z.literal('delete_relationship'),
    relationshipId: mcpId,
    expectedUpdatedAt: mcpDate.optional()
  })
  .strict();

const sessionFields = {
  name: z.string().trim().min(1).max(160).optional(),
  date: mcpDate.nullable().optional(),
  summary: nullableText(20000),
  checklist: z.array(planItem).max(80).optional(),
  objectives: z.array(planItem).max(20).optional(),
  agenda: z.array(planItem).max(20).optional(),
  postSummary: nullableText(20000),
  status: z.enum(['PLANNED', 'COMPLETED']).optional(),
  order: z.number().int().min(0).max(100000).optional(),
  fileIds: z.array(mcpIdOrRef).max(100).optional(),
  hypothesisIds: z.array(mcpId).max(100).optional(),
  viewIds: z.array(mcpId).max(100).optional()
};

const createSessionOperation = z
  .object({
    kind: z.literal('create_session'),
    as: mcpAlias.optional(),
    ...sessionFields,
    name: z.string().trim().min(1).max(160)
  })
  .strict();

const updateSessionOperation = z
  .object({
    kind: z.literal('update_session'),
    sessionId: mcpId,
    expectedUpdatedAt: mcpDate.optional(),
    ...sessionFields
  })
  .strict();

const markerFields = {
  name: z.string().trim().min(1).max(160),
  description: z.string().max(4000).nullable().optional(),
  category: z.string().max(80).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  icon: z.string().max(80).nullable().optional(),
  imageAssetId: mcpId.nullable().optional(),
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  layerId: z.string().max(80).nullable().optional(),
  relatedFileId: mcpId.nullable().optional(),
  relatedMapId: mcpId.nullable().optional(),
  visibility: z.enum(MAP_MARKER_VISIBILITIES).optional()
};

const createMapMarkerOperation = z
  .object({
    kind: z.literal('create_map_marker'),
    mapId: mcpIdOrRef,
    expectedUpdatedAt: mcpDate.optional(),
    marker: z
      .object({
        id: z.string().trim().max(80).optional(),
        ...markerFields
      })
      .strict()
  })
  .strict();

const updateMapMarkerOperation = z
  .object({
    kind: z.literal('update_map_marker'),
    mapId: mcpIdOrRef,
    markerId: z.string().trim().min(1).max(80),
    expectedUpdatedAt: mcpDate.optional(),
    marker: z
      .object({
        name: z.string().trim().min(1).max(160).optional(),
        description: z.string().max(4000).nullable().optional(),
        category: z.string().max(80).nullable().optional(),
        color: z.string().max(32).nullable().optional(),
        icon: z.string().max(80).nullable().optional(),
        imageAssetId: mcpId.nullable().optional(),
        x: z.number().min(0).max(100).optional(),
        y: z.number().min(0).max(100).optional(),
        layerId: z.string().max(80).nullable().optional(),
        relatedFileId: mcpId.nullable().optional(),
        relatedMapId: mcpId.nullable().optional(),
        visibility: z.enum(MAP_MARKER_VISIBILITIES).optional()
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, 'Informe ao menos um campo do marcador.')
  })
  .strict();

const removeMapMarkerOperation = z
  .object({
    kind: z.literal('remove_map_marker'),
    mapId: mcpIdOrRef,
    markerId: z.string().trim().min(1).max(80),
    expectedUpdatedAt: mcpDate.optional()
  })
  .strict();

const createTagOperation = z
  .object({
    kind: z.literal('create_tag'),
    as: mcpAlias.optional(),
    name: z.string().trim().min(1).max(80),
    color: z.string().max(32).optional(),
    icon: z.string().max(48).optional(),
    description: z.string().max(500).nullable().optional()
  })
  .strict();

const updateTagOperation = z
  .object({
    kind: z.literal('update_tag'),
    tagId: mcpId,
    name: z.string().trim().min(1).max(80).optional(),
    color: z.string().max(32).optional(),
    icon: z.string().max(48).nullable().optional(),
    description: z.string().max(500).nullable().optional()
  })
  .strict();

const attachMediaOperation = z
  .object({
    kind: z.literal('attach_media'),
    fileId: mcpIdOrRef,
    assetId: mcpId,
    purpose: z.enum(MEDIA_PURPOSES),
    position: z.number().int().min(0).max(1000).optional(),
    caption: nullableText(500),
    replace: z.boolean().optional()
  })
  .strict();

const detachMediaOperation = z
  .object({
    kind: z.literal('detach_media'),
    fileId: mcpIdOrRef,
    referenceId: mcpId
  })
  .strict();

export const mutationOperationSchema = z.discriminatedUnion('kind', [
  createFileOperation,
  updateFileOperation,
  archiveFileOperation,
  restoreFileOperation,
  createRelationshipOperation,
  updateRelationshipOperation,
  deleteRelationshipOperation,
  createSessionOperation,
  updateSessionOperation,
  createMapMarkerOperation,
  updateMapMarkerOperation,
  removeMapMarkerOperation,
  createTagOperation,
  updateTagOperation,
  attachMediaOperation,
  detachMediaOperation
]);

export const prepareMutationSchema = z
  .object({
    campaignId: mcpId,
    summary: z.string().trim().max(500).optional(),
    operations: z.array(mutationOperationSchema).min(1).max(50)
  })
  .strict();

export type MutationOperation = z.infer<typeof mutationOperationSchema>;
export type PrepareMutationInput = z.infer<typeof prepareMutationSchema>;

export function isTemporaryReference(value: string): value is `ref:${string}` {
  return REF_PATTERN.test(value);
}

export function referenceAlias(value: string) {
  return value.slice(4).toLowerCase();
}

export function operationAlias(operation: MutationOperation): string | undefined {
  return 'as' in operation && typeof operation.as === 'string' ? operation.as.toLowerCase() : undefined;
}

export function operationKindLabel(kind: MutationOperation['kind']) {
  const labels: Record<MutationOperation['kind'], string> = {
    create_file: 'Criar conteúdo',
    update_file: 'Editar conteúdo',
    archive_file: 'Arquivar conteúdo',
    restore_file: 'Restaurar conteúdo',
    create_relationship: 'Criar relacionamento',
    update_relationship: 'Editar relacionamento',
    delete_relationship: 'Remover relacionamento',
    create_session: 'Criar sessão',
    update_session: 'Editar sessão',
    create_map_marker: 'Criar marcador de mapa',
    update_map_marker: 'Editar marcador de mapa',
    remove_map_marker: 'Remover marcador de mapa',
    create_tag: 'Criar tag',
    update_tag: 'Editar tag',
    attach_media: 'Associar mídia',
    detach_media: 'Desassociar mídia'
  };
  return labels[kind];
}
