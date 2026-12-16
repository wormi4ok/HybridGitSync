const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const esbuild = require('esbuild');

let requests = [];
const controls = [];
class Setting {
  constructor() { this.name = ''; controls.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(desc) { this.desc = desc; return this; }
  setHeading() { return this; }
  addDropdown(cb) {
    const control = {
      options: {},
      addOption(key, label) { this.options[key] = label; return this; },
      setValue(value) { this.value = value; return this; },
      onChange(fn) { this.change = fn; return this; },
    };
    this.control = control;
    cb(control);
    return this;
  }
  addText(cb) {
    const control = {
      inputEl: { addClass() {} },
      setPlaceholder(value) { this.placeholder = value; return this; },
      setValue(value) { this.value = value; return this; },
      onChange(fn) { this.change = fn; return this; },
    };
    this.control = control;
    cb(control);
    return this;
  }
}
const obsidian = {
  Setting, PluginSettingTab: class {}, Modal: class {}, Notice: class {},
  getLanguage: () => 'en',
  requestUrl: async (req) => {
    requests.push(req);
    return { status: 200, json: { default_branch: 'main' }, text: '{}', arrayBuffer: new ArrayBuffer(0) };
  },
};
function load(entry) {
  const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node',
    format: 'cjs', external: ['obsidian'], write: false });
  const mod = new Module(entry, module);
  mod.filename = entry;
  mod.paths = module.paths;
  const oldLoad = Module._load;
  Module._load = function (id, ...args) { return id === 'obsidian' ? obsidian : oldLoad.call(this, id, ...args); };
  try { mod._compile(result.outputFiles[0].text, entry); }
  finally { Module._load = oldLoad; }
  return mod.exports;
}
const { ApiBackend } = load('./src/backend/api-backend.ts');
const { TempFileManager } = load('./src/utils/temp-file.ts');
const { SettingsTab, DEFAULT_SETTINGS } = load('./src/settings.ts');
const en = load('./src/i18n/locales/en.ts').default;
const zh = load('./src/i18n/locales/zh.ts').default;
const vault = { configDir: '.obsidian' };
function backend(provider, baseUrl) {
  return new ApiBackend(vault, { provider, token: 'test-secret', repo: 'owner/repo',
    branch: 'main', baseUrl });
}
function mockRoutes(api, responses = {}) {
  const calls = [];
  api.apiRequest = async (method, path, body) => {
    calls.push({ method, path, body });
    const result = responses[path];
    if (result === undefined) throw new Error(`Unexpected API request: ${path}`);
    return result;
  };
  return calls;
}
const commit = { sha: 'tip', commit: { message: 'update', author: { name: 'A', date: 'now' } },
  parents: [{ sha: 'parent' }], files: [{ filename: 'README', status: 'modified' }] };

test('Forgejo defaults to Codeberg and normalizes self-hosted API URL; Gitea settings unchanged', async () => {
  requests = [];
  assert.equal(backend('forgejo').baseUrl, 'https://codeberg.org/api/v1');
  const api = backend('forgejo', 'https://git.example.test/');
  assert.equal(api.baseUrl, 'https://git.example.test/api/v1');
  assert.equal(backend('forgejo', 'https://git.example.test/api/v1/').baseUrl, api.baseUrl);
  assert.equal(backend('gitea').baseUrl, 'https://gitea.com/api/v1');
  await api.isAvailable();
  assert.equal(requests[0].url, 'https://git.example.test/api/v1/repos/owner/repo');
  assert.equal(requests[0].headers.Authorization, 'token test-secret');
});

test('Forgejo uses branch and recursive tree routes, and Contents API for initial commit', async () => {
  const api = backend('forgejo');
  const calls = mockRoutes(api, {
    '/repos/owner/repo/branches/main': { commit: { id: 'tip' } },
    '/repos/owner/repo/git/trees/tip?recursive=true': { tree: [{ type: 'blob', path: 'README', sha: 'blob' }] },
    '/repos/owner/repo/contents/.gitignore': { content: { sha: 'blob' } },
  });
  assert.deepEqual(await api.getRemoteTree(), { tree: new Map([['README', 'blob']]), headSha: 'tip' });
  assert.equal(await api.getBranchHeadSha(), 'tip');
  await api.initializeGithubGiteaRepo('encoded');
  assert.deepEqual(calls.map(c => c.path), [
    '/repos/owner/repo/branches/main', '/repos/owner/repo/git/trees/tip?recursive=true',
    '/repos/owner/repo/branches/main', '/repos/owner/repo/contents/.gitignore',
  ]);
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(api.contentsWriteMethod(false), 'PUT');
  assert.equal(backend('github').contentsWriteMethod(true), 'PUT');
});

