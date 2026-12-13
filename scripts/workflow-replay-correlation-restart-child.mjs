#!/usr/bin/env node
/**
 * Separate-process reader for the correlation restart assertion. It reuses the
 * caller's VIDEO_STUDIO_DATA_DIR and only reads/reconciles the persisted record;
 * it never dispatches a model or writes business data.
 */
import { db } from '../backend/src/infrastructure/database/db.js'
import { reconcileOperationCorrelation } from '../backend/src/modules/observability/operation-correlation.js'

const operationId = process.argv[2]
const view = operationId ? reconcileOperationCorrelation(operationId) : undefined
console.log(JSON.stringify({
  terminal: view?.terminal?.state,
  termination: view?.terminal?.termination,
  confirmation: view?.confirmation,
  persistence: view?.persistence,
  history: view?.history_facts,
  unknown: view?.unknown_facts,
}))
db.close()
