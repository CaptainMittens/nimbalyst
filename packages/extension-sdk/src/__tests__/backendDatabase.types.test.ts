import { describe, expectTypeOf, it } from 'vitest';
import type { BackendDatabaseService, BackendDatabaseResult, BackendMessageRow, BackendSessionRow } from '../index';

// The service exists only as a type. No code creates it or calls it.
declare const service: BackendDatabaseService;

describe('BackendDatabaseService types', () => {
  it('ties the row type to the query name', () => {
    // The service is only a type here; the test never calls it.
    type Query = BackendDatabaseService['query'];
    expectTypeOf<Parameters<Query>[0]>().toEqualTypeOf<'messages' | 'sessions' | 'toolUsage' | 'fileEdits'>();
    expectTypeOf<BackendDatabaseResult<'messages'>['rows'][number]>().toEqualTypeOf<BackendMessageRow>();
    expectTypeOf<BackendDatabaseResult<'sessions'>['rows'][number]>().toEqualTypeOf<BackendSessionRow>();
  });

  it('returns the result type that matches the query name', () => {
    // The arrow functions below are never called, so the test checks their
    // return types without running any query.
    const askMessages = () => service.query('messages', { since: '2026-11-15T00:00:00Z' });
    const askToolUsage = () => service.query('toolUsage', { day: '2026-11-28' });
    expectTypeOf(askMessages).returns.toEqualTypeOf<Promise<BackendDatabaseResult<'messages'>>>();
    expectTypeOf(askToolUsage).returns.toEqualTypeOf<Promise<BackendDatabaseResult<'toolUsage'>>>();
  });
});