test('Forgejo refuses an incomplete remote tree instead of treating absent files as deletions', async () => {
  const api = backend('forgejo');
  mockRoutes(api, {
    '/repos/owner/repo/branches/main': { commit: { sha: 'tip' } },
    '/repos/owner/repo/git/trees/tip?recursive=true': { tree: [], truncated: true },
  });
  await assert.rejects(api.getRemoteTree(), /truncated/);
});

test('Forgejo history and parent walk use correct distinct routes; Gitea remains unchanged', async () => {
  for (const provider of ['forgejo', 'gitea', 'github']) {
    const api = backend(provider);
    const list = `/repos/owner/repo/commits?sha=main&${provider === 'github' ? 'per_page' : 'limit'}=3`;
    const single = `/repos/owner/repo/${provider === 'forgejo' ? 'git/' : ''}commits/tip`;
    const calls = mockRoutes(api, { [list]: [commit], [single]: commit });
    assert.equal((await api.getCommitHistory(3))[0].sha, 'tip');
    const detail = await api.getCommitDetails('tip');
    assert.equal(detail.files[0].path, 'README');
    assert.equal(detail.files[0].additions, 0);
    assert.deepEqual(await api.getCommitParents('tip'), ['parent']);
    assert.deepEqual(calls.map(c => c.path), [list, single, single]);
    assert.equal(api.buildRepoId().startsWith(`${provider}|`), true);
  }
});

test('Forgejo file history, compare, and extensionless content use compatible routes', async () => {
  const api = backend('forgejo');
  const calls = mockRoutes(api, {
    '/repos/owner/repo/commits?sha=main&path=README&limit=2': [commit],
    '/repos/owner/repo/compare/parent...tip': {
      files: [{ status: 'renamed', previous_filename: 'old', filename: 'README' }],
    },
    '/repos/owner/repo/contents/README?ref=main': {
      type: 'file', encoding: 'base64', content: btoa('hello'), sha: 'blob', size: 5,
    },
  });
  assert.equal((await api.getFileHistory('README', 2))[0].sha, 'tip');
  assert.deepEqual(await api.compareCommits('parent', 'tip'), [{ fromPath: 'old', toPath: 'README' }]);
  assert.deepEqual(await api.getFile('README'), { content: 'hello', sha: 'blob' });
  assert.deepEqual(calls.map(c => c.path), [
    '/repos/owner/repo/commits?sha=main&path=README&limit=2',
    '/repos/owner/repo/compare/parent...tip',
    '/repos/owner/repo/contents/README?ref=main',
  ]);
});

test('Forgejo Contents URLs encode literal percent, spaces and Unicode in vault filenames', async () => {
  const api = backend('forgejo', 'https://git.example.test/api/v1');
  const path = 'Notes/Discount 10% — пример.md';
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const route = `/repos/owner/repo/contents/${encoded}`;
  const history = `/repos/owner/repo/commits?sha=main&path=${encodeURIComponent(path)}&limit=2`;
  requests = [];
  await api.getFile(path);
  assert.equal(requests.at(-1).url, `https://git.example.test/api/v1${route}?ref=main`);
  const calls = mockRoutes(api, {
    [route]: { content: { sha: 'new-blob' } },
    [history]: [commit],
  });
  await api.putFile(path, 'updated', 'old-blob');
  await api.deleteFile(path, 'new-blob');
  await api.getFileHistory(path, 2);
  assert.deepEqual(calls.map(c => c.path), [route, route, history]);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[1].method, 'DELETE');
});

