-- Approval-gated MCP mutations. No campaign content is written by this
-- migration; only proposal metadata and a concurrency timestamp are added.
CREATE TYPE "McpMutationStatus" AS ENUM (
  'PENDING',
  'APPROVED',
  'EXECUTING',
  'EXECUTED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'FAILED',
  'CONFLICTED'
);

ALTER TABLE "Session" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE "McpMutationProposal" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "connectionId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "status" "McpMutationStatus" NOT NULL DEFAULT 'PENDING',
  "summary" TEXT,
  "operations" JSONB NOT NULL,
  "preview" JSONB NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "operationCount" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "approvedAt" TIMESTAMP(3),
  "approvedByUserId" TEXT,
  "rejectedAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "executionId" TEXT,
  "executionStartedAt" TIMESTAMP(3),
  "executedAt" TIMESTAMP(3),
  "result" JSONB,
  "errorCode" TEXT,
  "errorMessage" TEXT,

  CONSTRAINT "McpMutationProposal_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "McpMutationProposal_userId_status_createdAt_idx" ON "McpMutationProposal"("userId", "status", "createdAt");
CREATE INDEX "McpMutationProposal_campaignId_status_createdAt_idx" ON "McpMutationProposal"("campaignId", "status", "createdAt");
CREATE INDEX "McpMutationProposal_expiresAt_idx" ON "McpMutationProposal"("expiresAt");

ALTER TABLE "McpMutationProposal" ADD CONSTRAINT "McpMutationProposal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "McpMutationProposal" ADD CONSTRAINT "McpMutationProposal_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "McpMutationProposal" ADD CONSTRAINT "McpMutationProposal_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "McpMutationProposal" ADD CONSTRAINT "McpMutationProposal_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "McpConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
