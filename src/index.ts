import { registerResourceAction, request as apiRequest, console, player, musicList, configuration, app, dataConverter } from './shared/hostApi'
import { createSearchPagination } from './shared/searchPagination'
import { cacheResourceIds, getCachedResourceIds, type ResourceIds } from './shared/resourceIdCache'
import { buildMusicId, getGdSource, getRawMusicId, toGdSource } from './identity'
import { promptLegacyMigration, setupMigrationCommands, shouldRejectLegacySource } from './migration'
import { setupSignServerSettingsCommand } from './signServerSettings'
import { showUpdateNotice } from './updateNotice'

// Any Listen 提供的扩展 VM 全局对象。
interface PlaybackAbortSignal {
  readonly aborted: boolean
  addEventListener?: (type: 'abort', listener: () => void, options?: { once?: boolean }) => void
  removeEventListener?: (type: 'abort', listener: () => void) => void
}
declare class AbortController {
  readonly signal: PlaybackAbortSignal
  abort(): void
}
type PlaybackSignal = AbortController['signal']

const MAIN_API_URL = 'https://music-api.gdstudio.xyz/api.php'
const CONFIG_PRELOAD_QUALITY_ON_SEARCH = 'preloadQualityOnSearch'
const CONFIG_USE_ORG_SOURCE = 'useOrgSource'
const PLAYBACK_URL_ATTEMPTS = 3
const PLAYBACK_URL_RETRY_DELAY = 2000
const PLAYBACK_URL_ATTEMPT_TIMEOUT = 8000
// Public API advertises 5 requests / 10 seconds and 10 requests / minute.
// Keep a safety margin below both limits for retries and clock-boundary jitter.
const MAIN_API_RATE_LIMITS = [
  { windowMs: 10_000, maxRequests: 4 },
  { windowMs: 60_000, maxRequests: 8 },
] as const
// Covers are useful but must not consume every slot while the user is waiting
// to play a song. Reserve capacity for interactive requests.
const MAIN_API_BACKGROUND_PRIORITY = 3
const MAIN_API_BACKGROUND_RATE_LIMITS = [
  { windowMs: 10_000, maxRequests: 2 },
  { windowMs: 60_000, maxRequests: 5 },
] as const
const MAIN_API_QUEUE_RECHECK_INTERVAL = 100
const MAIN_API_NETWORK_COOLDOWN = 5_000
const MAIN_API_CHALLENGE_COOLDOWN = 60_000
const MAIN_API_BUSY_COOLDOWN = 10_000
const MAIN_API_GATEWAY_COOLDOWN = 15_000

// ========== org 音源(经签名服务器直连 GDStudio)==========

// org 系列音源及启用 useOrgSource 后的主 API 音源(netease/kuwo/joox/bilibili):
// 请求需带签名,由 gdstudio-server 的 /sign 端点组装成品请求后按原样发出
const ORG_SOURCES = new Set(['tencent', 'tidal', 'qobuz', 'apple', 'ytmusic', 'spotify'])
const CONFIG_SIGN_SERVER_URL = 'signServerUrl'
const CONFIG_SIGN_KEY = 'signKey'

let preloadQualityOnSearch = true
let useOrgSource = false
let signServerUrl = ''
let signKey = ''

const isOrgSource = (source: string | number | null | undefined) => {
  const value = String(source || '')
  return useOrgSource || ORG_SOURCES.has(toGdSource(value) || value)
}

const configReady = configuration?.getConfigs?.<[boolean, string, string, boolean]>([
  CONFIG_PRELOAD_QUALITY_ON_SEARCH, CONFIG_SIGN_SERVER_URL, CONFIG_SIGN_KEY, CONFIG_USE_ORG_SOURCE,
]).then(([preload, signUrl, signKeyValue, useOrg]) => {
  preloadQualityOnSearch = preload !== false
  signServerUrl = typeof signUrl === 'string' ? signUrl.trim() : ''
  signKey = typeof signKeyValue === 'string' ? signKeyValue.trim() : ''
  useOrgSource = useOrg === true
}).catch(() => {})

configuration?.onConfigChanged?.((keys: string[], config: Record<string, unknown>) => {
  if (keys.includes(CONFIG_PRELOAD_QUALITY_ON_SEARCH)) {
    preloadQualityOnSearch = config[CONFIG_PRELOAD_QUALITY_ON_SEARCH] !== false
  }
  if (keys.includes(CONFIG_USE_ORG_SOURCE)) {
    useOrgSource = config[CONFIG_USE_ORG_SOURCE] === true
    searchCache = undefined
  }
  if (keys.includes(CONFIG_SIGN_SERVER_URL)) {
    signServerUrl = typeof config[CONFIG_SIGN_SERVER_URL] === 'string' ? config[CONFIG_SIGN_SERVER_URL].trim() : ''
  }
  if (keys.includes(CONFIG_SIGN_KEY)) {
    signKey = typeof config[CONFIG_SIGN_KEY] === 'string' ? config[CONFIG_SIGN_KEY].trim() : ''
  }
})

// ======== 错误提示toast =========

let lastErrorNotifyAt = 0
const ERROR_NOTIFY_INTERVAL = 5000