test('extensionless note temp path stays flat even under a dot-named directory', () => {
  const temp = new TempFileManager(vault);
  assert.match(temp.getTempPath('Untitled note'), /^\.obsidian\/plugins\/hybrid-git-sync\/\.tmp\/[^/]+\.tmp\.tmp$/);
  assert.match(temp.getTempPath('folder.with.dots/README'), /^\.obsidian\/plugins\/hybrid-git-sync\/\.tmp\/[^/]+\.tmp\.tmp$/);
  assert.match(temp.getTempPath('Daily/2026-12-13.md'), /^\.obsidian\/plugins\/hybrid-git-sync\/\.tmp\/[^/]+\.md\.tmp$/);
});

test('Forgejo settings render selection, localized URL hint and preserve persisted Gitea selection', async () => {
  assert.equal(DEFAULT_SETTINGS.apiProvider, 'github');
  assert.match(en['settings.customApiUrlDescForgejo'], /Forgejo/);
  assert.match(zh['settings.customApiUrlDescForgejo'], /Forgejo/);
  for (const provider of ['forgejo', 'gitea']) {
    controls.length = 0;
    const plugin = { settings: { ...DEFAULT_SETTINGS, apiProvider: provider, apiBaseUrl: '' },
      saveSettings: async () => {} };
    const tab = new SettingsTab({}, plugin);
    tab.renderRemoteSettings({});
    const dropdown = controls.find(c => c.name === 'API Provider').control;
    assert.equal(dropdown.options.forgejo, 'Forgejo');
    assert.equal(dropdown.value, provider);
    const url = controls.find(c => c.name === 'Custom API URL');
    assert.match(url.desc, provider === 'forgejo' ? /Forgejo/ : /Gitea/);
    assert.equal(url.control.placeholder, provider === 'forgejo' ? 'https://codeberg.org/api/v1' : 'https://your-gitea.com/api/v1');
    tab.display = () => {};
    await dropdown.change('forgejo');
    assert.equal(plugin.settings.apiProvider, 'forgejo');
  }
});

const lfsPointer = (oid, size) => `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;

test('Forgejo resolves LFS pointers against its /info/lfs endpoint; Gitea keeps them as plain files', async () => {
  assert.equal(backend('forgejo', 'https://git.example.test/api/v1').lfsEndpoint(), 'https://git.example.test/owner/repo.git/info/lfs');
  assert.equal(backend('github').lfsEndpoint(), 'https://github.com/owner/repo.git/info/lfs');
  const pointer = lfsPointer('a'.repeat(64), 3);
  for (const provider of ['forgejo', 'gitea']) {
    const api = backend(provider);
    mockRoutes(api, { '/repos/owner/repo/contents/a.png?ref=main': {
      type: 'file', encoding: 'base64', content: btoa(pointer), sha: 'blob', size: pointer.length,
    } });
    const file = await api.getFile('a.png', { resolveLfs: false });
    assert.deepEqual(file.lfs, provider === 'forgejo' ? { oid: 'a'.repeat(64), size: 3 } : undefined);
  }
});

test('Forgejo push uploads LFS bytes through the batch API before committing the pointer', async () => {
  const api = backend('forgejo', 'https://git.example.test');
  api.gitAttrs.addRules('*.png filter=lfs diff=lfs merge=lfs -text', '');
  const bytes = new TextEncoder().encode('png').buffer;
  api.vault = { ...vault, adapter: { readBinary: async () => bytes } };
  const oid = require('node:crypto').createHash('sha256').update('png').digest('hex');
  const skipped = [];
  const pending = [];
  const item = await api.readFileForPush('a.png', skipped, pending);
  assert.equal(item.content, lfsPointer(oid, 3));
  assert.equal(item.contentHash, oid);
  assert.equal(pending.length, 1);

  const original = obsidian.requestUrl;
  requests = [];
  obsidian.requestUrl = async (req) => {
    requests.push(req);
    return req.url.endsWith('/objects/batch')
      ? { status: 200, json: { objects: [{ oid, size: 3, actions: { upload: {
        href: `https://git.example.test/owner/repo.git/info/lfs/objects/${oid}`, header: { Authorization: 'Basic server' },
      } } }] } }
      : { status: 200, arrayBuffer: new ArrayBuffer(0) };
  };
  try {
    assert.deepEqual([...await api.uploadPendingLfs(pending, skipped)], []);
  } finally {
    obsidian.requestUrl = original;
  }
  assert.equal(requests[0].url, 'https://git.example.test/owner/repo.git/info/lfs/objects/batch');
  assert.equal(requests[0].headers.Authorization, `Basic ${btoa('x-access-token:test-secret')}`);
  assert.equal(requests[1].method, 'PUT');
  assert.equal(requests[1].headers.Authorization, 'Basic server');
  assert.deepEqual(skipped, []);
});

