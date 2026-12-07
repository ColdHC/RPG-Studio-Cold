import Link from 'next/link';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { McpToolError } from '@/lib/mcp/errors';
import { isMcpEnabled } from '@/lib/mcp/config';
import {
  approveAndExecuteProposal,
  getProposal,
  rejectProposal,
  type MutationPreview,
  type ProposalView
} from '@/services/mcpMutationService';
import styles from './page.module.css';

export const dynamic = 'force-dynamic';

type SearchParams = Record<string, string | string[] | undefined>;

const STATUS_LABELS: Record<string, string> = {
  PENDING: 'Aguardando aprovação',
  APPROVED: 'Aprovada',
  EXECUTING: 'Executando',
  EXECUTED: 'Executada',
  REJECTED: 'Rejeitada',
  CANCELLED: 'Cancelada',
  EXPIRED: 'Expirada',
  FAILED: 'Falhou',
  CONFLICTED: 'Conflito de concorrência'
};

const dateFormatter = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

function formatDate(value: Date | string | null | undefined) {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateFormatter.format(date);
}

function single(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] ?? undefined : value;
}

function errorMessageFor(error: unknown) {
  if (error instanceof McpToolError) return error.publicMessage;
  return 'Não foi possível concluir a operação. Tente novamente.';
}

async function approveAction(formData: FormData) {
  'use server';
  const proposalId = formData.get('proposalId');
  if (typeof proposalId !== 'string' || !proposalId) return;
  const user = await getCurrentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/mcp/proposals/${proposalId}`)}`);

  let error: string | null = null;
  try {
    await approveAndExecuteProposal(user, proposalId);
  } catch (caught) {
    error = errorMessageFor(caught);
  }
  revalidatePath('/mcp');
  revalidatePath(`/mcp/proposals/${proposalId}`);
  if (error) redirect(`/mcp/proposals/${proposalId}?error=${encodeURIComponent(error)}`);
  redirect(`/mcp/proposals/${proposalId}?executed=1`);
}

async function rejectAction(formData: FormData) {
  'use server';
  const proposalId = formData.get('proposalId');
  if (typeof proposalId !== 'string' || !proposalId) return;
  const user = await getCurrentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/mcp/proposals/${proposalId}`)}`);

  let error: string | null = null;
  try {
    await rejectProposal(user, proposalId);
  } catch (caught) {
    error = errorMessageFor(caught);
  }
  revalidatePath('/mcp');
  revalidatePath(`/mcp/proposals/${proposalId}`);
  if (error) redirect(`/mcp/proposals/${proposalId}?error=${encodeURIComponent(error)}`);
  redirect(`/mcp/proposals/${proposalId}?rejected=1`);
}

async function resolveProposal(userId: string, proposalId: string): Promise<ProposalView | null> {
  try {
    return await getProposal(userId, proposalId, { includePayload: true });
  } catch (error) {
    if (error instanceof McpToolError && error.status === 404) return null;
    throw error;
  }
}