function showErrorToast(message: string) {
  try {
    // 不传 modal → 宿主渲染为底部居中的 toast 通知，3 秒后自动消失
    const p = app?.showMessage?.(message, { type: 'error' })
    if (p && typeof (p as Promise<unknown>).catch === 'function') {
      void (p as Promise<unknown>).catch(() => {})
    }
  } catch (err) {
    console.error('[gdstudio] Failed to show error toast:', err)
  }
}

function notifyHttpError(statusCode: number | string, source?: string | number | null) {
  const now = Date.now()
  if (now - lastErrorNotifyAt < ERROR_NOTIFY_INTERVAL) return
  lastErrorNotifyAt = now
  const src = source ? ` [${source}]` : ''
  showErrorToast(`GD音乐台接口异常${src}：HTTP ${statusCode}，请稍后重试`)
}

function notifyNetworkError(source?: string | number | null) {
  const now = Date.now()
  if (now - lastErrorNotifyAt < ERROR_NOTIFY_INTERVAL) return
  lastErrorNotifyAt = now
  const src = source ? ` [${source}]` : ''
  showErrorToast(`GD音乐台接口连接失败${src}，请检查网络后重试`)
}

// org 音源未配置签名服务器时提示当前音源不可用。
function notifySignServerMissing(source?: string | number | null) {
  const now = Date.now()
  if (now - lastErrorNotifyAt < ERROR_NOTIFY_INTERVAL) return
  lastErrorNotifyAt = now
  const src = source ? ` [${source}]` : ''
  showErrorToast(`GD音乐台${src} 音源当前不可用`)
}

// ========== 工具函数 ==========

function buildQuery(obj: Record<string, string | number | null | undefined>) {
  const parts: string[] = []
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const val = obj[key]
      if (val != null) {
        parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(val)))
      }
    }
  }
  return parts.join('&')
}

function qualityToBr(quality: string): number | null {
  switch (quality) {
    case '128k': return 128
    case '192k': return 192
    case '320k': return 320
    case 'flac': return 740
    case 'flac24bit': return 999
    case 'wav': return 999
    case 'ape': return 999
    case 'dolby': return 999
    case 'master': return 999
    default: return null
  }
}

function brToQuality(br: number): string {
  if (br >= 999) return 'flac24bit'
  if (br >= 740) return 'flac'
  if (br >= 320) return '320k'
  if (br >= 192) return '192k'
  return '128k'
}

function buildQualitysFromBr(br: number): Record<string, { sizeStr: null }> {
  const qs: Record<string, { sizeStr: null }> = { '128k': { sizeStr: null } }
  if (br >= 192) qs['192k'] = { sizeStr: null }
  if (br >= 320) qs['320k'] = { sizeStr: null }
  if (br >= 740) qs.flac = { sizeStr: null }
  if (br >= 999) qs.flac24bit = { sizeStr: null }
  return qs
}

function buildInitialQualitys(): Record<string, { sizeStr: null }> {
  return { '128k': { sizeStr: null } }
}

function shouldShowInitialQuality(source: string) {
  return preloadQualityOnSearch
}

function getResponsePreview(data: unknown) {
  if (typeof data === 'string') return data.slice(0, 800)
  try {
    return JSON.stringify(data).slice(0, 800)
  } catch (_err) {
    return String(data).slice(0, 800)
  }
}

function bodyPreview(body: unknown, length = 500) {
  try {
    return (typeof body === 'string' ? body : JSON.stringify(body)).slice(0, length)
  } catch {
    return String(body).slice(0, length)
  }
}

function logSearchResponse(source: string | number | null | undefined, data: unknown) {
  const list = Array.isArray(data) ? data.slice(0, 3) : []
  const preview = list.map((item) => ({
    id: String((item as Record<string, unknown>).id || ''),
    name: String((item as Record<string, unknown>).name || ''),
    artist: (item as Record<string, unknown>).artist,
    album: (item as Record<string, unknown>).album,
    pic_id: (item as Record<string, unknown>).pic_id,
    lyric_id: (item as Record<string, unknown>).lyric_id,
  }))
  console.log(`[gdstudio] search response [${source}] first3: ${JSON.stringify(preview)}`)
}

function buildLyricInfo(musicInfo: Record<string, unknown>, lyric: string, tlyric?: string | null) {
  return {
    lyric,
    tlyric: tlyric || null,
    rlyric: null as string | null,
    awlyric: null as string | null,
    name: String(musicInfo.name || ''),
    singer: String(musicInfo.singer || ''),
    interval: (musicInfo.interval as string) || null,
  }
}

function formatInterval(seconds: number | string): string | null {
  if (!seconds || +seconds <= 0) return null
  const h = Math.floor(+seconds / 3600)
  const m = Math.floor((+seconds % 3600) / 60)
  const s = Math.floor(+seconds % 60)
  if (h > 0) {
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
  }
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
}

function parseArtist(artist: unknown): string {
  if (Array.isArray(artist)) return artist.join('、')
  if (artist == null) return ''
  return String(artist)
    .split(/[、&_;/,，|]/)
    .map((s: string) => s.trim())
    .filter(Boolean)
    .join('、')
}

function getOptionalResourceId(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const id = String(value).trim()
  return id || null
}

type ResourceIdType = 'pic' | 'lyric'

const resourceIdGettingPromises = new Map<string, Promise<ResourceIds>>()

