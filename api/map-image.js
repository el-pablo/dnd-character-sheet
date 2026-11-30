/* Map image upload API for the D&D character sheet.
   POST /api/map-image  { action: "upload", dataUrl, name }
     -> { ok, url, blobKey, width, height, bytes, format }
   POST /api/map-image  { action: "delete", blobKey }
     -> { ok }
   Images are stored as PUBLIC blobs under maps/<random-id>.<ext> in
   the same Blob store as the party (Paul's decision, 28 Nov 2026:
   public unlisted links are fine — the random key is the password,
   nobody can list the store). map.json stays private; only the image
   blobs are public.
   Upload shape: the client sends a base64 data URL as JSON, not
   multipart form data — this stack has no multipart parser, and a
   JSON body keeps the route testable with the same readBody helper as
   the other APIs. The client downscales oversized images in the
   browser first (canvas, keeping the aspect ratio) and sends the
   dimensions it measured, so the server only has to check the magic
   bytes and the size. Vercel serverless functions cap request bodies
   at ~4.5 MB, so the server cap here is 3 MB decoded (about 4 MB of
   base64) — a battlemap never needs more once downscaled, and the
   client pre-checks the 8 MB design limit before uploading. */
'use strict';
const { put, del } = require('@vercel/blob');
const lib = require('../lib/blob-store');

const MAX_BYTES = 8 * 1024 * 1024;      // client pre-check: design limit
const MAX_DECODED = 3 * 1024 * 1024;    // server cap: Vercel ~4.5 MB body limit
const MAX_BODY = 6 * 1024 * 1024;
const KEY_PREFIX = 'maps/';

/* Detect the format from the file's magic bytes — never trust the
   extension or the claimed MIME type alone. Returns 'jpeg' | 'png' |
   'webp' | null. */
function detectFormat(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp';
  return null;
}

function randomKey(ext) {
  var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  var id = '';
  for (var i = 0; i < 16; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return KEY_PREFIX + id + '.' + ext;
}

function contentTypeFor(format) {
  return { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[format] || 'application/octet-stream';
}

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const info = lib.blobInfo();
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

  try {
    const raw = await lib.readBody(req, MAX_BODY);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch (e) {
      return res.status(400).json({ error: 'invalid_json' });
    }
    if (!body || typeof body !== 'object') return res.status(400).json({ error: 'invalid_json' });

    if (body.action === 'delete') {
      var key = String(body.blobKey || '');
      if (key.indexOf(KEY_PREFIX) !== 0) return res.status(400).json({ error: 'bad_blob_key' });
      try { await del(key); } catch (e) { /* already gone — deleting is idempotent */ }
      return res.status(200).json({ ok: true, blobConfigured: info.blobConfigured });
    }

    if (body.action !== 'upload') return res.status(400).json({ error: 'expected { action: "upload" | "delete" }' });
    if (!info.blobConfigured) return lib.sendError(res, new Error('Blob store is not configured'), info);

    var dataUrl = String(body.dataUrl || '');
    var m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) return res.status(400).json({ error: 'bad_image', detail: 'expected a JPG, PNG or WebP image as a base64 data URL' });
    var buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_DECODED) {
      return res.status(400).json({ error: 'image_too_big', detail: 'image is ' + Math.round(buf.length / 1024 / 1024 * 10) / 10 + ' MB after downscaling — the upload limit is 3 MB; use a smaller map or paste an image URL instead' });
    }
    if (buf.length > MAX_BYTES) return res.status(400).json({ error: 'image_too_big' });
    var format = detectFormat(buf);
    if (!format) return res.status(400).json({ error: 'bad_image', detail: 'not a JPG, PNG or WebP file' });

    var key = randomKey(format === 'jpeg' ? 'jpg' : format);
    var stored = await put(key, buf, {
      access: 'public',
      addRandomSuffix: false,
      contentType: contentTypeFor(format)
    });
    return res.status(200).json({
      ok: true,
      url: stored.url,
      blobKey: key,
      width: Math.max(0, Math.floor(+body.width || 0)),
      height: Math.max(0, Math.floor(+body.height || 0)),
      bytes: buf.length,
      format: format,
      blobConfigured: info.blobConfigured
    });
  } catch (e) {
    return lib.sendError(res, e, info);
  }
};
