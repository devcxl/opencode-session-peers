/**
 * Directory entrypoint for the W8 permission-read research plugin.
 *
 * The actual implementation stays in `../permission-read-plugin.ts`; the host
 * loads a project plugin by directory entrypoint, so this tiny wrapper keeps
 * the research plugin loadable without changing the implementation.
 */

export { default, PERMISSION_READ_RPC_ID, setupPermissionRead } from "../permission-read-plugin.ts"