function hasOwnResourceId(meta: Record<string, unknown> | undefined, key: '_picId' | '_lyricId') {
  return !!meta && Object.hasOwn(meta, key)
}

async function persistMigratedResourceIds(source: string, musicId: string, resourceIds: ResourceIds) {
  const gdSource = toGdSource(source)
  if (!gdSource || !musicList?.getAllUserLists || !musicList?.getListMusics || !musicList?.listAction) return

  const allLists = await musicList.getAllUserLists()
  const listInfos = [allLists.defaultList, allLists.loveList, allLists.lastPlayList, ...allLists.userList]
  const expectedMusicId = buildMusicId(gdSource, musicId)
  const visitedListIds = new Set<string>()
  const updates: Array<{ id: string; musicInfo: Record<string, unknown> }> = []

  for (const listInfo of listInfos) {
    const listId = String(listInfo?.id || '')
    if (!listId || visitedListIds.has(listId)) continue
    visitedListIds.add(listId)

    let musics: Array<Record<string, unknown>>
    try {
      musics = await musicList.getListMusics(listId) as unknown as Array<Record<string, unknown>>
    } catch (err) {
      console.warn(`[gdstudio] Failed to read list ${listId} during resource ID migration:`, err)
      continue
    }

    for (const targetMusic of musics) {
      if (targetMusic.isLocal || getOptionalResourceId(targetMusic.id) !== expectedMusicId) continue
      const targetMeta = targetMusic.meta as Record<string, unknown> | undefined
      if (!targetMeta || typeof targetMeta.source !== 'string' || toGdSource(targetMeta.source) !== gdSource) continue

      const nextMeta = { ...targetMeta }
      let changed = false
      if (!hasOwnResourceId(targetMeta, '_picId')) {
        nextMeta._picId = resourceIds.picId
        changed = true
      }
      if (!hasOwnResourceId(targetMeta, '_lyricId')) {
        nextMeta._lyricId = resourceIds.lyricId
        changed = true
      }
      if (!changed) continue

      nextMeta._gdResourceVersion = 1
      updates.push({
        id: listId,
        musicInfo: {
          ...targetMusic,
          meta: nextMeta,
        },
      })
    }
  }

  for (let index = 0; index < updates.length; index += 50) {
    await musicList.listAction({
      action: 'list_music_update',
      data: updates.slice(index, index + 50),
    } as never)
  }
  if (updates.length) console.log(`[gdstudio] Migrated resource IDs for ${source}:${musicId} in ${updates.length} list item(s)`)
}

async function ensureResourceIds(source: string, musicInfo: Record<string, unknown>, requiredType: ResourceIdType): Promise<ResourceIds> {
  await configReady
  const meta = musicInfo.meta as Record<string, unknown> | undefined
  const hadPicId = hasOwnResourceId(meta, '_picId')
  const hadLyricId = hasOwnResourceId(meta, '_lyricId')
  const currentIds: ResourceIds = {
    picId: getOptionalResourceId(meta?._picId),
    lyricId: getOptionalResourceId(meta?._lyricId),
  }
  if ((requiredType === 'pic' && hadPicId) || (requiredType === 'lyric' && hadLyricId)) return currentIds

  const musicId = getRawMusicId(musicInfo)
  const gdSource = toGdSource(source)
  if (!gdSource || !musicId) throw new Error(`[${source}] Cannot migrate resource IDs for ${musicId || 'unknown music'}`)
  const cacheKey = buildResourceCacheKey(gdSource, musicId)
  let getting = resourceIdGettingPromises.get(cacheKey)
  if (!getting) {
    getting = (async () => {
      const cachedIds = await getCachedResourceIds(gdSource, musicId)
      if (cachedIds) return cachedIds

      const queryName = typeof musicInfo.name === 'string' ? musicInfo.name.trim() : ''
      if (!queryName) throw new Error(`[${source}] Cannot migrate resource IDs without a music name`)
      const searchData = await apiCall({
        types: 'search',
        count: '50',
        source,
        pages: '1',
        name: queryName,
      })
      const searchList = (Array.isArray(searchData) ? searchData : []) as Array<Record<string, unknown>>
      const exactMusic = searchList.find((item) => getOptionalResourceId(item.id) === musicId)
      if (!exactMusic) throw new Error(`[${source}] Cannot find exact music ${musicId} while migrating resource IDs`)

      const resolvedIds: ResourceIds = {
        picId: getOptionalResourceId(exactMusic.pic_id),
        lyricId: getOptionalResourceId(exactMusic.lyric_id),
      }
      await cacheResourceIds(gdSource, musicId, resolvedIds)
      await persistMigratedResourceIds(source, musicId, resolvedIds).catch((err) => {
        console.error(`[gdstudio] Failed to persist resource IDs for ${source}:${musicId}:`, err)
      })
      return resolvedIds
    })().finally(() => {
      resourceIdGettingPromises.delete(cacheKey)
    })
    resourceIdGettingPromises.set(cacheKey, getting)
  }

  const resolvedIds = await getting
  const mergedIds: ResourceIds = {
    picId: hadPicId ? currentIds.picId : resolvedIds.picId,
    lyricId: hadLyricId ? currentIds.lyricId : resolvedIds.lyricId,
  }
  if (meta) {
    if (!hadPicId) meta._picId = mergedIds.picId
    if (!hadLyricId) meta._lyricId = mergedIds.lyricId
    meta._gdResourceVersion = 1
  }
  return mergedIds
}

