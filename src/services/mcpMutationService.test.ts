import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCampaignAccessForUser: vi.fn(),
  requireUser: vi.fn(),
  recordAudit: vi.fn(),
  campaignFindUnique: vi.fn(),
  campaignFindFirst: vi.fn(),
  connectionFindFirst: vi.fn(),
  fileFindFirst: vi.fn(),
  fileFindMany: vi.fn(),
  relationshipFindFirst: vi.fn(),
  sessionFindFirst: vi.fn(),
  tagFindFirst: vi.fn(),
  tagFindMany: vi.fn(),
  relationshipTypeFindFirst: vi.fn(),
  mediaAssetFindFirst: vi.fn(),
  mediaReferenceFindFirst: vi.fn(),
  hypothesisFindMany: vi.fn(),
  viewFindMany: vi.fn(),
  proposalCreate: vi.fn(),
  proposalFindFirst: vi.fn(),
  proposalFindMany: vi.fn(),
  proposalUpdateMany: vi.fn(),
  proposalUpdate: vi.fn(),
  fileCreate: vi.fn(),
  fileUpdate: vi.fn(),
  fileSetArchived: vi.fn(),
  relationshipCreate: vi.fn(),
  relationshipUpdate: vi.fn(),
  relationshipRemove: vi.fn(),
  sessionCreate: vi.fn(),
  sessionUpdate: vi.fn(),
  tagCreate: vi.fn(),
  tagUpdate: vi.fn(),
  setFileTags: vi.fn(),
  setFileVisibility: vi.fn(),
  mediaAttach: vi.fn(),
  mediaDetach: vi.fn()
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    campaign: { findUnique: mocks.campaignFindUnique, findFirst: mocks.campaignFindFirst },
    mcpConnection: { findFirst: mocks.connectionFindFirst },
    campaignFile: { findFirst: mocks.fileFindFirst, findMany: mocks.fileFindMany },
    relationship: { findFirst: mocks.relationshipFindFirst },
    session: { findFirst: mocks.sessionFindFirst },
    tag: { findFirst: mocks.tagFindFirst, findMany: mocks.tagFindMany },
    relationshipType: { findFirst: mocks.relationshipTypeFindFirst },
    mediaAsset: { findFirst: mocks.mediaAssetFindFirst },
    mediaReference: { findFirst: mocks.mediaReferenceFindFirst },
    investigationHypothesis: { findMany: mocks.hypothesisFindMany },
    investigationBoardView: { findMany: mocks.viewFindMany },
    mcpMutationProposal: {
      create: mocks.proposalCreate,
      findFirst: mocks.proposalFindFirst,
      findMany: mocks.proposalFindMany,
      updateMany: mocks.proposalUpdateMany,
      update: mocks.proposalUpdate
    }
  }
}));

vi.mock('@/lib/access', () => ({ getCampaignAccessForUser: mocks.getCampaignAccessForUser }));
vi.mock('@/lib/auth', () => ({ requireUser: mocks.requireUser }));
vi.mock('@/services/auditService', () => ({ recordAudit: mocks.recordAudit }));
vi.mock('@/services/fileService', () => ({
  fileService: {
    create: mocks.fileCreate,
    update: mocks.fileUpdate,
    setArchived: mocks.fileSetArchived
  }
}));
vi.mock('@/services/relationshipService', () => ({
  relationshipService: {
    create: mocks.relationshipCreate,
    update: mocks.relationshipUpdate,
    remove: mocks.relationshipRemove
  }
}));
vi.mock('@/services/sessionPlanningService', () => ({
  sessionPlanningService: { create: mocks.sessionCreate, update: mocks.sessionUpdate }
}));
vi.mock('@/services/tagService', () => ({
  tagService: { create: mocks.tagCreate, update: mocks.tagUpdate, setFileTags: mocks.setFileTags }
}));
vi.mock('@/services/playerModeService', () => ({
  playerModeService: { setFileVisibility: mocks.setFileVisibility }
}));
vi.mock('@/services/mediaService', () => ({
  mediaService: { attach: mocks.mediaAttach, detach: mocks.mediaDetach }
}));

import type { McpConfig } from '@/lib/mcp/config';
import { McpToolError } from '@/lib/mcp/errors';
import {
  approveAndExecuteProposal,
  cancelProposal,
  canonicalJson,
  getProposal,
  hashPayload,
  prepareProposal
} from './mcpMutationService';

