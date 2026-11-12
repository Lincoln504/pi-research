/**
 * State Types
 *
 * Re-export shim. The types moved to the foundation `src/types/state-types.ts`
 * (see that file) so that `core/interfaces/` can name the state shape without
 * depending on `infrastructure/`. This file is kept so the many `infrastructure/`
 * import sites (`../types/state-types.ts`) continue to resolve unchanged.
 */

export {
  CURRENT_STATE_VERSION,
  SessionInfoSchema,
  SingletonStateSchema,
} from '../../types/state-types.ts';
export type { StateMetrics, SingletonState } from '../../types/state-types.ts';
