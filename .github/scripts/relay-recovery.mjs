#!/usr/bin/env node
// .github/scripts/relay-recovery.mjs - deploy-site's self-healing path for a
// changelog-sync (the relay) that never ran.
//
// GitHub does not promise every scheduled run. It throttles and drops them, and
// this repository's Actions history shows it: on 2026-12-08 the relay created no
// run at all between 05:27 and 11:21 UTC (run numbers 8853 -> 8854) while
// deploy-site kept firing on its own cron and its freshness gate went red, four
// times, over data nobody had refreshed. Nothing was wrong with the relay code
// and nothing was queued, skipped or cancelled -- the trigger never happened. A
// cron cannot be the only way to start the relay, so deploy.yml calls this
// script when its preflight finds stale data:
//
//   1. If a relay run is already queued or in progress, use that one and do not
//      dispatch (no duplicate cycles, no runaway dispatches).
//   2. Otherwise dispatch changelog-sync on the branch with the job's
//      GITHUB_TOKEN. deploy.yml grants `actions: write` for exactly this.
//   3. Poll main's data/changelog.json until it holds data NEWER than the stale
//      copy this run checked out AND inside the same 2x-sync-budget threshold
//      that `cli.mjs freshness` and the site's "[stale]" badge use. A full relay
//      cycle runs ~12 minutes (12m watch loop), which does not fit next to a
//      build inside deploy-site's 15-minute job timeout, so the wait ends when
//      the relay has PUBLISHED fresh data -- the thing the gate measures --
//      or when the relay run ends, whichever comes first. The hard cap keeps
//      the job inside its timeout either way.
//   4. Print one line when the data is recovered and one line when it gives up,
//      naming the relay's last run and its state.
//
// This script never writes data and never edits the checkout. deploy.yml
// re-checks out data/ from main and re-runs `node generator/cli.mjs freshness`
// after this exits 0, so the gate still only goes green on data that a real
// changelog-sync run published -- and still goes red when it did not.

import { readFile } from 'node:fs/promises'

const API = 'https://api.github.com'
const WORKFLOW = 'changelog-sync.yml'
const DATA_PATH = 'data/changelog.json'
const BRANCH = process.env.RECOVERY_BRANCH || 'main'
const ACTIVE_STATES = new Set(['requested', 'queued', 'pending', 'waiting', 'in_progress'])
const DEAD_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'stale', 'action_required'])
// A queued entry older than this is an API ghost, not a pending cycle (the
// relay itself uses the same 15-minute window when it decides to dispatch).
const ACTIVE_WINDOW_MS = 15 * 60000
const POLL_MS = 15000

const repo = process.env.GITHUB_REPOSITORY || ''
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ''

const argv = process.argv.slice(2)
function option (name, fallback) {
  const i = argv.indexOf(name)
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback
}

// The gate's threshold, computed the way cmdFreshness computes it: the sync
// budget (default 5m) doubled. Never raised here to make a recovery pass.
const budgetMin = Number(process.env.CHANGELOG_SYNC_STALE_MIN) > 0 ? Number(process.env.CHANGELOG_SYNC_STALE_MIN) : 5
const limitMs = budgetMin * 2 * 60000
const maxWaitMs = Math.max(30, Number(option('--max-wait-seconds', process.env.RECOVERY_MAX_WAIT_SECONDS || '420')) || 420) * 1000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const log = msg => console.log(`[recovery] ${msg}`)
const minutes = ms => `${Math.max(0, Math.floor(ms / 60000))}m`

function relayLine (run) {
  if (!run) return 'no changelog-sync run is visible: the relay has not run at all (a dropped cron or a disabled workflow)'
  const state = run.conclusion ? `${run.status}/${run.conclusion}` : run.status
  return `relay run #${run.run_number} ${state} created ${run.created_at} (${run.html_url})`
}

async function github (path, { method = 'GET', body, accept = 'application/vnd.github+json' } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept,
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`GitHub ${method} ${path} -> HTTP ${response.status}: ${text.slice(0, 300)}`)
  }
  if (response.status === 204) return null
  return accept.endsWith('raw') ? response.text() : response.json()
}

async function listRuns () {
  const data = await github(`/repos/${repo}/actions/workflows/${WORKFLOW}/runs?per_page=20`)
  return data.workflow_runs || []
}

async function remoteDoc () {
  const text = await github(`/repos/${repo}/contents/${DATA_PATH}?ref=${BRANCH}`, { accept: 'application/vnd.github.raw' })
  return JSON.parse(text)
}

function giveUp (reason, run) {
  console.error(`::error::relay recovery gave up: ${reason}`)
  console.error(`::error::${relayLine(run)}`)
  return 1
}

