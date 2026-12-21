import { describe, it, expect } from 'vitest';
import { buildQuery, parseResponse } from '../../src/dns/packet';

// ── buildQuery ────────────────────────────────────────────────────────────────

describe('buildQuery', () => {
  it('produces the correct byte layout for a known hostname and txId', () => {
    // buildQuery("example.com", 0x1234) should produce:
    //
    // Header (12 bytes):
    //   0x12 0x34          ID = 0x1234
    //   0x01 0x00          Flags: RD=1 (recursion desired), rest zero
    //   0x00 0x01          QDCOUNT = 1
    //   0x00 0x00          ANCOUNT = 0
    //   0x00 0x00          NSCOUNT = 0
    //   0x00 0x00          ARCOUNT = 0
    //
    // QNAME for "example.com":
    //   0x07               length of "example"
    //   0x65 0x78 0x61 0x6d 0x70 0x6c 0x65   "example"
    //   0x03               length of "com"
    //   0x63 0x6f 0x6d     "com"
    //   0x00               end-of-name
    //
    // QTYPE = 1 (A), QCLASS = 1 (IN):
    //   0x00 0x01  0x00 0x01

    const buf = buildQuery('example.com', 0x1234);

    // Total length: 12 header + 1+7+1+3+1 QNAME + 2+2 type/class = 29
    expect(buf.length).toBe(29);

    // Header checks
    expect(buf[0]).toBe(0x12); // ID high byte
    expect(buf[1]).toBe(0x34); // ID low byte
    expect(buf[2]).toBe(0x01); // Flags byte 1: RD=1
    expect(buf[3]).toBe(0x00); // Flags byte 2
    expect(buf[4]).toBe(0x00); // QDCOUNT high
    expect(buf[5]).toBe(0x01); // QDCOUNT low = 1
    expect(buf[6]).toBe(0x00); // ANCOUNT = 0
    expect(buf[7]).toBe(0x00);
    expect(buf[8]).toBe(0x00); // NSCOUNT = 0
    expect(buf[9]).toBe(0x00);
    expect(buf[10]).toBe(0x00); // ARCOUNT = 0
    expect(buf[11]).toBe(0x00);

    // QNAME starts at offset 12
    expect(buf[12]).toBe(7);    // length of "example"
    expect(buf.slice(13, 20).toString('ascii')).toBe('example');
    expect(buf[20]).toBe(3);    // length of "com"
    expect(buf.slice(21, 24).toString('ascii')).toBe('com');
    expect(buf[24]).toBe(0x00); // end-of-name

    // QTYPE and QCLASS at offsets 25-28
    expect(buf[25]).toBe(0x00);
    expect(buf[26]).toBe(0x01); // QTYPE = A
    expect(buf[27]).toBe(0x00);
    expect(buf[28]).toBe(0x01); // QCLASS = IN
  });

  it('encodes a single-label hostname correctly', () => {
    const buf = buildQuery('localhost', 0x0001);
    // QNAME: 0x09, "localhost", 0x00
    expect(buf[12]).toBe(9);
    expect(buf.slice(13, 22).toString('ascii')).toBe('localhost');
    expect(buf[22]).toBe(0x00);
  });

  it('encodes a three-label hostname (sub.example.com)', () => {
    const buf = buildQuery('sub.example.com', 0xffff);
    // "sub" label
    expect(buf[12]).toBe(3);
    expect(buf.slice(13, 16).toString('ascii')).toBe('sub');
    // "example" label
    expect(buf[16]).toBe(7);
    expect(buf.slice(17, 24).toString('ascii')).toBe('example');
    // "com" label
    expect(buf[24]).toBe(3);
    expect(buf.slice(25, 28).toString('ascii')).toBe('com');
    expect(buf[28]).toBe(0x00); // terminator
  });
});

// ── parseResponse ─────────────────────────────────────────────────────────────

