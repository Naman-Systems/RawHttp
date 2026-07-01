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
  // Resolved IPv4 address, e.g. "93.184.216.34"
  ip: string;
  // Time-to-live in seconds from the response
  ttl: number;
}

export interface DnsResponse {
  // Transaction ID echoed from the query
  id: number;
  // All A records found in the answer section
  records: ARecord[];
}

// Build a DNS A-record query for hostname with the given transaction ID.
// Returns a Buffer ready to be sent over UDP.
export function buildQuery(hostname: string, txId: number): Buffer {
  // Header: 12 bytes
  //   Offset 0-1: ID
  //   Offset 2-3: Flags = 0x0100 (QR=0, OPCODE=0000, AA=0, TC=0, RD=1, RA=0, Z=000, RCODE=0000)
  //   Offset 4-5: QDCOUNT = 1
  //   Offset 6-7: ANCOUNT = 0
  //   Offset 8-9: NSCOUNT = 0
  //   Offset 10-11: ARCOUNT = 0
  const header = Buffer.alloc(12, 0);
  header.writeUInt16BE(txId, 0);   // ID
  header.writeUInt16BE(0x0100, 2); // Flags: recursion desired
  header.writeUInt16BE(1, 4);      // QDCOUNT = 1

  // QNAME: encode "example.com" → \x07example\x03com\x00
  const qname = encodeQname(hostname);

  // Question tail: QTYPE = 1 (A record), QCLASS = 1 (IN internet)
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(1, 0); // QTYPE  = A
  tail.writeUInt16BE(1, 2); // QCLASS = IN

  return Buffer.concat([header, qname, tail]);
}

// Parse a DNS response buffer and return all A records in the answer section.
// Throws if the response contains a non-zero RCODE (e.g. NXDOMAIN).
export function parseResponse(buf: Buffer): DnsResponse {
  if (buf.length < 12) {
    throw new Error(`DNS response too short: ${buf.length} bytes`);
  }

  const id = buf.readUInt16BE(0); // Transaction ID (bytes 0-1)

  // Flags (bytes 2-3)
  // RCODE occupies the low 4 bits of byte 3
  const flags = buf.readUInt16BE(2);
  const rcode = flags & 0x000f;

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

  const qdcount = buf.readUInt16BE(4); // Number of questions
  const ancount = buf.readUInt16BE(6); // Number of answers

  let offset = 12; // Start of question section

  // Skip the question section (QDCOUNT entries)
  for (let i = 0; i < qdcount; i++) {
    const { bytesConsumed } = readName(buf, offset);
    offset += bytesConsumed;
    offset += 4; // QTYPE (2) + QCLASS (2)
  }

  const records: ARecord[] = [];

  // Parse answer section (ANCOUNT resource records)
  for (let i = 0; i < ancount; i++) {
    if (offset >= buf.length) break;

    // NAME field in an RR can be a compression pointer
    const { bytesConsumed } = readName(buf, offset);
    offset += bytesConsumed;

    if (offset + 10 > buf.length) break; // Truncated RR

    const type = buf.readUInt16BE(offset);       // Record type (A = 1)
    // class at offset + 2 (we don't need it for A records)
    const ttl = buf.readUInt32BE(offset + 4);    // TTL in seconds
    const rdlength = buf.readUInt16BE(offset + 8); // Length of RDATA
    offset += 10; // TYPE(2) + CLASS(2) + TTL(4) + RDLENGTH(2)

    if (type === 1 && rdlength === 4) {
      // A record: RDATA is a 4-byte IPv4 address
      if (offset + 4 <= buf.length) {
        const ip = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
        records.push({ ip, ttl });
      }
    }

    offset += rdlength;
  }

  return { id, records };
}

// Encode a hostname into DNS QNAME wire format.
// "example.com" → Buffer[ 0x07, ...example, 0x03, ...com, 0x00 ]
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

// Read a DNS name from packet starting at offset.
// Handles compression pointers (top 2 bits of length byte = 0b11).
// Returns the name as a string and the number of bytes consumed in the
// original stream (pointer counts as 2 bytes regardless of where it points).
function readName(packet: Buffer, offset: number): { name: string; bytesConsumed: number } {
  const labels: string[] = [];
  let i = offset;
  // Track how many bytes in the original stream were consumed.
  // Once we follow a pointer we stop counting (pointer is exactly 2 bytes).
  let consumed = -1;

  while (i < packet.length) {
    const len = packet[i];

    if (len === 0) {
      // End-of-name sentinel
      if (consumed === -1) consumed = i - offset + 1; // include the 0x00
      break;
    }

    if ((len & 0xc0) === 0xc0) {
      // Compression pointer: next byte is the low 8 bits of the target offset
      if (i + 1 >= packet.length) break;
      if (consumed === -1) consumed = i - offset + 2; // pointer is 2 bytes
      // Combine the low 6 bits of len with the next byte to form the offset
      const ptr = ((len & 0x3f) << 8) | packet[i + 1];
      i = ptr; // follow the pointer
      continue;
    }

    // Regular label: len bytes of ASCII text follow
    i++;
    if (i + len > packet.length) break;
    labels.push(packet.slice(i, i + len).toString('ascii'));
    i += len;
  }

  if (consumed === -1) consumed = i - offset;
  return { name: labels.join('.'), bytesConsumed: consumed };
}
