import { prisma } from '@/lib/prisma';
import { Prisma } from '@prisma/client';
import type { FileType, SortField } from '@/types';
import { assertCampaignAccess, assertFileAccess, getCampaignAccess } from '@/lib/access';
import { logHistory } from './historyService';
import { favoriteFolderService } from './favoriteFolderService';
import { requireUser } from '@/lib/auth';
import { recordAudit } from '@/services/auditService';
import { getViewerContext, publishedFileWhere, publicationSelect, type ViewerContext } from '@/lib/publicationPolicy';

export interface ListFilesParams {
  campaignId: string;
  scope?: 'active' | 'archived' | 'trash';
  type?: FileType;
  tagIds?: string[];
  favoritesOnly?: boolean;
  search?: string;
  sort?: SortField;
  direction?: 'asc' | 'desc';
  includeContent?: boolean;
  includeData?: boolean;
  take?: number;
  skip?: number;
  viewer?: ViewerContext;
}

export interface CreateFileInput {
  campaignId: string;
  type: FileType;
  name: string;
  description?: string;
  content?: string;
  data?: Record<string, unknown>;
  tagIds?: string[];
  authorId?: string;
}

export interface UpdateFileInput {
  name?: string;
  description?: string | null;
  content?: string | null;
  data?: Record<string, unknown>;
}

export interface MutationConcurrencyOptions {
  /** When provided, the write only succeeds if the row was not modified since this instant. */
  expectedUpdatedAt?: Date;
}

function concurrencyConflict() {
  return Object.assign(new Error('O conteúdo foi alterado por outra pessoa. Revise a proposta.'), {
    status: 409,
    code: 'CONFLICT'
  });
}

async function assertFreshFile(fileId: string, expectedUpdatedAt?: Date) {
  if (!expectedUpdatedAt) return;
  const current = await prisma.campaignFile.findUnique({ where: { id: fileId }, select: { updatedAt: true } });
  if (!current) throw Object.assign(new Error('Arquivo não encontrado.'), { status: 404 });
  if (current.updatedAt.getTime() !== expectedUpdatedAt.getTime()) throw concurrencyConflict();
}

const fileListTagSelect = {
  tag: { select: { id: true, campaignId: true, name: true, color: true, icon: true, description: true } }
} as const;

function fileListSelect(options: Pick<ListFilesParams, 'includeContent' | 'includeData'> = {}, viewer?: ViewerContext) {
  return {
    id: true,
    campaignId: true,
    type: true,
    name: true,
    description: true,
    ...(options.includeContent ? { content: true } : {}),
    ...(options.includeData ? { data: true } : {}),
    isFavorite: true,
    isArchived: true,
    isTrashed: true,
    restrictToGrants: true,
    trashedAt: true,
    createdAt: true,
    updatedAt: true,
    tags: { select: fileListTagSelect },
    mediaReferences: {
      where: {
        purpose: { in: ['PRIMARY', 'COVER'] },
        ...(viewer?.kind === 'OWNER' ? {} : { asset: { visibility: 'PUBLISHED' } })
      },
      orderBy: { position: 'asc' },
      take: 2,
      select: {
        id: true, fileId: true, purpose: true, position: true, caption: true,
        asset: { select: { id: true, displayName: true, altText: true, description: true, width: true, height: true } }
      }
    }
  } satisfies Prisma.CampaignFileSelect;
}

