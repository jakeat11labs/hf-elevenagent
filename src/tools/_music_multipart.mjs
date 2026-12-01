// A minimal multipart/mixed parser for the ElevenLabs Music "detailed" response:
// one JSON part (composition plan, song metadata, optional word timestamps)
// and one audio part. Zero dependencies; works on a Buffer.

// The boundary from a Content-Type header, or null.
export function boundaryOf(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ""));
  return m ? (m[1] || m[2]) : null;
}

// Split a multipart body into [{ headers: { lowercased: value }, body: Buffer }].
export function parseMultipart(buf, boundary) {
  if (!Buffer.isBuffer(buf) || !boundary) throw new Error("multipart: missing body or boundary");
  const delim = Buffer.from("--" + boundary);
  const parts = [];
  let pos = buf.indexOf(delim);
  if (pos < 0) throw new Error("multipart: boundary not found in body");
  while (pos >= 0) {
    let start = pos + delim.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // closing "--boundary--"
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    else if (buf[start] === 0x0a) start += 1;
    const next = buf.indexOf(delim, start);
    if (next < 0) throw new Error("multipart: unterminated part");
    // The part ends with the line break that precedes the next delimiter.
    let end = next;
    if (buf[end - 1] === 0x0a) end--;
    if (buf[end - 1] === 0x0d) end--;
    const part = buf.subarray(start, end);
    let sep = part.indexOf("\r\n\r\n"), skip = 4;
    if (sep < 0) { sep = part.indexOf("\n\n"); skip = 2; }
    const headers = {};
    const head = sep < 0 ? "" : part.subarray(0, sep).toString("latin1");
    for (const line of head.split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    parts.push({ headers, body: sep < 0 ? part : part.subarray(sep + skip) });
    pos = next;
  }
  return parts;
}

// The detailed response as { json, audio }: the first JSON part parsed, the
// first audio part's bytes. Throws when either is missing.
export function parseDetailed(buf, contentType) {
  const parts = parseMultipart(buf, boundaryOf(contentType));
  const jsonPart = parts.find((p) => /json/i.test(p.headers["content-type"] || ""));
  const audioPart = parts.find((p) => /^audio\//i.test(p.headers["content-type"] || "") || /filename=/i.test(p.headers["content-disposition"] || ""));
  if (!audioPart || !audioPart.body.length) throw new Error("ElevenLabs returned no audio in the music response.");
  let json = {};
  if (jsonPart) { try { json = JSON.parse(jsonPart.body.toString("utf8")); } catch { json = {}; } }
  return { json, audio: audioPart.body };
}