test('local hashing reuses cached hashes for files whose mtime and size are unchanged', async () => {
  const api = backend('forgejo', 'https://git.example.test');
  const files = { 'a.md': { text: 'alpha', mtime: 1 }, 'b.md': { text: 'beta', mtime: 1 } };
  const reads = [];
  api.vault = { ...vault, adapter: {
    stat: async (path) => ({ type: 'file', mtime: files[path].mtime, size: files[path].text.length }),
    read: async (path) => { reads.push(path); return files[path].text; },
  } };
  const blobSha = (text) => require('node:crypto').createHash('sha1')
    .update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');

  const first = await api.hashLocalFiles(['a.md', 'b.md']);
  assert.deepEqual(reads, ['a.md', 'b.md']);
  assert.equal(first.get('a.md'), blobSha('alpha'));

  files['b.md'] = { text: 'beta!', mtime: 2 };
  reads.length = 0;
  const second = await api.hashLocalFiles(['a.md', 'b.md']);
  assert.deepEqual(reads, ['b.md']);
  assert.deepEqual([...second.keys()], ['a.md', 'b.md']);
  assert.equal(second.get('a.md'), blobSha('alpha'));
  assert.equal(second.get('b.md'), blobSha('beta!'));
});

test('repeated syncs rebuild .gitattributes rules instead of appending them', async () => {
  const api = backend('forgejo', 'https://git.example.test');
  const files = { '.gitattributes': '*.png filter=lfs diff=lfs merge=lfs -text\n', '.gitignore': '!.gitattributes\n' };
  api.vault = { ...vault, adapter: { read: async (path) => files[path] } };

  await api.loadGitAttributes(new Map(), ['.gitattributes']);
  await api.loadGitAttributes(new Map(), ['.gitattributes']);
  assert.equal(api.gitAttrs.rules.length, 1);
  assert.equal(api.isLfsPath('a.png'), true);
});

test('local hashing still hashes a file when stat fails and never caches a fresh mtime', async () => {
  const api = backend('forgejo', 'https://git.example.test');
  const reads = [];
  api.vault = { ...vault, adapter: {
    stat: async (path) => {
      if (path === 'broken.md') throw new Error('stat failed');
      return { type: 'file', mtime: Date.now(), size: 5 };
    },
    read: async (path) => { reads.push(path); return 'hello'; },
  } };

  const first = await api.hashLocalFiles(['broken.md', 'fresh.md']);
  assert.deepEqual([...first.keys()], ['broken.md', 'fresh.md']);

  reads.length = 0;
  await api.hashLocalFiles(['broken.md', 'fresh.md']);
  assert.deepEqual(reads.sort(), ['broken.md', 'fresh.md']);
});

test('a failed .gitattributes load keeps the previous LFS rules', async () => {
  const api = backend('forgejo', 'https://git.example.test');
  let failRead = false;
  api.vault = { ...vault, adapter: { read: async (path) => {
    if (path === '.gitattributes' && failRead) throw new Error('read failed');
    return path === '.gitattributes' ? '*.png filter=lfs diff=lfs merge=lfs -text\n' : '!.gitattributes\n';
  } } };
  await api.loadGitAttributes(new Map(), ['.gitattributes']);
  assert.equal(api.isLfsPath('a.png'), true);

  failRead = true;
  api.getFile = async () => { throw new Error('offline'); };
  await api.loadGitAttributes(new Map(), ['.gitattributes']);
  assert.equal(api.isLfsPath('a.png'), true);
});