function sanitizePlayerMapData(data: Prisma.JsonValue): Prisma.JsonValue {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const dataRecord = data as Prisma.JsonObject;
  const map = dataRecord.map;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return data;

  const mapRecord = map as Prisma.JsonObject;
  const allLayers = Array.isArray(mapRecord.layers) ? mapRecord.layers : [];
  const layerIds = new Set(allLayers.map((layer) => {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return null;
    const id = (layer as Prisma.JsonObject).id;
    return typeof id === 'string' ? id : null;
  }).filter((id): id is string => id !== null));
  const layers = allLayers.filter((layer) => {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return false;
    return (layer as Prisma.JsonObject).access !== 'PRIVATE';
  });
  const visibleLayerIds = new Set(layers.map((layer) => (layer as Prisma.JsonObject).id).filter((id): id is string => typeof id === 'string'));
  const markers = Array.isArray(mapRecord.markers) ? mapRecord.markers.filter((marker) => {
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return false;
    const markerRecord = marker as Prisma.JsonObject;
    const layerId = markerRecord.layerId;
    return markerRecord.visibility === 'PUBLISHED' && (typeof layerId !== 'string' || layerIds.size === 0 || visibleLayerIds.has(layerId));
  }) : [];
  const geometries = Array.isArray(mapRecord.geometries) ? mapRecord.geometries.filter((geometry) => {
    if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) return false;
    const geometryRecord = geometry as Prisma.JsonObject;
    const layerId = geometryRecord.layerId;
    return geometryRecord.visibility === 'PUBLISHED' && (typeof layerId !== 'string' || layerIds.size === 0 || visibleLayerIds.has(layerId));
  }) : [];

  return { ...dataRecord, map: { ...mapRecord, layers, markers, geometries } };
}

function sanitizePlayerFile<T extends { type: FileType; data: Prisma.JsonValue }>(file: T): T {
  if (file.type !== 'MAP') return file;
  return { ...file, data: sanitizePlayerMapData(file.data) };
}

async function getOrCreateDefaultFavoriteFolderId(campaignId: string): Promise<string> {
  const defaultFolder = await prisma.favoriteFolder.findFirst({
    where: { campaignId },
    orderBy: { order: 'asc' },
    select: { id: true }
  });
  if (defaultFolder) return defaultFolder.id;

  const createdFolder = await favoriteFolderService.create({ campaignId, name: 'Favoritos' });
  return createdFolder.id;
}

