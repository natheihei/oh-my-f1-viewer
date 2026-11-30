/**
 * Re-exports the shared R2/S3 and local-filesystem object store sinks from `@omfv/r2`.
 */
export {
  FatalStorageError,
  PreconditionFailedError,
  createFsObjectStore,
  createS3ObjectStore,
  normalizeStrongEtag,
  signS3Request,
  type ObjectStore,
  type PutObjectOptions,
  type S3ObjectStoreOptions,
  type StoredObject,
} from '@omfv/r2';
