import { CreateBucketCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

function hasErrorName(error: unknown, name: string) {
  return error instanceof Error && error.name === name;
}

export function createObjectStorage({
  bucket,
  endpoint,
  region,
  credentials,
  createBucket = false,
}: {
  bucket: string;
  endpoint?: string;
  region: string;
  credentials?: { accessKeyId: string; secretAccessKey: string };
  createBucket?: boolean;
}) {
  const client = new S3Client({
    region,
    endpoint,
    credentials,
    forcePathStyle: Boolean(endpoint),
    maxAttempts: 1,
  });
  let creatingBucket: Promise<unknown> | undefined;

  async function putIfMissing(key: string, body: Buffer) {
    try {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: 'application/json',
        IfNoneMatch: '*',
      }), { abortSignal: AbortSignal.timeout(3_000) });
    } catch (error) {
      if (!hasErrorName(error, 'PreconditionFailed')) throw error;
    }
  }

  return {
    bucket,
    async get(payloadBucket: string, key: string) {
      const result = await client.send(
        new GetObjectCommand({ Bucket: payloadBucket, Key: key }),
        { abortSignal: AbortSignal.timeout(3_000) },
      );
      if (!result.Body) throw new Error('Trace object has no body.');
      return Buffer.from(await result.Body.transformToByteArray());
    },
    async put(key: string, body: Buffer) {
      try {
        await putIfMissing(key, body);
      } catch (error) {
        if (!createBucket || !hasErrorName(error, 'NoSuchBucket')) throw error;
        creatingBucket ??= client.send(new CreateBucketCommand({ Bucket: bucket }), {
          abortSignal: AbortSignal.timeout(3_000),
        }).catch((creationError: unknown) => {
          if (!hasErrorName(creationError, 'BucketAlreadyOwnedByYou')) throw creationError;
        }).finally(() => { creatingBucket = undefined; });
        await creatingBucket;
        await putIfMissing(key, body);
      }
    },
    close: () => client.destroy(),
  };
}