type MusicInfo = ReturnType<typeof buildMusicInfo>

function buildMusicInfo(item: Record<string, unknown>, source: string, actualBr?: number, picUrl?: string) {
  const now = Date.now()
  let interval: string | null = null
  if (item.duration || item.interval) {
    const dur = Number(item.duration || item.interval)
    if (dur > 0) interval = formatInterval(dur)
  }

  return {
    id: buildMusicId(getGdSource(source), String(item.id)),
    name: String(item.name || ''),
    singer: parseArtist(item.artist),
    interval,
    isLocal: false,
    meta: {
      musicId: String(item.id),
      albumName: String(item.album || ''),
      picUrl: picUrl || null,
      source,
      qualitys: actualBr ? buildQualitysFromBr(actualBr) : (shouldShowInitialQuality(source) ? buildInitialQualitys() : {}),
      _picId: getOptionalResourceId(item.pic_id),
      _lyricId: getOptionalResourceId(item.lyric_id),
      _gdResourceVersion: 1,
      createTime: now,
      updateTime: now,
      posTime: now,
    },
  }
}

// ========== API 请求辅助 ==========

class MainApiRequestError extends Error {
  readonly statusCode: number | undefined
  readonly retryable: boolean

  constructor(message: string, options: { statusCode?: number; retryable: boolean; cause?: unknown }) {
    super(message, { cause: options.cause })
    this.name = 'MainApiRequestError'
    this.statusCode = options.statusCode
    this.retryable = options.retryable
  }
}

interface MainApiRawResponse {
  statusCode?: number
  body: unknown
  headers?: Record<string, string | string[] | undefined>
}

interface MainApiQueueEntry {
  priority: number
  signal?: PlaybackSignal
  run: () => Promise<MainApiRawResponse>
  resolve: (value: MainApiRawResponse) => void
  reject: (reason?: unknown) => void
}

const mainApiQueue: MainApiQueueEntry[] = []
const mainApiRequestStarts: Array<{ startedAt: number; priority: number }> = []
let mainApiCooldownUntil = 0
let mainApiQueueRunning = false

function getHeader(headers: Record<string, string | string[] | undefined> | undefined, name: string) {
  if (!headers) return undefined
  const target = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key]
  }
  return undefined
}

function parseRetryAfterMs(headers: Record<string, string | string[] | undefined> | undefined) {
  const raw = getHeader(headers, 'retry-after')
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) return 0
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0
}

function getMainApiCooldownMs(statusCode: number, headers: Record<string, string | string[] | undefined> | undefined) {
  let defaultMs = 0
  if (statusCode === 403 || statusCode === 429) defaultMs = MAIN_API_CHALLENGE_COOLDOWN
  else if (statusCode === 503) defaultMs = MAIN_API_BUSY_COOLDOWN
  else if (statusCode >= 520 && statusCode <= 524) defaultMs = MAIN_API_GATEWAY_COOLDOWN
  return Math.max(defaultMs, parseRetryAfterMs(headers))
}

function isRetryableMainApiStatus(statusCode: number) {
  return (
    statusCode === 408 ||
    statusCode === 425 ||
    statusCode === 429 ||
    statusCode === 500 ||
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504 ||
    (statusCode >= 520 && statusCode <= 524)
  )
}

function noteMainApiCooldown(durationMs: number) {
  if (durationMs > 0) mainApiCooldownUntil = Math.max(mainApiCooldownUntil, Date.now() + durationMs)
}

function getMainApiRequestPriority(params: Record<string, string | number | null | undefined>) {
  if (params.types === 'url') return 0
  if (params.types === 'search') return 1
  if (params.types === 'lyric') return 2
  return 3
}

async function waitForMainApiSlot(delayMs: number, signal?: PlaybackSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new MainApiRequestError('请求已取消', { retryable: false }))
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer != null) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(new MainApiRequestError('请求已取消', { retryable: false }))
    }
    timer = setTimeout(() => {
      cleanup()
      if (signal?.aborted) {
        reject(new MainApiRequestError('请求已取消', { retryable: false }))
      } else {
        resolve()
      }
    }, delayMs)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function getMainApiNextAllowedTime(now: number, priority: number) {
  while (mainApiRequestStarts.length && mainApiRequestStarts[0].startedAt <= now - MAIN_API_RATE_LIMITS[1].windowMs) {
    mainApiRequestStarts.shift()
  }

  let nextAllowed = mainApiCooldownUntil
  for (const { windowMs, maxRequests } of MAIN_API_RATE_LIMITS) {
    const recent = mainApiRequestStarts.filter(({ startedAt }) => startedAt > now - windowMs)
    if (recent.length >= maxRequests) {
      nextAllowed = Math.max(nextAllowed, recent[recent.length - maxRequests].startedAt + windowMs)
    }
  }
  if (priority >= MAIN_API_BACKGROUND_PRIORITY) {
    for (const { windowMs, maxRequests } of MAIN_API_BACKGROUND_RATE_LIMITS) {
      const recent = mainApiRequestStarts.filter(
        (start) => start.priority >= MAIN_API_BACKGROUND_PRIORITY && start.startedAt > now - windowMs
      )
      if (recent.length >= maxRequests) {
        nextAllowed = Math.max(nextAllowed, recent[recent.length - maxRequests].startedAt + windowMs)
      }
    }
  }
  return Math.max(now, nextAllowed)
}