async function main () {
  if (!repo || !token) {
    console.error('::error::relay recovery needs GITHUB_REPOSITORY and a GH_TOKEN with actions:write (deploy.yml sets both); it cannot dispatch changelog-sync')
    return 1
  }

  const local = JSON.parse(await readFile(DATA_PATH, 'utf8'))
  const baseline = Date.parse(local.generatedAt || '') || 0
  log(`stale checkout: ${DATA_PATH} generated ${minutes(Date.now() - baseline)} ago (head ${String(local.headSha || '?').slice(0, 10)}); the gate allows ${limitMs / 60000}m`)

  let runs
  try {
    runs = await listRuns()
  } catch (err) {
    console.error(`::error::relay recovery cannot read changelog-sync runs: ${err.message}`)
    return 1
  }

  const active = runs.filter(run => ACTIVE_STATES.has(run.status) && Date.now() - Date.parse(run.created_at) < ACTIVE_WINDOW_MS)
  let recoveryRun = active[0] || null
  let dispatchedAt = 0
  if (recoveryRun) {
    log(`no dispatch: changelog-sync run #${recoveryRun.run_number} is already ${recoveryRun.status}; waiting for the data it publishes`)
  } else {
    try {
      await github(`/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', body: { ref: BRANCH } })
    } catch (err) {
      console.error(`::error::relay recovery could not dispatch ${WORKFLOW} on ${BRANCH}: ${err.message}`)
      console.error(`::error::${relayLine(runs[0])}`)
      console.error('::error::the data stays stale and the freshness gate below stays red')
      return 1
    }
    dispatchedAt = Date.now()
    log(`dispatched ${WORKFLOW} on ${BRANCH}: no relay run was queued or in progress (a dropped cron)`)
  }

  const deadline = Date.now() + maxWaitMs
  let lastRelay = recoveryRun || runs[0] || null
  let nextLogAt = Date.now() + 60000
  let lastAge = null

  while (true) {
    try {
      const current = await listRuns()
      if (dispatchedAt && !recoveryRun) {
        const mine = current.find(run => run.event === 'workflow_dispatch' && Date.parse(run.created_at) >= dispatchedAt - 5000)
        if (mine) {
          recoveryRun = mine
          log(`recovery run #${mine.run_number} is ${mine.status}`)
        }
      }
      if (recoveryRun) {
        const tracked = current.find(run => run.id === recoveryRun.id)
        if (tracked) recoveryRun = tracked
      }
      if (current[0] && (!lastRelay || Date.parse(current[0].created_at) > Date.parse(lastRelay.created_at))) lastRelay = current[0]
      if (recoveryRun) lastRelay = recoveryRun
    } catch (err) {
      log(`run list failed (${err.message}); retrying`)
    }

    let doc = null
    try {
      doc = await remoteDoc()
    } catch (err) {
      log(`cannot read ${DATA_PATH} on ${BRANCH} yet (${err.message}); retrying`)
    }
    if (doc) {
      const at = Date.parse(doc.generatedAt || '') || 0
      const age = Date.now() - at
      lastAge = age
      // Newer than the stale copy this run checked out, and inside the same
      // threshold the freshness gate and the site badge use.
      if (at > baseline && age < limitMs) {
        log(`recovered: ${DATA_PATH} on ${BRANCH} is ${minutes(age)} old (this checkout was ${minutes(Date.now() - baseline)}); head ${String(doc.headSha || '?').slice(0, 10)}`)
        console.log('::notice::relay recovery found fresh data published by changelog-sync; re-checking the checkout')
        return 0
      }
    }

    // A relay that ran and published nothing is a different fault from one that
    // never started; stop waiting as soon as it is conclusive.
    if (lastRelay && lastRelay.status === 'completed' && DEAD_CONCLUSIONS.has(lastRelay.conclusion)) {
      return giveUp(`relay run ended ${lastRelay.conclusion} and ${BRANCH} still holds no data newer than this checkout`, lastRelay)
    }

    if (Date.now() >= deadline) {
      const waited = Math.round(maxWaitMs / 1000)
      return giveUp(`no fresh data on ${BRANCH} within ${waited}s (main data age: ${lastAge === null ? 'unreadable' : minutes(lastAge)})`, lastRelay)
    }

    if (Date.now() >= nextLogAt) {
      const state = recoveryRun ? `run #${recoveryRun.run_number} ${recoveryRun.status}` : 'no relay run yet'
      log(`waiting for fresh data: ${state}; main data ${lastAge === null ? 'unreadable' : minutes(lastAge)} old`)
      nextLogAt = Date.now() + 60000
    }

    await sleep(POLL_MS)
  }
}

process.exit(await main())
