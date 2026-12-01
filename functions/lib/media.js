'use strict';
const os = require('os'), path = require('path'), fs = require('fs/promises');
const { execFile } = require('child_process');
const { promisify } = require('util');
const run = promisify(execFile);

// Join uploaded chunks into one object (GCS compose = 32 sources max, so chain it).
async function composeClip(bucket, prefix) {
  const [files] = await bucket.getFiles({ prefix: prefix + '/chunk_' });
  files.sort((a, b) => a.name.localeCompare(b.name));
  if (!files.length) throw new Error('no chunks for ' + prefix);
  const ext = files[0].name.endsWith('.mp4') ? 'mp4' : 'webm';
  const dest = bucket.file(`${prefix}/full.${ext}`);
  const contentType = ext === 'mp4' ? 'video/mp4' : 'video/webm';
  if (files.length === 1) { await files[0].copy(dest); return { file: dest, ext, contentType }; }
  let acc = files.slice(0, 32);
  await bucket.combine(acc, dest, { contentType });
  for (let i = 32; i < files.length; i += 31) await bucket.combine([dest, ...files.slice(i, i + 31)], dest, { contentType });
  return { file: dest, ext, contentType };
}

// MediaRecorder output has no duration/seek index; a stream-copy remux adds it so reviewers can jump to timestamps.
async function remux(bucket, prefix, ext, contentType) {
  let ffmpeg; try { ffmpeg = require('ffmpeg-static'); } catch { return; }
  if (!ffmpeg) return;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rx-'));
  const inp = path.join(dir, 'in.' + ext), out = path.join(dir, 'out.' + ext);
  try {
    await bucket.file(`${prefix}/full.${ext}`).download({ destination: inp });
    const args = ['-y', '-v', 'error', '-i', inp, '-c', 'copy', ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []), out];
    await run(ffmpeg, args, { timeout: 120000 });
    await bucket.upload(out, { destination: `${prefix}/full.${ext}`, contentType, resumable: false });
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
module.exports = { composeClip, remux };