function rejectAbortedMainApiRequests() {
  for (let index = mainApiQueue.length - 1; index >= 0; index--) {
    const entry = mainApiQueue[index]
    if (!entry.signal?.aborted) continue
    mainApiQueue.splice(index, 1)
    entry.reject(new MainApiRequestError('请求已取消', { retryable: false }))
  }
}

async function drainMainApiQueue() {
  if (mainApiQueueRunning) return
  mainApiQueueRunning = true
  try {
    while (true) {
      rejectAbortedMainApiRequests()
      const entry = mainApiQueue[0]
      if (!entry) return

      const now = Date.now()
      const nextAllowed = getMainApiNextAllowedTime(now, entry.priority)
      if (nextAllowed > now) {
        try {
          // Re-check periodically so newly queued interactive work can jump
          // ahead of a background task waiting for the next quota slot.
          await waitForMainApiSlot(Math.min(nextAllowed - now, MAIN_API_QUEUE_RECHECK_INTERVAL), entry.signal)
        } catch (err) {
          const index = mainApiQueue.indexOf(entry)
          if (index >= 0) mainApiQueue.splice(index, 1)
          entry.reject(err)
        }
        continue
      }

      mainApiQueue.shift()
      if (entry.signal?.aborted) {
        entry.reject(new MainApiRequestError('请求已取消', { retryable: false }))
        continue
      }

      // Reserve a rate-limit slot before starting the request. Requests remain
      // serial, so one slow call cannot overlap with a burst of queued calls.
      mainApiRequestStarts.push({ startedAt: now, priority: entry.priority })
      try {
        entry.resolve(await entry.run())
      } catch (err) {
        entry.reject(err)
      }
    }
  } finally {
    mainApiQueueRunning = false
    if (mainApiQueue.length) void drainMainApiQueue()
  }
}

async function scheduleMainApiRequest(
  params: Record<string, string | number | null | undefined>,
  signal: PlaybackSignal | undefined,
  run: () => Promise<MainApiRawResponse>
) {
  const priority = getMainApiRequestPriority(params)
  return new Promise<MainApiRawResponse>((resolve, reject) => {
    const entry: MainApiQueueEntry = { priority, signal, run, resolve, reject }
    const nextLowerPriorityIndex = mainApiQueue.findIndex((queued) => queued.priority > priority)
    if (nextLowerPriorityIndex < 0) mainApiQueue.push(entry)
    else mainApiQueue.splice(nextLowerPriorityIndex, 0, entry)
    void drainMainApiQueue()
  })
}

const picGettingPromises = new Map<string, Promise<string>>()

function buildResourceCacheKey(source: string, musicId: string) {
  return `${isOrgSource(source) ? 'org' : 'main'}|${source}|${musicId}`
}

function getMusicInfoSource(musicInfo: Record<string, unknown>) {
  return String((musicInfo.meta as Record<string, unknown> | undefined)?.source || '')
}

async function updatePlayingMusicInfo(source: string, hostMusicId: string, update: (musicInfo: Record<string, unknown>) => void) {
  try {
    for (let retry = 0; retry < 12; retry++) {
      const playInfo = await player?.getPlayInfo?.()
      const list = (playInfo as { list?: Array<{ listId?: string; musicInfo?: Record<string, unknown> }> } | undefined)?.list
      if (Array.isArray(list)) {
        const item = list.find((listItem) => {
          const musicInfo = listItem?.musicInfo
          return musicInfo && String(musicInfo.id || '') === hostMusicId && getMusicInfoSource(musicInfo) === source
        })
        const currentMusicInfo = item?.musicInfo
        const listId = item?.listId
        if (currentMusicInfo && listId) {
          update(currentMusicInfo)
          await musicList?.listAction?.({
            action: 'list_music_update',
            data: [{
              id: listId,
              musicInfo: currentMusicInfo as never,
            }],
          } as never)
          return
        }
      }

      await new Promise<void>((resolve) => { setTimeout(resolve, 250) })
    }
  } catch (err) {
    console.error('[gdstudio] Failed to update playing music info:', err)
  }
}

async function updatePlayingMusicQuality(source: string, hostMusicId: string, actualBr: number) {
  await updatePlayingMusicInfo(source, hostMusicId, (musicInfo) => {
    const targetMeta = musicInfo.meta as Record<string, unknown> | undefined
    if (targetMeta) targetMeta.qualitys = buildQualitysFromBr(actualBr)
  })
}

async function updatePlayingMusicPic(source: string, hostMusicId: string, picUrl: string) {
  await updatePlayingMusicInfo(source, hostMusicId, (musicInfo) => {
    const targetMeta = musicInfo.meta as Record<string, unknown> | undefined
    if (targetMeta) targetMeta.picUrl = picUrl
  })
}

function prefetchPlaybackPic(source: string, rawMusicId: string, hostMusicId: string, musicInfo: Record<string, unknown>) {
  const meta = musicInfo.meta as Record<string, unknown> | undefined
  void fetchMusicPic(source, musicInfo).then((url) => {
    if (meta) meta.picUrl = url
    void updatePlayingMusicPic(source, hostMusicId, url)
  }).catch((err) => {
    console.error(`[gdstudio] Failed to fetch pic for ${source}:${rawMusicId}:`, err)
  })
}

