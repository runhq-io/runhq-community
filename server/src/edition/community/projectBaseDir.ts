import path from 'node:path';

/**
 * Where a Community install keeps its projects' folders: with the rest of its
 * state, `<DATA_DIR>/projects` (the Docker volume's `/data/projects`), not the
 * cloud workspace's `/app/data/home`. `PROJECT_BASE_DIR` overrides it.
 */
export function communityDefaultProjectBaseDir({ dataDir }: { dataDir: string }): string {
  return path.resolve(dataDir, 'projects');
}
