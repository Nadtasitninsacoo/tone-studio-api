/** Whole-system scene as the web app saves it. Validated by shape only; the web owns the contents. */
export interface SceneData {
  version: 1;
  desk: { channels: unknown[]; master: unknown };
  rig: unknown;
  fx: unknown;
  [key: string]: unknown;
}

/** A stored scene's data, or `null` when it is not one. Total. */
export function readSceneData(raw: unknown): SceneData | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<SceneData>;
  if (
    r.version !== 1 ||
    !r.desk ||
    !Array.isArray(r.desk.channels) ||
    !r.desk.master ||
    !r.rig ||
    !r.fx
  ) {
    return null;
  }
  return r as SceneData;
}
