import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { getCampaignAccessForUser, type CampaignAccess } from '@/lib/access';
import { requireUser, type PublicUser } from '@/lib/auth';
import type { McpConfig } from '@/lib/mcp/config';
import { McpToolError, type McpToolErrorCode } from '@/lib/mcp/errors';
import {
  isTemporaryReference,
  prepareMutationSchema,
  referenceAlias,
  type MutationOperation
} from '@/lib/mcp/mutationSchemas';
import { prisma } from '@/lib/prisma';
import { fileService } from './fileService';
import { mediaService } from './mediaService';
import { playerModeService } from './playerModeService';
import { relationshipService } from './relationshipService';
import { sessionPlanningService } from './sessionPlanningService';
import { tagService } from './tagService';

const MAX_PREVIEW_TEXT = 280;
const MAX_LISTED_PROPOSALS = 50;

const proposalInclude = { campaign: { select: { name: true } } } as const;
type Proposal = Prisma.McpMutationProposalGetPayload<{ include: typeof proposalInclude }>;

type PreviewTarget = { id: string; name: string; type?: string };
type PreviewChange = { field: string; before?: unknown; after?: unknown };
type PreviewEntry = {
  index: number;
  kind: MutationOperation['kind'];
  label: string;
  summary: string;
  target?: PreviewTarget;
  changes?: PreviewChange[];
};

export type MutationPreview = {
  campaign: { id: string; name: string };
  summary: string;
  operationCount: number;
  destructive: boolean;
  operations: PreviewEntry[];
};

export type ProposalView = {
  id: string;
  status: string;
  campaignId: string;
  campaignName: string;
  summary: string | null;
  operationCount: number;
  payloadHash: string;
  createdAt: Date;
  expiresAt: Date;
  approvedAt: Date | null;
  executedAt: Date | null;
  rejectedAt: Date | null;
  cancelledAt: Date | null;
  approvalPath: string;
  preview?: MutationPreview;
  operations?: MutationOperation[];
  result?: unknown;
  errorCode?: string | null;
  errorMessage?: string | null;
};

type ExecutionOperationResult = {
  index: number;
  kind: MutationOperation['kind'];
  status: 'succeeded' | 'failed';
  entityId?: string;
  message?: string;
};

type ExecutionResult = {
  executionId: string;
  startedAt: string;
  finishedAt: string;
  operations: ExecutionOperationResult[];
};

type AliasEntry = { name: string; type?: string; id?: string };

function fail(message: string, status: number, code: McpToolErrorCode): never {
  throw new McpToolError(message, status, undefined, code);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]));
  }
  return value;
}

export function canonicalJson(value: unknown) {
  return JSON.stringify(canonicalize(value));
}

export function hashPayload(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function truncated(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (value.length <= MAX_PREVIEW_TEXT) return value;
  return `${value.slice(0, MAX_PREVIEW_TEXT)}… (${value.length} caracteres)`;
}

function compactRecord(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function jsonRecord(value: Prisma.JsonValue | null | undefined): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...(value as Record<string, unknown>) };
}

function mergeJson(base: Prisma.JsonValue | null | undefined, patch: Record<string, unknown>) {
  return { ...jsonRecord(base), ...patch };
}

function aliasOf(value: string | undefined) {
  return value?.toLowerCase();
}

async function ownedCampaign(user: PublicUser, campaignId: string): Promise<CampaignAccess> {
  let access: CampaignAccess;
  try {
    access = await getCampaignAccessForUser(user, campaignId, { write: true });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 404) fail('Campanha não encontrada.', 404, 'NOT_FOUND');
    fail('Somente o Mestre pode preparar alterações.', 403, 'FORBIDDEN');
  }
  if (access.campaign.isArchived) fail('A campanha está arquivada.', 409, 'CONFLICT');
  return access;
}

async function assertConnection(user: PublicUser, connectionId: string, clientId: string, campaignId: string, scopes: string[]) {
  if (!scopes.includes('mutations:write')) {
    fail('O token não possui o escopo mutations:write.', 403, 'FORBIDDEN');
  }
  const connection = await prisma.mcpConnection.findFirst({
    where: { id: connectionId, userId: user.id, clientId, revokedAt: null },
    select: {
      id: true,
      scopes: true,
      client: { select: { isActive: true } },
      campaignGrants: { where: { campaignId, revokedAt: null }, select: { id: true } }
    }
  });
  if (!connection || !connection.client.isActive) {
    fail('Conexão MCP revogada ou inválida.', 403, 'FORBIDDEN');
  }
  if (!connection.scopes.includes('mutations:write')) {
    fail('A conexão não possui o escopo mutations:write.', 403, 'FORBIDDEN');
  }
  if (connection.campaignGrants.length === 0) {
    fail('Esta conexão não tem acesso à campanha informada.', 403, 'FORBIDDEN');
  }
}

async function fileTarget(campaignId: string, idOrRef: string, aliases: Map<string, AliasEntry>, code: McpToolErrorCode = 'INVALID_REFERENCE'): Promise<PreviewTarget> {
  if (isTemporaryReference(idOrRef)) {
    const alias = referenceAlias(idOrRef);
    const entry = aliases.get(alias);
    if (!entry) fail(`A referência ref:${alias} não foi definida por uma operação anterior.`, 422, code);
    return { id: `ref:${alias}`, name: entry.name, type: entry.type };
  }
  const file = await prisma.campaignFile.findFirst({
    where: { id: idOrRef, campaignId },
    select: { id: true, name: true, type: true }
  });
  if (!file) fail('Arquivo não encontrado nesta campanha.', 422, code);
  return file;
}

