/**
 * llama.cpp `-lv 4` context-checkpoint log parser.
 *
 * llama-server only exposes context checkpoints as plain-text log lines.  This
 * module turns those lines into telemetry records: live (the child's stdout /
 * stderr chunks) and for old runs (the already-written llama-server log) share
 * the same state machine.  It is deliberately dependency-free and fail-safe:
 * malformed input or a changed upstream wording is silently ignored — logging
 * must never break inference.
 *
 * Record kinds (all have `kind` and ISO `ts`):
 *   ctx-config  { max, minSpacing }
 *   ctx-event   { op, slot, taskId, posMin, posMax, nTokens, sizeMiB, ... }
 *   ctx-check   { taskId, slot, promptTokens, cachedTokensAtStart, against,
 *                 positionsBefore, checked, erased, fullReprocess, positionsAfter }
 *   ctx-state   { positions, detail, taskId, cacheTable }
 */

const PREFILTER = [
  'checkpoint',
  'create_check',
  'new prompt',
  'cached n_tokens',
  'stop processing',
  'update:',
  // L7 itself has none of the words above, but it belongs to the same check.
  'forcing full prompt re-processing',
]

const RE = {
  config: /context checkpoints enabled,\s*max\s*=\s*(\d+),\s*min spacing\s*=\s*(\d+)/,
  create: /created context checkpoint\s+(\d+)\s+of\s+(\d+)\s*\(\s*pos_min\s*=\s*(\d+),\s*pos_max\s*=\s*(\d+),\s*n_tokens\s*=\s*(\d+),\s*size\s*=\s*([0-9.]+)\s*MiB\s*\)/,
  eraseClose: /erasing context checkpoint too close to a later one\s*\(\s*pos_min\s*=\s*(\d+),\s*pos_max\s*=\s*(\d+),\s*n_tokens\s*=\s*(\d+),\s*size\s*=\s*([0-9.]+)\s*MiB\s*\)/,
  eraseOld: /erasing old context checkpoint\s*\(\s*pos_min\s*=\s*(\d+),\s*pos_max\s*=\s*(\d+),\s*n_tokens\s*=\s*(\d+),\s*size\s*=\s*([0-9.]+)\s*MiB\s*\)/,
  eraseInvalid: /erased invalidated context checkpoint\s*\(\s*pos_min\s*=\s*(\d+),\s*pos_max\s*=\s*(\d+),\s*n_tokens\s*=\s*(\d+),\s*n_swa\s*=\s*(-?\d+),\s*pos_next\s*=\s*(-?\d+),\s*size\s*=\s*([0-9.]+)\s*MiB\s*\)/,
  check: /checking checkpoint with\s*\[\s*(\d+)\s*,\s*(\d+)\s*\]\s*against\s+(\d+)/,
  reprocess: /forcing full prompt re-processing due to lack of cache data/i,
  newPrompt: /new prompt,\s*n_ctx_slot\s*=\s*(\d+),\s*n_keep\s*=\s*(\d+),\s*task\.n_tokens\s*=\s*(\d+)/,
  cached: /cached n_tokens\s*=\s*(\d+),\s*memory_seq_rm\s*\[(\d+),\s*end\)/,
  cacheTable: /\bprompt\s+([0-9a-f]+):\s*(\d+)\s+tokens,\s*checkpoints:\s*(\d+),\s*([0-9.]+)\s*MiB/i,
  stop: /stop processing:\s*n_tokens\s*=\s*(\d+),\s*truncated\s*=\s*(\d+)/,
  slotTask: /\bid\s+(-?\d+)\s*\|\s*task\s+(-?\d+)\b/,
}

const MAX_LINE_BUFFER = 1024 * 1024

function toIso(ts) {
  if (ts instanceof Date) {
    if (Number.isFinite(ts.getTime())) return ts.toISOString()
  } else if (typeof ts === 'number') {
    if (Number.isFinite(ts)) return new Date(ts).toISOString()
  } else if (typeof ts === 'string' && ts) {
    const n = Date.parse(ts)
    if (Number.isFinite(n)) return new Date(n).toISOString()
  }
  return new Date().toISOString()
}

function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function slotTask(body) {
  const m = RE.slotTask.exec(body)
  if (!m) return { slot: null, taskId: null }
  return { slot: Number(m[1]), taskId: Number(m[2]) }
}

function positionsFrom(map) {
  return [...map.keys()].sort((a, b) => a - b)
}

function snapshotOf(map) {
  return [...map.values()]
    .sort((a, b) => a.posMin - b.posMin)
    .map((c) => ({ pos: c.posMin, nTokens: c.nTokens, sizeMiB: c.sizeMiB }))
}

/**
 * @param {{ onRecord?: (record: object) => void }} [options]
 */
