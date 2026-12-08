/**
 * Whether this build provides dsh's `compaction` service.
 *
 * ADR-0083 decision 6: the setup command refuses to turn native compaction off
 * unless the loaded package declares that it provides the service, because a
 * session with the native rows disabled and no replacement has no compactor.
 * The wrapper branch flips this constant to `true` in the same change that
 * registers the service and its listeners; the setup tests pass the enabled
 * value as an option, never by editing this file.
 */
export const PROVIDES_COMPACTION_SERVICE = false;