async function assertVocabularyRecords(campaignId: string, operation: MutationOperation, aliases: Map<string, AliasEntry>) {
  switch (operation.kind) {
    case 'update_file':
    case 'archive_file':
    case 'restore_file':
      await fileTarget(campaignId, operation.fileId, aliases);
      if (operation.kind === 'update_file' && operation.tagIds) {
        await assertTags(campaignId, operation.tagIds);
      }
      break;
    case 'create_file':
      if (operation.tagIds?.length) await assertTags(campaignId, operation.tagIds);
      break;
    case 'create_relationship':
      await fileTarget(campaignId, operation.fromId, aliases);
      await fileTarget(campaignId, operation.toId, aliases);
      if (operation.typeId) await assertRelationshipType(campaignId, operation.typeId);
      break;
    case 'update_relationship':
    case 'delete_relationship': {
      const relationship = await prisma.relationship.findFirst({
        where: { id: operation.relationshipId, campaignId },
        select: { id: true }
      });
      if (!relationship) fail('Relacionamento não encontrado nesta campanha.', 422, 'INVALID_REFERENCE');
      if (operation.kind === 'update_relationship' && operation.typeId) {
        await assertRelationshipType(campaignId, operation.typeId);
      }
      break;
    }
    case 'create_session':
      if (operation.fileIds?.length) await assertFiles(campaignId, operation.fileIds, aliases);
      if (operation.hypothesisIds?.length) await assertHypotheses(campaignId, operation.hypothesisIds);
      if (operation.viewIds?.length) await assertViews(campaignId, operation.viewIds);
      break;
    case 'update_session': {
      const session = await prisma.session.findFirst({ where: { id: operation.sessionId, campaignId }, select: { id: true } });
      if (!session) fail('Sessão não encontrada nesta campanha.', 422, 'INVALID_REFERENCE');
      if (operation.fileIds?.length) await assertFiles(campaignId, operation.fileIds, aliases);
      if (operation.hypothesisIds?.length) await assertHypotheses(campaignId, operation.hypothesisIds);
      if (operation.viewIds?.length) await assertViews(campaignId, operation.viewIds);
      break;
    }
    case 'create_map_marker':
    case 'update_map_marker':
    case 'remove_map_marker': {
      const map = await mapFile(campaignId, operation.mapId, aliases);
      if (operation.kind !== 'create_map_marker') {
        const markers = markerList(map.data);
        if (!markers.some((marker) => marker.id === operation.markerId)) {
          fail('Marcador não encontrado no mapa.', 422, 'INVALID_REFERENCE');
        }
      }
      if (operation.kind !== 'remove_map_marker' && operation.marker.imageAssetId) {
        await assertMediaAsset(campaignId, operation.marker.imageAssetId);
      }
      if (operation.kind !== 'remove_map_marker' && operation.marker.relatedFileId) {
        await fileTarget(campaignId, operation.marker.relatedFileId, aliases);
      }
      if (operation.kind !== 'remove_map_marker' && operation.marker.relatedMapId) {
        await fileTarget(campaignId, operation.marker.relatedMapId, aliases);
      }
      break;
    }
    case 'update_tag': {
      const tag = await prisma.tag.findFirst({ where: { id: operation.tagId, campaignId }, select: { id: true } });
      if (!tag) fail('Tag não encontrada nesta campanha.', 422, 'INVALID_REFERENCE');
      break;
    }
    case 'attach_media': {
      await fileTarget(campaignId, operation.fileId, aliases);
      await assertMediaAsset(campaignId, operation.assetId);
      break;
    }
    case 'detach_media': {
      const file = await fileTarget(campaignId, operation.fileId, aliases);
      const reference = await prisma.mediaReference.findFirst({
        where: { id: operation.referenceId, asset: { campaignId }, ...(isTemporaryReference(file.id) ? {} : { fileId: file.id }) },
        select: { id: true }
      });
      if (!reference) fail('Referência de mídia não encontrada neste arquivo.', 422, 'INVALID_REFERENCE');
      break;
    }
    case 'create_tag':
      break;
  }
}

async function assertTags(campaignId: string, tagIds: string[]) {
  const unique = [...new Set(tagIds)];
  if (unique.length !== tagIds.length) fail('A lista de tags contém IDs duplicados.', 422, 'INVALID_PAYLOAD');
  const tags = await prisma.tag.findMany({ where: { id: { in: unique }, campaignId }, select: { id: true } });
  if (tags.length !== unique.length) fail('Uma ou mais tags não pertencem à campanha.', 422, 'INVALID_REFERENCE');
}

async function assertRelationshipType(campaignId: string, typeId: string) {
  const type = await prisma.relationshipType.findFirst({
    where: { id: typeId, OR: [{ campaignId }, { campaignId: null }] },
    select: { id: true }
  });
  if (!type) fail('Tipo de relacionamento inválido nesta campanha.', 422, 'INVALID_REFERENCE');
}

async function assertFiles(campaignId: string, fileIds: string[], aliases: Map<string, AliasEntry>) {
  if (aliases.size === 0 && fileIds.every((id) => !isTemporaryReference(id))) {
    const unique = [...new Set(fileIds)];
    const files = await prisma.campaignFile.findMany({ where: { id: { in: unique }, campaignId, isTrashed: false }, select: { id: true } });
    if (files.length !== unique.length) fail('Uma ou mais fichas não pertencem à campanha ou estão na lixeira.', 422, 'INVALID_REFERENCE');
    return;
  }
  for (const fileId of fileIds) {
    const file = await fileTarget(campaignId, fileId, aliases);
    if (!isTemporaryReference(file.id)) {
      const exists = await prisma.campaignFile.findFirst({ where: { id: file.id, campaignId, isTrashed: false }, select: { id: true } });
      if (!exists) fail('Uma ficha está na lixeira ou fora da campanha.', 422, 'INVALID_REFERENCE');
    }
  }
}

async function assertHypotheses(campaignId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = await prisma.investigationHypothesis.findMany({ where: { id: { in: unique }, campaignId }, select: { id: true } });
  if (rows.length !== unique.length) fail('Uma ou mais hipóteses não pertencem à campanha.', 422, 'INVALID_REFERENCE');
}

async function assertViews(campaignId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = await prisma.investigationBoardView.findMany({ where: { id: { in: unique }, campaignId }, select: { id: true } });
  if (rows.length !== unique.length) fail('Uma ou mais vistas não pertencem à campanha.', 422, 'INVALID_REFERENCE');
}

async function assertMediaAsset(campaignId: string, assetId: string) {
  const asset = await prisma.mediaAsset.findFirst({ where: { id: assetId, campaignId }, select: { id: true } });
  if (!asset) fail('Mídia não encontrada nesta campanha.', 422, 'INVALID_REFERENCE');
}

