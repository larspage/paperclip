import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, issueRelations, issues } from "@paperclipai/db";
import { notFound } from "../errors.js";
import {
  ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS,
  ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
  listIssueDependencyReadinessMap,
  type IssueDependencyReadiness,
} from "./issues.js";

export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH = 8;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES = 100;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE = 20;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE = 5;
export const ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE = 5;

type IssueRow = {
  id: string;
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

type SubtreeIssueRow = IssueRow & {
  depth: number;
  createdAt: Date;
  updatedAt: Date;
};

type SubtreeBlockerRow = IssueRow & {
  blockedIssueId: string;
  relationCreatedAt: Date;
};

type SubtreeWakeRow = {
  agentId: string;
  source: string;
  reason: string | null;
  status: string;
  coalescedCount: number;
  runId: string | null;
  requestedAt: Date;
  claimedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
  issueId: string;
};

type SubtreeActivityRow = {
  action: string;
  entityType: string;
  entityId: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
  issueId: string;
};

type SubtreeBlockerResultRow = SubtreeBlockerRow & { rowNumber: number | string };
type SubtreeWakeResultRow = SubtreeWakeRow & { rowNumber: number | string };
type SubtreeActivityResultRow = SubtreeActivityRow & { rowNumber: number | string };

export interface IssueSubtreeDiagnosticProjection {
  nodes: SubtreeIssueRow[];
  blockersByIssueId: Map<string, SubtreeBlockerRow[]>;
  readinessByIssueId: Map<string, IssueDependencyReadiness>;
  wakeRequestsByIssueId: Map<string, SubtreeWakeRow[]>;
  activityRecordsByIssueId: Map<string, SubtreeActivityRow[]>;
  truncatedNodes: boolean;
  truncatedDepth: boolean;
  truncatedBlockerIssueIds: Set<string>;
  truncatedWakeIssueIds: Set<string>;
  truncatedActivityIssueIds: Set<string>;
  caps: {
    maxDepth: number;
    maxNodes: number;
    maxBlockersPerNode: number;
    maxWakeRequestsPerNode: number;
    maxActivityRecordsPerNode: number;
    lookbackDays: number;
  };
}

export interface IssueSubtreeDiagnosticOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxBlockersPerNode?: number;
  maxWakeRequestsPerNode?: number;
  maxActivityRecordsPerNode?: number;
  lookbackDays?: number;
}

