// Project records are small. Media blobs are written once per asset, in the
// same transaction as the edit list that references them.
const fingerprints = new WeakMap();
// Reconnect moved or renamed originals using size and samples of their contents.
export function fingerprint(file) {
  if (!fingerprints.has(file)) {
    const length = 65536;
    const offsets = [
      ...new Set([0, Math.max(0, Math.floor((file.size - length) / 2)), Math.max(0, file.size - length)])
    ];
    const sample = async (offset) => {
      const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      let hash = 2166136261;
      for (const b of bytes) hash = Math.imul(hash ^ b, 16777619);
      return (hash >>> 0).toString(16);
    };
    fingerprints.set(
      file,
      Promise.all(offsets.map(sample))
        .then((parts) => parts.join('-'))
        .catch((error) => {
          fingerprints.delete(file);
          throw error;
        })
    );
  }
  return fingerprints.get(file);
}
let connection;
function database() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) {
        reject(new Error('当前浏览器无法使用本机存储。'));
        return;
      }
      const request = indexedDB.open('frame-workbench', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('projects', { keyPath: 'id' });
        request.result.createObjectStore('media');
        request.result.createObjectStore('templates', { keyPath: 'name' });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          connection = undefined;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      connection = undefined;
      throw error;
    });
  return connection;
}

async function transaction(stores, mode, work) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result, failure;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () =>
      reject(
        failure ||
          (tx.error?.name === 'QuotaExceededError'
            ? new Error('本机空间不足。可关闭「同时保留原视频」后重试。')
            : tx.error || new Error('本机写入中断。'))
      );
    work(
      tx,
      (value) => {
        result = value;
      },
      (message, name) => {
        failure = new Error(message);
        if (name) failure.name = name;
        tx.abort();
      }
    );
  });
}
export function listLocal(store) {
  return transaction([store], 'readonly', (tx, done) => {
    const r = tx.objectStore(store).getAll();
    r.onsuccess = () => done(r.result);
  });
}
export function saveProject(project, files) {
  return transaction(['projects', 'media'], 'readwrite', (tx, done, fail) => {
    const projects = tx.objectStore('projects'),
      media = tx.objectStore('media');
    const previous = projects.get(project.id);
    previous.onsuccess = () => {
      if ((previous.result?.revision ?? 0) !== project.revision) {
        fail('此草稿已在另一个页面更新或删除。请重新打开草稿，或另存为新草稿。', 'DraftConflict');
        return;
      }
      const revision = project.revision + 1;
      for (const asset of project.assets) {
        const key = [project.id, asset.id];
        if (asset.video && !project.cacheVideos) {
          if (previous.result?.cacheVideos) media.delete(key);
          continue;
        }
        const lookup = media.getKey(key);
        lookup.onsuccess = () => {
          if (!lookup.result) media.put(files.get(asset.id), key);
        };
      }
      projects.put({ ...project, revision });
      done(revision);
    };
  });
}
export function readProject(id) {
  return transaction(['projects', 'media'], 'readonly', (tx, done, fail) => {
    const r = tx.objectStore('projects').get(id);
    r.onsuccess = () => {
      const project = r.result;
      if (!project) {
        fail('草稿已被删除。');
        return;
      }
      const files = new Map();
      for (const asset of project.assets) {
        if (asset.video && !project.cacheVideos) continue;
        const get = tx.objectStore('media').get([id, asset.id]);
        get.onsuccess = () => {
          if (get.result) files.set(asset.id, get.result);
        };
      }
      done({ project, files });
    };
  });
}
export function deleteProject(project) {
  return transaction(['projects', 'media'], 'readwrite', (tx, done, fail) => {
    const store = tx.objectStore('projects'),
      read = store.get(project.id);
    read.onsuccess = () => {
      if (read.result?.revision !== project.revision) {
        fail('草稿已更新，请重新打开列表。');
        return;
      }
      store.delete(project.id);
      for (const a of project.assets) tx.objectStore('media').delete([project.id, a.id]);
    };
  });
}
export function storeTemplate(template) {
  return transaction(['templates'], 'readwrite', (tx, done, fail) => {
    const store = tx.objectStore('templates'),
      r = store.getKey(template.name);
    r.onsuccess = () => {
      if (r.result) fail('已有同名模板，请换一个名称。');
      else store.add(template);
    };
  });
}
export function deleteTemplate(name) {
  return transaction(['templates'], 'readwrite', (tx) => tx.objectStore('templates').delete(name));
}
