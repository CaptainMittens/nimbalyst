/**
 * Tracker items — the whole eligible corpus, not the 1,000 most recently
 * updated.
 *
 * The September 5 census showed what the old `ORDER BY updated DESC LIMIT 1000`
 * selection actually admitted: 815 of 1,037 partner records, 39 of 1,079 bugs,
 * 2 of 176 decisions, and none at all of 343 product-feature or 56
 * feature-module records. That is not a sample, it is a bias — recency ordering
 * plus a cap silently excluded whole record types. Keyset enumeration by
 * primary key admits every type at the same rate.
 */
import type { ProjectGraphEdge } from '../../types';
import type { IndexPage, IndexSource, IndexSourceContext, SourcePrepareResult } from '../types';
import { trackerRowEdges, trackerRowToNode, type TrackerRow } from '../../adapters/recordMapping';
import { trackerRelationshipEdges, type TrackerFieldDefinition } from '../../adapters/trackerRelationships';
import { loadRelationshipFieldIndex } from '../../adapters/trackerTypeDefs';
import { countRows, requireRead } from './sql';

export function createTrackersSource(): IndexSource {
  // Relationship field definitions per tracker type, loaded once per run.
  // Without a type's schema this stays empty for that type and no relationship
  // edges are emitted for it — the correct answer, since field names alone
  // cannot distinguish a relationship from a same-named scalar.
  let relationshipFields = new Map<string, TrackerFieldDefinition[]>();

  return {
    id: 'trackers',
    label: 'Tracker items',

    async prepare(ctx): Promise<SourcePrepareResult> {
      const read = requireRead(ctx.host);
      if (!read) {
        return { availability: 'unavailable', message: 'Database read permission is not granted.', total: null };
      }
      relationshipFields = await loadRelationshipFieldIndex(ctx.host).catch(() => new Map());
      try {
        const total = countRows(
          await read('trackerItemCount', { includeArchived: ctx.options.includeArchived }),
        );
        return { availability: 'available', total, scope: scopeDescription(ctx) };
      } catch (err) {
        return { availability: 'error', message: String(err).slice(0, 200), total: null };
      }
    },

    async page(ctx, cursor, pageSize): Promise<IndexPage> {
      const read = requireRead(ctx.host);
      if (!read) return { records: [], edges: [], rows: 0 };

      const rows = (await read('trackerItems', {
        order: 'id',
        afterId: cursor ?? '',
        includeArchived: ctx.options.includeArchived,
        limit: pageSize,
      })) as TrackerRow[];
      ctx.signal.throwIfCancelled();

      const edges: ProjectGraphEdge[] = [];
      for (const row of rows) {
        edges.push(...trackerRowEdges(row));
        // Item-to-item links the user recorded in relationship fields
        // (dependencies, collection membership, module/feature refs). Endpoints
        // may not be indexed yet; the index keeps them as unresolved rather
        // than dropping the recorded fact.
        edges.push(...trackerRelationshipEdges(row, relationshipFields.get(row.type) ?? []));
      }

      const last = rows[rows.length - 1];
      return {
        records: rows.map(row => trackerRowToNode(row, { dataProjection: 'indexed' })),
        edges,
        cursor: rows.length === pageSize && last ? last.id : undefined,
        rows: rows.length,
      };
    },

    owns(nodeId) {
      return nodeId.startsWith('tracker:');
    },

    /**
     * The item's body, read from `tracker_body_cache`. Bodies are versioned and
     * append-only there, so the newest `body_version` is the current text.
     *
     * Deliberately NOT part of the indexing pass: `description` alone is 5.3 MB
     * across this workspace's 5,150 items, and the index is metadata.
     */
    async loadDetail(ctx, nodeId) {
      const read = requireRead(ctx.host);
      if (!read) return null;
      const rows = (await read('trackerBody', {
        itemId: nodeId.slice('tracker:'.length),
      })) as Array<{ content: string | null; body_version: number | null }>;
      const content = rows[0]?.content;
      if (typeof content !== 'string') return null;
      const truncated = content.length > BODY_DETAIL_CHARS;
      return {
        body: truncated ? content.slice(0, BODY_DETAIL_CHARS) : content,
        truncated,
        fields: { bodyVersion: rows[0]?.body_version ?? null },
      };
    },

    async resolve(ctx, nodeId) {
      const read = requireRead(ctx.host);
      if (!read) return null;
      const rows = (await read('trackerItemById', {
        id: nodeId.slice('tracker:'.length),
      })) as TrackerRow[];
      return rows[0] ? trackerRowToNode(rows[0], { dataProjection: 'indexed' }) : null;
    },
  };
}

/** Ceiling on a single on-demand body read. */
const BODY_DETAIL_CHARS = 64 * 1024;

function scopeDescription(ctx: IndexSourceContext): string {
  return `All non-deleted tracker items in this workspace, ${
    ctx.options.includeArchived ? 'including archived' : 'excluding archived'
  }. Metadata and recorded relationships only; bodies are fetched on demand.`;
}
