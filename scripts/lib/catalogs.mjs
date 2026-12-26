// 兼容期内从相同的入库产物生成三份目录，旧客户端只看 registry.json。
import fs from 'node:fs';
import path from 'node:path';
import { componentPayloadPath, parseRegistry } from '../../src/component-registry.mjs';
import { sha256File } from './sha256sums.mjs';
import { recentChangelog } from './changelog.mjs';
import { readZip } from './zip.mjs';

export function makeCatalogs(root, releases = path.join(root, 'releases')) {
  const old = parseRegistry(fs.readFileSync(path.join(releases, 'registry.json'), 'utf8'));
  const { skill, ...managed } = old.components;
  if (!skill) throw new Error('过渡注册表缺少 skill');
  const components = {};
  for (const [id, item] of Object.entries(managed)) {
    components[id] = { ...item, installMode: 'managed' };
  }
  for (const id of ['web', 'cli']) {
    const folder = path.join(root, 'components', id);
    const { version } = JSON.parse(fs.readFileSync(path.join(folder, 'component.json')));
    const relative = `${id}/kcm-${id}-v${version}.zip`;
    const file = path.join(releases, relative);
    if (!fs.existsSync(file)) continue; // 允许新仓库分步初始化，发布门禁要求全部到齐
    components[id] = {
      version, installMode: 'download-only',
      url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/${relative}`,
      sha256: sha256File(file),
      changelog: recentChangelog(fs.readFileSync(path.join(folder, 'CHANGELOG.md'), 'utf8'))
    };
  }
  return {
    'skill.json': parseRegistry({ ...old, components: { skill } }),
    'components.json': parseRegistry({ ...old, components })
  };
}

export function writeCatalogs(root, releases = path.join(root, 'releases')) {
  for (const [name, data] of Object.entries(makeCatalogs(root, releases))) {
    fs.writeFileSync(path.join(releases, name), JSON.stringify(data, null, 2) + '\n');
  }
}

export function verifyCatalogs(root) {
  const expected = makeCatalogs(root);
  for (const [name, data] of Object.entries(expected)) {
    const actual = JSON.parse(fs.readFileSync(path.join(root, 'releases', name)));
    if (JSON.stringify(actual) !== JSON.stringify(data)) throw new Error(name + ' 与入库包不一致');
  }
  const entries = { ...expected['components.json'].components, ...expected['skill.json'].components };
  for (const id of ['skill', 'panel', 'pet', 'preview', 'search', 'web', 'cli']) {
    const item = entries[id];
    const folder = path.join(root, 'components', id);
    const { version } = JSON.parse(fs.readFileSync(path.join(folder, 'component.json')));
    const notes = fs.readFileSync(path.join(folder, 'CHANGELOG.md'), 'utf8');
    if (!item || item.version !== version || notes.match(/^## v?([\d.]+)/m)?.[1] !== version) {
      throw new Error(id + ' 版本、目录或更新记录不一致');
    }
    const file = path.join(root, componentPayloadPath(item.url));
    if (sha256File(file) !== item.sha256) throw new Error(id + ' 校验值不一致');
    const zip = readZip(fs.readFileSync(file));
    const manifest = JSON.parse(zip.get(id === 'skill' ? 'kimi-code-monitor/component.json' : 'component.json').data);
    if (manifest.id !== id || manifest.version !== version) throw new Error(id + ' 包内清单不一致');
  }
}