async function fetchMusicPic(source: string, musicInfo: Record<string, unknown>) {
  await configReady
  const musicId = getRawMusicId(musicInfo)
  const cacheKey = buildResourceCacheKey(source, musicId)
  const getting = picGettingPromises.get(cacheKey)
  if (getting) return getting

  const promise = (async () => {
    const { picId } = await ensureResourceIds(source, musicInfo, 'pic')
    if (!picId) throw new Error(`[${source}] No pic_id available for ${musicId}`)

    const data = await apiCall({
      types: 'pic',
      source,
      id: picId,
      size: '500',
    })

    console.log(`[gdstudio] pic response [${source}] musicId=${musicId} picId=${picId}: ${getResponsePreview(data)}`)

    if (data && data.url) {
      return String(data.url)
    }
    throw new Error('No pic URL for pic_id ' + picId)
  })().finally(() => {
    picGettingPromises.delete(cacheKey)
  })

  picGettingPromises.set(cacheKey, promise)
  return promise
}

async function apiCallMainApi(params: Record<string, string | number | null | undefined>, playbackSignal?: PlaybackSignal) {
  const body = buildQuery(params)

  let resp: MainApiRawResponse
  try {
    resp = await scheduleMainApiRequest(params, playbackSignal, async () => {
      try {
        const response = await apiRequest(MAIN_API_URL + '?' + body, {
          method: 'GET',
          timeout: 15000,
          signal: playbackSignal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'X-Requested-With': 'XMLHttpRequest',
            Referer: 'https://music.gdstudio.org/',
          },
        })
        const responseStatus = Number(response.statusCode)
        if (Number.isFinite(responseStatus) && responseStatus !== 200) {
          noteMainApiCooldown(getMainApiCooldownMs(responseStatus, response.headers))
        }
        return response
      } catch (err) {
        // The host HTTP client already retries transient network failures.
        // Pause separate logical requests too so a retry loop cannot refill
        // the queue immediately.
        noteMainApiCooldown(MAIN_API_NETWORK_COOLDOWN)
        throw err
      }
    })
  } catch (err) {
    if (playbackSignal?.aborted) throw err
    if (!playbackSignal) {
      console.error(`[gdstudio] request failed [${params.source}] types=${params.types}:`, err)
      notifyNetworkError(params.source)
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw new MainApiRequestError(`GDStudio API 请求失败: ${detail}`, { retryable: true, cause: err })
  }
  const statusCode = resp.statusCode ?? 0
  if (statusCode !== 200) {
    const numericStatusCode = Number(statusCode)
    const retryableStatus = Number.isFinite(numericStatusCode) && isRetryableMainApiStatus(numericStatusCode)
    if (!playbackSignal) {
      console.error(`[gdstudio] non-200 response (${statusCode}):`, typeof resp.body === 'string' ? resp.body.slice(0, 500) : JSON.stringify(resp.body).slice(0, 500))
      notifyHttpError(statusCode, params.source)
    }
    throw new MainApiRequestError(`GDStudio API returned HTTP ${statusCode}`, {
      statusCode: Number.isFinite(numericStatusCode) ? numericStatusCode : undefined,
      retryable: retryableStatus,
    })
  }
  const data = typeof resp.body === 'string' ? JSON.parse(resp.body) : resp.body
  if (params.types === 'search') logSearchResponse(params.source, data)
  return data
}

