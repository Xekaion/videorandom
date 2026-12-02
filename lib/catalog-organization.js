const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');

const ID = /^[a-f0-9]{16,64}$/;
const KEY = /^[a-f0-9]{64}$/;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_FOLDERS = 200;

function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function folderName(value) {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) throw invalid('폴더 이름을 1~60자로 입력해 주세요.');
  return name;
}

function createCatalogOrganization(dataDir, io = fs) {
  const filename = path.join(dataDir, 'catalog-organization.json');
  let state = { revision: 0, folders: new Map(), assignments: new Map(), trash: new Map() };
  let hidden = new Set(), loadError = '';
  const ready = (async () => {
    try {
      const stat = await io.lstat(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw new Error('Invalid organization file');
      const saved = JSON.parse(await io.readFile(filename, 'utf8'));
      if (saved.schemaVersion !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 0
        || !Array.isArray(saved.folders) || saved.folders.length > MAX_FOLDERS || !Array.isArray(saved.assignments) || !Array.isArray(saved.trash)) throw new Error('Invalid organization data');
      const folders = new Map(), assignments = new Map(), trash = new Map(), ids = new Set();
      for (const folder of saved.folders) {
        if (!folder || typeof folder.id !== 'string' || !ID.test(folder.id) || folders.has(folder.id)
          || folderName(folder.name) !== folder.name) throw new Error('Invalid folder');
        folders.set(folder.id, { id: folder.id, name: folder.name });
      }
      for (const pair of saved.assignments) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !KEY.test(pair[0])
          || !folders.has(pair[1]) || assignments.has(pair[0])) throw new Error('Invalid assignment');
        assignments.set(...pair);
      }
      for (const entry of saved.trash) {
        if (!entry || typeof entry.id !== 'string' || !ID.test(entry.id) || trash.has(entry.id)
          || typeof entry.name !== 'string' || entry.name.length > 1024 || !Number.isFinite(Date.parse(entry.deletedAt))
          || !Array.isArray(entry.recordIds) || !entry.recordIds.length) throw new Error('Invalid trash entry');
        for (const id of entry.recordIds) {
          if (typeof id !== 'string' || !ID.test(id) || ids.has(id)) throw new Error('Invalid hidden result');
          ids.add(id);
        }
        trash.set(entry.id, entry);
      }
      state = { revision: saved.revision, folders, assignments, trash };
      hidden = ids;
    } catch (error) {
      if (error.code !== 'ENOENT') loadError = '저장된 폴더와 휴지통을 읽지 못했습니다. 관리 기록을 변경하기 전에 저장 폴더를 확인해 주세요.';
    }
  })();

  const hash = key => crypto.createHash('sha256').update(key).digest('hex');
  const snapshot = () => ({ revision: state.revision, folders: [...state.folders.values()], trashCount: state.trash.size,
    ...(loadError ? { error: loadError } : {}) });
  function assertWritable() {
    if (loadError) throw invalid(loadError, 503);
  }

  // The service serializes these operations with its own analysis mutations.
  // Persist the entire change first, including each ID in a batch deletion.
  async function save(next, nextHidden = hidden) {
    assertWritable();
    const revision = state.revision + 1;
    const serialized = JSON.stringify({ schemaVersion: 1, revision, folders: [...next.folders.values()],
      assignments: [...next.assignments], trash: [...next.trash.values()] });
    if (Buffer.byteLength(serialized) > MAX_BYTES) throw invalid('폴더 및 휴지통 저장 한도에 도달했습니다.', 409);
    const temporary = filename + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    let handle;
    try {
      handle = await io.open(temporary, 'wx', 0o600);
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await io.rename(temporary, filename);
      state = { ...next, revision };
      hidden = nextHidden;
    } catch (_) { throw invalid('폴더 및 휴지통 변경 내용을 저장하지 못했습니다.', 500); }
    finally {
      if (handle) await handle.close().catch(() => {});
      await io.unlink(temporary).catch(() => {});
    }
  }

  async function writeFolder(value, id) {
    assertWritable();
    const name = folderName(value);
    if (id && !state.folders.has(id)) throw invalid('폴더를 찾을 수 없습니다.', 404);
    if (!id && state.folders.size >= MAX_FOLDERS) throw invalid('폴더는 최대 200개까지 만들 수 있습니다.', 409);
    if ([...state.folders.values()].some(folder => folder.id !== id && folder.name.toLowerCase() === name.toLowerCase())) {
      throw invalid('같은 이름의 폴더가 있습니다.', 409);
    }
    const folder = { id: id || crypto.randomBytes(16).toString('hex'), name };
    const folders = new Map(state.folders).set(folder.id, folder);
    await save({ ...state, folders });
    return folder;
  }

  async function removeFolder(id) {
    assertWritable();
    if (!state.folders.has(id)) throw invalid('폴더를 찾을 수 없습니다.', 404);
    const folders = new Map(state.folders);
    folders.delete(id);
    const assignments = new Map([...state.assignments].filter(([, folderId]) => folderId !== id));
    await save({ ...state, folders, assignments });
  }

  async function move(keys, folderId) {
    assertWritable();
    if (folderId !== null && !state.folders.has(folderId)) throw invalid('이동할 폴더를 찾을 수 없습니다.', 404);
    const assignments = new Map(state.assignments);
    for (const key of keys) {
      const hashed = hash(key);
      if (folderId === null) assignments.delete(hashed);
      else assignments.set(hashed, folderId);
    }
    await save({ ...state, assignments });
  }

  async function trashVideos(videos) {
    const trash = new Map(state.trash), nextHidden = new Set(hidden);
    const deletedAt = new Date().toISOString();
    for (const { name, recordIds } of videos) {
      const id = crypto.randomBytes(16).toString('hex');
      trash.set(id, { id, name: name.slice(0, 1024), deletedAt, recordIds });
      for (const recordId of recordIds) nextHidden.add(recordId);
    }
    await save({ ...state, trash }, nextHidden);
  }

  async function restore(id) {
    assertWritable();
    const entry = state.trash.get(id);
    if (!entry) throw invalid('휴지통에서 해당 영상을 찾을 수 없습니다.', 404);
    const trash = new Map(state.trash), nextHidden = new Set(hidden);
    trash.delete(id);
    for (const recordId of entry.recordIds) nextHidden.delete(recordId);
    await save({ ...state, trash }, nextHidden);
  }

  return { ready, snapshot, folderFor: key => state.assignments.size ? state.assignments.get(hash(key)) : undefined, isTrashed: id => hidden.has(id),
    getTrash: id => state.trash.get(id),
    listTrash: ({ offset = 0, limit = 30 } = {}) => [...state.trash.values()].reverse().slice(offset, offset + limit)
      .map(({ id, name, deletedAt, recordIds }) => ({ id, name, deletedAt, resultCount: recordIds.length })),
    writeFolder, removeFolder, move, trashVideos, restore };
}

module.exports = { createCatalogOrganization };