// Every mutation below writes a FileHistoryEntry via historyService so the
// editor's "Histórico" tab is always complete — callers never need to log
// manually. See relationshipService/tagService for the same rule applied
// to relationships and tags.
export const fileService = {
  async list({
    campaignId,
    scope = 'active',
    type,
    tagIds,
    favoritesOnly,
    search,
    sort = 'updatedAt',
    direction = 'desc',
    includeContent = false,
    includeData = false,
    take,
    skip,
    viewer: providedViewer
  }: ListFilesParams) {
    const viewer = providedViewer ?? await getViewerContext(campaignId, { requirePlayerMode: true });
    const files = await prisma.campaignFile.findMany({
      where: {
        AND: [
          publishedFileWhere(viewer),
          {
            type,
            isTrashed: viewer.kind === 'OWNER' ? scope === 'trash' : false,
            isArchived: viewer.kind === 'OWNER' ? scope === 'archived' ? true : scope === 'active' ? false : undefined : false,
            isFavorite: favoritesOnly ? true : undefined,
            tags: tagIds?.length ? { some: { tagId: { in: tagIds } } } : undefined,
            OR: search
              ? [
                  { name: { contains: search, mode: 'insensitive' } },
                  { description: { contains: search, mode: 'insensitive' } },
                  { content: { contains: search, mode: 'insensitive' } },
                  { id: { equals: search } }
                ]
              : undefined
          }
        ]
      },
      select: fileListSelect({ includeContent, includeData }, viewer),
      orderBy: { [sort]: direction },
      ...(take === undefined ? {} : { take }),
      ...(skip === undefined ? {} : { skip })
    });

    if (viewer.kind !== 'OWNER' && includeData) {
      return files.map((file) => file.type === 'MAP' && 'data' in file && file.data !== undefined
        ? { ...file, data: sanitizePlayerMapData(file.data) }
        : file
      );
    }
    return files;
  },

  async listPage(params: ListFilesParams & { page: number; pageSize: number }) {
    const { page, pageSize, ...listParams } = params;
    const files = await this.list({ ...listParams, take: pageSize + 1, skip: page * pageSize });
    return { files: files.slice(0, pageSize), hasMore: files.length > pageSize };
  },

  async countsByType(campaignId: string) {
    const viewer = await getViewerContext(campaignId, { requirePlayerMode: true });
    return prisma.campaignFile.groupBy({
      by: ['type'],
      where: { ...publishedFileWhere(viewer), isTrashed: false, isArchived: false },
      _count: { _all: true }
    });
  },

  async get(id: string) {
    const identity = await prisma.campaignFile.findUnique({ where: { id }, select: { campaignId: true } });
    if (!identity) return null;
    const viewer = await getViewerContext(identity.campaignId, { requirePlayerMode: true });
    if (viewer.kind !== 'OWNER') {
      const file = await prisma.campaignFile.findFirst({
        where: { id, ...publishedFileWhere(viewer) },
        select: publicationSelect.file
      });
      return file ? sanitizePlayerFile(file) : null;
    }
    return prisma.campaignFile.findUnique({
      where: { id },
      select: {
        id: true,
        campaignId: true,
        type: true,
        name: true,
        description: true,
        content: true,
        data: true,
        isFavorite: true,
        isArchived: true,
        isTrashed: true,
        restrictToGrants: true,
        trashedAt: true,
        createdAt: true,
        updatedAt: true,
        tags: { select: { tag: { select: { id: true, campaignId: true, name: true, color: true, icon: true, description: true } } } },
        attachments: { select: { id: true, fileId: true, url: true, label: true, mimeType: true, createdAt: true } },
        mediaReferences: {
          orderBy: { position: 'asc' },
          select: {
            id: true, fileId: true, purpose: true, position: true, caption: true,
            asset: { select: { id: true, displayName: true, altText: true, description: true, width: true, height: true } }
          }
        },
        comments: { orderBy: { createdAt: 'desc' }, select: { id: true, fileId: true, authorId: true, body: true, createdAt: true } },
        history: { orderBy: { createdAt: 'desc' }, select: { id: true, fileId: true, action: true, summary: true, authorId: true, createdAt: true } },
        relationshipsFrom: {
          select: {
            id: true,
            campaignId: true,
            fromId: true,
            toId: true,
            typeId: true,
            kind: true,
            label: true,
            description: true,
            importance: true,
            visibility: true,
            createdAt: true,
            updatedAt: true,
            type: true,
            to: { select: { id: true, campaignId: true, type: true, name: true, isArchived: true, isTrashed: true } }
          }
        },
        relationshipsTo: {
          select: {
            id: true,
            campaignId: true,
            fromId: true,
            toId: true,
            typeId: true,
            kind: true,
            label: true,
            description: true,
            importance: true,
            visibility: true,
            createdAt: true,
            updatedAt: true,
            type: true,
            from: { select: { id: true, campaignId: true, type: true, name: true, isArchived: true, isTrashed: true } }
          }
        }
      }
    });
  },

  async create(input: CreateFileInput) {
    await assertCampaignAccess(input.campaignId, { write: true });
    const tagIds = [...new Set(input.tagIds ?? [])];
    if (tagIds.length !== (input.tagIds?.length ?? 0)) {
      throw Object.assign(new Error('A criação do arquivo contém IDs de tag duplicados.'), { status: 422 });
    }
    const file = await prisma.$transaction(async (tx) => {
      if (tagIds.length) {
        const tags = await tx.tag.findMany({ where: { id: { in: tagIds } }, select: { id: true, campaignId: true } });
        if (tags.length !== tagIds.length || tags.some((tag) => tag.campaignId !== input.campaignId)) {
          throw Object.assign(new Error('Todas as tags precisam existir e pertencer à mesma campanha do arquivo.'), { status: 422 });
        }
      }
      return tx.campaignFile.create({
        data: {
          campaignId: input.campaignId,
          type: input.type,
          name: input.name,
          description: input.description,
          content: input.content,
          data: (input.data ?? {}) as Prisma.InputJsonValue,
          authorId: input.authorId,
          tags: tagIds.length ? { create: tagIds.map((tagId) => ({ tagId })) } : undefined
        }
      });
    });
    await logHistory(file.id, 'created', `"${file.name}" criado`, input.authorId);
    return file;
  },

  async update(id: string, input: UpdateFileInput, authorId?: string, options: MutationConcurrencyOptions = {}) {
    await assertFileAccess(id, { includeTrashed: true, write: true });
    await assertFreshFile(id, options.expectedUpdatedAt);
    const data = {
      ...input,
      data: input.data as Prisma.InputJsonValue | undefined
    };
    let file;
    if (options.expectedUpdatedAt) {
      const updated = await prisma.campaignFile.updateMany({
        where: { id, updatedAt: options.expectedUpdatedAt },
        data
      });
      if (updated.count !== 1) throw concurrencyConflict();
      file = await prisma.campaignFile.findUnique({ where: { id } });
      if (!file) throw Object.assign(new Error('Arquivo não encontrado.'), { status: 404 });
    } else {
      file = await prisma.campaignFile.update({ where: { id }, data });
    }
    await logHistory(id, 'edited', undefined, authorId);
    return file;
  },

  async duplicate(id: string, authorId?: string) {
    await assertFileAccess(id, { includeTrashed: true, write: true });
    const original = await prisma.campaignFile.findUnique({
      where: { id },
      include: { tags: true }
    });
    if (!original) return null;
    const copy = await prisma.campaignFile.create({
      data: {
        campaignId: original.campaignId,
        type: original.type,
        name: `${original.name} (cópia)`,
        description: original.description,
        content: original.content,
        data: original.data ?? {},
        tags: { create: original.tags.map((t) => ({ tagId: t.tagId })) }
      }
    });
    await logHistory(copy.id, 'duplicated', `Duplicado de "${original.name}"`, authorId);
    return copy;
  },

  async setArchived(id: string, isArchived: boolean, authorId?: string, options: MutationConcurrencyOptions = {}) {
    await assertFileAccess(id, { includeTrashed: true, write: true });
    await assertFreshFile(id, options.expectedUpdatedAt);
    let file;
    if (options.expectedUpdatedAt) {
      const updated = await prisma.campaignFile.updateMany({
        where: { id, updatedAt: options.expectedUpdatedAt },
        data: { isArchived }
      });
      if (updated.count !== 1) throw concurrencyConflict();
      file = await prisma.campaignFile.findUnique({ where: { id } });
      if (!file) throw Object.assign(new Error('Arquivo não encontrado.'), { status: 404 });
    } else {
      file = await prisma.campaignFile.update({ where: { id }, data: { isArchived } });
    }
    await logHistory(id, isArchived ? 'archived' : 'restored', undefined, authorId);
    return file;
  },

  async trash(id: string, authorId?: string) {
    await assertFileAccess(id, { includeTrashed: true, write: true });
    const file = await prisma.campaignFile.update({
      where: { id },
      data: { isTrashed: true, trashedAt: new Date() }
    });
    await logHistory(id, 'trashed', undefined, authorId);
    return file;
  },

  async restoreFromTrash(id: string, authorId?: string) {
    await assertFileAccess(id, { includeTrashed: true, write: true });
    const file = await prisma.campaignFile.update({
      where: { id },
      data: { isTrashed: false, trashedAt: null }
    });
    await logHistory(id, 'restored', 'Restaurado da lixeira', authorId);
    return file;
  },

  // Permanent delete — only reachable from the trash screen.
  async remove(id: string, authorId?: string) {
    const file = await assertFileAccess(id, { includeTrashed: true, write: true });
    const deleted = await prisma.campaignFile.delete({ where: { id } });
    const actorId = authorId ?? (await requireUser()).id;
    void recordAudit({ campaignId: file.campaignId, actorId, action: 'FILE_PERMANENTLY_DELETED', entityType: 'CampaignFile', entityId: id, metadata: { name: file.id } }).catch(() => undefined);
    return deleted;
  },

  async setFavorite(id: string, isFavorite: boolean, folderId?: string, authorId?: string) {
    await assertFileAccess(id, { write: true });
    const file = await prisma.campaignFile.update({ where: { id }, data: { isFavorite } });
    if (isFavorite) {
      const targetFolderId = folderId ?? await getOrCreateDefaultFavoriteFolderId(file.campaignId);
      await favoriteFolderService.addFile(targetFolderId, id);
    } else {
      await prisma.favoriteEntry.deleteMany({ where: { fileId: id } });
    }
    await logHistory(id, isFavorite ? 'favorited' : 'unfavorited', undefined, authorId);
    return file;
  },

  // Bulk actions power multi-select in the explorer toolbar.
  async bulk(ids: string[], action: 'archive' | 'restore' | 'trash' | 'restoreFromTrash' | 'permanentDelete', authorId?: string) {
    const uniqueIds = [...new Set(ids)];
    const checkedFiles = await Promise.all(uniqueIds.map((id) => assertFileAccess(id, { includeTrashed: true, write: true })));
    const actorId = authorId ?? (await requireUser()).id;
    switch (action) {
      case 'archive':
        await prisma.campaignFile.updateMany({ where: { id: { in: uniqueIds } }, data: { isArchived: true } });
        break;
      case 'restore':
        await prisma.campaignFile.updateMany({ where: { id: { in: uniqueIds } }, data: { isArchived: false } });
        break;
      case 'trash':
        await prisma.campaignFile.updateMany({
          where: { id: { in: uniqueIds } },
          data: { isTrashed: true, trashedAt: new Date() }
        });
        break;
      case 'restoreFromTrash':
        await prisma.campaignFile.updateMany({
          where: { id: { in: uniqueIds } },
          data: { isTrashed: false, trashedAt: null }
        });
        break;
      case 'permanentDelete':
        await prisma.campaignFile.deleteMany({ where: { id: { in: uniqueIds } } });
        await Promise.all(checkedFiles.map((file) => recordAudit({ campaignId: file.campaignId, actorId, action: 'FILE_PERMANENTLY_DELETED', entityType: 'CampaignFile', entityId: file.id }).catch(() => undefined)));
        break;
    }
    const historyAction =
      action === 'permanentDelete'
        ? null
        : action === 'restoreFromTrash'
          ? 'restored'
          : action === 'trash'
            ? 'trashed'
            : action === 'archive'
              ? 'archived'
              : action === 'restore'
                ? 'restored'
                : action;
    if (historyAction) {
      await Promise.all(uniqueIds.map((id) => logHistory(id, historyAction, 'Ação em lote', authorId)));
    }
    return { count: uniqueIds.length };
  },

  async addComment(fileId: string, body: string) {
    const identity = await prisma.campaignFile.findUnique({ where: { id: fileId }, select: { campaignId: true } });
    if (!identity) throw Object.assign(new Error('Arquivo não encontrado.'), { status: 404 });
    const viewer = await getViewerContext(identity.campaignId, { requirePlayerMode: true });
    const file = await prisma.campaignFile.findFirst({ where: { id: fileId, ...publishedFileWhere(viewer) }, select: { id: true, campaignId: true } });
    if (!file) throw Object.assign(new Error('Arquivo não encontrado.'), { status: 404 });
    const authorId = viewer.kind === 'PUBLIC' ? undefined : viewer.userId;
    if (!authorId) throw Object.assign(new Error('Autenticação obrigatória.'), { status: 401 });
    const comment = await prisma.comment.create({ data: { fileId, body, authorId } });
    void recordAudit({ campaignId: file.campaignId, actorId: authorId, action: 'FILE_COMMENT_CREATED', entityType: 'Comment', entityId: comment.id, metadata: { fileId } }).catch(() => undefined);
    return comment;
  },

  // Attachments keep external links for backwards compatibility. Local image
  // uploads are stored by mediaService and this record only keeps its app URL.
  async addAttachment(fileId: string, input: { url: string; label?: string; mimeType?: string }, authorId?: string) {
    const file = await assertFileAccess(fileId, { write: true });
    const attachment = await prisma.attachment.create({ data: { fileId, ...input } });
    await logHistory(fileId, 'edited', `Anexo adicionado: ${input.label ?? input.url}`, authorId);
    const actorId = authorId ?? (await requireUser()).id;
    void recordAudit({ campaignId: file.campaignId, actorId, action: 'FILE_ATTACHMENT_UPLOADED', entityType: 'Attachment', entityId: attachment.id, metadata: { fileId, mimeType: input.mimeType ?? null } }).catch(() => undefined);
    return attachment;
  },

  async removeAttachment(fileId: string, attachmentId: string, authorId?: string) {
    await assertFileAccess(fileId, { write: true });
    await prisma.attachment.delete({ where: { id: attachmentId, fileId } });
    await logHistory(fileId, 'edited', 'Anexo removido', authorId);
  }
};