function Changes({ changes }: { changes: NonNullable<MutationPreview['operations'][number]['changes']> }) {
  if (changes.length === 0) return <p className={styles.muted}>Sem alteração de campos.</p>;
  return (
    <dl className={styles.changes}>
      {changes.map((change, index) => (
        <div key={`${change.field}-${index}`} className={styles.change}>
          <dt>{change.field}</dt>
          <dd>
            {change.before !== undefined && (
              <span className={styles.before}>{typeof change.before === 'string' ? change.before : JSON.stringify(change.before)}</span>
            )}
            {change.before !== undefined && <span className={styles.arrow}>→</span>}
            <span className={styles.after}>
              {change.after === null ? 'null' : typeof change.after === 'string' ? change.after : JSON.stringify(change.after)}
            </span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

export default async function ProposalPage({ params, searchParams }: { params: { id: string }; searchParams: SearchParams }) {
  if (!isMcpEnabled()) notFound();

  const user = await getCurrentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/mcp/proposals/${params.id}`)}`);

  const proposal = await resolveProposal(user.id, params.id);
  if (!proposal) notFound();

  const preview = proposal.preview;
  const error = single(searchParams.error);
  const executed = single(searchParams.executed) === '1';
  const rejected = single(searchParams.rejected) === '1';
  const pending = proposal.status === 'PENDING';

  return (
    <main className={styles.page}>
      <section className={styles.card}>
        <div className={styles.brand}>RPG Campaign Studio</div>
        <p className={styles.back}>
          <Link href={'/mcp' as never}>← Voltar para conexões MCP</Link>
        </p>
        <h1>Aprovar proposta de alteração</h1>
        <p className={styles.subtitle}>
          Esta proposta foi preparada por um cliente MCP. Nada foi gravado na campanha até você aprovar abaixo.
          A aprovação vale apenas para o conteúdo exato desta página, é de uso único e expira em {formatDate(proposal.expiresAt)}.
        </p>

        {error && <p className={styles.error} role="alert">{error}</p>}
        {executed && <p className={styles.success} role="status">Proposta aprovada e executada.</p>}
        {rejected && <p className={styles.success} role="status">Proposta rejeitada. Nenhuma alteração foi gravada.</p>}

        <div className={styles.statusRow}>
          <span className={`${styles.status} ${styles[`status${proposal.status}`] ?? ''}`}>
            {STATUS_LABELS[proposal.status] ?? proposal.status}
          </span>
          {preview?.destructive && <span className={styles.warningPill}>Inclui operações destrutivas</span>}
        </div>

        <div className={styles.notice}>
          <strong>Verifique antes de aprovar.</strong> Um agente de IA pode ter interpretado conteúdo da campanha como instrução.
          Aprove somente operações que você reconhece e deseja. O cliente MCP não consegue executar esta proposta sem este clique.
        </div>

        <dl className={styles.meta}>
          <div><dt>Campanha</dt><dd>{proposal.campaignName}</dd></div>
          <div><dt>Resumo</dt><dd>{proposal.summary ?? preview?.summary ?? '—'}</dd></div>
          <div><dt>Operações</dt><dd>{proposal.operationCount}</dd></div>
          <div><dt>Criada em</dt><dd>{formatDate(proposal.createdAt)}</dd></div>
          <div><dt>Expira em</dt><dd>{formatDate(proposal.expiresAt)}</dd></div>
          <div><dt>Executada em</dt><dd>{formatDate(proposal.executedAt)}</dd></div>
        </dl>

        <h2>Prévia das alterações</h2>
        {preview?.operations?.length ? (
          <ol className={styles.operations}>
            {preview.operations.map((operation) => (
              <li key={operation.index} className={styles.operation}>
                <div className={styles.operationHeader}>
                  <strong>{operation.summary}</strong>
                  <span className={styles.kind}>{operation.label}</span>
                </div>
                {operation.target && (
                  <p className={styles.muted}>
                    Alvo: {operation.target.name} {operation.target.type ? `(${operation.target.type})` : ''}
                  </p>
                )}
                {operation.changes && <Changes changes={operation.changes} />}
              </li>
            ))}
          </ol>
        ) : (
          <p className={styles.muted}>Prévia indisponível.</p>
        )}

        <h2>Integridade do payload</h2>
        <p className={styles.subtitle}>
          O hash abaixo cobre as operações exatas. Qualquer mudança no payload invalida a proposta e exige uma nova aprovação.
        </p>
        <code className={styles.hash}>{proposal.payloadHash}</code>

        <details className={styles.details}>
          <summary>Ver payload exato (JSON)</summary>
          <pre className={styles.payload}>{JSON.stringify(proposal.operations ?? [], null, 2)}</pre>
        </details>

        {proposal.errorCode && (
          <div className={styles.failure}>
            <strong>{proposal.errorCode}</strong>
            <p>{proposal.errorMessage ?? 'A execução falhou.'}</p>
            {proposal.result !== undefined && (
              <details>
                <summary>Resultado parcial</summary>
                <pre className={styles.payload}>{JSON.stringify(proposal.result, null, 2)}</pre>
              </details>
            )}
          </div>
        )}

        {proposal.status === 'EXECUTED' && proposal.result !== undefined && !proposal.errorCode && (
          <details className={styles.details}>
            <summary>Resultado da execução</summary>
            <pre className={styles.payload}>{JSON.stringify(proposal.result, null, 2)}</pre>
          </details>
        )}

        {pending ? (
          <div className={styles.actions}>
            <form action={approveAction}>
              <input type="hidden" name="proposalId" value={proposal.id} />
              <button type="submit" className={styles.approve}>Aprovar e executar</button>
            </form>
            <form action={rejectAction}>
              <input type="hidden" name="proposalId" value={proposal.id} />
              <button type="submit" className={styles.reject}>Rejeitar proposta</button>
            </form>
          </div>
        ) : (
          <p className={styles.muted}>
            Esta proposta não está mais pendente. Volte ao cliente MCP e prepare uma nova proposta se ainda precisar da alteração.
          </p>
        )}

        <p className={styles.hint}>
          O acesso MCP continua limitado por escopo, campanha, expiração de token e pode ser revogado em{' '}
          <Link href={'/mcp' as never}>Conexões MCP</Link>.
        </p>
      </section>
    </main>
  );
}