// org 音源:调签名服务器的 /sign 拿成品请求,按成品请求原样直发 GDStudio。
// 签名时效为秒级(实测 5~15s),因此每次调用都重新取签名,拿到后立即发送。
async function apiCallOrg(params: Record<string, string | number | null | undefined>, playbackSignal?: PlaybackSignal) {
  const source = String(params.source || '')
  if (!signServerUrl) {
    notifySignServerMissing(source)
    throw new Error('当前音源尚未配置')
  }

  // 组装 /sign 参数:op + 业务参数(与签名服务器的 op/参数一一对应;
  // 注意主 API 字段名 pages 对应签名服务器的 page)
  const signParams: Record<string, string | number> = { op: String(params.types), source }
  for (const key of Object.keys(params)) {
    if (key === 'types' || key === 'source') continue
    if (params[key] != null) signParams[key === 'pages' ? 'page' : key] = String(params[key])
  }
  const signHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  }
  if (signKey) signHeaders.Authorization = `Bearer ${signKey}`

  let signResp: { statusCode?: number; body: unknown }
  try {
    signResp = await apiRequest(signServerUrl.replace(/\/+$/, '') + '/sign?' + buildQuery(signParams), {
      method: 'GET',
      headers: signHeaders,
      timeout: 8000,
      signal: playbackSignal,
    })
  } catch (err) {
    if (!playbackSignal) {
      console.error(`[gdstudio] sign request failed [${source}]:`, err)
      notifyNetworkError(source)
    }
    throw err
  }
  if (signResp.statusCode !== 200) {
    if (!playbackSignal) {
      console.error(`[gdstudio] sign server non-200 (${signResp.statusCode}):`, bodyPreview(signResp.body, 300))
      notifyHttpError(signResp.statusCode ?? '?', source)
    }
    throw new Error(`签名服务器返回 ${signResp.statusCode}`)
  }
  let signData: {
    ok?: boolean
    error?: string
    req?: { url: string; method: string; headers: Record<string, string>; body: string | null }
  }
  try {
    // 宿主的 request 返回的 body 可能是已解析的对象,也可能是原始字符串,双态处理
    signData = (typeof signResp.body === 'string' ? JSON.parse(signResp.body) : signResp.body) as typeof signData
  } catch {
    throw new Error('签名服务器响应解析失败: ' + JSON.stringify(signResp.body).slice(0, 200))
  }
  if (!signData.ok || !signData.req || !signData.req.url) {
    throw new Error(`签名失败: ${signData.error || '未知错误'}`)
  }

  // 立即按成品请求原样发送(透传 url/method/headers/body)
  const req = signData.req
  let resp: { statusCode?: number; body: unknown }
  try {
    // VM 里没有 TextEncoder,用宿主提供的 dataConverter 做 utf-8 → 字节转换
    const binary = req.body != null ? await dataConverter(String(req.body), 'utf-8', 'binary') : undefined
    if (playbackSignal?.aborted) throw new Error('取链请求超时')
    resp = await apiRequest(req.url, {
      method: (req.method || 'POST') as never,
      headers: req.headers,
      binary,
      timeout: 15000,
      signal: playbackSignal,
    })
  } catch (err) {
    if (!playbackSignal) {
      console.error(`[gdstudio] direct request failed [${source}]:`, err)
      notifyNetworkError(source)
    }
    throw err
  }
  const statusCode = resp.statusCode ?? '?'
  if (statusCode !== 200) {
    if (!playbackSignal) {
      console.error(`[gdstudio] non-200 response (${statusCode}):`, bodyPreview(resp.body, 500))
      notifyHttpError(statusCode, source)
    }
    throw new Error(`GDStudio upstream returned HTTP ${statusCode}`)
  }
  const data = typeof resp.body === 'string' ? JSON.parse(resp.body) : resp.body
  if (params.types === 'search') logSearchResponse(params.source, data)
  return data
}

async function apiCall(
  params: Record<string, string | number | null | undefined>,
  playbackSignal?: PlaybackSignal,
): ReturnType<typeof apiCallMainApi> {
  await configReady
  const source = String(params.source || '')
  const logicalSource = toGdSource(source) || source
  const normalizedParams = source === logicalSource ? params : { ...params, source: logicalSource }
  return isOrgSource(logicalSource) ? apiCallOrg(normalizedParams, playbackSignal) : apiCallMainApi(normalizedParams, playbackSignal)
}

// ========== 资源操作 ==========

interface SearchItem {
  raw: Record<string, unknown>
  musicInfo: MusicInfo
}

let searchCache: {
  key: string
  pagination: ReturnType<typeof createSearchPagination<SearchItem>>
} | undefined

async function fetchSearchBatch(source: string, name: string, page: number, count: number) {
  let lastError: string | null = null
  for (let retry = 0; retry < 2; retry++) {
    try {
      const data = await apiCall({
        types: 'search',
        count: String(count),
        source,
        pages: String(page),
        name,
      })

      if (data && data.error) {
        lastError = String(data.error)
        break
      }

      const rawList: Record<string, unknown>[] = Array.isArray(data) ? data : []
      if (rawList.length > 0) return rawList

      if (retry < 1) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 300) })
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      console.error(`[gdstudio] search request failed [${source}]:`, err)
      if (err instanceof MainApiRequestError) {
        if (!err.retryable) break
      } else {
        notifyNetworkError(source)
      }
      if (retry < 1) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 500) })
      }
    }
  }

  // gd API 限流/波动时可能返回空数组；保留失败路径，供同一页重试。
  throw new Error(lastError || '搜索返回空结果(可能是 API 限流,请稍后重试)')
}

async function musicSearch(params: {
  source: string
  name: string
  artist?: string
  page?: number
  limit?: number
}) {
  await configReady
  const source = params.source
  const name = params.name
  const artist = params.artist
  const page = params.page || 1
  const limit = Math.min(params.limit || 20, 50)
  const batchPageCount = 3
  const fetchCount = limit * batchPageCount

  // org 音源未配置签名服务器:立即报错,不进重试/缓存流程
  if (isOrgSource(source) && !signServerUrl) {
    notifySignServerMissing(source)
    throw new Error('当前音源尚未配置')
  }

  const searchKey = JSON.stringify([source, name, artist || '', limit])
  if (searchCache?.key !== searchKey) {
    const queryName = artist ? name + ' ' + artist : name
    searchCache = {
      key: searchKey,
      pagination: createSearchPagination(
        async (apiPage) => (await fetchSearchBatch(source, queryName, apiPage, fetchCount)).map((raw) => ({
          raw,
          musicInfo: buildMusicInfo(raw, source),
        })),
        (item) => item.musicInfo.id,
        (error) => { console.warn(`[gdstudio] more search results unavailable [${source}], retry on next page:`, error) }
      ),
    }
  }
  // Each search owns its cache object, so a late request cannot overwrite a new query.
  const { list, total } = await searchCache.pagination.getPage(page, limit)

  // Search responses already include pic_id/lyric_id. Do not turn one search
  // into a burst of per-item URL and cover requests; those resources are
  // fetched lazily by the host (or when the user plays the song).
  return {
    list: list.map((item) => item.musicInfo),
    total,
    page,
    limit,
  }
}

