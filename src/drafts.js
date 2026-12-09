import { listLocal, saveProject, readProject, deleteProject, fingerprint } from './local-projects.js';

const $ = (id) => document.getElementById(id);

export function draftManager(ui) {
  let active = null,
    timer,
    queue = Promise.resolve(),
    pending = null,
    working = false;
  const status = (message) => {
    $('draft-state').textContent = message;
    $('drafts-open').title = message;
  };
  function detached() {
    clearTimeout(timer);
    active = null;
    status('仅当前会话');
  }
  function attach(project) {
    clearTimeout(timer);
    active = {
      id: project.id,
      revision: project.revision,
      name: project.name,
      cacheVideos: project.cacheVideos,
      dirty: false,
      generation: 0
    };
    status('草稿已保存');
  }
  function save(context) {
    if (!context) return Promise.resolve();
    // Capture synchronously before a different project can replace the editor.
    const generation = context.generation;
    const name = context.name,
      cacheVideos = context.cacheVideos;
    const data = ui.capture(cacheVideos).then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    const job = queue.then(async () => {
      const captured = await data;
      if (captured.error) throw captured.error;
      const { files, ...snapshot } = captured.value;
      const revision = await saveProject(
        { ...snapshot, id: context.id, revision: context.revision, name, cacheVideos, updated: Date.now() },
        files
      );
      context.revision = revision;
      if (context.generation === generation) context.dirty = false;
      if (context === active && !context.dirty) status('草稿已保存');
    });
    queue = job.catch((error) => {
      if (active === context) {
        status('草稿待保存');
        context.dirty = true;
        ui.toast(error.message, true);
      }
    });
    return job;
  }
  function changed() {
    if (!active) return;
    active.dirty = true;
    active.generation++;
    clearTimeout(timer);
    status('草稿待保存');
    timer = setTimeout(() => save(active).catch(() => {}), 650);
  }
  async function flush() {
    clearTimeout(timer);
    await queue;
    if (active?.dirty) await save(active);
  }
  function action(fn) {
    return async () => {
      if (working) return;
      working = true;
      try {
        await fn();
      } catch (error) {
        $('draft-feedback').textContent = error.message;
      } finally {
        working = false;
      }
    };
  }
  async function restore(bundle) {
    await ui.restore(bundle.project, bundle.files);
    pending = null;
    attach(bundle.project);
    $('draft-dialog').close();
    ui.toast('已恢复草稿。');
  }
  function missing(bundle) {
    return bundle.project.assets.filter((a) => !bundle.files.has(a.id));
  }

  async function list() {
    const list = $('draft-list'),
      projects = await listLocal('projects');
    list.replaceChildren();
    if (!projects.length) {
      list.textContent = '暂无本机草稿';
      return;
    }
    for (const project of projects.sort((a, b) => b.updated - a.updated)) {
      const row = document.createElement('div'),
        name = document.createElement('span');
      row.className = 'saved-item';
      name.textContent = project.name;
      const open = document.createElement('button');
      open.textContent = '恢复';
      open.onclick = action(async () => {
        if (ui.hasProject() && !active && !window.confirm('恢复草稿会替换当前编辑。继续恢复？')) return;
        try {
          await flush();
        } catch (error) {
          if (error.name !== 'DraftConflict') throw error;
          if (!window.confirm('此草稿在另一页面有更新。放弃本页未保存的修改并恢复所选草稿？')) return;
        }
        pending = await readProject(project.id);
        const needed = missing(pending);
        if (needed.length) {
          $('draft-feedback').textContent = '请选择原视频：' + needed.map((a) => a.name).join('、');
          $('draft-locate').hidden = false;
          return;
        }
        await restore(pending);
      });
      const remove = document.createElement('button');
      remove.textContent = '删除';
      remove.onclick = action(async () => {
        if (!window.confirm('删除本机草稿「' + project.name + '」及其保存的素材？')) return;
        await flush();
        const revision = active?.id === project.id ? active.revision : project.revision;
        await deleteProject({ ...project, revision });
        if (active?.id === project.id) detached();
        pending = null;
        $('draft-locate').hidden = true;
        await list();
      });
      row.append(name, open, remove);
      list.append(row);
    }
  }
  $('drafts-open').onclick = action(async () => {
    ui.pause();
    ui.finish();
    pending = null;
    $('draft-locate').hidden = true;
    $('draft-feedback').textContent = '';
    $('draft-editor').hidden = !ui.hasProject();
    $('draft-name').value = active?.name || ui.defaultName();
    $('draft-cache').checked = active?.cacheVideos ?? true;
    $('draft-copy').hidden = !active;
    $('draft-dialog').showModal();
    await list();
  });
  function newContext() {
    return {
      id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
      revision: 0,
      generation: 0
    };
  }
  async function createVersion(name, cacheVideos, transform) {
    await flush();
    if (!active) {
      const original = { ...newContext(), name: ui.defaultName(), cacheVideos };
      await save(original);
      attach(original);
    }
    const { files, ...project } = await ui.capture(cacheVideos);
    project.edit = transform(project.edit);
    project.view.panel = 'media';
    const copy = { ...project, id: newContext().id, name, cacheVideos, revision: 0, updated: Date.now() };
    copy.revision = await saveProject(copy, files);
    attach(copy);
    return copy.edit;
  }
  async function manual(copy) {
    const name = $('draft-name').value.trim();
    if (!name) throw new Error('请输入草稿名称。');
    const button = $('draft-save');
    button.disabled = true;
    $('draft-copy').disabled = true;
    clearTimeout(timer);
    try {
      await queue;
      const context = !copy && active ? active : newContext();
      context.name = name;
      context.cacheVideos = $('draft-cache').checked;
      context.dirty = true;
      await save(context);
      active = context;
      status('草稿已保存');
      $('draft-dialog').close();
      ui.toast('草稿已保存，后续编辑会自动更新。');
    } finally {
      button.disabled = false;
      $('draft-copy').disabled = false;
    }
  }
  $('draft-save').onclick = action(() => manual(false));
  $('draft-copy').onclick = action(() => manual(true));
  $('draft-close').onclick = () => {
    if (!working) $('draft-dialog').close();
  };
  $('draft-dialog').addEventListener('cancel', (e) => {
    if (working) e.preventDefault();
  });
  $('draft-locate').onclick = () => $('draft-files').click();
  $('draft-files').onchange = action(async () => {
    const picked = [...$('draft-files').files];
    $('draft-files').value = '';
    if (!pending || !picked.length) return;
    for (const a of missing(pending)) {
      const candidates = picked.filter((f) => a.video && f.size === a.size);
      let file;
      if (a.signature) {
        for (const f of candidates)
          if ((await fingerprint(f)) === a.signature) {
            file = f;
            break;
          }
      } else {
        const names = candidates.filter((f) => f.name === a.name);
        file = names.find((f) => f.lastModified === a.modified) || (names.length === 1 ? names[0] : null);
      }
      if (file) pending.files.set(a.id, file);
    }
    const needed = missing(pending);
    if (needed.length) throw new Error('仍需选择：' + needed.map((a) => a.name).join('、'));
    try {
      await restore(pending);
    } catch (error) {
      // Allow another selection after a same-name source failed verification.
      if (pending)
        for (const a of pending.project.assets)
          if (a.video && !pending.project.cacheVideos) pending.files.delete(a.id);
      throw error;
    }
  });
  async function quickSave() {
    if (!active) {
      $('drafts-open').click();
      return;
    }
    try {
      ui.finish();
      ui.pause();
      await flush();
      ui.toast('草稿已保存。');
    } catch (error) {
      ui.toast(error.message, true);
    }
  }
  return {
    changed,
    flush,
    detached,
    quickSave,
    createVersion,
    settings: () => active,
    saved: () => active && !active.dirty
  };
}
