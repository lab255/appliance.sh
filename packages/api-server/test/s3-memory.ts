import { createHash } from 'node:crypto';
import type { S3Client } from '@aws-sdk/client-s3';
import { S3ObjectStore } from '../src/services/s3-object-store';

/**
 * An S3ObjectStore whose client answers from memory, with the conditions
 * S3 applies to a write: `If-None-Match: *` and `If-Match: <etag>`.
 */
export function memoryS3Store(objects = new Map<string, string>()): S3ObjectStore {
  const store = new S3ObjectStore('bucket', 'us-east-1');
  const etag = (body: string) => `"${createHash('md5').update(body).digest('hex')}"`;
  const refuse = (name: string, httpStatusCode: number) =>
    Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });

  (store as unknown as { client: S3Client }).client.middlewareStack.add(
    (_next, context) => async (args) => {
      const input = args.input as unknown as Record<string, string>;
      const key = input.Key!;
      const answer = (output: object) => ({ output: { $metadata: {}, ...output } as never, response: {} });
      await new Promise((done) => setTimeout(done, 1));
      switch (context.commandName) {
        case 'GetObjectCommand': {
          const body = objects.get(key);
          if (body === undefined) throw refuse('NoSuchKey', 404);
          return answer({ Body: { transformToString: async () => body }, ETag: etag(body) });
        }
        case 'PutObjectCommand': {
          const body = objects.get(key);
          if (input.IfNoneMatch === '*' && body !== undefined) throw refuse('PreconditionFailed', 412);
          if (input.IfMatch && (body === undefined || etag(body) !== input.IfMatch)) {
            throw refuse('PreconditionFailed', 412);
          }
          objects.set(key, input.Body!);
          return answer({});
        }
        case 'DeleteObjectCommand':
          objects.delete(key);
          return answer({});
        case 'ListObjectsV2Command':
          return answer({
            Contents: [...objects.keys()].filter((k) => k.startsWith(input.Prefix ?? '')).map((Key) => ({ Key })),
          });
        default:
          throw new Error(`Not answered here: ${context.commandName}`);
      }
    },
    { step: 'initialize' }
  );
  return store;
}
