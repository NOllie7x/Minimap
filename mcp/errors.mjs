const ERROR_HINTS = {
  AUTH_REQUIRED: '检查 MINIMAP_ACTOR，并确认 Minimap 服务允许该主体访问。',
  TASK_NOT_FOUND: '重新调用 minimap_queue，并使用其中返回的完整 ticket。',
  VERSION_CONFLICT: '重新读取任务后再继续，不要盲目重试。',
  INVALID_TRANSITION: '重新读取任务状态并选择当前允许的操作。',
  DEPENDENCY_NOT_FOUND: '重新读取任务依赖并选择仍然存在的 ticket。',
  MINIMAP_UNAVAILABLE: '确认 Minimap HTTP 服务正在运行，并检查 MINIMAP_URL。',
  INVALID_ARGUMENT: '检查工具参数类型、必填字段和取值范围。'
};

export class MinimapMcpError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'MinimapMcpError';
    this.code = code;
    this.status = options.status ?? null;
    this.requestId = options.requestId ?? null;
    this.details = options.details ?? null;
    this.hint = options.hint ?? ERROR_HINTS[code] ?? null;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      request_id: this.requestId,
      details: this.details,
      hint: this.hint
    };
  }
}

export function mapHttpError(pathName, status, payload) {
  const upstreamCode = payload?.error?.code || null;
  let code = upstreamCode || `HTTP_${status}`;
  if (status === 401) code = 'AUTH_REQUIRED';
  else if (upstreamCode === 'TASK_VERSION_CONFLICT') code = 'VERSION_CONFLICT';
  else if (status === 404 && pathName.includes('/tasks/')) code = 'TASK_NOT_FOUND';

  return new MinimapMcpError(code, payload?.error?.message || `Minimap API 返回 HTTP ${status}`, {
    status,
    requestId: payload?.request_id || null,
    details: payload?.error?.details ?? null
  });
}

export function unavailableError(error) {
  return new MinimapMcpError('MINIMAP_UNAVAILABLE', '无法连接 Minimap 服务', {
    cause: error,
    details: { reason: error?.message || String(error) }
  });
}