const user = { id: 'u1', name: 'Mestre', email: 'gm@example.com', createdAt: new Date('2026-01-01T00:00:00Z') };

const config: McpConfig = {
  enabled: true,
  baseUrl: 'https://studio.example.com',
  issuer: 'https://studio.example.com',
  resource: 'https://studio.example.com/api/mcp',
  resourceMetadataUrl: 'https://studio.example.com/.well-known/oauth-protected-resource/api/mcp',
  accessTokenTtlSeconds: 900,
  refreshTokenTtlSeconds: 2592000,
  authorizationCodeTtlSeconds: 300,
  toolRateLimitPerMinute: 60,
  searchRateLimitPerMinute: 30,
  requestRateLimitPerMinute: 300,
  authRateLimitPerMinute: 30,
  defaultPageSize: 20,
  maxPageSize: 100,
  maxContentChars: 50000,
  maxArgumentBytes: 65536,
  maxResponseBytes: 262144,
  exposeMediaUrls: false,
  allowedMediaHosts: [],
  mutationTtlSeconds: 3600,
  maxMutationOperations: 25,
  maxMutationPayloadBytes: 262144
};

function proposal(overrides: Record<string, unknown> = {}) {
  return {
    id: 'prop-1',
    userId: user.id,
    connectionId: 'conn-1',
    clientId: 'client-1',
    campaignId: 'campaign-1',
    status: 'PENDING',
    summary: 'Ajustes',
    operations: [{ kind: 'create_file', type: 'NPC', name: 'Aliado', visibility: 'GM' }],
    preview: { campaign: { id: 'campaign-1', name: 'Campanha' }, summary: 'Ajustes', operationCount: 1, destructive: false, operations: [] },
    payloadHash: 'a'.repeat(64),
    operationCount: 1,
    createdAt: new Date('2026-12-07T10:00:00Z'),
    expiresAt: new Date(Date.now() + 3600_000),
    approvedAt: null,
    approvedByUserId: null,
    rejectedAt: null,
    cancelledAt: null,
    executionId: null,
    executionStartedAt: null,
    executedAt: null,
    result: null,
    errorCode: null,
    errorMessage: null,
    campaign: { name: 'Campanha' },
    ...overrides
  };
}

function primeOwnerMocks() {
  mocks.getCampaignAccessForUser.mockResolvedValue({
    campaign: { id: 'campaign-1', ownerId: user.id, isArchived: false },
    role: 'OWNER',
    user
  });
  mocks.connectionFindFirst.mockResolvedValue({
    id: 'conn-1',
    scopes: ['mutations:write'],
    client: { isActive: true },
    campaignGrants: [{ id: 'grant-1' }]
  });
  mocks.campaignFindUnique.mockResolvedValue({ name: 'Campanha' });
}

beforeEach(() => {
  vi.clearAllMocks();
  primeOwnerMocks();
});