async function musicUrl(params: {
  source: string
  musicInfo: Record<string, unknown>
  quality?: string
}) {
  const source = params.source
  const musicInfo = params.musicInfo
  const quality = params.quality
  if (shouldRejectLegacySource(source)) {
    await promptLegacyMigration()
    throw new Error('GDSTUDIO_IDENTITY_MIGRATION_REQUIRED')
  }
  await configReady
  if (isOrgSource(source) && !signServerUrl) {
    notifySignServerMissing(source)
    throw new Error('当前音源尚未配置')
  }
  const hostMusicId = String(musicInfo.id || '')
  const musicId = getRawMusicId(musicInfo)

  const br = qualityToBr(quality ?? '') ?? 999
  const urlParams = { types: 'url', source, id: musicId, br: String(br) }
  let lastError = ''
  let attemptsMade = 0
  let shouldRetry = true

  for (let attempt = 1; attempt <= PLAYBACK_URL_ATTEMPTS; attempt++) {
    attemptsMade = attempt
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, PLAYBACK_URL_ATTEMPT_TIMEOUT)
    try {
      const data = await apiCall(urlParams, controller.signal)
      if (controller.signal.aborted) throw new Error('取链请求超时')
      if (!data?.url) throw new Error('接口未返回播放链接')

      const reportedBr = Number(data.br)
      const actualBr = Number.isFinite(reportedBr) && reportedBr > 0 ? reportedBr : br
      const meta = musicInfo.meta as Record<string, unknown> | undefined
      if (meta) meta.qualitys = buildQualitysFromBr(actualBr)
      void updatePlayingMusicQuality(source, hostMusicId, actualBr)
      // A cover is optional playback decoration; fetch it only after the
      // audio URL succeeds instead of spending quota on doomed plays.
      prefetchPlaybackPic(source, musicId, hostMusicId, musicInfo)
      return { url: String(data.url), quality: brToQuality(actualBr) }
    } catch (err) {
      lastError = controller.signal.aborted ? '取链请求超时' : err instanceof Error ? err.message : String(err)
      console.warn(`[gdstudio] playback URL failed [${source}] id=${musicId} br=${br} attempt=${attempt}: ${lastError}`)
      if (err instanceof MainApiRequestError && !err.retryable) shouldRetry = false
    } finally {
      clearTimeout(timer)
    }
    if (attempt < PLAYBACK_URL_ATTEMPTS && shouldRetry) {
      await new Promise<void>((resolve) => { setTimeout(resolve, PLAYBACK_URL_RETRY_DELAY) })
    } else break
  }

  const message = `GD音乐台 [${toGdSource(source) ?? source}] ${brToQuality(br)} 取链失败（已尝试 ${attemptsMade} 次）：${lastError}`
  const now = Date.now()
  if (now - lastErrorNotifyAt >= ERROR_NOTIFY_INTERVAL) {
    lastErrorNotifyAt = now
    showErrorToast(message)
  }
  throw new Error(message)
}

async function musicPic(params: {
  source: string
  musicInfo: Record<string, unknown>
}) {
  const source = params.source
  const musicInfo = params.musicInfo
  const musicId = getRawMusicId(musicInfo)
  return fetchMusicPic(source, musicInfo).catch((err) => {
    console.error(`[gdstudio] Failed to fetch pic for ${source}:${musicId}:`, err)
    throw err
  })
}

async function musicLyric(params: {
  source: string
  musicInfo: Record<string, unknown>
}) {
  const source = params.source
  const musicInfo = params.musicInfo
  const musicId = getRawMusicId(musicInfo)

  try {
    const { lyricId } = await ensureResourceIds(source, musicInfo, 'lyric')
    if (!lyricId) throw new Error(`[${source}] No lyric_id available for ${musicId}`)
    const data = await apiCall({
      types: 'lyric',
      source,
      id: String(lyricId),
    })
    const lyric = typeof data?.lyric === 'string' ? data.lyric.trim() : ''
    if (!lyric) throw new Error(`[${source}] No lyric available for ${String(lyricId)}`)

    return buildLyricInfo(
      musicInfo,
      lyric,
      typeof data?.tlyric === 'string' && data.tlyric.trim() ? data.tlyric : null
    )
  } catch (err) {
    console.error(`[gdstudio] Failed to get lyric [${source}] musicId=${musicId}:`, err)
    throw err
  }
}

// 内部实现刻意用宽松类型(musicInfo 当不透明口袋读写 meta),
// 与宿主声明的精确类型在类型层面对不上;运行时由宿主逐字段校验,
// 故在注册边界收口(与上面 musicList.listAction 的处理一致)
registerResourceAction({
  musicSearch,
  musicUrl,
  musicPic,
  musicLyric,
} as never)

void setupMigrationCommands().catch((err) => {
  console.error('[gdstudio] Failed to register migration commands:', err)
})

void setupSignServerSettingsCommand().catch((err) => {
  console.error('[gdstudio] Failed to register sign server settings command:', err)
})

void showUpdateNotice().catch((err) => {
  console.error('[gdstudio] Failed to show update notice:', err)
})
