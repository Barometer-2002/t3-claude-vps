// Keeps Windows copies of VPS transcripts so local hooks (memory savers and the like) can
// read the file named by transcript_path. Each call appends only the bytes added since the
// last one; a transcript that shrank is fetched again from the start.
import fs from 'node:fs/promises';
import path from 'node:path';

export function createTranscriptMirror({ dir, readChunk }) {
  const relatives = new Map();
  const queues = new Map();

  async function sync(remotePath) {
    let { relative, fileId } = relatives.get(remotePath) ?? {};
    let local = relative && path.join(dir, ...relative.split('/'));
    let have = local ? await fs.stat(local).then(stat => stat.size, () => 0) : 0;
    for (;;) {
      const chunk = await readChunk(remotePath, have, fileId);
      if (!relative) {
        if (typeof chunk.relative !== 'string' || !chunk.relative.endsWith('.jsonl') || chunk.relative.split('/').some(part =>
          !part || part === '.' || part === '..' || /[\\:*?"<>|\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?:\.|$)/i.test(part))) {
          throw new Error('Relay returned an invalid transcript path');
        }
        relative = chunk.relative;
        local = path.join(dir, ...relative.split('/'));
        have = await fs.stat(local).then(stat => stat.size, () => 0);
        if (have > 0) continue;
      }
      if (chunk.relative !== relative || !Number.isSafeInteger(chunk.size) || chunk.size < 0
          || (chunk.offset !== have && chunk.offset !== 0)) throw new Error('Relay returned an invalid transcript range');
      const bytes = Buffer.from(chunk.base64 ?? '', 'base64');
      const end = chunk.offset + bytes.length;
      if (end > chunk.size || (end < chunk.size && !bytes.length)) throw new Error('Relay returned an incomplete transcript range');
      await fs.mkdir(path.dirname(local), { recursive: true });
      if (chunk.offset === 0) await fs.writeFile(local, bytes, { mode: 0o600 });
      else if (bytes.length) await fs.appendFile(local, bytes);
      have = end;
      fileId = chunk.fileId;
      relatives.set(remotePath, { relative, fileId });
      if (have === chunk.size) return local;
    }
  }

  return {
    localize(remotePath) {
      const previous = queues.get(remotePath) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(() => sync(remotePath)).finally(() => {
        if (queues.get(remotePath) === next) queues.delete(remotePath);
      });
      queues.set(remotePath, next);
      return next;
    },
  };
}