describe('canonical payload hashing', () => {
  it('is stable regardless of object key order', () => {
    const first = { b: 2, a: { d: 4, c: 3 } };
    const second = { a: { c: 3, d: 4 }, b: 2 };
    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(hashPayload(first)).toBe(hashPayload(second));
    expect(hashPayload(first)).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('prepareProposal', () => {
  it('persists a hashed proposal and returns the approval URL without writing content', async () => {
    mocks.proposalCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => proposal({ ...data, campaign: { name: 'Campanha' } }));

    const result = await prepareProposal({
      user,
      connectionId: 'conn-1',
      clientId: 'client-1',
      scopes: ['mutations:write'],
      campaignId: 'campaign-1',
      summary: 'Criar aliado',
      operations: [{ kind: 'create_file', type: 'NPC', name: 'Aliado' }],
      config
    });

    expect(result.approvalUrl).toBe('https://studio.example.com/mcp/proposals/prop-1');
    expect(mocks.proposalCreate).toHaveBeenCalledTimes(1);
    const data = mocks.proposalCreate.mock.calls[0]![0].data;
    expect(data.payloadHash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.payloadHash).toBe(hashPayload(data.operations));
    expect(data.status).toBeUndefined();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
  });

  it('rejects a reference to an alias that was not defined earlier', async () => {
    await expect(
      prepareProposal({
        user,
        connectionId: 'conn-1',
        clientId: 'client-1',
        scopes: ['mutations:write'],
        campaignId: 'campaign-1',
        operations: [{ kind: 'update_file', fileId: 'ref:missing', name: 'Novo nome' }],
        config
      })
    ).rejects.toMatchObject({ code: 'INVALID_REFERENCE' });
    expect(mocks.proposalCreate).not.toHaveBeenCalled();
  });

  it('rejects clients without the mutations:write scope', async () => {
    await expect(
      prepareProposal({
        user,
        connectionId: 'conn-1',
        clientId: 'client-1',
        scopes: ['campaigns:read'],
        campaignId: 'campaign-1',
        operations: [{ kind: 'create_file', type: 'NPC', name: 'Aliado' }],
        config
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('proposal lifecycle', () => {
  it('marks a pending proposal as expired when read after the deadline', async () => {
    mocks.proposalFindFirst.mockResolvedValue(proposal({ expiresAt: new Date(Date.now() - 1000) }));
    mocks.proposalUpdateMany.mockResolvedValue({ count: 1 });

    const view = await getProposal(user.id, 'prop-1');

    expect(view.status).toBe('EXPIRED');
    expect(mocks.proposalUpdateMany).toHaveBeenCalledWith({
      where: { id: 'prop-1', status: 'PENDING' },
      data: { status: 'EXPIRED' }
    });
  });

  it('cancels only pending proposals and consumes them atomically', async () => {
    mocks.proposalFindFirst.mockResolvedValue(proposal());
    mocks.proposalUpdateMany.mockResolvedValue({ count: 1 });

    await cancelProposal(user.id, 'prop-1');

    expect(mocks.proposalUpdateMany).toHaveBeenCalledWith({
      where: { id: 'prop-1', userId: user.id, status: 'PENDING' },
      data: { status: 'CANCELLED', cancelledAt: expect.any(Date) }
    });
  });

  it('does not execute a proposal twice', async () => {
    mocks.requireUser.mockResolvedValue(user);
    mocks.proposalFindFirst.mockResolvedValue(proposal({ status: 'EXECUTED', executedAt: new Date() }));

    const result = await approveAndExecuteProposal(user, 'prop-1');

    expect(result.alreadyExecuted).toBe(true);
    expect(mocks.proposalUpdateMany).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
  });

  it('claims the proposal once and executes its operations after approval', async () => {
    mocks.requireUser.mockResolvedValue(user);
    mocks.proposalFindFirst.mockResolvedValue(proposal());
    mocks.proposalUpdateMany.mockResolvedValue({ count: 1 });
    mocks.fileCreate.mockResolvedValue({ id: 'file-1', name: 'Aliado' });
    mocks.proposalUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
      proposal({ status: 'EXECUTED', ...data })
    );

    const result = await approveAndExecuteProposal(user, 'prop-1');

    expect(result.alreadyExecuted).toBe(false);
    expect(mocks.proposalUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'prop-1', status: { in: ['PENDING', 'APPROVED'] } }),
        data: expect.objectContaining({ status: 'EXECUTING' })
      })
    );
    expect(mocks.fileCreate).toHaveBeenCalledWith(expect.objectContaining({ campaignId: 'campaign-1', name: 'Aliado', type: 'NPC' }));
    expect(result.proposal.status).toBe('EXECUTED');
  });

  it('returns APPROVAL_ALREADY_USED when another action already claimed the proposal', async () => {
    mocks.requireUser.mockResolvedValue(user);
    mocks.proposalFindFirst
      .mockResolvedValueOnce(proposal())
      .mockResolvedValueOnce(proposal({ status: 'EXECUTING' }));
    mocks.proposalUpdateMany.mockResolvedValue({ count: 0 });

    await expect(approveAndExecuteProposal(user, 'prop-1')).rejects.toMatchObject({ code: 'APPROVAL_ALREADY_USED' });
    expect(mocks.fileCreate).not.toHaveBeenCalled();
  });
});

describe('error codes', () => {
  it('exposes stable codes through McpToolError', () => {
    const error = new McpToolError('expirada', 410, undefined, 'APPROVAL_EXPIRED');
    expect(error.code).toBe('APPROVAL_EXPIRED');
    expect(error.status).toBe(410);
  });
});
