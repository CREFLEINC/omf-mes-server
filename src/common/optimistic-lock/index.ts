export {
  ETAG_HEADER,
  IF_MATCH_HEADER,
  assertUpdated, versionConflict,
  ifMatchVersion,
  parseIfMatch,
  rememberIfMatch,
  setEtag,
} from './optimistic-lock';
export { OptimisticLockGuard } from './optimistic-lock.guard';
export { OptimisticLockModule } from './optimistic-lock.module';
