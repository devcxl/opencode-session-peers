/**
 * Directory entrypoint for the W9 guarded-admission research plugin.
 *
 * The implementation stays in `../guarded-admission-plugin.ts`; the host loads
 * a project plugin by directory entrypoint.
 */

export { default, setupGuardedAdmission } from "../guarded-admission-plugin.ts"
