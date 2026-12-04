/**
 * The Dream refinement Session: one root Agent created the way upstream's webhook path creates one
 * (`@deepseek-ai/dsh-webhook` `createWebhookSession`). Resolve the presets, mount the composition into
 * the Agent's own scope, attach the Session to a Workspace, then send the single prompt that starts
 * the run. Nothing here goes through an admission pipeline: Evolution is both the requester and the
 * driver, so the Session exists as soon as the frozen request does.
 */
import { randomUUID } from 'node:crypto'
import { dreamToolDefinition } from './dream-tool.mjs'

/** The agent preset a refinement runs under; `plugins/dsh-evolution/cordis.patch.yml` declares it. */
export const DREAM_PRESET = 'dsh-autodream'
/**
 * The *global* tools a refinement may keep. `tools.restrict()` names global tools only, so the domain
 * tool is not listed here: it is registered inside the Session scope, which a restriction never hides.
 */
export const DREAM_TOOLS = Object.freeze(['skill'])
/** The permission preset applied to the Session; a refinement has no shell and no file tools anyway. */
export const DREAM_PERMISSION = 'read-only'

/** A Session id that the evidence scanners already exclude and that names the mode in the sidebar. */
export function dreamSessionId() { return `dream-${randomUUID()}` }

/**
 * Build the launcher that turns one frozen request into one running Session.
 * @param {{ ctx: object, dream: object }} options - the plugin context and the Dream service the tool acts for.
 * @returns {{ launch: Function, abandon: Function, dispose: Function }} creation, timeout rollback and teardown.
 */
export function createDreamLauncher({ ctx, dream }) {
  const handles = new Map()

  /** Best-effort rollback: the original error is the one that must reach the journal. */
  async function rollback(workspace, sessionId, handle, attached) {
    if (attached) { try { await workspace.detachSession(sessionId) } catch { /* detach is best-effort after a failed create */ } }
    if (handle) { try { await handle.dispose() } catch { /* dispose is best-effort after a failed create */ } }
  }

  /**
   * Create and prompt one Dream Session.
   * @param {{ requestId: string, workspacePath: string, title: string, prompt: string }} request - the launched work item.
   * @returns {Promise<{ sessionId: string }>} the Session the run is bound to.
   */
  async function launch({ requestId, workspacePath, title, prompt }) {
    const presets = ctx.agentPresets, permissions = ctx.permissionPresets
    const preset = await presets.resolve(DREAM_PRESET)
    await permissions.resolve(DREAM_PERMISSION)
    // A revision lease: the Agent keeps the composition that was current when it was created.
    const lease = await presets.acquireScope(preset.id)
    const workspace = await ctx.workspaceRegistry.create(workspacePath)
    const sessionId = dreamSessionId()
    const selected = ctx.agentDefaultModel.currentSelection()
    let handle, attached = false
    try {
      handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspace.path, agentPreset: preset.id },
        agentOptions: { provider: selected.provider, model: selected.model },
        // Setup composes and never drives: the first prompt is sent below, after publication.
        setup: async agentCtx => {
          await presets.mount(agentCtx, preset.id)
          agentCtx.tools.restrict({ allow: DREAM_TOOLS })
          agentCtx.tools.register(dreamToolDefinition(dream))
        },
      })
      await workspace.attachSession(sessionId)
      attached = true
      permissions.set(handle.agent.session, DREAM_PERMISSION)
      ctx.sessionTitle.rename(handle.agent.session, title)
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
      handles.set(requestId, handle)
      return { sessionId }
    } catch (error) {
      await rollback(workspace, sessionId, handle, attached)
      throw error
    } finally {
      await lease[Symbol.asyncDispose]?.()
    }
  }

  /**
   * Release the Session of a run that stopped making progress, so a stuck run cannot hold its Agent.
   * @param {string} requestId - the run whose Session is released.
   * @returns {Promise<void>} resolves after the handle is disposed.
   */
  async function abandon(requestId) {
    const handle = handles.get(requestId)
    if (!handle) return
    handles.delete(requestId)
    try { await handle.dispose() } catch { /* the run is already recorded as timed out */ }
  }

  /** Release every Session this plugin created; Cordis also disposes them with the plugin fiber. */
  async function dispose() {
    const pending = [...handles.values()]
    handles.clear()
    for (const handle of pending) {
      try { await handle.dispose() } catch { /* teardown continues with the remaining handles */ }
    }
  }

  return { launch, abandon, dispose }
}
