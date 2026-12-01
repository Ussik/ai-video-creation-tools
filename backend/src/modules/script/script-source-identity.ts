import { createHash } from 'node:crypto'
import { newId, now, one, run } from '../../infrastructure/database/db.js'
import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'

const generationNamespace = 'source-analysis-generation'

export function sourceAnalysisGeneration(projectId: string): string | undefined {
  return one<{ cache_key: string }>('SELECT cache_key FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
    projectId, generationNamespace)?.cache_key
}

export function resetSourceAnalysisGeneration(projectId: string) {
  run(`INSERT INTO script_step_checkpoints (project_id,namespace,cache_key,payload,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(project_id,namespace) DO UPDATE SET cache_key=excluded.cache_key,updated_at=excluded.updated_at`,
    projectId, generationNamespace, newId(), '{}', now())
}

export function sourceAnalysisRequestIdentity(state: ScriptSourceAnalysis, configuration = state.configuration_hash) {
  return { source: state.source_version, model: state.model_id, configuration,
    ...(state.analysis_generation ? { generation: state.analysis_generation } : {}) }
}

/** Document identity includes replacement time; identical reuploads are distinct. */
export const scriptDocumentVersion = (source: { filename: string; content: string; updated_at: string }) =>
  createHash('sha256').update(JSON.stringify([source.filename, source.content, source.updated_at])).digest('hex')

/** Preserve semantic-map identity and existing analysis checkpoints. */
export const scriptSourceVersion = (source: { filename: string; content: string }) =>
  createHash('sha256').update(`map-v2\n${source.filename}\n${source.content}`).digest('hex')