export function createCtxLogParser(options = {}) {
  const onRecord = typeof options.onRecord === 'function' ? options.onRecord : null
  const checkpoints = new Map()
  const buffers = new Map()
  let currentTask = null
  let pendingCheck = null
  let pendingCacheTable = []
  let configSeen = false

  function emit(rec) {
    if (!onRecord) return
    try { onRecord(rec) } catch (e) { /* best effort: never break inference */ }
  }

  function emitState(ts) {
    emit({
      kind: 'ctx-state',
      ts: toIso(ts),
      positions: positionsFrom(checkpoints),
      detail: snapshotOf(checkpoints),
      taskId: currentTask ? currentTask.taskId : null,
      cacheTable: pendingCacheTable.slice(),
    })
    pendingCacheTable = []
  }

  function newCheck(task) {
    return {
      taskId: task.taskId,
      slot: task.slot,
      promptTokens: task.promptTokens,
      cachedTokensAtStart: task.cachedAtStart == null ? null : task.cachedAtStart,
      against: null,
      positionsBefore: null,
      checked: [],
      erased: [],
      fullReprocess: false,
    }
  }

  function ensureCheck() {
    if (pendingCheck) return pendingCheck
    if (!currentTask) return null
    pendingCheck = newCheck(currentTask)
    return pendingCheck
  }

  function flushCheck(ts) {
    if (!pendingCheck) return
    const p = pendingCheck
    const rec = {
      kind: 'ctx-check',
      ts: toIso(ts),
      taskId: p.taskId,
      slot: p.slot,
      promptTokens: p.promptTokens,
      cachedTokensAtStart: p.cachedTokensAtStart,
      against: p.against,
      positionsBefore: p.positionsBefore == null ? null : p.positionsBefore.slice(),
      checked: p.checked.map((pair) => pair.slice()),
      erased: p.erased.slice(),
      fullReprocess: !!p.fullReprocess,
      positionsAfter: positionsFrom(checkpoints),
    }
    if (p.againstAmbiguous) rec.againstAmbiguous = true
    emit(rec)
    pendingCheck = null
  }

  function eventRecord(ts, op, body, fields, extra) {
    const st = slotTask(body)
    const taskId = st.taskId != null ? st.taskId : (currentTask ? currentTask.taskId : null)
    const slot = st.slot != null ? st.slot : (currentTask ? currentTask.slot : null)
    const rec = {
      kind: 'ctx-event',
      ts: toIso(ts),
      op,
      slot,
      taskId,
      posMin: fields.posMin,
      posMax: fields.posMax,
      nTokens: fields.nTokens,
      sizeMiB: fields.sizeMiB,
    }
    if (extra) Object.assign(rec, extra)
    emit(rec)
    return { taskId, slot }
  }

  function applyEvent(ts, op, body, fields, extra, update) {
    eventRecord(ts, op, body, fields, extra)
    const changed = update()
    if (changed) emitState(ts)
  }

  function handleLine(body, ts) {
    const lower = body.toLowerCase()
    if (!PREFILTER.some((needle) => lower.includes(needle))) return

    let m
    if ((m = RE.config.exec(body))) {
      if (configSeen) return
      configSeen = true
      emit({
        kind: 'ctx-config',
        ts: toIso(ts),
        max: Number(m[1]),
        minSpacing: Number(m[2]),
      })
      return
    }

    if ((m = RE.create.exec(body))) {
      const fields = {
        posMin: Number(m[3]), posMax: Number(m[4]),
        nTokens: Number(m[5]), sizeMiB: Number(m[6]),
      }
      applyEvent(ts, 'create', body, fields, { seq: Number(m[1]), max: Number(m[2]) }, () => {
        checkpoints.set(fields.posMin, {
          posMin: fields.posMin,
          posMax: fields.posMax,
          nTokens: fields.nTokens,
          sizeMiB: fields.sizeMiB,
          createdAtTask: slotTask(body).taskId,
          seq: Number(m[1]),
        })
        return true
      })
      return
    }

    if ((m = RE.eraseClose.exec(body))) {
      const fields = {
        posMin: Number(m[1]), posMax: Number(m[2]),
        nTokens: Number(m[3]), sizeMiB: Number(m[4]),
      }
      applyEvent(ts, 'erase-close', body, fields, null, () => checkpoints.delete(fields.posMin))
      return
    }

    if ((m = RE.eraseOld.exec(body))) {
      const fields = {
        posMin: Number(m[1]), posMax: Number(m[2]),
        nTokens: Number(m[3]), sizeMiB: Number(m[4]),
      }
      applyEvent(ts, 'erase-old', body, fields, null, () => checkpoints.delete(fields.posMin))
      return
    }

    if ((m = RE.eraseInvalid.exec(body))) {
      const fields = {
        posMin: Number(m[1]), posMax: Number(m[2]),
        nTokens: Number(m[3]), sizeMiB: Number(m[6]),
      }
      const extra = { nSwa: Number(m[4]), posNext: Number(m[5]) }
      const st = slotTask(body)
      const taskId = st.taskId != null ? st.taskId : (currentTask ? currentTask.taskId : null)
      eventRecord(ts, 'erase-invalid', body, fields, extra)
      if (pendingCheck && (pendingCheck.taskId === taskId || (currentTask && currentTask.taskId === taskId))) {
        pendingCheck.erased.push(fields.posMin)
      }
      if (checkpoints.delete(fields.posMin)) emitState(ts)
      return
    }

    if ((m = RE.check.exec(body))) {
      const p = ensureCheck()
      if (!p) return
      if (p.positionsBefore == null) p.positionsBefore = positionsFrom(checkpoints)
      p.checked.push([Number(m[1]), Number(m[2])])
      const against = Number(m[3])
      if (p.against == null) p.against = against
      else if (p.against !== against) p.againstAmbiguous = true
      return
    }

    if (RE.reprocess.test(body)) {
      const p = ensureCheck()
      if (p) p.fullReprocess = true
      return
    }

    if ((m = RE.newPrompt.exec(body))) {
      const st = slotTask(body)
      const taskId = st.taskId
      if (pendingCheck && pendingCheck.taskId !== taskId) flushCheck(ts)
      const task = {
        taskId,
        slot: st.slot,
        promptTokens: Number(m[3]),
        cachedAtStart: null,
      }
      currentTask = task
      if (pendingCheck && pendingCheck.taskId === taskId) {
        // A repeated new-prompt line for the same task: refresh the prompt
        // metadata but keep the checks already accumulated for it.
        pendingCheck.promptTokens = task.promptTokens
        pendingCheck.cachedTokensAtStart = null
      } else {
        pendingCheck = newCheck(task)
      }
      return
    }

    if ((m = RE.cached.exec(body))) {
      const n = Number(m[1])
      if (currentTask && currentTask.cachedAtStart == null) currentTask.cachedAtStart = n
      const p = ensureCheck()
      if (p && p.cachedTokensAtStart == null) p.cachedTokensAtStart = n
      return
    }

    if ((m = RE.cacheTable.exec(body))) {
      pendingCacheTable.push({
        promptId: m[1],
        tokens: Number(m[2]),
        checkpoints: Number(m[3]),
        sizeMiB: Number(m[4]),
      })
      return
    }

    if ((m = RE.stop.exec(body))) {
      const st = slotTask(body)
      if (pendingCheck && (st.taskId == null || pendingCheck.taskId === st.taskId)) flushCheck(ts)
      if (currentTask && (st.taskId == null || currentTask.taskId === st.taskId)) currentTask = null
    }
  }

  return {
    /** Feed one line (with an optional `[ISO] ` timestamp prefix). */
    feedLine(line, ts) {
      try {
        if (line == null) return
        let text = stripAnsi(String(line)).replace(/\r$/, '')
        if (!text) return
        let fallback = ts
        const m = /^\[([^\]]+)\]\s?(.*)$/.exec(text)
        if (m) {
          const t = Date.parse(m[1])
          if (Number.isFinite(t)) {
            fallback = m[1]
            text = m[2]
          }
        }
        handleLine(text, fallback)
      } catch (e) { /* fail-safe */ }
    },

    /** Feed raw text chunks; partial lines are buffered until a newline. */
    push(text, ts, stream) {
      try {
        if (text == null) return
        const key = stream == null ? 'default' : String(stream)
        let buf = (buffers.get(key) || '') + stripAnsi(String(text))
        buf = buf.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx)
          buf = buf.slice(idx + 1)
          this.feedLine(line, ts)
        }
        if (buf.length > MAX_LINE_BUFFER) buf = buf.slice(-MAX_LINE_BUFFER)
        buffers.set(key, buf)
      } catch (e) { /* fail-safe */ }
    },

    /** Process any dangling line, then flush the pending ctx-check. */
    flush(ts) {
      try {
        for (const [key, buf] of buffers) {
          if (buf) this.feedLine(buf, ts)
          buffers.set(key, '')
        }
        flushCheck(ts)
      } catch (e) { /* fail-safe */ }
    },

    /** Read-only view of the current checkpoint set (for tests/debugging).
     *  `enabled` is true once a `context checkpoints enabled` config line was
     *  seen, so callers can tell "0 checkpoints" apart from "-lv 4 not on". */
    state() {
      return {
        positions: positionsFrom(checkpoints),
        detail: snapshotOf(checkpoints),
        currentTask: currentTask ? { ...currentTask } : null,
        enabled: configSeen,
      }
    },
  }
}
