/**
 * Hidden request/context slots shared by the core context and the lifecycle
 * runtime. Kept in a side-effect-free module so middleware subpaths that only
 * need lifecycle helpers do not pull in the full core.
 */
export const LIFECYCLE_RUNTIME = Symbol("mushiki.lifecycleRuntime")
export const LIFECYCLE_EPOCH = Symbol("mushiki.lifecycleEpoch")