async function mapFile(campaignId: string, mapIdOrRef: string, aliases: Map<string, AliasEntry>) {
  const target = await fileTarget(campaignId, mapIdOrRef, aliases);
  if (isTemporaryReference(target.id)) fail('O mapa precisa existir antes da proposta.', 422, 'INVALID_REFERENCE');
  const file = await prisma.campaignFile.findFirst({
    where: { id: target.id, campaignId, type: 'MAP' },
    select: { id: true, name: true, data: true, updatedAt: true }
  });
  if (!file) fail('Mapa não encontrado nesta campanha.', 422, 'INVALID_REFERENCE');
  return file;
}

function markerList(data: Prisma.JsonValue | null | undefined) {
  const map = jsonRecord(jsonRecord(data).map as Prisma.JsonValue | undefined);
  if (!Array.isArray(map.markers)) return [] as Array<Record<string, unknown> & { id: string }>;
  return map.markers
    .filter((marker): marker is Record<string, unknown> => Boolean(marker && typeof marker === 'object' && !Array.isArray(marker)))
    .filter((marker) => typeof marker.id === 'string')
    .map((marker) => marker as Record<string, unknown> & { id: string });
}

async function buildPreview(campaign: { id: string; name: string }, summary: string | undefined, operations: MutationOperation[]): Promise<MutationPreview> {
  const aliases = new Map<string, AliasEntry>();
  const entries: PreviewEntry[] = [];
  let destructive = false;

  for (const [index, operation] of operations.entries()) {
    const alias = aliasOf('as' in operation ? operation.as : undefined);
    if (alias && aliases.has(alias)) fail(`O alias "${alias}" foi reutilizado na proposta.`, 422, 'INVALID_PAYLOAD');
    await assertVocabularyRecords(campaign.id, operation, aliases);

    let entry: PreviewEntry | undefined;
    switch (operation.kind) {
      case 'create_file': {
        entry = {
          index,
          kind: operation.kind,
          label: 'Criar conteúdo',
          summary: `Criar ${operation.type} "${operation.name}"`,
          target: { id: alias ? `ref:${alias}` : '(novo)', name: operation.name, type: operation.type },
          changes: [
            { field: 'name', after: operation.name },
            { field: 'type', after: operation.type },
            ...(operation.description !== undefined ? [{ field: 'description', after: truncated(operation.description) }] : []),
            ...(operation.content !== undefined ? [{ field: 'content', after: truncated(operation.content) }] : []),
            { field: 'visibility', after: operation.visibility }
          ]
        };
        break;
      }
      case 'update_file': {
        const target = await fileTarget(campaign.id, operation.fileId, aliases);
        const current = isTemporaryReference(target.id)
          ? null
          : await prisma.campaignFile.findFirst({ where: { id: target.id, campaignId: campaign.id }, select: { name: true, description: true, content: true, data: true, type: true } });
        const changes: PreviewChange[] = [];
        if (operation.name !== undefined) changes.push({ field: 'name', before: current?.name, after: operation.name });
        if (operation.description !== undefined) changes.push({ field: 'description', before: truncated(current?.description), after: truncated(operation.description) });
        if (operation.content !== undefined) changes.push({ field: 'content', before: truncated(current?.content), after: truncated(operation.content) });
        if (operation.data !== undefined) {
          const next = operation.dataMode === 'replace' ? operation.data : mergeJson(current?.data, operation.data);
          changes.push({ field: 'data', before: Object.keys(jsonRecord(current?.data)), after: Object.keys(next) });
        }
        if (operation.tagIds !== undefined) changes.push({ field: 'tagIds', after: operation.tagIds });
        if (operation.visibility !== undefined) changes.push({ field: 'visibility', after: operation.visibility });
        entry = {
          index,
          kind: operation.kind,
          label: 'Editar conteúdo',
          summary: `Editar "${target.name}"`,
          target,
          changes
        };
        break;
      }
      case 'archive_file':
      case 'restore_file': {
        const target = await fileTarget(campaign.id, operation.fileId, aliases);
        destructive = destructive || operation.kind === 'archive_file';
        entry = {
          index,
          kind: operation.kind,
          label: operation.kind === 'archive_file' ? 'Arquivar conteúdo' : 'Restaurar conteúdo',
          summary: `${operation.kind === 'archive_file' ? 'Arquivar' : 'Restaurar'} "${target.name}"`,
          target,
          changes: [{ field: 'isArchived', before: operation.kind === 'restore_file', after: operation.kind === 'archive_file' }]
        };
        break;
      }
      case 'create_relationship': {
        const from = await fileTarget(campaign.id, operation.fromId, aliases);
        const to = await fileTarget(campaign.id, operation.toId, aliases);
        entry = {
          index,
          kind: operation.kind,
          label: 'Criar relacionamento',
          summary: `Relacionar "${from.name}" com "${to.name}"`,
          target: alias ? { id: `ref:${alias}`, name: `${from.name} → ${to.name}` } : undefined,
          changes: [
            { field: 'from', after: from.name },
            { field: 'to', after: to.name },
            { field: 'type', after: operation.typeKey ?? operation.typeId ?? operation.relationshipKind ?? 'GENERIC' },
            { field: 'label', after: operation.label },
            { field: 'importance', after: operation.importance ?? 'NORMAL' },
            { field: 'visibility', after: operation.visibility ?? 'GM' }
          ]
        };
        break;
      }
      case 'update_relationship':
      case 'delete_relationship': {
        const relationship = await prisma.relationship.findFirst({
          where: { id: operation.relationshipId, campaignId: campaign.id },
          select: {
            id: true,
            label: true,
            description: true,
            importance: true,
            visibility: true,
            from: { select: { name: true } },
            to: { select: { name: true } },
            type: { select: { name: true } }
          }
        });
        if (!relationship) fail('Relacionamento não encontrado nesta campanha.', 422, 'INVALID_REFERENCE');
        const changes: PreviewChange[] = [];
        if (operation.kind === 'update_relationship') {
          if (operation.label !== undefined) changes.push({ field: 'label', before: relationship.label, after: operation.label });
          if (operation.description !== undefined) changes.push({ field: 'description', before: truncated(relationship.description), after: truncated(operation.description) });
          if (operation.importance !== undefined) changes.push({ field: 'importance', before: relationship.importance, after: operation.importance });
          if (operation.visibility !== undefined) changes.push({ field: 'visibility', before: relationship.visibility, after: operation.visibility });
          if (operation.typeId || operation.typeKey || operation.relationshipKind) changes.push({ field: 'type', before: relationship.type.name, after: operation.typeKey ?? operation.typeId ?? operation.relationshipKind });
        } else {
          destructive = true;
        }
        entry = {
          index,
          kind: operation.kind,
          label: operation.kind === 'delete_relationship' ? 'Remover relacionamento' : 'Editar relacionamento',
          summary: `${operation.kind === 'delete_relationship' ? 'Remover' : 'Editar'} relação "${relationship.from.name}" → "${relationship.to.name}"`,
          target: { id: relationship.id, name: `${relationship.from.name} → ${relationship.to.name}`, type: relationship.type.name },
          changes
        };
        break;
      }
      case 'create_session': {
        entry = {
          index,
          kind: operation.kind,
          label: 'Criar sessão',
          summary: `Criar sessão "${operation.name}"`,
          target: { id: alias ? `ref:${alias}` : '(nova)', name: operation.name, type: 'SESSION' },
          changes: [
            ...(operation.date !== undefined ? [{ field: 'date', after: operation.date }] : []),
            ...(operation.summary !== undefined ? [{ field: 'summary', after: truncated(operation.summary) }] : []),
            { field: 'status', after: operation.status ?? 'PLANNED' },
            ...(operation.fileIds !== undefined ? [{ field: 'fileIds', after: operation.fileIds }] : [])
          ]
        };
        break;
      }
      case 'update_session': {
        const session = await prisma.session.findFirst({ where: { id: operation.sessionId, campaignId: campaign.id }, select: { name: true, date: true, summary: true, status: true } });
        if (!session) fail('Sessão não encontrada nesta campanha.', 422, 'INVALID_REFERENCE');
        const changes: PreviewChange[] = [];
        if (operation.name !== undefined) changes.push({ field: 'name', before: session.name, after: operation.name });
        if (operation.date !== undefined) changes.push({ field: 'date', before: session.date?.toISOString() ?? null, after: operation.date });
        if (operation.summary !== undefined) changes.push({ field: 'summary', before: truncated(session.summary), after: truncated(operation.summary) });
        if (operation.status !== undefined) changes.push({ field: 'status', before: session.status, after: operation.status });
        if (operation.fileIds !== undefined) changes.push({ field: 'fileIds', after: operation.fileIds });
        entry = {
          index,
          kind: operation.kind,
          label: 'Editar sessão',
          summary: `Editar sessão "${session.name}"`,
          target: { id: operation.sessionId, name: session.name, type: 'SESSION' },
          changes
        };
        break;
      }
      case 'create_map_marker':
      case 'update_map_marker':
      case 'remove_map_marker': {
        const map = await mapFile(campaign.id, operation.mapId, aliases);
        const markers = markerList(map.data);
        if (operation.kind === 'create_map_marker') {
          entry = {
            index,
            kind: operation.kind,
            label: 'Criar marcador de mapa',
            summary: `Criar marcador "${operation.marker.name}" em "${map.name}"`,
            target: { id: map.id, name: map.name, type: 'MAP' },
            changes: [
              { field: 'marker.name', after: operation.marker.name },
              { field: 'marker.x', after: operation.marker.x },
              { field: 'marker.y', after: operation.marker.y },
              { field: 'marker.visibility', after: operation.marker.visibility ?? 'PRIVATE' }
            ]
          };
        } else {
          const marker = markers.find((entryMarker) => entryMarker.id === operation.markerId);
          if (!marker) fail('Marcador não encontrado no mapa.', 422, 'INVALID_REFERENCE');
          destructive = destructive || operation.kind === 'remove_map_marker';
          const changes: PreviewChange[] = [];
          if (operation.kind === 'update_map_marker') {
            for (const [key, value] of Object.entries(operation.marker)) {
              if (value !== undefined) changes.push({ field: `marker.${key}`, before: truncated(marker[key]), after: truncated(value) });
            }
          }
          entry = {
            index,
            kind: operation.kind,
            label: operation.kind === 'remove_map_marker' ? 'Remover marcador de mapa' : 'Editar marcador de mapa',
            summary: `${operation.kind === 'remove_map_marker' ? 'Remover' : 'Editar'} marcador "${String(marker.name ?? operation.markerId)}" em "${map.name}"`,
            target: { id: map.id, name: map.name, type: 'MAP' },
            changes
          };
        }
        break;
      }
      case 'create_tag': {
        entry = {
          index,
          kind: operation.kind,
          label: 'Criar tag',
          summary: `Criar tag "${operation.name}"`,
          target: { id: alias ? `ref:${alias}` : '(nova)', name: operation.name, type: 'TAG' },
          changes: [
            { field: 'name', after: operation.name },
            { field: 'color', after: operation.color ?? '#c8a66a' }
          ]
        };
        break;
      }
      case 'update_tag': {
        const tag = await prisma.tag.findFirst({ where: { id: operation.tagId, campaignId: campaign.id }, select: { name: true, color: true } });
        if (!tag) fail('Tag não encontrada nesta campanha.', 422, 'INVALID_REFERENCE');
        entry = {
          index,
          kind: operation.kind,
          label: 'Editar tag',
          summary: `Editar tag "${tag.name}"`,
          target: { id: operation.tagId, name: tag.name, type: 'TAG' },
          changes: [
            ...(operation.name !== undefined ? [{ field: 'name', before: tag.name, after: operation.name }] : []),
            ...(operation.color !== undefined ? [{ field: 'color', before: tag.color, after: operation.color }] : [])
          ]
        };
        break;
      }
      case 'attach_media': {
        const target = await fileTarget(campaign.id, operation.fileId, aliases);
        const asset = await prisma.mediaAsset.findFirst({ where: { id: operation.assetId, campaignId: campaign.id }, select: { displayName: true } });
        if (!asset) fail('Mídia não encontrada nesta campanha.', 422, 'INVALID_REFERENCE');
        entry = {
          index,
          kind: operation.kind,
          label: 'Associar mídia',
          summary: `Associar "${asset.displayName}" a "${target.name}"`,
          target,
          changes: [
            { field: 'purpose', after: operation.purpose },
            { field: 'caption', after: operation.caption ?? null }
          ]
        };
        break;
      }
      case 'detach_media': {
        const target = await fileTarget(campaign.id, operation.fileId, aliases);
        const reference = await prisma.mediaReference.findFirst({
          where: { id: operation.referenceId, ...(isTemporaryReference(target.id) ? {} : { fileId: target.id }), asset: { campaignId: campaign.id } },
          select: { id: true, asset: { select: { displayName: true } } }
        });
        if (!reference) fail('Referência de mídia não encontrada neste arquivo.', 422, 'INVALID_REFERENCE');
        destructive = true;
        entry = {
          index,
          kind: operation.kind,
          label: 'Desassociar mídia',
          summary: `Desassociar "${reference.asset.displayName}" de "${target.name}"`,
          target,
          changes: []
        };
        break;
      }
    }

    if (!entry) fail('Operação não suportada na proposta.', 422, 'INVALID_PAYLOAD');
    entries.push(entry);
    if (alias) {
      const created =
        operation.kind === 'create_file' ? { name: operation.name, type: operation.type } :
        operation.kind === 'create_relationship' ? { name: entry.summary } :
        operation.kind === 'create_session' ? { name: operation.name, type: 'SESSION' } :
        operation.kind === 'create_tag' ? { name: operation.name, type: 'TAG' } :
        { name: alias };
      aliases.set(alias, created);
    }
  }

  return {
    campaign,
    summary: summary?.trim() || `${operations.length} operação(ões) proposta(s)`,
    operationCount: operations.length,
    destructive,
    operations: entries
  };
}

