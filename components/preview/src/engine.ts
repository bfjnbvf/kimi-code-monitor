let enginePromise: Promise<typeof import("docxodus/core")> | null = null;

export function loadEngine() {
  if (!enginePromise) {
    enginePromise = import("docxodus/core")
      .then(async (mod) => {
        await mod.initialize("/kfp/wasm/");
        return mod;
      })
      .catch((error) => {
        // 初始化失败（如 WASM 资源缺失、网络错误）时清空缓存，允许后续重试
        enginePromise = null;
        throw error;
      });
  }
  return enginePromise;
}
