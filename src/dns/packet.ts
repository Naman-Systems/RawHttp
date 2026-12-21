// DNS message encode/decode (RFC 1035).
//
// DNS packet layout:
//
//   ┌─────────────────────────────────────────┐
//   │              Header (12 bytes)          │
//   │  ID (2)  Flags (2)  QDCOUNT (2)         │
//   │  ANCOUNT (2)  NSCOUNT (2)  ARCOUNT (2)  │
//   ├─────────────────────────────────────────┤
//   │         Question Section                │
//   │  QNAME (variable)  QTYPE (2)  QCLASS(2) │
//   ├─────────────────────────────────────────┤
//   │         Answer Section (response only)  │
//   │  NAME (variable)  TYPE (2)  CLASS (2)   │
//   │  TTL (4)  RDLENGTH (2)  RDATA (var)     │
//   └─────────────────────────────────────────┘
//
// Header flags (16 bits):
//   QR(1) OPCODE(4) AA(1) TC(1) RD(1)  ← byte 2
//   RA(1) Z(3) RCODE(4)                ← byte 3
//
//   RD = Recursion Desired (we set this to 1 in queries)
//   QR = 0 for query, 1 for response
//
// QNAME encoding: each label is a length byte followed by that many ASCII
// characters.  The name ends with a 0x00 length byte.
// E.g. "example.com" → [0x07,'e','x','a','m','p','l','e',
//                        0x03,'c','o','m', 0x00]
//
// Name compression (pointers):  when the top two bits of a length byte are
// both 1 (i.e. byte & 0xC0 === 0xC0), the remaining 6 bits of that byte
// plus the next byte form a 14-bit offset into the full DNS message where
// the rest of the name can be found.  This lets later RRs reuse the name
// bytes from the question section.

export interface ARecord {
  ip: string;   // e.g. "93.184.216.34"
  ttl: number;  // seconds
}

export interface DnsResponse {
  id: number;        // echoed transaction ID
  records: ARecord[];
}

export function buildQuery(hostname: string, txId: number): Buffer {
  // 12-byte header: ID(2) | flags(2) | QDCOUNT(2) | zeros(6)
  // flags = 0x0100: QR=0 (query), RD=1 (recursion desired), everything else 0
  const header = Buffer.alloc(12, 0);
  header.writeUInt16BE(txId, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4); // one question

  const qname = encodeQname(hostname);

  // QTYPE=1 (A), QCLASS=1 (IN)
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(1, 0);
  tail.writeUInt16BE(1, 2);

  return Buffer.concat([header, qname, tail]);
}

// Throws on non-zero RCODE (NXDOMAIN, server failure, etc.)
export function parseResponse(buf: Buffer): DnsResponse {
  if (buf.length < 12) {
    throw new Error(`DNS response too short: ${buf.length} bytes`);
  }

  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const rcode = flags & 0x000f; // low 4 bits of the flags word

  if (rcode !== 0) {
    const rcodeLabel: Record<number, string> = {
      1: 'Format error',
      2: 'Server failure',
      3: 'Name not found (NXDOMAIN)',
      4: 'Not implemented',
      5: 'Refused',
    };
    throw new Error(`DNS error RCODE ${rcode}: ${rcodeLabel[rcode] ?? 'unknown'}`);
  }

  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);

  let offset = 12; // byte 12 is where the question section starts

  // Skip past the question section
  for (let i = 0; i < qdcount; i++) {
    const { bytesConsumed } = readName(buf, offset);
    offset += bytesConsumed;
    offset += 4; // QTYPE (2) + QCLASS (2)
  }

  const records: ARecord[] = [];

  for (let i = 0; i < ancount; i++) {
    if (offset >= buf.length) break;

    const { bytesConsumed } = readName(buf, offset);
    offset += bytesConsumed;

    if (offset + 10 > buf.length) break;

    const type = buf.readUInt16BE(offset);
    const ttl = buf.readUInt32BE(offset + 4);
    const rdlength = buf.readUInt16BE(offset + 8);
    offset += 10; // TYPE(2) + CLASS(2) + TTL(4) + RDLENGTH(2)

    if (type === 1 && rdlength === 4 && offset + 4 <= buf.length) {
      // A record RDATA is four octets of IPv4 address
      const ip = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
      records.push({ ip, ttl });
    }

    offset += rdlength;
  }

  return { id, records };
}

// "example.com" → [0x07, e,x,a,m,p,l,e, 0x03, c,o,m, 0x00]
function encodeQname(hostname: string): Buffer {
  const parts = hostname.split('.');
  const chunks: Buffer[] = [];

  for (const label of parts) {
    if (label.length === 0) continue;
    const labelBuf = Buffer.from(label, 'ascii');
    const lenBuf = Buffer.alloc(1);
    lenBuf[0] = labelBuf.length;
    chunks.push(lenBuf, labelBuf);
  }

  chunks.push(Buffer.alloc(1, 0)); // Terminating zero-length label
  return Buffer.concat(chunks);
}

// Read a DNS name starting at offset, following compression pointers if present.
// bytesConsumed counts only the bytes at the original position (a pointer is 2 bytes,
// regardless of where it points — we stop counting once we follow one).
function readName(packet: Buffer, offset: number): { name: string; bytesConsumed: number } {
  const labels: string[] = [];
  let i = offset;
  let consumed = -1;
  const visitedPointers = new Set<number>();

  while (i < packet.length) {
    const len = packet[i];

    if (len === 0) {
      // End-of-name sentinel
      if (consumed === -1) consumed = i - offset + 1; // include the 0x00
      return { name: labels.join('.'), bytesConsumed: consumed };
    }

    if ((len & 0xc0) === 0xc0) {
      // Compression pointer: top 2 bits are 11, remaining 14 bits are the target offset.
      // The pointer is always exactly 2 bytes at the current position.
      if (i + 1 >= packet.length) throw new Error('Truncated DNS compression pointer');
      if (consumed === -1) consumed = i - offset + 2;
      const ptr = ((len & 0x3f) << 8) | packet[i + 1];
      if (ptr >= packet.length || visitedPointers.has(ptr)) {
        throw new Error('Invalid DNS compression pointer');
      }
      visitedPointers.add(ptr);
      i = ptr;
      continue;
    }

    if ((len & 0xc0) !== 0) throw new Error('Invalid DNS label length');
    i++;
    if (i + len > packet.length) throw new Error('Truncated DNS label');
    labels.push(packet.slice(i, i + len).toString('ascii'));
    i += len;
  }

  throw new Error('Unterminated DNS name');
}