function parseOperations(input: unknown, config: McpConfig): MutationOperation[] {
  const parsed = prepareMutationSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    fail(issue ? `Payload inválido: ${issue.message}` : 'Payload inválido.', 422, 'INVALID_PAYLOAD');
  }
  const operations = parsed.data.operations;
  if (operations.length > config.maxMutationOperations) {
    fail(`A proposta excede o limite de ${config.maxMutationOperations} operações.`, 422, 'INVALID_PAYLOAD');
  }
  const bytes = Buffer.byteLength(canonicalJson(operations), 'utf8');
  if (bytes > config.maxMutationPayloadBytes) {
    fail('A proposta excede o limite de tamanho configurado.', 413, 'INVALID_PAYLOAD');
  }
  return operations;
}

export type PrepareProposalInput = {
  user: PublicUser;
  connectionId: string;
  clientId: string;
  scopes: string[];
  campaignId: string;
  summary?: string;
  operations: unknown;
  config: McpConfig;
};

export async function prepareProposal(input: PrepareProposalInput) {
  const operations = parseOperations({ campaignId: input.campaignId, summary: input.summary, operations: input.operations }, input.config);
  const access = await ownedCampaign(input.user, input.campaignId);
  await assertConnection(input.user, input.connectionId, input.clientId, input.campaignId, input.scopes);
  const preview = await buildPreview({ id: access.campaign.id, name: '' }, input.summary, operations);

  const campaign = await prisma.campaign.findUnique({ where: { id: input.campaignId }, select: { name: true } });
  preview.campaign.name = campaign?.name ?? '';
  const payloadHash = hashPayload(operations);
  const expiresAt = new Date(Date.now() + input.config.mutationTtlSeconds * 1000);

  const proposal = await prisma.mcpMutationProposal.create({
    data: {
      userId: input.user.id,
      connectionId: input.connectionId,
      clientId: input.clientId,
      campaignId: input.campaignId,
      summary: input.summary?.trim() || preview.summary,
      operations: operations as unknown as Prisma.InputJsonValue,
      preview: preview as unknown as Prisma.InputJsonValue,
      payloadHash,
      operationCount: operations.length,
      expiresAt
    }
  });

  return {
    id: proposal.id,
    status: proposal.status,
    campaignId: proposal.campaignId,
    summary: proposal.summary,
    operationCount: proposal.operationCount,
    payloadHash: proposal.payloadHash,
    createdAt: proposal.createdAt,
    expiresAt: proposal.expiresAt,
    approvalPath: `/mcp/proposals/${proposal.id}`,
    approvalUrl: `${input.config.baseUrl}/mcp/proposals/${proposal.id}`,
    preview
  };
}

