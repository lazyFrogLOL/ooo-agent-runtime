// A real, owner-scoped Harness job. Install the waiter synchronously so the
// host does not also deliver a completion notice into the next model turn.
export function startJob(jobs, owner, ref, signal, timeoutMs, execute) {
  if (!jobs || !owner) throw Error('Lite requires an active Harness Jobs controller and owner')
  signal.throwIfAborted()
  const cancel = new AbortController()
  const work = AbortSignal.any([cancel.signal, signal])
  let done
  const id = jobs.start({
    kind: 'ooo', owner, label: 'Approved read ' + ref,
    run() {
      done = Promise.resolve().then(() => {
        work.throwIfAborted()
        return execute(work)
      }).then(result => ({ status: 'completed', result }), () => ({ status: work.aborted ? 'killed' : 'failed' }))
      return { done, cancel: () => cancel.abort() }
    },
  })
  const stop = () => {
    cancel.abort()
    try { jobs.kill(id, owner, 'turn cancelled') } catch { /* owner teardown */ }
  }
  signal.addEventListener('abort', stop, { once:true })
  if (signal.aborted) stop()
  const result = (async () => {
    try {
      // Keep the waiter alive during cancellation. Aborting the waiter before
      // the worker settles lets tool-jobs inject a notice into the next turn.
      const view = await jobs.wait(id, timeoutMs, owner)
      signal.throwIfAborted()
      if (view.status !== 'completed') throw Error('background input ' + ref + ' did not complete')
      const text = jobs.read(id, owner).result
      if (typeof text !== 'string' || !text.trim()) throw Error('no background evidence for ' + ref)
      return text
    } finally {
      signal.removeEventListener('abort', stop)
      try {
        if (['running','stopping'].includes(jobs.get(id,owner).status)) {
          // A timed-out wait has already detached from the registry.
          const drained = jobs.wait(id, timeoutMs, owner)
          stop()
          await drained
        }
      } finally {
        await done
        try { jobs.remove(id, owner) } catch { /* registry already disposed or draining */ }
      }
    }
  })()
  return { id, result }
}
