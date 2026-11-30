/**
 * Module side of `ctx.services.database`: checks the permission, then sends
 * the named query to the host over the broker.
 *
 * Runs inside the backend runtime (utility process or worker), bundled into
 * `extensionBackendBootstrap`. It must stay free of imports other than types:
 * anything it pulled in would be loaded outside Electron main.
 *
 * The module never sends SQL and never names a workspace. The host picks the
 * SQL text and binds the workspace itself.
 */
import type {
  BackendDatabaseQueryArgs,
  BackendDatabaseQueryName,
  BackendDatabaseResult,
  BackendDatabaseService,
} from '@nimbalyst/extension-sdk';

/**
 * Builds the `database` service for one module. `assertGranted` throws when the
 * module lacks `nimbalyst-workspace-history-read`. `call` makes one `databaseQuery`
 * broker call and resolves with the result page.
 */
export function createBackendDatabaseClient(
  assertGranted: () => void,
  call: (name: string, args: unknown) => Promise<unknown>,
): BackendDatabaseService {
  return {
    // `async`, so a missing grant rejects the promise instead of throwing at the call site.
    async query<Q extends BackendDatabaseQueryName>(
      name: Q,
      args: BackendDatabaseQueryArgs[Q],
    ): Promise<BackendDatabaseResult<Q>> {
      assertGranted();
      return (await call(name, args)) as BackendDatabaseResult<Q>;
    },
  };
}