function effectiveStatus(proposal: Proposal) {
  if (proposal.status === 'PENDING' && proposal.expiresAt.getTime() <= Date.now()) return 'EXPIRED';
  return proposal.status;
}

function proposalView(proposal: Proposal, options: { includePayload?: boolean } = {}): ProposalView {
  const view: ProposalView = {
    id: proposal.id,
    status: effectiveStatus(proposal),
    campaignId: proposal.campaignId,
    campaignName: proposal.campaign.name,
    summary: proposal.summary,
    operationCount: proposal.operationCount,
    payloadHash: proposal.payloadHash,
    createdAt: proposal.createdAt,
    expiresAt: proposal.expiresAt,
    approvedAt: proposal.approvedAt,
    executedAt: proposal.executedAt,
    rejectedAt: proposal.rejectedAt,
    cancelledAt: proposal.cancelledAt,
    approvalPath: `/mcp/proposals/${proposal.id}`,
    preview: proposal.preview as unknown as MutationPreview,
    result: proposal.result,
    errorCode: proposal.errorCode,
    errorMessage: proposal.errorMessage
  };
  if (options.includePayload) view.operations = proposal.operations as unknown as MutationOperation[];
  return view;
}

async function loadProposal(userId: string, proposalId: string): Promise<Proposal> {
  const proposal = await prisma.mcpMutationProposal.findFirst({ where: { id: proposalId, userId }, include: proposalInclude });
  if (!proposal) fail('Proposta não encontrada.', 404, 'NOT_FOUND');
  return proposal;
}

async function expireIfNeeded(proposal: Proposal): Promise<Proposal> {
  if (proposal.status !== 'PENDING' || proposal.expiresAt.getTime() > Date.now()) return proposal;
  await prisma.mcpMutationProposal.updateMany({
    where: { id: proposal.id, status: 'PENDING' },
    data: { status: 'EXPIRED' }
  });
  return { ...proposal, status: 'EXPIRED' };
}

