import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { PassThrough } from 'stream';
import type { Express } from 'express';

export interface InProcessResponse {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
  text: string;
}

/**
 * Dispatches an HTTP request directly through an Express app in-memory
 * without opening a TCP socket (works inside restricted sandboxes).
 */
export async function invokeExpressApp(
  app: Express,
  opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer | FormData;
    remoteAddress?: string;
  }
): Promise<InProcessResponse> {
  const headersObj: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers || {})) {
    headersObj[k.toLowerCase()] = v;
  }

  let rawBody: Buffer = Buffer.alloc(0);
  if (opts.body instanceof FormData) {
    // Let standard Fetch Request serialize multipart/form-data boundary & body cleanly
    const serialized = new Request('http://localhost' + opts.path, {
      method: opts.method,
      body: opts.body,
    });
    const contentType = serialized.headers.get('content-type');
    if (contentType) headersObj['content-type'] = contentType;
    rawBody = Buffer.from(await serialized.arrayBuffer());
    headersObj['content-length'] = String(rawBody.length);
  } else if (typeof opts.body === 'string') {
    rawBody = Buffer.from(opts.body, 'utf8');
    if (!headersObj['content-length']) {
      headersObj['content-length'] = String(rawBody.length);
    }
  } else if (Buffer.isBuffer(opts.body)) {
    rawBody = opts.body;
    if (!headersObj['content-length']) {
      headersObj['content-length'] = String(rawBody.length);
    }
  }

  const socket = new PassThrough() as unknown as Socket;
  Object.defineProperty(socket, 'remoteAddress', {
    value: opts.remoteAddress || '127.0.0.1',
    configurable: true,
  });

  const req = new IncomingMessage(socket);
  req.method = opts.method.toUpperCase();
  req.url = opts.path;
  req.headers = headersObj;

  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  res.write = ((chunk: unknown, encoding?: BufferEncoding, cb?: () => void) => {
    if (chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding));
    }
    return origWrite(chunk as string, encoding as BufferEncoding, cb);
  }) as typeof res.write;

  return new Promise<InProcessResponse>((resolve, reject) => {
    res.end = ((chunk?: unknown, encoding?: BufferEncoding, cb?: () => void) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding));
      }
      const result = origEnd(chunk as string, encoding as BufferEncoding, cb);
      const text = Buffer.concat(chunks).toString('utf8');
      const outHeaders = new Headers();
      for (const [k, v] of Object.entries(res.getHeaders())) {
        if (Array.isArray(v)) {
          v.forEach((item) => outHeaders.append(k, String(item)));
        } else if (v !== undefined) {
          outHeaders.set(k, String(v));
        }
      }
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      resolve({
        status: res.statusCode,
        headers: outHeaders,
        body: parsed,
        text,
      });
      return result;
    }) as typeof res.end;

    res.on('error', reject);
    app(req, res);

    setImmediate(() => {
      if (rawBody.length > 0) {
        req.push(rawBody);
      }
      req.complete = true;
      req.push(null);
    });
  });
}