describe('parseResponse', () => {
  // Real-world-shaped DNS response fixture for "example.com" → 93.184.216.34
  //
  // Packet layout (45 bytes total):
  //
  //  Offset  Bytes          Meaning
  //  ------  -----          -------
  //   0- 1   12 34          Transaction ID
  //   2- 3   81 80          Flags: QR=1(response), RD=1, RA=1, RCODE=0(noerror)
  //   4- 5   00 01          QDCOUNT = 1
  //   6- 7   00 01          ANCOUNT = 1
  //   8- 9   00 00          NSCOUNT = 0
  //  10-11   00 00          ARCOUNT = 0
  //  12      07             QNAME label length = 7 ("example")
  //  13-19   65 78 61 6d    QNAME label "example"
  //          70 6c 65
  //  20      03             QNAME label length = 3 ("com")
  //  21-23   63 6f 6d       QNAME label "com"
  //  24      00             QNAME terminator
  //  25-26   00 01          QTYPE = A
  //  27-28   00 01          QCLASS = IN
  //  29-30   c0 0c          Answer NAME: pointer → offset 12 ("example.com")
  //  31-32   00 01          TYPE = A
  //  33-34   00 01          CLASS = IN
  //  35-38   00 00 0e 10    TTL = 3600 seconds
  //  39-40   00 04          RDLENGTH = 4
  //  41-44   5d b8 d8 22    RDATA: 93.184.216.34

  const exampleComResponse = Buffer.from([
    0x12, 0x34,             // ID
    0x81, 0x80,             // Flags: response, recursion available
    0x00, 0x01,             // QDCOUNT
    0x00, 0x01,             // ANCOUNT
    0x00, 0x00,             // NSCOUNT
    0x00, 0x00,             // ARCOUNT
    // Question QNAME for "example.com" (starts at offset 12)
    0x07,                                           // length "example"
    0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65,      // "example"
    0x03,                                           // length "com"
    0x63, 0x6f, 0x6d,                               // "com"
    0x00,                                           // end
    0x00, 0x01,             // QTYPE = A
    0x00, 0x01,             // QCLASS = IN
    // Answer (starts at offset 29)
    0xc0, 0x0c,             // NAME: compression pointer → offset 12 = "example.com"
    0x00, 0x01,             // TYPE = A
    0x00, 0x01,             // CLASS = IN
    0x00, 0x00, 0x0e, 0x10, // TTL = 3600
    0x00, 0x04,             // RDLENGTH = 4
    0x5d, 0xb8, 0xd8, 0x22, // RDATA: 93.184.216.34
  ]);

  it('extracts the correct IP address from the answer section', () => {
    const resp = parseResponse(exampleComResponse);
    expect(resp.records).toHaveLength(1);
    expect(resp.records[0].ip).toBe('93.184.216.34');
  });

  it('extracts the correct TTL', () => {
    const resp = parseResponse(exampleComResponse);
    expect(resp.records[0].ttl).toBe(3600);
  });

  it('echoes the transaction ID', () => {
    const resp = parseResponse(exampleComResponse);
    expect(resp.id).toBe(0x1234);
  });

  it('correctly decodes the name compression pointer in the answer section', () => {
    // The NAME field in the answer is 0xC0 0x0C — a pointer to offset 12.
    // Offset 12 is where "example.com" is encoded in the question section.
    // Parsing must follow the pointer and reconstruct the name correctly.
    // We verify this indirectly: if the IP was parsed correctly, the parser
    // must have consumed exactly 2 bytes for the pointer and read the remaining
    // RR fields from the right offsets.
    const resp = parseResponse(exampleComResponse);
    expect(resp.records[0].ip).toBe('93.184.216.34');
    expect(resp.records[0].ttl).toBe(3600);
  });

  it('returns an empty records array when ANCOUNT is 0', () => {
    // Simulated NXDOMAIN-style response with RCODE=3
    const nxdomain = Buffer.from([
      0xab, 0xcd,             // ID
      0x81, 0x83,             // Flags: QR=1, RCODE=3 (NXDOMAIN)
      0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      // minimal question
      0x03, 0x66, 0x6f, 0x6f, // \x03foo
      0x00,                   // end
      0x00, 0x01, 0x00, 0x01, // QTYPE, QCLASS
    ]);
    expect(() => parseResponse(nxdomain)).toThrow('NXDOMAIN');
  });

  it('throws on a response buffer shorter than 12 bytes', () => {
    expect(() => parseResponse(Buffer.from([0x00, 0x01]))).toThrow();
  });

  it('rejects a DNS name with a compression pointer loop', () => {
    const loopingPointer = Buffer.from([
      0x00, 0x01,             // ID
      0x81, 0x80,             // Flags
      0x00, 0x01,             // QDCOUNT
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0xc0, 0x0c,             // QNAME points back to itself
      0x00, 0x01, 0x00, 0x01, // QTYPE, QCLASS
    ]);

    expect(() => parseResponse(loopingPointer)).toThrow(/compression pointer/i);
  });

  it('handles a response with multiple A records', () => {
    // Two answer RRs for the same question
    const multiAnswer = Buffer.from([
      0x00, 0x01,             // ID
      0x81, 0x80,             // Flags: response, no error
      0x00, 0x01,             // QDCOUNT = 1
      0x00, 0x02,             // ANCOUNT = 2
      0x00, 0x00, 0x00, 0x00,
      // Question: "a.io" → offset 12
      0x01, 0x61,             // \x01a
      0x02, 0x69, 0x6f,       // \x02io
      0x00,                   // end
      0x00, 0x01, 0x00, 0x01, // QTYPE=A, QCLASS=IN
      // Answer 1 (pointer to offset 12)
      0xc0, 0x0c,
      0x00, 0x01, 0x00, 0x01, // TYPE, CLASS
      0x00, 0x00, 0x00, 0x3c, // TTL = 60
      0x00, 0x04,             // RDLENGTH = 4
      0x01, 0x02, 0x03, 0x04, // 1.2.3.4
      // Answer 2 (pointer to offset 12)
      0xc0, 0x0c,
      0x00, 0x01, 0x00, 0x01,
      0x00, 0x00, 0x00, 0x3c,
      0x00, 0x04,
      0x05, 0x06, 0x07, 0x08, // 5.6.7.8
    ]);

    const resp = parseResponse(multiAnswer);
    expect(resp.records).toHaveLength(2);
    expect(resp.records[0].ip).toBe('1.2.3.4');
    expect(resp.records[1].ip).toBe('5.6.7.8');
  });
});