export async function getProposal(userId: string, proposalId: string, options: { includePayload?: boolean } = {}) {
  const proposal = await expireIfNeeded(await loadProposal(userId, proposalId));
  return proposalView(proposal, options);
}

export async function listProposals(userId: string, campaignId?: string) {
  if (campaignId) {
    const exists = await prisma.campaign.findFirst({ where: { id: campaignId, ownerId: userId }, select: { id: true } });
    if (!exists) fail('Campanha não encontrada.', 404, 'NOT_FOUND');
  }
  const proposals = await prisma.mcpMutationProposal.findMany({
    where: { userId, ...(campaignId ? { campaignId } : {}) },
    include: proposalInclude,
    orderBy: { createdAt: 'desc' },
    take: MAX_LISTED_PROPOSALS
  });
  return proposals.map((proposal) => proposalView(proposal));
}

export async function cancelProposal(userId: string, proposalId: string) {
  const proposal = await expireIfNeeded(await loadProposal(userId, proposalId));
  if (proposal.status === 'EXPIRED') fail('A proposta expirou.', 410, 'APPROVAL_EXPIRED');
  if (proposal.status !== 'PENDING') fail('A proposta já foi decidida e não pode ser cancelada.', 409, 'APPROVAL_ALREADY_USED');
  const cancelled = await prisma.mcpMutationProposal.updateMany({
    where: { id: proposalId, userId, status: 'PENDING' },
    data: { status: 'CANCELLED', cancelledAt: new Date() }
  });
  if (cancelled.count !== 1) fail('A proposta já foi decidida.', 409, 'APPROVAL_ALREADY_USED');
  return getProposal(userId, proposalId);
}

export async function rejectProposal(user: PublicUser, proposalId: string) {
  const proposal = await expireIfNeeded(await loadProposal(user.id, proposalId));
  if (proposal.status === 'EXPIRED') fail('A proposta expirou.', 410, 'APPROVAL_EXPIRED');
  if (proposal.status !== 'PENDING') fail('A proposta já foi decidida.', 409, 'APPROVAL_ALREADY_USED');
  const rejected = await prisma.mcpMutationProposal.updateMany({
    where: { id: proposalId, userId: user.id, status: 'PENDING' },
    data: { status: 'REJECTED', rejectedAt: new Date(), approvedByUserId: user.id }
  });
  if (rejected.count !== 1) fail('A proposta já foi decidida.', 409, 'APPROVAL_ALREADY_USED');
  return getProposal(user.id, proposalId);
}

function mappedError(error: unknown): McpToolError {
  if (error instanceof McpToolError) return error;
  const status = (error as { status?: number }).status;
  const message = error instanceof Error ? error.message : 'Não foi possível concluir a operação.';
  const code: McpToolErrorCode =
    status === 404 ? 'NOT_FOUND' :
    status === 403 ? 'FORBIDDEN' :
    status === 409 ? 'CONFLICT' :
    status === 413 ? 'INVALID_PAYLOAD' :
    status === 422 ? 'VALIDATION_ERROR' :
    'INTERNAL_ERROR';
  return new McpToolError(message, status ?? 500, undefined, code);
}

