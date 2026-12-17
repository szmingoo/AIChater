import { CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const signedSeconds = 24 * 60 * 60;

export function openImageStorage() {
  const endpoint = new URL(process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9310');
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/' || endpoint.search || endpoint.hash
      || endpoint.username || endpoint.password) {
    throw new Error('MINIO_ENDPOINT 必须是 MinIO S3 API 的 HTTP 地址。');
  }
  const publicEndpoint = new URL(process.env.MINIO_PUBLIC_ENDPOINT || endpoint.origin);
  if (!['http:', 'https:'].includes(publicEndpoint.protocol) || publicEndpoint.pathname !== '/'
      || publicEndpoint.search || publicEndpoint.hash || publicEndpoint.username || publicEndpoint.password) {
    throw new Error('MINIO_PUBLIC_ENDPOINT 必须是 MinIO S3 API 的 HTTP 地址。');
  }
  const { MINIO_ACCESS_KEY: accessKey, MINIO_SECRET_KEY: secretKey } = process.env;
  if (!accessKey || !secretKey) throw new Error('请在 .env 中配置 MINIO_ACCESS_KEY 和 MINIO_SECRET_KEY。');
  const Bucket = process.env.MINIO_BUCKET || 'aichat-images';
  function createClient(origin) {
    return new S3Client({
      endpoint: origin,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
      maxAttempts: 2,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  const client = createClient(endpoint.origin);
  // 浏览器通过宿主机地址下载图片，签名必须使用对外地址而不是容器内的服务名。
  const signingClient = publicEndpoint.origin === endpoint.origin ? client : createClient(publicEndpoint.origin);
  let bucketCheck;

  function send(command) {
    return client.send(command, { abortSignal: AbortSignal.timeout(12_000) });
  }

  async function checkBucket() {
    try {
      await send(new HeadBucketCommand({ Bucket }));
      return;
    } catch (error) {
      if (error.$metadata?.httpStatusCode !== 404) throw error;
    }
    try {
      await send(new CreateBucketCommand({ Bucket }));
    } catch (error) {
      if (error.name !== 'BucketAlreadyOwnedByYou') throw error;
    }
  }

  function ready() {
    bucketCheck ??= checkBucket().catch((error) => {
      throw new Error(`MinIO 存储桶暂不可用（${Bucket}）。`, { cause: error });
    }).finally(() => { bucketCheck = undefined; });
    return bucketCheck;
  }

  function url(Key, downloadName) {
    const ResponseContentDisposition = downloadName ? `attachment; filename="${downloadName}"` : undefined;
    return getSignedUrl(signingClient, new GetObjectCommand({ Bucket, Key, ResponseContentDisposition }), { expiresIn: signedSeconds });
  }

  return {
    origin: publicEndpoint.origin,
    ready,
    async online() {
      try {
        const response = await fetch(new URL('/minio/health/ready', endpoint), { signal: AbortSignal.timeout(1800) });
        return response.ok;
      } catch {
        return false;
      }
    },
    async put(Key, jpeg) {
      try {
        await send(new PutObjectCommand({ Bucket, Key, Body: jpeg, ContentType: 'image/jpeg' }));
      } catch (error) {
        throw new Error('MinIO 图片保存失败，请检查存储服务后重试。', { cause: error });
      }
    },
    async putBytes(Key, body, contentType = 'application/octet-stream') {
      try {
        await send(new PutObjectCommand({ Bucket, Key, Body: body, ContentType: contentType }));
      } catch (error) {
        throw new Error('MinIO 文件保存失败，请检查存储服务后重试。', { cause: error });
      }
    },
    async readObject(Key, maxBytes = 20 * 1024 * 1024) {
      try {
        const { Body } = await send(new GetObjectCommand({ Bucket, Key }));
        const chunks = [];
        let size = 0;
        for await (const chunk of Body) {
          size += chunk.length;
          if (size > maxBytes) throw new Error('file exceeds the size limit');
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, size);
      } catch (error) {
        throw new Error('无法从 MinIO 读取文件。', { cause: error });
      }
    },
    async get(Key) {
      try {
        const { Body } = await send(new GetObjectCommand({ Bucket, Key }));
        const chunks = [];
        let size = 0;
        for await (const chunk of Body) {
          size += chunk.length;
          if (size > 20 * 1024 * 1024) throw new Error('JPEG exceeds the 20 MB limit');
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, size);
      } catch (error) {
        throw new Error('无法从 MinIO 读取参考原图。', { cause: error });
      }
    },
    remove: (Key) => send(new DeleteObjectCommand({ Bucket, Key })),
    url,
  };
}
