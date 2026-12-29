import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_FILE = /^(?:\.nojekyll|[^/]+\.(?:html|js|json|png|jpe?g|ico|webp|webmanifest|svg|css))$/
const FOLDERS = ['assets/', 'bilder/', 'videos/']
const PARALLEL = 8
const TRIES = 4

/** The anonymous address of a file inside the shared OneDrive folder. */
export function shareUrl(link, path) {
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  return `https://api.onedrive.com/v1.0/shares/u!${Buffer.from(link, 'utf8').toString('base64url')}/root:/${encoded}:/content`
}

/** Refuses names that leave the folder; keeps only the files that belong to the phone page. */
export function entriesAllowed(names) {
  const files = names.filter((name) => !name.endsWith('/'))
  for (const name of files) {
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.includes('\\') || name.split('/').includes('..')) return { ok: false, reason: `unsafe path in the file list: ${name}` }
  }
  return { ok: true, keep: files.filter((name) => ROOT_FILE.test(name) || FOLDERS.some((folder) => name.startsWith(folder))) }
}

/** True when the shared folder holds a state the live page does not have yet. */
export function needsDeploy(remote, live) {
  if (!remote) return false
  return !live || live.sha256 !== remote.sha256
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readJson(fetchFn, url) {
  const response = await fetchFn(url)
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`Fetching ${url.split('?')[0]} failed with status ${response.status}`)
  try {
    return JSON.parse(await response.text())
  } catch {
    return undefined
  }
}

/** One file; a short server error (429, 5xx) is tried again, a missing file (404) means OneDrive has not delivered it yet. */
async function download(fetchFn, url, retryWaitMs) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetchFn(url)
    if (response.ok) return new Uint8Array(await response.arrayBuffer())
    const again = response.status === 429 || response.status >= 500
    if (!again || attempt === TRIES) return undefined
    await wait(retryWaitMs * attempt)
  }
}

/** Downloads the files of the export when it differs from the live page and puts them into `<outDir>/site`. */
export async function fetchExport({ link, liveStandUrl, outDir, fetchFn = fetch, retryWaitMs = 2000 }) {
  const remote = await readJson(fetchFn, shareUrl(link, 'stand.json'))
  if (!remote || typeof remote.sha256 !== 'string' || !Array.isArray(remote.files)) return { deploy: false, reason: 'no export found' }
  const live = await readJson(fetchFn, `${liveStandUrl}?t=${Date.now()}`)
  if (!needsDeploy(remote, live)) return { deploy: false, reason: 'live page is up to date' }

  const checked = entriesAllowed(remote.files.map((f) => String(f.path)))
  if (!checked.ok) throw new Error(checked.reason)
  if (!checked.keep.includes('index.html')) throw new Error('The export has no index.html')
  const wanted = remote.files.filter((f) => checked.keep.includes(f.path))

  const site = join(outDir, 'site')
  rmSync(site, { recursive: true, force: true })
  const queue = [...wanted]
  let incomplete = false
  const worker = async () => {
    for (let file = queue.shift(); file && !incomplete; file = queue.shift()) {
      const bytes = await download(fetchFn, shareUrl(link, `site/${file.path}`), retryWaitMs)
      if (!bytes || bytes.length !== file.size || sha256(bytes) !== file.sha256) {
        incomplete = true
        return
      }
      mkdirSync(dirname(join(site, file.path)), { recursive: true })
      writeFileSync(join(site, file.path), bytes)
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker))
  if (incomplete) {
    rmSync(site, { recursive: true, force: true })
    return { deploy: false, reason: 'files are not complete yet' }
  }
  writeFileSync(join(site, '.nojekyll'), '\n')
  writeFileSync(join(site, 'stand.json'), JSON.stringify(remote))
  return { deploy: true }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const link = process.env.ONEDRIVE_SHARE
  const liveStandUrl = process.env.LIVE_STAND_URL
  const outDir = process.argv[2] ?? 'out'
  if (!link || !liveStandUrl) {
    console.error('ONEDRIVE_SHARE and LIVE_STAND_URL must be set')
    process.exit(1)
  }
  const result = await fetchExport({ link, liveStandUrl, outDir })
  console.log(result.deploy ? 'Deploying the new state.' : `Nothing to do: ${result.reason}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${result.deploy}\n`)
}