export function issueSubtreeDiagnosticService(db: Db) {
  async function getSubtreeDiagnostics(
    issueId: string,
    opts: IssueSubtreeDiagnosticOptions = {},
  ): Promise<IssueSubtreeDiagnosticProjection> {
    const issue = await db
      .select({ id: issues.id, companyId: issues.companyId })
      .from(issues)
      .where(sql`${issues.id} = ${issueId}`)
      .then((rows) => rows[0] ?? null);
    if (!issue) throw notFound("Issue not found");

    const maxDepth = Math.max(
      0,
      Math.min(opts.maxDepth ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH, ISSUE_SUBTREE_DIAGNOSTICS_MAX_DEPTH),
    );
    const maxNodes = Math.max(
      1,
      Math.min(opts.maxNodes ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES, ISSUE_SUBTREE_DIAGNOSTICS_MAX_NODES),
    );
    const maxBlockersPerNode = Math.max(
      0,
      Math.min(
        opts.maxBlockersPerNode ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE,
        ISSUE_SUBTREE_DIAGNOSTICS_MAX_BLOCKERS_PER_NODE,
      ),
    );
    const maxWakeRequestsPerNode = Math.max(
      0,
      Math.min(
        opts.maxWakeRequestsPerNode ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE,
        ISSUE_SUBTREE_DIAGNOSTICS_MAX_WAKE_REQUESTS_PER_NODE,
      ),
    );
    const maxActivityRecordsPerNode = Math.max(
      0,
      Math.min(
        opts.maxActivityRecordsPerNode ?? ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE,
        ISSUE_SUBTREE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS_PER_NODE,
      ),
    );
    const lookbackDays = Math.max(
      1,
      Math.min(opts.lookbackDays ?? ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS, ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS),
    );
    const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);
    const sinceIso = since.toISOString();

    const rawSubtreeRows = (await db.execute(sql<SubtreeIssueRow>`
      WITH RECURSIVE issue_tree AS (
        SELECT
          id, company_id, project_id, parent_id, identifier, title, status, priority,
          assignee_agent_id, assignee_user_id, created_at, updated_at,
          0 AS depth, ARRAY[id] AS path
        FROM issues
        WHERE company_id = ${issue.companyId}
          AND id = ${issue.id}
          AND hidden_at IS NULL
          AND harness_kind IS NULL
        UNION ALL
        SELECT
          child.id, child.company_id, child.project_id, child.parent_id, child.identifier,
          child.title, child.status, child.priority,
          child.assignee_agent_id, child.assignee_user_id,
          child.created_at, child.updated_at,
          issue_tree.depth + 1, issue_tree.path || child.id
        FROM issues child
        JOIN issue_tree ON child.parent_id = issue_tree.id
        WHERE child.company_id = ${issue.companyId}
          AND child.hidden_at IS NULL
          AND child.harness_kind IS NULL
          AND issue_tree.depth < ${maxDepth + 1}
          AND NOT child.id = ANY(issue_tree.path)
      )
      SELECT
        id,
        company_id AS "companyId",
        project_id AS "projectId",
        parent_id AS "parentId",
        identifier, title, status, priority,
        assignee_agent_id AS "assigneeAgentId",
        assignee_user_id AS "assigneeUserId",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        depth::int AS depth
      FROM issue_tree
      ORDER BY depth ASC, created_at ASC, id ASC
      LIMIT ${maxNodes + 1}
    `)) as unknown as Iterable<Record<string, unknown>>;
    const subtreeRows = Array.from(rawSubtreeRows).map((row) => ({
      ...row,
      depth: Number(row.depth),
    })) as SubtreeIssueRow[];
    const rowsWithinDepth = subtreeRows.filter((row) => row.depth <= maxDepth);
    const nodes = rowsWithinDepth.slice(0, maxNodes);
    const truncatedNodes = rowsWithinDepth.length > maxNodes;
    const truncatedDepth = truncatedNodes || subtreeRows.some((row) => row.depth > maxDepth);
    const nodeIds = nodes.map((node) => node.id);

    const readiness = nodeIds.length > 0
      ? await listIssueDependencyReadinessMap(db, issue.companyId, nodeIds)
      : new Map<string, IssueDependencyReadiness>();
    const blockersByIssueId = new Map<string, SubtreeBlockerRow[]>();
    const wakeRequestsByIssueId = new Map<string, SubtreeWakeRow[]>();
    const activityRecordsByIssueId = new Map<string, SubtreeActivityRow[]>();
    const truncatedBlockerIssueIds = new Set<string>();
    const truncatedWakeIssueIds = new Set<string>();
    const truncatedActivityIssueIds = new Set<string>();

    if (nodeIds.length > 0) {
      const nodeIdValues = sql.join(nodeIds.map((id) => sql`${id}`), sql`, `);
      const rawBlockerRows = (await db.execute(sql`
        WITH blocker_rows AS (
          SELECT
            blocker.id,
            blocker.company_id AS "companyId",
            blocker.project_id AS "projectId",
            blocker.parent_id AS "parentId",
            blocker.identifier, blocker.title, blocker.status, blocker.priority,
            blocker.assignee_agent_id AS "assigneeAgentId",
            blocker.assignee_user_id AS "assigneeUserId",
            relation.related_issue_id AS "blockedIssueId",
            relation.created_at AS "relationCreatedAt",
            row_number() OVER (
              PARTITION BY relation.related_issue_id
              ORDER BY blocker.title ASC, blocker.id ASC
            )::int AS "rowNumber"
          FROM issue_relations relation
          INNER JOIN issues blocker ON blocker.id = relation.issue_id
          WHERE relation.company_id = ${issue.companyId}
            AND relation.type = 'blocks'
            AND blocker.company_id = ${issue.companyId}
            AND blocker.hidden_at IS NULL
            AND blocker.harness_kind IS NULL
            AND relation.related_issue_id::text IN (${nodeIdValues})
        )
        SELECT *
        FROM blocker_rows
        WHERE "rowNumber" <= ${maxBlockersPerNode + 1}
        ORDER BY "blockedIssueId" ASC, "rowNumber" ASC
      `)) as unknown as SubtreeBlockerResultRow[];
      for (const row of rawBlockerRows) {
        const normalized = { ...row, rowNumber: Number(row.rowNumber) };
        if (normalized.rowNumber > maxBlockersPerNode) {
          truncatedBlockerIssueIds.add(normalized.blockedIssueId);
          continue;
        }
        const rows = blockersByIssueId.get(normalized.blockedIssueId) ?? [];
        rows.push(normalized);
        blockersByIssueId.set(normalized.blockedIssueId, rows);
      }

      const wakeTargetIssueIdSql = sql<string>`
        coalesce(
          wake.payload ->> 'issueId',
          wake.payload ->> 'taskId',
          wake.payload -> '_paperclipWakeContext' ->> 'issueId',
          wake.payload -> '_paperclipWakeContext' ->> 'taskId'
        )
      `;
      const rawWakeRows = (await db.execute(sql`
        WITH wake_rows AS (
          SELECT
            ${wakeTargetIssueIdSql} AS "issueId",
            wake.agent_id AS "agentId", wake.source, wake.reason, wake.status,
            wake.coalesced_count AS "coalescedCount",
            wake.run_id AS "runId",
            wake.requested_at AS "requestedAt",
            wake.claimed_at AS "claimedAt",
            wake.finished_at AS "finishedAt",
            wake.error,
            row_number() OVER (
              PARTITION BY ${wakeTargetIssueIdSql}
              ORDER BY wake.requested_at DESC, wake.created_at DESC
            )::int AS "rowNumber"
          FROM agent_wakeup_requests wake
          WHERE wake.company_id = ${issue.companyId}
            AND wake.requested_at >= ${sinceIso}::timestamptz
            AND ${wakeTargetIssueIdSql} IN (${nodeIdValues})
        )
        SELECT *
        FROM wake_rows
        WHERE "rowNumber" <= ${maxWakeRequestsPerNode + 1}
        ORDER BY "issueId" ASC, "requestedAt" DESC
      `)) as unknown as SubtreeWakeResultRow[];
      for (const row of rawWakeRows) {
        const normalized = { ...row, rowNumber: Number(row.rowNumber) };
        if (normalized.rowNumber > maxWakeRequestsPerNode) {
          truncatedWakeIssueIds.add(normalized.issueId);
          continue;
        }
        const rows = wakeRequestsByIssueId.get(normalized.issueId) ?? [];
        rows.push(normalized);
        wakeRequestsByIssueId.set(normalized.issueId, rows);
      }

      const activityTargetIssueIdSql = sql<string>`
        coalesce(
          CASE WHEN activity.entity_type = 'issue' THEN activity.entity_id ELSE NULL END,
          activity.details ->> 'issueId',
          activity.details ->> 'rootIssueId'
        )
      `;
      const activityActionValues = sql.join(
        ISSUE_WAKE_DIAGNOSTICS_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
        sql`, `,
      );
      const rawActivityRows = (await db.execute(sql`
        WITH activity_rows AS (
          SELECT
            ${activityTargetIssueIdSql} AS "issueId",
            activity.action,
            activity.entity_type AS "entityType",
            activity.entity_id AS "entityId",
            activity.agent_id AS "agentId",
            activity.run_id AS "runId",
            activity.details,
            activity.created_at AS "createdAt",
            row_number() OVER (
              PARTITION BY ${activityTargetIssueIdSql}
              ORDER BY activity.created_at DESC, activity.id DESC
            )::int AS "rowNumber"
          FROM activity_log activity
          WHERE activity.company_id = ${issue.companyId}
            AND activity.created_at >= ${sinceIso}::timestamptz
            AND activity.action IN (${activityActionValues})
            AND ${activityTargetIssueIdSql} IN (${nodeIdValues})
        )
        SELECT *
        FROM activity_rows
        WHERE "rowNumber" <= ${maxActivityRecordsPerNode + 1}
        ORDER BY "issueId" ASC, "createdAt" DESC
      `)) as unknown as SubtreeActivityResultRow[];
      for (const row of rawActivityRows) {
        const normalized = { ...row, rowNumber: Number(row.rowNumber) };
        if (normalized.rowNumber > maxActivityRecordsPerNode) {
          truncatedActivityIssueIds.add(normalized.issueId);
          continue;
        }
        const rows = activityRecordsByIssueId.get(normalized.issueId) ?? [];
        rows.push(normalized);
        activityRecordsByIssueId.set(normalized.issueId, rows);
      }
    }

    return {
      nodes,
      blockersByIssueId,
      readinessByIssueId: readiness,
      wakeRequestsByIssueId,
      activityRecordsByIssueId,
      truncatedNodes,
      truncatedDepth,
      truncatedBlockerIssueIds,
      truncatedWakeIssueIds,
      truncatedActivityIssueIds,
      caps: {
        maxDepth,
        maxNodes,
        maxBlockersPerNode,
        maxWakeRequestsPerNode,
        maxActivityRecordsPerNode,
        lookbackDays,
      },
    };
  }

  return { getSubtreeDiagnostics };
}
