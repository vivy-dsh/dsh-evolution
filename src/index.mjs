/** Host half of the evolution console: read-only harness views, profile config edits, the record store. */
import { isAbsolute } from 'node:path'
import { registerEvolutionHttp } from './http.mjs'
import { registerEvolutionInternal } from './internal.mjs'
import { createLazyEvolutionStore } from './records.mjs'
import { callComponent } from '../../_shared/ipc.mjs'
import { createDreamService, startDreamSchedule, startDreamWatcher } from './dream.mjs'
import { createDaydreamService, startDaydreamSchedule } from './daydream.mjs'
import { createDreamLauncher } from './dream-session.mjs'

export const name = 'dsh-evolution'
export const inject = ['webServer', 'connection', 'configEditor', 'workspaceRegistry', 'sessionPersistence', 'appReady',
  'agents', 'agentPresets', 'permissionPresets', 'sessionTitle', 'agentDefaultModel']

/**
 * Mount the evolution management API.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const dshHome = process.env.DSH_HOME
  if (!dshHome || !isAbsolute(dshHome)) {
    throw new Error('dsh-evolution requires an absolute DSH_HOME (set by the local profile launcher)')
  }
  // Lazy on purpose: applying the plugin must not import sqlite, create a directory or open a file.
  const store = createLazyEvolutionStore({ env: process.env, home: dshHome, webServer: ctx.webServer })
  // Knowledge assets are written only by their owner; Evolution goes through the component IPC, never the file.
  const publishOwner = {
    commit: body => callComponent({ home: dshHome, name: 'mempalace', path: '/knowledge/commit', body }),
    status: body => callComponent({ home: dshHome, name: 'mempalace', path: '/knowledge/status', body }),
    rollback: body => callComponent({ home: dshHome, name: 'mempalace', path: '/knowledge/rollback', body }),
  }
  // The launcher needs the Dream service (its Session gets the domain tool) and the service needs the
  // launcher (a request creates a Session), so each defers through the other by one call.
  let launcher
  const dream = createDreamService({
    home: dshHome,
    ctx,
    launch: request => launcher.launch(request),
    abandon: requestId => launcher.abandon(requestId),
  })
  launcher = createDreamLauncher({ ctx, dream })
  // Daydream is the short, tool-less half: no Session, no workspace, one candidate per window at most.
  const daydream = createDaydreamService({ home: dshHome, ctx })
  startDreamSchedule(ctx, dream)
  startDreamWatcher(ctx, dream)
  startDaydreamSchedule(ctx, daydream)
  const disposeHttp = registerEvolutionHttp(ctx, { dshHome, store, publishOwner, dream, daydream })
  // Cross-domain candidates arrive over the same loopback component channel the
  // console already publishes to; nothing here opens the database either.
  const disposeInternal = registerEvolutionInternal(ctx, dshHome, store, dream, daydream)
  ctx.effect(() => async () => {
    disposeInternal()
    disposeHttp()
    await launcher.dispose()
    return store.close()
  }, 'dsh-evolution: dispose component IPC, HTTP API, Dream Sessions and record store')
}

export default { name, inject, apply }
