const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DEFAULT_RESERVE_BYTES } = require('./disk-space');

const AUDIO_CHUNK_BYTES = 2 * 1024 * 1024;
const AUDIO_UPLOAD_CAPABILITY = 'resumable-audio-v1';
const AUDIO_FORMATS = new Set(['flac', 'mp3']);
const ID = /^[a-f0-9]{32}$/;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
function audioSignature(format, bytes) {
  if (format === 'flac') return bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'fLaC';
  return bytes.length >= 3 && (bytes.subarray(0, 3).toString('ascii') === 'ID3' || bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
}

function createAudioUploadStore(dataDir, diskSpace) {
  const dir = path.join(dataDir, 'remote', 'audio-staging');
  const working = new Set();
  let pruneAt = 0;
  function filenames(id) {
    if (!ID.test(id)) throw invalid('음성 전송 번호가 올바르지 않습니다.');
    return { journal: path.join(dir, id + '.json'), audio: path.join(dir, id + '.audio') };
  }
  async function exclusively(id, action) {
    const files = filenames(id);
    if (working.has(id)) throw invalid('이 음성 묶음을 저장하고 있습니다. 잠시 후 다시 보냅니다.', 409);
    working.add(id);
    try { return await action(files); }
    finally { working.delete(id); }
  }
  async function read(filename) {
    let stat;
    try { stat = await fs.lstat(filename); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!stat.isFile() || stat.size > 1024) throw invalid('보관한 음성 전송 정보를 확인하지 못했습니다.');
    const value = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (!AUDIO_FORMATS.has(value.format) || !Number.isSafeInteger(value.total) || value.total <= 0
      || !Number.isSafeInteger(value.received) || value.received < 0 || value.received > value.total
      || value.received !== value.total && value.received % AUDIO_CHUNK_BYTES !== 0) {
      throw invalid('보관한 음성 전송 위치를 확인하지 못했습니다.');
    }
    return value;
  }
  async function save(filename, value) {
    const temp = filename + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    let handle;
    try {
      handle = await fs.open(temp, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(value), 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(temp, filename);
    } finally {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
    }
  }
  async function unlink(filename) {
    await fs.unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  async function discard({ audio, journal }) {
    await unlink(audio);
    await unlink(journal);
  }
  async function prune() {
    if (Date.now() < pruneAt) return;
    pruneAt = Date.now() + 60 * 60 * 1000;
    let names;
    try { names = await fs.readdir(dir); } catch (_) { return; }
    for (const filename of names) {
      if (!/^[a-f0-9]{32}\.json$/.test(filename)) continue;
      await exclusively(filename.slice(0, -5), async files => {
        const stat = await fs.lstat(files.journal);
        if (stat.isFile() && stat.mtimeMs < Date.now() - STALE_AFTER_MS) await discard(files);
      }).catch(() => {});
    }
  }

  async function write(id, { format, offset, total }, chunk) {
    if (!AUDIO_FORMATS.has(format) || !Number.isSafeInteger(total) || !Number.isSafeInteger(offset) || offset < 0
      || offset >= total || offset % AUDIO_CHUNK_BYTES !== 0 || chunk.length !== Math.min(AUDIO_CHUNK_BYTES, total - offset)) {
      throw invalid('음성 묶음 크기 또는 위치가 올바르지 않습니다.');
    }
    if (offset === 0 && !audioSignature(format, chunk)) throw invalid('MP3 또는 FLAC 음성만 전송할 수 있습니다.');
    void prune();
    return exclusively(id, async ({ journal, audio }) => {
      let state = await read(journal);
      if (!state) {
        if (offset !== 0) throw invalid('음성의 이전 묶음을 찾지 못했습니다.');
        await diskSpace.assert({ path: dataDir, requiredBytes: total, reserveBytes: DEFAULT_RESERVE_BYTES });
        await fs.mkdir(dir, { recursive: true });
        state = { format, total, received: 0 };
        await save(journal, state);
      }
      if (state.total !== total || state.format !== format || offset > state.received) throw invalid('음성 묶음이 기존 전송과 일치하지 않습니다.');
      // An earlier PUT may have reached disk before its response was lost.
      if (offset < state.received) return state.received;
      const handle = await fs.open(audio, 'a+');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size < state.received) throw invalid('보관한 음성 묶음을 읽지 못했습니다.');
        if (stat.size > state.received) await handle.truncate(state.received);
        await handle.writeFile(chunk);
        await handle.sync();
      } finally { await handle.close(); }
      const received = offset + chunk.length;
      await save(journal, { ...state, received });
      return received;
    });
  }

  async function checked({ journal, audio }, expected) {
    const state = await read(journal);
    if (!state || state.total !== expected || state.received !== expected) throw invalid('전체 음성 묶음의 전송이 끝나지 않았습니다.');
    const stat = await fs.lstat(audio);
    if (!stat.isFile() || stat.size !== expected) throw invalid('보관한 전체 음성 크기를 확인하지 못했습니다.');
    return 'audio.' + state.format;
  }

  return {
    write,
    readyFile: (id, expected) => exclusively(id, files => checked(files, expected)),
    move: (id, expected, destination) => exclusively(id, async files => {
      const filename = await checked(files, expected);
      const target = path.join(destination, filename);
      await fs.rename(files.audio, target);
      await unlink(files.journal).catch(() => {});
      return target;
    }),
    discard: id => exclusively(id, discard),
  };
}

module.exports = { AUDIO_CHUNK_BYTES, AUDIO_UPLOAD_CAPABILITY, audioSignature, createAudioUploadStore };
