import { readFileSync } from 'node:fs';
import path from 'node:path';

function invalidConfig(message) {
  return new Error(`项目仓库授权配置无效：${message}`);
}

function samePath(left, right) {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function normalizeProjects(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidConfig(`${label}必须是项目 ID 到仓库路径数组的对象`);
  }
  const projects = new Map();
  for (const [projectId, rawPaths] of Object.entries(value)) {
    if (!projectId.trim() || projectId.length > 256) {
      throw invalidConfig(`${label}包含无效项目 ID`);
    }
    const paths = Array.isArray(rawPaths) ? rawPaths : [rawPaths];
    if (!paths.length || paths.length > 64) {
      throw invalidConfig(`${label}.${projectId} 必须包含 1 到 64 个仓库路径`);
    }
    const normalized = paths.map(item => {
      if (typeof item !== 'string' || !item || item.length > 2048
          || item.includes('\0') || !item.isWellFormed()
          || !path.isAbsolute(item)) {
        throw invalidConfig(`${label}.${projectId} 只能包含绝对仓库路径`);
      }
      if (/^\\\\/.test(item) || path.parse(path.resolve(item)).root === path.resolve(item)) {
        throw invalidConfig(`${label}.${projectId} 不允许 UNC 或卷根仓库路径`);
      }
      return path.resolve(item);
    });
    projects.set(projectId, Object.freeze([...new Set(
      normalized.map(item => process.platform === 'win32' ? item.toLowerCase() : item)
    )].map(item => process.platform === 'win32'
      ? normalized.find(candidate => candidate.toLowerCase() === item)
      : item)));
  }
  return projects;
}

function parseJsonConfig(raw, label) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw invalidConfig(`${label}不是有效 JSON`); }
    return normalizeProjects(parsed, label);
  }
  return normalizeProjects(raw, label);
}

/**
 * Creates a fail-closed project-to-repository authorizer for trusted deployment
 * configuration. Client request fields are never consulted as grants.
 *
 * The JSON object maps exact project IDs to one or more absolute repository
 * paths: {"prj_example":["D:\\trusted\\repo"]}. A file is re-read for every
 * check so removing a grant takes effect without restarting the process.
 */
export function createProjectRepositoryAuthorizer({
  config = null,
  configFile = null,
  environment = process.env
} = {}) {
  const envConfig = environment?.MINIMAP_PROJECT_REPOSITORIES;
  const envFile = environment?.MINIMAP_PROJECT_REPOSITORIES_FILE;
  if (configFile && envFile) {
    throw invalidConfig('configFile 与 MINIMAP_PROJECT_REPOSITORIES_FILE 不能同时设置');
  }
  if (config && envConfig) {
    throw invalidConfig('config 与 MINIMAP_PROJECT_REPOSITORIES 不能同时设置');
  }
  if ((configFile || envFile) && (config || envConfig)) {
    throw invalidConfig('仓库授权不能同时来自内联配置与配置文件');
  }
  const selectedFile = configFile || envFile || null;
  if (selectedFile !== null
      && (typeof selectedFile !== 'string' || !selectedFile
        || selectedFile.includes('\0') || !path.isAbsolute(selectedFile))) {
    throw invalidConfig('MINIMAP_PROJECT_REPOSITORIES_FILE 必须是绝对路径');
  }
  const staticProjects = parseJsonConfig(
    config ?? envConfig ?? null,
    config || envConfig ? '项目仓库授权' : 'MINIMAP_PROJECT_REPOSITORIES'
  );
  const filePath = selectedFile ? path.resolve(selectedFile) : null;

  return function authorizeProjectRepository({
    projectId, missionId, repositoryPath, action
  } = {}) {
    if (typeof projectId !== 'string' || !projectId.trim()
        || typeof repositoryPath !== 'string' || !path.isAbsolute(repositoryPath)) {
      return { allowed: false, reason: 'INVALID_AUTHORIZATION_CONTEXT' };
    }
    let projects;
    if (filePath) {
      try {
        projects = normalizeProjects(
          JSON.parse(readFileSync(filePath, 'utf8')),
          'MINIMAP_PROJECT_REPOSITORIES_FILE'
        );
      } catch {
        return { allowed: false, reason: 'CONFIG_UNAVAILABLE' };
      }
    } else {
      projects = staticProjects;
    }
    if (!projects) return { allowed: false, reason: 'NOT_CONFIGURED' };
    const grants = projects.get(projectId) || [];
    const matched = grants.find(item => samePath(item, repositoryPath));
    if (!matched) {
      return {
        allowed: false,
        reason: 'PROJECT_REPOSITORY_NOT_AUTHORIZED',
        projectId,
        missionId: missionId || null,
        action: action || null
      };
    }
    return {
      allowed: true,
      projectId,
      missionId: missionId || null,
      action: action || null,
      configuredPath: matched,
      candidatePath: path.resolve(repositoryPath)
    };
  };
}
