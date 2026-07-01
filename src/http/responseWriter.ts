// HTTP/1.1 response wire format:
//   HTTP/1.1 <status> <phrase>\r\n
//   Header: value\r\n
//   \r\n
//   <body bytes>

const STATUS_PHRASES: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  413: 'Content Too Large',
  431: 'Request Header Fields Too Large',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

// Content-Length is always derived from the actual body to prevent mismatches.
export function buildResponse(
  status: number,
  headers: Record<string, string>,
  body: Buffer,
): Buffer {
  const phrase = STATUS_PHRASES[status] ?? 'Unknown';
  const mergedHeaders: Record<string, string> = {
    ...headers,
    // Content-Length must always match the actual body, so set it last
    'Content-Length': body.length.toString(),
  };

  let head = `HTTP/1.1 ${status} ${phrase}\r\n`;
  for (const [name, value] of Object.entries(mergedHeaders)) {
    head += `${name}: ${value}\r\n`;
  }
  head += '\r\n';

  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

export function buildErrorResponse(status: number): Buffer {
  const phrase = STATUS_PHRASES[status] ?? 'Error';
  const body = Buffer.from(`${status} ${phrase}\r\n`, 'utf8');
  return buildResponse(status, { 'Content-Type': 'text/plain', 'Connection': 'close' }, body);
}