async function executeOperations(
  campaignId: string,
  operations: MutationOperation[],
  userId: string,
  executionId: string
): Promise<ExecutionResult> {
  const startedAt = new Date().toISOString();
  const aliases = new Map<string, string>();
  const results: ExecutionOperationResult[] = [];

  const resolve = (idOrRef: string) => {
    if (!isTemporaryReference(idOrRef)) return idOrRef;
    const alias = referenceAlias(idOrRef);
    const id = aliases.get(alias);
    if (!id) fail(`A referência ref:${alias} não pôde ser resolvida.`, 409, 'INVALID_REFERENCE');
    return id;
  };
  const expectedDate = (value: string | undefined) => (value ? new Date(value) : undefined);

  for (const [index, operation] of operations.entries()) {
    try {
      let entityId: string | undefined;
      switch (operation.kind) {
        case 'create_file': {
          const file = await fileService.create({
            campaignId,
            type: operation.type,
            name: operation.name,
            description: operation.description ?? undefined,
            content: operation.content ?? undefined,
            data: operation.data ?? {},
            tagIds: operation.tagIds,
            authorId: userId
          });
          if (operation.visibility === 'PLAYERS') await playerModeService.setFileVisibility(file.id, true);
          entityId = file.id;
          if (operation.as) aliases.set(referenceAlias(operation.as), file.id);
          break;
        }
        case 'update_file': {
          const fileId = resolve(operation.fileId);
          const current = await prisma.campaignFile.findFirst({ where: { id: fileId, campaignId }, select: { data: true, updatedAt: true } });
          if (!current) fail('Arquivo não encontrado.', 404, 'NOT_FOUND');
          if (operation.expectedUpdatedAt && current.updatedAt.getTime() !== new Date(operation.expectedUpdatedAt).getTime()) {
            fail('O conteúdo foi alterado por outra pessoa. Revise a proposta.', 409, 'CONFLICT');
          }
          const data = operation.data === undefined
            ? undefined
            : operation.dataMode === 'replace'
              ? operation.data
              : mergeJson(current.data, operation.data);
          const hasFileChange = operation.name !== undefined || operation.description !== undefined || operation.content !== undefined || operation.data !== undefined;
          if (hasFileChange) {
            await fileService.update(
              fileId,
              {
                ...(operation.name !== undefined ? { name: operation.name } : {}),
                ...(operation.description !== undefined ? { description: operation.description } : {}),
                ...(operation.content !== undefined ? { content: operation.content } : {}),
                ...(data !== undefined ? { data } : {})
              },
              userId,
              { expectedUpdatedAt: expectedDate(operation.expectedUpdatedAt) }
            );
          }
          if (operation.tagIds !== undefined) await tagService.setFileTags(fileId, operation.tagIds);
          if (operation.visibility !== undefined) await playerModeService.setFileVisibility(fileId, operation.visibility === 'PLAYERS');
          entityId = fileId;
          break;
        }
        case 'archive_file': {
          const fileId = resolve(operation.fileId);
          await fileService.setArchived(fileId, true, userId, { expectedUpdatedAt: expectedDate(operation.expectedUpdatedAt) });
          entityId = fileId;
          break;
        }
        case 'restore_file': {
          const fileId = resolve(operation.fileId);
          await fileService.setArchived(fileId, false, userId, { expectedUpdatedAt: expectedDate(operation.expectedUpdatedAt) });
          entityId = fileId;
          break;
        }
        case 'create_relationship': {
          const relationship = await relationshipService.create({
            fromId: resolve(operation.fromId),
            toId: resolve(operation.toId),
            typeId: operation.typeId,
            typeKey: operation.typeKey,
            kind: operation.relationshipKind,
            label: operation.label ?? undefined,
            description: operation.description ?? undefined,
            importance: operation.importance,
            visibility: operation.visibility
          });
          entityId = relationship.id;
          if (operation.as) aliases.set(referenceAlias(operation.as), relationship.id);
          break;
        }
        case 'update_relationship': {
          await relationshipService.update(
            operation.relationshipId,
            {
              typeId: operation.typeId,
              typeKey: operation.typeKey,
              kind: operation.relationshipKind,
              ...(operation.label !== undefined ? { label: operation.label ?? '' } : {}),
              ...(operation.description !== undefined ? { description: operation.description ?? '' } : {}),
              importance: operation.importance,
              visibility: operation.visibility
            },
            { expectedUpdatedAt: expectedDate(operation.expectedUpdatedAt) }
          );
          entityId = operation.relationshipId;
          break;
        }
        case 'delete_relationship': {
          await relationshipService.remove(operation.relationshipId, { expectedUpdatedAt: expectedDate(operation.expectedUpdatedAt) });
          entityId = operation.relationshipId;
          break;
        }
        case 'create_session': {
          const session = await sessionPlanningService.create(campaignId, {
            name: operation.name,
            date: operation.date,
            summary: operation.summary,
            checklist: operation.checklist,
            objectives: operation.objectives,
            agenda: operation.agenda,
            postSummary: operation.postSummary,
            status: operation.status,
            order: operation.order,
            fileIds: operation.fileIds?.map(resolve),
            hypothesisIds: operation.hypothesisIds,
            viewIds: operation.viewIds
          });
          entityId = session.id;
          if (operation.as) aliases.set(referenceAlias(operation.as), session.id);
          break;
        }
        case 'update_session': {
          await sessionPlanningService.update(
            campaignId,
            operation.sessionId,
            {
              name: operation.name,
              date: operation.date,
              summary: operation.summary,
              checklist: operation.checklist,
              objectives: operation.objectives,
              agenda: operation.agenda,
              postSummary: operation.postSummary,
              status: operation.status,
              order: operation.order,
              fileIds: operation.fileIds?.map(resolve),
              hypothesisIds: operation.hypothesisIds,
              viewIds: operation.viewIds
            },
            { expectedUpdatedAt: expectedDate(operation.expectedUpdatedAt) }
          );
          entityId = operation.sessionId;
          break;
        }
        case 'create_map_marker':
        case 'update_map_marker':
        case 'remove_map_marker': {
          const mapId = resolve(operation.mapId);
          const map = await prisma.campaignFile.findFirst({ where: { id: mapId, campaignId, type: 'MAP' }, select: { data: true, updatedAt: true } });
          if (!map) fail('Mapa não encontrado.', 404, 'NOT_FOUND');
          if (operation.expectedUpdatedAt && map.updatedAt.getTime() !== new Date(operation.expectedUpdatedAt).getTime()) {
            fail('O mapa foi alterado por outra pessoa. Revise a proposta.', 409, 'CONFLICT');
          }
          const root = jsonRecord(map.data);
          const mapData = jsonRecord(root.map as Prisma.JsonValue | undefined);
          const markers = markerList(map.data).map((marker) => ({ ...marker }));
          if (operation.kind === 'create_map_marker') {
            const markerId = operation.marker.id?.trim() || randomUUID();
            const marker = compactRecord({
              id: markerId,
              name: operation.marker.name,
              description: operation.marker.description ?? undefined,
              category: operation.marker.category ?? undefined,
              color: operation.marker.color ?? undefined,
              icon: operation.marker.icon ?? undefined,
              imageAssetId: operation.marker.imageAssetId ?? undefined,
              x: operation.marker.x,
              y: operation.marker.y,
              layerId: operation.marker.layerId ?? undefined,
              relatedFileId: operation.marker.relatedFileId ? resolve(operation.marker.relatedFileId) : undefined,
              relatedMapId: operation.marker.relatedMapId ? resolve(operation.marker.relatedMapId) : undefined,
              visibility: operation.marker.visibility ?? 'PRIVATE'
            });
            if (markers.some((existing) => existing.id === markerId)) fail('Já existe um marcador com este ID.', 409, 'CONFLICT');
            markers.push({ ...marker, id: markerId } as Record<string, unknown> & { id: string });
          } else if (operation.kind === 'update_map_marker') {
            const indexMarker = markers.findIndex((marker) => marker.id === operation.markerId);
            if (indexMarker === -1) fail('Marcador não encontrado.', 404, 'NOT_FOUND');
            const patch = compactRecord({
              name: operation.marker.name,
              description: operation.marker.description,
              category: operation.marker.category,
              color: operation.marker.color,
              icon: operation.marker.icon,
              imageAssetId: operation.marker.imageAssetId,
              x: operation.marker.x,
              y: operation.marker.y,
              layerId: operation.marker.layerId,
              relatedFileId: operation.marker.relatedFileId === null ? null : operation.marker.relatedFileId ? resolve(operation.marker.relatedFileId) : undefined,
              relatedMapId: operation.marker.relatedMapId === null ? null : operation.marker.relatedMapId ? resolve(operation.marker.relatedMapId) : undefined,
              visibility: operation.marker.visibility
            });
            const currentMarker = markers[indexMarker]!;
            markers[indexMarker] = { ...currentMarker, ...patch, id: currentMarker.id };
          } else {
            const remaining = markers.filter((marker) => marker.id !== operation.markerId);
            if (remaining.length === markers.length) fail('Marcador não encontrado.', 404, 'NOT_FOUND');
            markers.splice(0, markers.length, ...remaining);
          }
          await fileService.update(
            mapId,
            { data: { ...root, map: { ...mapData, markers } } },
            userId,
            { expectedUpdatedAt: expectedDate(operation.expectedUpdatedAt) }
          );
          entityId = mapId;
          break;
        }
        case 'create_tag': {
          const tag = await tagService.create({
            campaignId,
            name: operation.name,
            color: operation.color,
            icon: operation.icon,
            description: operation.description ?? undefined
          });
          entityId = tag.id;
          if (operation.as) aliases.set(referenceAlias(operation.as), tag.id);
          break;
        }
        case 'update_tag': {
          await tagService.update(operation.tagId, {
            name: operation.name,
            color: operation.color,
            icon: operation.icon,
            description: operation.description
          });
          entityId = operation.tagId;
          break;
        }
        case 'attach_media': {
          const reference = await mediaService.attach(campaignId, operation.assetId, {
            fileId: resolve(operation.fileId),
            purpose: operation.purpose,
            position: operation.position,
            caption: operation.caption ?? undefined,
            replace: operation.replace
          });
          entityId = reference.id;
          break;
        }
        case 'detach_media': {
          const fileId = resolve(operation.fileId);
          const reference = await prisma.mediaReference.findFirst({
            where: { id: operation.referenceId, fileId, asset: { campaignId } },
            select: { id: true, assetId: true }
          });
          if (!reference) fail('Referência de mídia não encontrada.', 404, 'NOT_FOUND');
          await mediaService.detach(campaignId, reference.assetId, reference.id);
          entityId = reference.id;
          break;
        }
      }
      results.push({ index, kind: operation.kind, status: 'succeeded', entityId });
    } catch (error) {
      const mapped = mappedError(error);
      results.push({ index, kind: operation.kind, status: 'failed', message: mapped.publicMessage });
      throw Object.assign(new Error(mapped.publicMessage), {
        code: mapped.code,
        status: mapped.status,
        partialResult: {
          executionId,
          startedAt,
          finishedAt: new Date().toISOString(),
          operations: results
        }
      });
    }
  }

  return {
    executionId,
    startedAt,
    finishedAt: new Date().toISOString(),
    operations: results
  };
}

export type ApprovalResult = {
  proposal: ProposalView;
  alreadyExecuted: boolean;
};

export async function approveAndExecuteProposal(user: PublicUser, proposalId: string): Promise<ApprovalResult> {
  const actor = await requireUser();
  if (actor.id !== user.id) fail('Autenticação necessária.', 401, 'UNAUTHORIZED');

  const loaded = await expireIfNeeded(await loadProposal(user.id, proposalId));
  if (loaded.status === 'EXPIRED') fail('A proposta expirou. Peça uma nova proposta ao cliente MCP.', 410, 'APPROVAL_EXPIRED');
  if (loaded.status === 'EXECUTED') return { proposal: proposalView(loaded), alreadyExecuted: true };
  if (loaded.status !== 'PENDING' && loaded.status !== 'APPROVED') {
    fail('A proposta já foi decidida.', 409, 'APPROVAL_ALREADY_USED');
  }

  try {
    await ownedCampaign(user, loaded.campaignId);
    await assertConnection(user, loaded.connectionId, loaded.clientId, loaded.campaignId, ['mutations:write']);
  } catch (error) {
    const mapped = mappedError(error);
    await prisma.mcpMutationProposal.updateMany({
      where: { id: proposalId, status: { in: ['PENDING', 'APPROVED'] } },
      data: { status: 'CANCELLED', cancelledAt: new Date(), errorCode: mapped.code, errorMessage: mapped.publicMessage }
    });
    throw mapped;
  }

  const executionId = randomUUID();
  const claim = await prisma.mcpMutationProposal.updateMany({
    where: {
      id: proposalId,
      userId: user.id,
      status: { in: ['PENDING', 'APPROVED'] },
      expiresAt: { gt: new Date() }
    },
    data: {
      status: 'EXECUTING',
      executionId,
      executionStartedAt: new Date(),
      approvedAt: new Date(),
      approvedByUserId: user.id
    }
  });
  if (claim.count !== 1) {
    const current = await loadProposal(user.id, proposalId);
    if (current.status === 'EXECUTED') return { proposal: proposalView(current), alreadyExecuted: true };
    if (effectiveStatus(current) === 'EXPIRED') fail('A proposta expirou.', 410, 'APPROVAL_EXPIRED');
    fail('A proposta já foi decidida por outra ação.', 409, 'APPROVAL_ALREADY_USED');
  }

  const operations = loaded.operations as unknown as MutationOperation[];
  try {
    const result = await executeOperations(loaded.campaignId, operations, user.id, executionId);
    const executed = await prisma.mcpMutationProposal.update({
      where: { id: proposalId },
      data: { status: 'EXECUTED', executedAt: new Date(), result: result as unknown as Prisma.InputJsonValue },
      include: proposalInclude
    });
    void import('./auditService').then(({ recordAudit }) => recordAudit({
      campaignId: executed.campaignId,
      actorId: user.id,
      action: 'MCP_MUTATION_EXECUTED',
      entityType: 'McpMutationProposal',
      entityId: executed.id,
      metadata: { operationCount: executed.operationCount, payloadHash: executed.payloadHash, executionId, connectionId: executed.connectionId }
    })).catch(() => undefined);
    return { proposal: proposalView(executed), alreadyExecuted: false };
  } catch (error) {
    const mapped = mappedError(error);
    const partial = (error as { partialResult?: ExecutionResult }).partialResult;
    const failed = await prisma.mcpMutationProposal.update({
      where: { id: proposalId },
      data: {
        status: mapped.code === 'CONFLICT' ? 'CONFLICTED' : 'FAILED',
        executedAt: new Date(),
        errorCode: mapped.code,
        errorMessage: mapped.publicMessage,
        result: (partial ?? { executionId, operations: [] }) as unknown as Prisma.InputJsonValue
      },
      include: proposalInclude
    });
    void import('./auditService').then(({ recordAudit }) => recordAudit({
      campaignId: failed.campaignId,
      actorId: user.id,
      action: 'MCP_MUTATION_FAILED',
      entityType: 'McpMutationProposal',
      entityId: failed.id,
      metadata: { operationCount: failed.operationCount, payloadHash: failed.payloadHash, executionId, errorCode: mapped.code }
    })).catch(() => undefined);
    throw mapped;
  }
}
