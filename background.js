const STORAGE_KEY = 'dlc-watcher-state-v1'
const DLC_BATCH_SIZE = 30
const ITEM_BATCH_SIZE = 30
const PRICE_BATCH_SIZE = 30
// Two in-flight requests with a modest start gap; automatically fall back to one
// request at a time and a shared cooldown if Steam signals rate limiting.
const STEAM_MIN_REQUEST_GAP_MS = 120
const STEAM_MAX_CONCURRENCY = 6
const STEAM_RATE_LIMIT_RETRIES = 3
const STEAM_BACKOFF_MS = [10000, 30000, 60000]
const STEAM_TRANSIENT_RETRIES = 2
const STEAM_TRANSIENT_BACKOFF_MS = [1000, 2500]
const OWNERSHIP_TICKET_CACHE_KEY = 'dlc-watcher-ownership-ticket-cache-v1'
const OWNERSHIP_TICKET_CACHE_TTL_MS = 12 * 60 * 60 * 1000
const OPEN_STEAMDB_HISTORY_TTL_MS = 24 * 60 * 60 * 1000
const OPEN_STEAMDB_PROXY_URL = 'https://osbd-proxy.vercel.app/api/osdb/prices'
// Shared public-client token: users do not need to configure proxy access.
// This token is intentionally the same value configured as PROXY_ACCESS_TOKEN in Vercel.
const OPEN_STEAMDB_PROXY_TOKEN = '12345678910'
const MAX_LOCAL_PRICE_HISTORY = 400
const OPEN_STEAMDB_MIN_GAP_MS = 10000
const STEAM_CURRENCY_CACHE_MS = 12 * 60 * 60 * 1000
const steamCurrencyCache = new Map()
let openSteamDbQueue = Promise.resolve()
let openSteamDbNextAt = 0
let automaticHistoryImportPromise = null
let automaticHistoryImportRequested = false
let automaticHistoryImportTimer = null
let automaticHistoryRetryDelayMs = OPEN_STEAMDB_HISTORY_TTL_MS
let steamActiveRequests = 0
let steamConcurrency = STEAM_MAX_CONCURRENCY
let steamNextRequestAt = 0
let steamSuccessStreak = 0
const DEFAULT_PRICE_REFRESH_HOURS = 4
const PRICE_REFRESH_OPTIONS = [0, 1, 2, 4, 6, 8, 12, 24]
const STEAM_REGION_CACHE_MS = 12 * 60 * 60 * 1000
let autoPriceCheckTimer = null
let priceCheckPromise = null
const DEFAULT_LANGUAGE = 'english'
const DEFAULT_ELANGUAGE = 0


let scanCancelled = false
async function setScanProgress(phase, detail, completed = 0, total = 0) {
  await sgi.storage.set('dlc-watcher-scan-progress', {
    active: true, phase, detail, completed, total, updatedAt: Date.now()
  })
}
function checkScanCancelled() {
  if (scanCancelled) {
    const error = new Error('Scan cancelled. Completed results were preserved; you can scan again later.')
    error.code = 'scan_cancelled'
    throw error
  }
}

const emptyState = () => ({
  mode: 'automatic',
  selectedGameIds: [],
  excludedGameIds: [],
  countryCode: null,
  regionMode: 'auto',
  storeRegionVerified: false,
  storeRegionDetectedAt: null,
  storeRegionSource: null,
  regionDetectionError: null,
  storeRegionCurrency: null,
  storeRegionCurrencyCountryCode: null,
  priceRefreshHours: DEFAULT_PRICE_REFRESH_HOURS,
  nextPriceCheckAt: null,
  discordEnabled: false,
  discordWebhook: '',
  lastScanAt: null,
  lastPriceCheckAt: null,
  ownershipLastCheckedAt: null,
  ownershipSource: null,
  ownershipStatus: 'not_checked',
  games: [],
  dlc: [],
  watchlist: [],
  scanError: null,
})

async function getState() {
  const saved = await sgi.storage.get(STORAGE_KEY, {})
  // Remove obsolete credentials and proxy settings left by older releases.
  // Proxy access is built into this release; users do not configure it.
  const cleaned = { ...(saved || {}) }
  let cleanedLegacySettings = false
  for (const key of ['openSteamDbApiKey', 'openSteamDbProxyUrl', 'openSteamDbProxyToken']) {
    if (Object.prototype.hasOwnProperty.call(cleaned, key)) {
      delete cleaned[key]
      cleanedLegacySettings = true
    }
  }
  if (cleanedLegacySettings) await sgi.storage.set(STORAGE_KEY, cleaned)
  const state = { ...emptyState(), ...cleaned }
  // Older releases defaulted the country to IN. Do not treat that legacy
  // placeholder as the signed-in account's region after upgrading.
  if (state.regionMode !== 'manual' && state.storeRegionVerified !== true) {
    state.countryCode = null
    state.storeRegionCurrency = null
    state.storeRegionCurrencyCountryCode = null
  }
  return state
}

async function saveState(state) {
  const safeState = { ...state }
  delete safeState.openSteamDbApiKey
  delete safeState.openSteamDbProxyUrl
  delete safeState.openSteamDbProxyToken
  await sgi.storage.set(STORAGE_KEY, safeState)
  return safeState
}

function validCountryCode(value) {
  return /^[A-Z]{2}$/.test(String(value || '').toUpperCase())
}

function decodeHtmlAttribute(value) {
  return String(value || '')
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/gi, '"')
    .replace(/&#x22;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
}

function currencyFromSteamStoreHtml(html) {
  const source = decodeHtmlAttribute(String(html || ''))
  const match = source.match(/["']CURRENCY["']\s*:\s*["']([A-Z]{3})["']/i)
  return match && /^[A-Z]{3}$/.test(match[1].toUpperCase()) ? match[1].toUpperCase() : null
}

function countryFromSteamStoreHtml(html) {
  const source = String(html || '')
  const configAttributes = [
    ...source.matchAll(/data-config\s*=\s*(["'])(.*?)\1/gi),
  ]
  for (const match of configAttributes) {
    const configText = decodeHtmlAttribute(match[2])
    try {
      const config = JSON.parse(configText)
      const country = String(config?.COUNTRY || config?.country || '').toUpperCase()
      if (validCountryCode(country)) return country
    } catch { /* Steam sometimes embeds extra markup around config data. */ }
    const embedded = configText.match(/["']COUNTRY["']\s*:\s*["']([A-Z]{2})["']/i)
    if (embedded && validCountryCode(embedded[1])) return embedded[1].toUpperCase()
  }
  const decoded = decodeHtmlAttribute(source)
  const direct = decoded.match(/["']COUNTRY["']\s*:\s*["']([A-Z]{2})["']/i)
  if (direct && validCountryCode(direct[1])) return direct[1].toUpperCase()
  return null
}

async function ensureSteamStoreRegion({ force = false } = {}) {
  const state = await getState()
  if (state.regionMode === 'manual') {
    const manualCode = String(state.countryCode || '').toUpperCase()
    if (!validCountryCode(manualCode)) throw new Error('Choose a valid two-letter Steam store country in Settings.')
    const cachedCurrency = state.storeRegionCurrencyCountryCode === manualCode ? state.storeRegionCurrency : null
    const currency = cachedCurrency || await getStoreCurrencyForRegion(manualCode)
    if (currency && (state.storeRegionCurrency !== currency || state.storeRegionCurrencyCountryCode !== manualCode)) {
      await saveState({ ...state, storeRegionCurrency: currency, storeRegionCurrencyCountryCode: manualCode })
    }
    return { countryCode: manualCode, currency: currency || null, source: 'Manual region override', verified: false }
  }

  const checkedAt = Number(state.storeRegionDetectedAt || 0)
  if (!force && state.storeRegionVerified === true && validCountryCode(state.countryCode)
      && Date.now() - checkedAt < STEAM_REGION_CACHE_MS) {
    let currency = state.storeRegionCurrencyCountryCode === state.countryCode ? state.storeRegionCurrency : null
    if (!currency) currency = await getStoreCurrencyForRegion(state.countryCode)
    if (currency && (state.storeRegionCurrency !== currency || state.storeRegionCurrencyCountryCode !== state.countryCode)) {
      await saveState({ ...state, storeRegionCurrency: currency, storeRegionCurrencyCountryCode: state.countryCode })
    }
    return { countryCode: state.countryCode, currency: currency || null, source: state.storeRegionSource || 'Steam Store', verified: true }
  }

  try {
    const response = await fetchSteam('https://store.steampowered.com/?l=english', {
      timeoutMs: 30000,
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    }, 'Steam Store region lookup')
    if (!response.ok) throw new Error(`Steam Store region lookup returned HTTP ${response.status}`)
    const html = await response.text()
    const countryCode = countryFromSteamStoreHtml(html)
    let storeCurrency = currencyFromSteamStoreHtml(html)
    if (!countryCode) throw new Error('Steam did not expose a country code in its Store page configuration.')
    if (!storeCurrency) storeCurrency = await getStoreCurrencyForRegion(countryCode)
    const latest = await getState()
    const next = {
      ...latest,
      countryCode,
      regionMode: 'auto',
      storeRegionVerified: true,
      storeRegionDetectedAt: Date.now(),
      storeRegionSource: 'Steam Store account region',
      storeRegionCurrency: storeCurrency,
      storeRegionCurrencyCountryCode: storeCurrency ? countryCode : null,
      regionDetectionError: null,
    }
    await saveState(next)
    return { countryCode, currency: next.storeRegionCurrency, source: next.storeRegionSource, verified: true }
  } catch (error) {
    const latest = await getState()
    if (latest.storeRegionVerified === true && validCountryCode(latest.countryCode)) {
      await saveState({ ...latest, regionDetectionError: error.message })
      return { countryCode: latest.countryCode, currency: latest.storeRegionCurrencyCountryCode === latest.countryCode ? (latest.storeRegionCurrency || null) : null, source: 'Last verified Steam Store region', verified: true, stale: true }
    }
    await saveState({ ...latest, regionDetectionError: error.message })
    throw new Error(`Couldn't detect your Steam Store region. Open the Steam Store while signed in, then try again. You can also choose a manual fallback in Settings. (${error.message})`)
  }
}

function contextFor(countryCode) {
  const code = String(countryCode || '').toUpperCase()
  if (!validCountryCode(code)) throw new Error('A verified Steam Store country is required before requesting regional prices.')
  return {
    language: DEFAULT_LANGUAGE,
    elanguage: DEFAULT_ELANGUAGE,
    country_code: code,
    steam_realm: 1,
  }
}

function priceRefreshIntervalMs(state) {
  const raw = Number(state?.priceRefreshHours ?? DEFAULT_PRICE_REFRESH_HOURS)
  const hours = PRICE_REFRESH_OPTIONS.includes(raw) ? raw : DEFAULT_PRICE_REFRESH_HOURS
  return hours === 0 ? 0 : hours * 60 * 60 * 1000
}

function chunks(items, size) {
  const result = []
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size))
  return result
}

function asNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function firstNumber(...values) {
  for (const value of values) {
    const parsed = asNumber(value)
    if (parsed !== null) return parsed
  }
  return null
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isSteamRateLimit(error) {
  const message = String(error?.message || error || '')
  return Number(error?.steamResult) === 84
    || /Steam result 84|RateLimitExceeded|rate.?limit|HTTP 429/i.test(message)
}

function isTransientSteamError(error) {
  const message = String(error?.message || error || '')
  return error?.name === 'TypeError'
    || /network|fetch failed|timeout|timed out|HTTP 5\d\d|returned 5\d\d/i.test(message)
}

function steamError(method, reply) {
  const result = Number(reply?.eResult)
  const error = new Error(`${method} failed${Number.isFinite(result) && result ? ` (Steam result ${result})` : ''}`)
  error.code = result === 84 ? 'steam_rate_limited' : 'steam_request_failed'
  error.steamResult = result || null
  return error
}

// Share a small adaptive request pool across StoreBrowse and App Details.
// Successful traffic can use two slots; a rate-limit response immediately
// reduces the pool to one and applies a shared cooldown before more work starts.
async function acquireSteamSlot() {
  while (true) {
    const wait = Math.max(0, steamNextRequestAt - Date.now())
    if (wait) { await sleep(Math.min(wait, 250)); continue }
    if (steamActiveRequests < steamConcurrency) {
      steamActiveRequests++
      const startWait = Math.max(0, steamNextRequestAt - Date.now())
      if (startWait) await sleep(startWait)
      steamNextRequestAt = Date.now() + STEAM_MIN_REQUEST_GAP_MS
      return
    }
    await sleep(40)
  }
}

function releaseSteamSlot() {
  steamActiveRequests = Math.max(0, steamActiveRequests - 1)
}

async function queueSteamRequest(task, label = 'Steam request') {
  for (let attempt = 0; ; attempt++) {
    await acquireSteamSlot()
    try {
      const result = await task()
      steamSuccessStreak++
      // Recover cautiously after a rate-limit event rather than jumping straight
      // back to parallel requests after a single successful response.
      if (steamConcurrency < STEAM_MAX_CONCURRENCY && steamSuccessStreak >= 8) {
        steamConcurrency = STEAM_MAX_CONCURRENCY
        steamSuccessStreak = 0
      }
      return result
    } catch (error) {
      if (isSteamRateLimit(error)) {
        steamConcurrency = 1
        steamSuccessStreak = 0
        if (attempt >= STEAM_RATE_LIMIT_RETRIES) {
          const limited = new Error(`${label}: Steam is still rate-limiting requests. Wait a few minutes before retrying; your previously saved DLC data has been kept.`)
          limited.code = 'steam_rate_limited'
          throw limited
        }
        const backoff = STEAM_BACKOFF_MS[attempt] || STEAM_BACKOFF_MS[STEAM_BACKOFF_MS.length - 1]
        steamNextRequestAt = Math.max(steamNextRequestAt, Date.now() + backoff)
        console.warn(`Steam Library Watch: Steam rate limit detected; retry ${attempt + 1}/${STEAM_RATE_LIMIT_RETRIES} after ${backoff}ms.`)
        await sleep(backoff)
        continue
      }
      if (isTransientSteamError(error) && attempt < STEAM_TRANSIENT_RETRIES) {
        const backoff = STEAM_TRANSIENT_BACKOFF_MS[attempt] || STEAM_TRANSIENT_BACKOFF_MS[STEAM_TRANSIENT_BACKOFF_MS.length - 1]
        steamNextRequestAt = Math.max(steamNextRequestAt, Date.now() + backoff)
        console.warn(`Steam Library Watch: temporary request failure; retry ${attempt + 1}/${STEAM_TRANSIENT_RETRIES} after ${backoff}ms.`)
        await sleep(backoff)
        continue
      }
      throw error
    } finally {
      releaseSteamSlot()
    }
  }
}

async function callSteam(method, payload) {
  return queueSteamRequest(async () => {
    const reply = await sgi.steam.call(method, payload)
    if (!reply || Number(reply.eResult) !== 1) throw steamError(method, reply)
    return reply.message || {}
  }, method)
}

async function getStoreCurrencyForRegion(countryCode) {
  const code = String(countryCode || '').toUpperCase()
  if (!validCountryCode(code)) return null
  const cached = steamCurrencyCache.get(code)
  if (cached && Date.now() - cached.at < STEAM_CURRENCY_CACHE_MS) return cached.currency
  try {
    const response = await callSteam('StoreBrowse.GetPriceStops#1', { country_code: code })
    const currency = String(response?.currency_code || response?.currencyCode || '').toUpperCase()
    if (/^[A-Z]{3}$/.test(currency)) {
      steamCurrencyCache.set(code, { currency, at: Date.now() })
      return currency
    }
  } catch (error) {
    console.warn(`Steam Library Watch could not resolve Steam currency for ${code}:`, error.message)
  }
  return null
}

async function fetchSteam(url, options = {}, label = 'Steam App Details') {
  return queueSteamRequest(async () => {
    const response = await sgi.steam.fetch(url, options)
    if (response.status === 429) {
      const error = new Error(`${label} returned HTTP 429 (rate limit)`)
      error.code = 'steam_rate_limited'
      throw error
    }
    if (response.status === 408 || response.status === 425 || response.status >= 500) {
      throw new Error(`${label} returned HTTP ${response.status}`)
    }
    return response
  }, label)
}

function storeUrlFor(appId, item = null) {
  const id = Number(appId)
  const rawPath = String(item?.store_url_path || '').trim()
  if (rawPath) {
    try {
      const path = /^https?:\/\//i.test(rawPath) ? rawPath : `https://store.steampowered.com/${rawPath.replace(/^\/+/, '')}`
      const parsed = new URL(path)
      if (parsed.protocol === 'https:' && parsed.hostname === 'store.steampowered.com') return parsed.href
    } catch { /* use canonical AppID URL below */ }
  }
  return `https://store.steampowered.com/app/${id}/`
}

function storeAssetsFor(item) {
  // Some StoreBrowse responses place the usable artwork only in
  // assets_without_overrides. Prefer account-specific assets when both exist.
  return { ...(item?.assets_without_overrides || {}), ...(item?.assets || {}) }
}

function isGenericSteamImage(url, appId) {
  const value = String(url || '')
  return value.includes(`/steam/apps/${Number(appId)}/header.jpg`) || value.includes(`/steam/apps/${Number(appId)}/capsule_616x353.jpg`)
}

function preferredSteamImage(previousUrl, nextUrl, appId) {
  if (nextUrl && !isGenericSteamImage(nextUrl, appId)) return nextUrl
  if (previousUrl && !isGenericSteamImage(previousUrl, appId)) return previousUrl
  return null
}

function imageUrlFor(item, appId, kind = 'header') {
  const assets = storeAssetsFor(item)
  const filenameCandidates = kind === 'game'
    ? ['header', 'header_2x', 'main_capsule', 'library_capsule', 'library_capsule_2x', 'library_hero', 'library_hero_2x', 'community_icon']
    : ['header', 'header_2x', 'main_capsule', 'library_capsule', 'library_capsule_2x', 'community_icon']
  const filename = filenameCandidates.map(key => assets[key]).find(value => typeof value === 'string' && value.trim())
  const template = String(assets.asset_url_format || assets.assetUrlFormat || '')
  if (!filename) return null
  if (/^https?:\/\//i.test(filename)) return filename
  if (template) {
    let path = template
      .replace(/\$\{appid\}/gi, String(appId))
      .replace(/\$appid\b/gi, String(appId))
      .replace(/\{appid\}/gi, String(appId))
      .replace(/\$\{FILENAME\}/gi, filename)
      .replace(/\$FILENAME\b/gi, filename)
      .replace(/\{FILENAME\}/gi, filename)
      .replace(/\$\{filename\}/gi, filename)
      .replace(/\{filename\}/gi, filename)
    if (/^https?:\/\//i.test(path)) return path
    if (/\$\{?FILENAME\}?|\$\{?APPID\}?|\{appid\}/i.test(path)) return null
    return new URL(path.replace(/^\/+/, ''), 'https://shared.akamai.steamstatic.com/store_item_assets/').href
  }
  // Older StoreBrowse records can omit asset_url_format while still returning
  // a filename that is relative to the app's Steam Store asset directory.
  return `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${Number(appId)}/${String(filename).replace(/^\/+/, '')}`
}

function currencyForCountry(_countryCode) {
  // Steam may use a shared or special pricing currency that differs from a
  // conventional country-to-currency table. Never infer it from country alone.
  return null
}

function archiveCurrencyForRegion(countryCode, displayCurrency) {
  const code = String(countryCode || '').toUpperCase()
  const groups = {
    USD_CIS: ['AM','AZ','BY','GE','KG','MD','TJ','TM','UZ'],
    USD_LATAM: ['BZ','SV','GT','HN','NI','PA','AR','BO','EC','GY','PY','SR','VE'],
    USD_MENA: ['BH','EG','IQ','JO','LB','OM','PS','TR','YE','DZ','LY','MA','TN','SD'],
    USD_SASIA: ['BD','BT','NP','PK','LK'],
  }
  if (String(displayCurrency || '').toUpperCase() === 'USD') {
    for (const [group, countries] of Object.entries(groups)) if (countries.includes(code)) return group
  }
  return String(displayCurrency || '').toUpperCase()
}

function formatPriceFromCents(cents, currencyCode, countryCode) {
  const currency = currencyCode
  if (cents === null || !currency) return null
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100)
  } catch { return null }
}

function getPriceInfo(item, countryCode, appDetailsOverview = null, defaultCurrency = null) {
  const option = item?.best_purchase_option || item?.purchase_options?.[0]
    || item?.bestPurchaseOption || null
  const overview = appDetailsOverview || item?.price_overview || item?.priceOverview || null
  const currency = String(overview?.currency || option?.currency || item?.currency || defaultCurrency || '').toUpperCase() || null
  let cents = firstNumber(
    overview?.final,
    option?.final_price_in_cents,
    option?.finalPriceInCents,
    item?.final_price_in_cents,
  )
  const originalCents = firstNumber(
    overview?.initial,
    option?.original_price_in_cents,
    option?.originalPriceInCents,
  )
  const free = item?.is_free === true
    || item?.is_free_to_keep === true
    || option?.is_free_to_keep === true
    || cents === 0
  if (free && cents === null) cents = 0
  const formatted = free ? 'Free' : (overview?.final_formatted
    || option?.formatted_final_price
    || option?.formattedFinalPrice
    || formatPriceFromCents(cents, currency, countryCode))
  const originalFormatted = overview?.initial_formatted
    || option?.formatted_original_price
    || option?.formattedOriginalPrice
    || formatPriceFromCents(originalCents, currency, countryCode)
  const discount = firstNumber(
    overview?.discount_percent,
    option?.discount_pct,
    option?.discountPct,
    item?.discount_pct,
  ) || 0
  return {
    cents,
    originalCents,
    formatted,
    originalFormatted,
    discount,
    free,
    verified: free || (cents !== null && /^[A-Z]{3}$/.test(String(currency || ''))),
    currency,
    countryCode: String(countryCode || '').toUpperCase() || null,
    checkedAt: Date.now(),
  }
}

function appIdSet(values) {
  return new Set((Array.isArray(values) ? values : [])
    .map(value => Number(value?.appid ?? value?.app_id ?? value))
    .filter(value => Number.isSafeInteger(value) && value > 0))
}

async function fetchSteamUserLists() {
  // Dynamic Store is useful for positive ownership matches and often includes
  // rgWishlist, but Steam does not guarantee that every field is present.
  const url = `https://store.steampowered.com/dynamicstore/userdata/?v=${Date.now()}`
  const response = await fetchSteam(url, {
    timeoutMs: 30000,
    headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
  }, 'Steam account lists lookup')
  if (!response.ok) throw new Error(`Steam account lists lookup returned HTTP ${response.status}`)
  const payload = await response.json()
  const hasOwned = Array.isArray(payload?.rgOwnedApps)
  const hasWishlist = Array.isArray(payload?.rgWishlist)
  if (!hasOwned && !hasWishlist) {
    throw new Error('Steam Dynamic Store did not include rgOwnedApps or rgWishlist.')
  }
  return {
    ownedIds: appIdSet(payload.rgOwnedApps),
    wishlistIds: appIdSet(payload.rgWishlist),
    hasOwned,
    hasWishlist,
    checkedAt: Date.now(),
  }
}

async function fetchSteamWishlistIds() {
  const errors = []
  try {
    const lists = await fetchSteamUserLists()
    if (lists.hasWishlist && lists.wishlistIds.size) {
      return { ids: lists.wishlistIds, source: 'Steam Dynamic Store wishlist' }
    }
    if (lists.hasWishlist) errors.push('Dynamic Store returned an empty wishlist list')
    else errors.push('Dynamic Store did not include rgWishlist')
  } catch (error) {
    errors.push(`Dynamic Store: ${error.message}`)
  }

  // Steam's current wishlist service is the fallback. Its response contains
  // AppIDs only; StoreBrowse enriches names, assets and regional prices below.
  const steamId = String(sgi.account?.steamId || '').trim()
  if (!/^\d{15,20}$/.test(steamId)) {
    errors.push('SGI did not expose the signed-in SteamID for the wishlist service')
    throw new Error(`Couldn't load your Steam wishlist. ${errors.join(' · ')}`)
  }
  try {
    const url = `https://api.steampowered.com/IWishlistService/GetWishlist/v1/?steamid=${encodeURIComponent(steamId)}`
    const response = await fetchSteam(url, { timeoutMs: 30000 }, 'Steam wishlist service')
    if (!response.ok) throw new Error(`IWishlistService returned HTTP ${response.status}`)
    const payload = await response.json()
    const rows = payload?.response?.items
    if (!Array.isArray(rows)) throw new Error('Steam wishlist service returned an unexpected response')
    const ids = appIdSet(rows)
    if (ids.size) return { ids, source: 'Steam IWishlistService' }

    // Distinguish a genuinely empty wishlist from an unavailable/hidden list.
    const countUrl = `https://api.steampowered.com/IWishlistService/GetWishlistItemCount/v1/?steamid=${encodeURIComponent(steamId)}`
    const countResponse = await fetchSteam(countUrl, { timeoutMs: 20000 }, 'Steam wishlist count')
    if (countResponse.ok) {
      const countPayload = await countResponse.json()
      const count = Number(countPayload?.response?.count)
      if (Number.isFinite(count) && count === 0) return { ids, source: 'Steam IWishlistService' }
      if (Number.isFinite(count) && count > 0) throw new Error(`Steam reports ${count} wishlist items but returned no AppIDs`)
    }
    throw new Error('Steam returned no wishlist AppIDs and did not confirm that the wishlist is empty')
  } catch (error) {
    errors.push(`IWishlistService: ${error.message}`)
    throw new Error(`Couldn't import your Steam wishlist. ${errors.join(' · ')}. Check that SGI is signed in to the intended Steam account and try again.`)
  }
}

async function fetchOwnedAppIds() {
  // Positive matches confirm ownership; absence is not proof of non-ownership.
  const lists = await fetchSteamUserLists()
  if (!lists.hasOwned || !lists.ownedIds.size) {
    throw new Error('Steam returned no owned-AppID list. The signed-in account may not have loaded it yet.')
  }
  return {
    ids: lists.ownedIds,
    wishlistIds: lists.wishlistIds,
    source: 'Steam Dynamic Store (positive matches only)',
    checkedAt: lists.checkedAt,
    count: lists.ownedIds.size,
    exhaustive: false,
  }
}

// Message 857 requests an ownership ticket for one AppID. Steam returns
// message 858 with EResult, app_id and ticket. Result 1 plus a non-empty
// ticket confirms ownership; NoLicenseOrExpired (15) is an explicit negative.
async function fetchIndividualOwnership(appId, cachedEntry = null) {
  const id = Number(appId)
  if (!Number.isSafeInteger(id) || id <= 0) return { status: 'unknown', source: null }
  if (cachedEntry && ['owned', 'missing'].includes(cachedEntry.status)
      && Date.now() - Number(cachedEntry.checkedAt || 0) < OWNERSHIP_TICKET_CACHE_TTL_MS) {
    return { status: cachedEntry.status, source: 'Cached Steam ownership ticket', cached: true }
  }
  const reply = await queueSteamRequest(async () => sgi.steam.send(857, { app_id: id }, {
    requestType: [[1, 'app_id', 'uint32']],
    replyType: [[1, 'eresult', 'uint32'], [2, 'app_id', 'uint32'], [3, 'ticket', 'bytes']],
    timeoutMs: 10000,
  }), `Steam ownership ticket ${id}`)
  const message = reply?.message || {}
  const result = Number(message.eresult ?? reply?.eResult)
  const ticket = message.ticket
  const hasTicket = (ticket instanceof Uint8Array && ticket.byteLength > 0)
    || (Array.isArray(ticket) && ticket.length > 0)
    || (typeof ticket === 'string' && ticket.length > 0)
  if (result === 1 && hasTicket && Number(message.app_id ?? id) === id)
    return { status: 'owned', source: 'Steam ownership ticket', checkedAt: Date.now() }
  if (result === 15) return { status: 'missing', source: 'Steam ownership ticket', checkedAt: Date.now() }
  return { status: 'unknown', source: null, steamResult: result || null }
}

async function checkIndividualOwnership(appIds, onProgress = async () => {}, results = new Map()) {
  const ids = [...new Set((appIds || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
  if (!ids.length) return results
  // One storage read and one write instead of one read/write per DLC.
  const cache = await sgi.storage.get(OWNERSHIP_TICKET_CACHE_KEY, {}) || {}
  const cacheUpdates = {}
  let completed = 0
  let nextIndex = 0
  const worker = async () => {
    while (true) {
      const index = nextIndex++
      if (index >= ids.length) return
      const id = ids[index]
      try {
        const result = await fetchIndividualOwnership(id, cache[id])
        results.set(id, result)
        if (result.status === 'owned' || result.status === 'missing')
          cacheUpdates[id] = { status: result.status, checkedAt: result.checkedAt || Date.now() }
      } catch (error) {
        console.warn(`Steam Library Watch: ownership ticket failed for ${id}:`, error.message)
        results.set(id, { status: 'unknown', source: null, error: error.message })
      }
      completed++
      await onProgress(completed, ids.length, id, results.get(id))
    }
  }
  await Promise.all(Array.from({ length: Math.min(STEAM_MAX_CONCURRENCY, ids.length) }, () => worker()))
  if (Object.keys(cacheUpdates).length)
    await sgi.storage.set(OWNERSHIP_TICKET_CACHE_KEY, { ...cache, ...cacheUpdates })
  return results
}

function hasOwnBoolean(object, key) {
  return Boolean(object && Object.prototype.hasOwnProperty.call(object, key) && typeof object[key] === 'boolean')
}

function ownershipFor(item, appId, ownedApps = null, ticketResults = null) {
  const id = Number(appId ?? item?.id ?? item?.appid)
  const ticketResult = ticketResults?.get(id)
  if (ticketResult?.status === 'owned' || ticketResult?.status === 'missing') return { status: ticketResult.status, source: ticketResult.source || 'Steam ownership ticket' }
  if (ownedApps?.ids instanceof Set && Number.isSafeInteger(id) && id > 0 && ownedApps.ids.has(id)) {
    return { status: 'owned', source: ownedApps.source || 'Steam Dynamic Store' }
  }

  // A missing ID in rgOwnedApps is inconclusive. Only use a StoreBrowse field
  // when Steam actually returned that boolean on this item.
  const failure = item?.user_filter_failure || item?.userFilterFailure || {}
  const candidates = [
    [failure, 'already_owned'], [failure, 'alreadyOwned'],
    [item, 'already_owned'], [item, 'alreadyOwned'],
    [item, 'is_owned'], [item, 'isOwned'],
  ]
  for (const [source, key] of candidates) {
    if (!hasOwnBoolean(source, key)) continue
    return source[key]
      ? { status: 'owned', source: 'Steam StoreBrowse' }
      : { status: 'missing', source: 'Steam StoreBrowse' }
  }

  return {
    status: 'unknown',
    source: null,
    reason: ownedApps?.ids instanceof Set
      ? 'Steam’s owned-AppID list does not contain this DLC, but that list is not exhaustive. Steam did not provide a separate ownership flag, so this remains unverified.'
      : 'Steam did not provide a definitive ownership result for this DLC.',
  }
}

function mergeOwnership(result, previous) {
  if (result.status !== 'unknown') {
    return {
      ownership: result.status,
      ownershipSource: result.source,
      ownershipCheckedAt: Date.now(),
      ownershipRefresh: null,
      ownershipReason: null,
    }
  }

  // v1.6 treated absence from rgOwnedApps as Not owned. That was too strong:
  // the endpoint is non-exhaustive. Remove those old inferred negatives while
  // preserving results that came from an explicit StoreBrowse flag.
  const staleDynamicStoreNegative = previous?.ownership === 'missing'
    && String(previous?.ownershipSource || '').startsWith('Steam Dynamic Store')
  if (staleDynamicStoreNegative) {
    return {
      ownership: 'unknown',
      ownershipSource: null,
      ownershipCheckedAt: null,
      ownershipRefresh: 'needs confirmation',
      ownershipReason: result.reason || 'The earlier Not owned result was inferred from an incomplete Steam list and has been reset to Unverified.',
    }
  }

  if (previous?.ownership === 'owned' || previous?.ownership === 'missing') {
    return {
      ownership: previous.ownership,
      ownershipSource: previous.ownershipSource || 'previous Steam check',
      ownershipCheckedAt: previous.ownershipCheckedAt || null,
      ownershipRefresh: 'not returned',
      ownershipReason: previous.ownershipReason || result.reason || null,
    }
  }
  return {
    ownership: 'unknown',
    ownershipSource: null,
    ownershipCheckedAt: null,
    ownershipRefresh: 'needs confirmation',
    ownershipReason: result.reason || 'Steam did not provide a definitive ownership result for this DLC.',
  }
}

async function getDlcForGames(games, countryCode, previouslyKnownGameIds = new Set(), onBatch = async () => {}) {
  const all = []
  const failedBatches = []
  let successfulBatches = 0
  let processedGames = 0
  for (const batch of chunks(games, DLC_BATCH_SIZE)) {
    try {
      const message = await callSteam('StoreBrowse.GetDLCForAppsSolr#1', {
        context: contextFor(countryCode),
        appids: batch.map(game => Number(game.appId)),
        count: 10000,
      })
      successfulBatches++
      const batchRows = []
      for (const list of message.dlc_lists || []) {
        const parentAppId = Number(list.parent_appid)
        for (const rawId of list.dlc_appids || []) {
          const appId = Number(rawId)
          if (appId && parentAppId) { const row = { appId, parentAppId, source: 'steam-store-catalogue' }; all.push(row); batchRows.push(row) }
        }
      }
      processedGames += batch.length
      await onBatch(batchRows, processedGames, games.length)
    } catch (error) {
      if (error?.code === 'scan_cancelled' || error?.code === 'steam_rate_limited') throw error
      processedGames += batch.length
      failedBatches.push(error.message)
    }
  }
  if (successfulBatches === 0 && failedBatches.length) throw new Error(failedBatches[0])

  // A second per-game pass is used only for games omitted entirely by Solr.
  // This avoids a large number of extra storefront requests for normal scans.
  const represented = new Set(all.map(row => row.parentAppId))
  const missingGames = games.filter(game => !represented.has(Number(game.appId)) && previouslyKnownGameIds.has(Number(game.appId)))
  for (const game of missingGames) {
    try {
      const message = await callSteam('StoreBrowse.GetDLCForAppsSolr#1', {
        context: contextFor(countryCode),
        appids: [Number(game.appId)],
        count: 10000,
      })
      for (const list of message.dlc_lists || []) {
        const parentAppId = Number(list.parent_appid || game.appId)
        for (const rawId of list.dlc_appids || []) {
          const appId = Number(rawId)
          if (appId && parentAppId) all.push({ appId, parentAppId, source: 'steam-store-catalogue-retry' })
        }
      }
    } catch (error) {
      if (error?.code === 'steam_rate_limited') throw error
      failedBatches.push(`${game.name}: ${error.message}`)
    }
  }

  return { rows: all, warnings: failedBatches }
}

async function getStoreItems(appIds, countryCode, onBatch = async () => {}) {
  const byId = new Map()
  for (const batch of chunks([...new Set(appIds.map(Number).filter(Boolean))], ITEM_BATCH_SIZE)) {
    try {
      const message = await callSteam('StoreBrowse.GetItems#1', {
        ids: batch.map(appid => ({ appid })),
        context: contextFor(countryCode),
        data_request: {
          include_assets: true,
          include_assets_without_overrides: true,
          include_release: true,
          include_all_purchase_options: true,
          include_best_purchase_option: true,
          include_basic_info: true,
          apply_user_filters: true,
        },
      })
      const batchItems = new Map()
      for (const item of message.store_items || []) {
        const appId = Number(item.id || item.appid)
        if (appId) { byId.set(appId, item); batchItems.set(appId, item) }
      }
      await onBatch(batchItems, byId.size, [...new Set(appIds.map(Number).filter(Boolean))].length)
    } catch (error) {
      if (error?.code === 'scan_cancelled' || error?.code === 'steam_rate_limited') throw error
      console.warn('Steam Library Watch detail batch failed:', error.message)
      await onBatch(new Map(), byId.size, [...new Set(appIds.map(Number).filter(Boolean))].length)
    }
  }
  return byId
}

async function getPriceOverviews(appIds, countryCode, onBatch = async () => {}) {
  const byId = new Map()
  const uniqueIds = [...new Set(appIds.map(Number).filter(Boolean))]
  for (const batch of chunks(uniqueIds, PRICE_BATCH_SIZE)) {
    const params = new URLSearchParams({
      appids: batch.join(','),
      filters: 'price_overview',
      cc: String(countryCode || '').toUpperCase(),
      l: 'english',
    })
    const url = `https://store.steampowered.com/api/appdetails?${params.toString()}`
    try {
      const response = await fetchSteam(url, { timeoutMs: 30000 }, 'Steam price lookup')
      if (!response.ok) throw new Error(`Steam price endpoint returned ${response.status}`)
      const payload = await response.json()
      const batchPrices = new Map()
      for (const appId of batch) {
        const row = payload?.[String(appId)]
        const overview = row?.success && row?.data?.price_overview ? row.data.price_overview : null
        if (overview) { byId.set(Number(appId), overview); batchPrices.set(Number(appId), overview) }
      }
      await onBatch(batchPrices, Math.min(byId.size, uniqueIds.length), uniqueIds.length)
    } catch (error) {
      if (error?.code === 'scan_cancelled' || error?.code === 'steam_rate_limited') throw error
      console.warn('Steam Library Watch price lookup failed:', error.message)
    }
  }
  return byId
}

async function getDlcDetails(dlcIds, gameIds, countryCode, callbacks = {}, options = {}) {
  const detailIds = options.detailIds || dlcIds
  const allIds = [...new Set([...detailIds, ...gameIds].map(Number).filter(Boolean))]
  const [items, prices] = await Promise.all([
    getStoreItems(allIds, countryCode, callbacks.onItems),
    options.skipPrices ? Promise.resolve(new Map()) : getPriceOverviews(dlcIds, countryCode, callbacks.onPrices),
  ])
  return { items, prices }
}


async function getAppDetails(appId, countryCode, filters = 'basic') {
  const params = new URLSearchParams({
    appids: String(Number(appId)),
    cc: String(countryCode || '').toUpperCase(),
    l: DEFAULT_LANGUAGE,
  })
  if (filters) params.set('filters', filters)
  const response = await fetchSteam(`https://store.steampowered.com/api/appdetails?${params.toString()}`, { timeoutMs: 30000 }, 'Steam App Details')
  if (!response.ok) throw new Error(`Steam App Details returned HTTP ${response.status}`)
  const payload = await response.json()
  const row = payload?.[String(Number(appId))]
  if (!row?.success || !row?.data) throw new Error('Steam did not return App Details for this game.')
  return row.data
}

async function getAppDetailsBatch(appIds, countryCode, filters = 'basic') {
  const byId = new Map()
  const ids = [...new Set((appIds || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
  for (const batch of chunks(ids, 20)) {
    if (!batch.length) continue
    const params = new URLSearchParams({
      appids: batch.join(','),
      cc: String(countryCode || '').toUpperCase(),
      l: DEFAULT_LANGUAGE,
    })
    if (filters) params.set('filters', filters)
    try {
      const response = await fetchSteam(`https://store.steampowered.com/api/appdetails?${params.toString()}`, { timeoutMs: 30000 }, 'Steam App Details artwork fallback')
      if (!response.ok) throw new Error(`Steam App Details returned HTTP ${response.status}`)
      const payload = await response.json()
      for (const id of batch) {
        const row = payload?.[String(id)]
        if (row?.success && row?.data) byId.set(id, row.data)
      }
    } catch (error) {
      console.warn('Steam Library Watch batched artwork fallback failed:', error.message)
    }
  }
  return byId
}


async function getIndividualAppDetails(appIds, countryCode, limit = 25) {
  const results = new Map()
  const detailRows = new Map()
  const selectedIds = [...new Set(appIds.map(Number).filter(Boolean))].slice(0, limit)
  // Single-AppID requests can return the normal App Details object, including
  // price_overview. Keep concurrency low and cap each per-game refresh.
  for (const batch of chunks(selectedIds, 1)) {
    const rows = await Promise.all(batch.map(async id => {
      try {
        const data = await getAppDetails(id, countryCode, null)
        return { id, data }
      } catch (error) {
        console.warn(`Steam Library Watch individual price lookup failed for ${id}:`, error.message)
        return { id, data: null }
      }
    }))
    for (const row of rows) {
      if (row.data) detailRows.set(row.id, row.data)
      if (row.data?.price_overview) results.set(row.id, row.data.price_overview)
      else if (row.data?.is_free === true) {
        results.set(row.id, { currency: currencyForCountry(countryCode), initial: 0, final: 0, discount_percent: 0, initial_formatted: 'Free', final_formatted: 'Free' })
      }
    }
  }
  return { prices: results, details: detailRows, checkedIds: new Set(selectedIds), checked: selectedIds.length }
}

async function loadGameCatalogue({ appId, force = false } = {}) {
  const gameId = Number(appId)
  if (!gameId) throw new Error('A valid game AppID is required.')
  let state = await getState()
  const region = await ensureSteamStoreRegion()
  state = await getState()
  const storeCurrency = region.currency || (state.storeRegionCurrencyCountryCode === state.countryCode ? state.storeRegionCurrency : null) || await getStoreCurrencyForRegion(state.countryCode)
  const game = (state.games || []).find(row => Number(row.appId) === gameId)
  if (!game) throw new Error('This game is not in your scanned library. Scan your library first.')
  const now = Date.now()
  const fetchedAt = asNumber(game.catalogueFetchedAt)
  const freshForMs = 24 * 60 * 60 * 1000
  if (!force && fetchedAt && now - fetchedAt < freshForMs) return { state, unchanged: true, added: 0 }

  const appData = await getAppDetails(gameId, state.countryCode, 'basic')
  const discoveredIds = [...new Set((Array.isArray(appData.dlc) ? appData.dlc : []).map(Number).filter(id => id > 0 && id !== gameId))]
  const gameRows = (state.dlc || []).filter(row => Number(row.parentAppId) === gameId)
  const existingIds = new Set(gameRows.map(row => Number(row.appId)))
  const newIds = discoveredIds.filter(id => !existingIds.has(id))
  const candidateIds = [...new Set([...gameRows.map(row => Number(row.appId)), ...newIds])]
  const [items, prices, ownershipSnapshot] = await Promise.all([
    getStoreItems([...candidateIds, gameId], state.countryCode),
    getPriceOverviews(newIds, state.countryCode),
    fetchOwnedAppIds().catch(error => {
      console.warn('Steam Library Watch ownership refresh unavailable:', error.message)
      return null
    }),
  ])
  const details = { items, prices }
  const missingPriceIds = candidateIds.filter(id => {
    const old = gameRows.find(row => Number(row.appId) === id)
    const item = details.items.get(id)
    const price = getPriceInfo(item, state.countryCode, details.prices.get(id) || null, storeCurrency)
    const checkedRecently = !force && asNumber(old?.detailsCheckedAt) && now - Number(old.detailsCheckedAt) < freshForMs
    return !checkedRecently && !price.verified && old?.price?.verified !== true
  })
  const missingArtworkIds = candidateIds.filter(id => {
    const old = gameRows.find(row => Number(row.appId) === id)
    const item = details.items.get(id)
    const assets = storeAssetsFor(item)
    const hasStoreArtwork = Boolean(assets.asset_url_format && (assets.header || assets.header_2x || assets.main_capsule || assets.capsule))
    const oldImageIsGenericFallback = !old?.imageUrl || old.imageUrl.includes(`/steam/apps/${id}/header.jpg`)
    const checkedRecently = !force && asNumber(old?.detailsCheckedAt) && now - Number(old.detailsCheckedAt) < freshForMs
    return !checkedRecently && !hasStoreArtwork && oldImageIsGenericFallback
  })
  const individualLookupIds = [...new Set([...missingPriceIds, ...missingArtworkIds])]
  const individualPriceResult = await getIndividualAppDetails(individualLookupIds, state.countryCode, 25)

  const nowChecked = Date.now()
  const newRows = newIds.map(id => {
    const item = details.items.get(id)
    const appDlcData = individualPriceResult.details.get(id)
    const overview = details.prices.get(id) || individualPriceResult.prices.get(id) || null
    const price = getPriceInfo(item || { is_free: appDlcData?.is_free }, state.countryCode, overview, storeCurrency)
    const known = (state.dlc || []).find(row => Number(row.appId) === id)
    const assets = storeAssetsFor(item)
    const hasStoreArtwork = Boolean(assets.asset_url_format && (assets.header || assets.header_2x || assets.main_capsule || assets.capsule))
    const ownership = ownershipFor(item, id, ownershipSnapshot)
    return {
      appId: id,
      parentAppId: gameId,
      gameName: game.name,
      name: item?.name || appDlcData?.name || known?.name || `DLC ${id}`,
      imageUrl: (hasStoreArtwork ? imageUrlFor(item, id, 'dlc') : null) || appDlcData?.header_image || known?.imageUrl || (item ? imageUrlFor(item, id, 'dlc') : null),
      storeUrl: storeUrlFor(id, item),
      releaseDate: asNumber(item?.release?.steam_release_date ?? item?.release_date),
      comingSoon: Boolean(item?.release?.is_coming_soon || item?.is_coming_soon),
      ...mergeOwnership(ownership, known),
      price: price.verified ? price : (known?.price || price),
      ...(individualPriceResult.checkedIds.has(id) ? { detailsCheckedAt: nowChecked } : {}),
      catalogueStatus: 'appdetails',
      catalogueSource: 'Steam App Details',
      checkedAt: nowChecked,
    }
  })

  // Preserve DLC found by StoreBrowse, including cached entries; App Details is
  // an additional source, not a replacement for the StoreBrowse catalogue.
  const existingKeys = new Set(gameRows.map(row => `${gameId}:${Number(row.appId)}`))
  let merged = [...(state.dlc || [])]
  for (const row of newRows) {
    const key = `${gameId}:${Number(row.appId)}`
    if (!existingKeys.has(key)) merged.push(row)
  }
  merged = merged.map(row => {
    if (Number(row.parentAppId) !== gameId) return row
    const id = Number(row.appId)
    const ownership = ownershipFor(details.items.get(id), id, ownershipSnapshot)
    const overview = individualPriceResult.prices.get(id)
    const appDlcData = individualPriceResult.details.get(id)
    const item = details.items.get(id)
    const price = overview ? getPriceInfo(item || { is_free: appDlcData?.is_free }, state.countryCode, overview, storeCurrency) : null
    return {
      ...row,
      ...mergeOwnership(ownership, row),
      ...(appDlcData?.name ? { name: appDlcData.name } : {}),
      ...(appDlcData?.header_image && (!row.imageUrl || row.imageUrl.includes(`/steam/apps/${id}/header.jpg`)) ? { imageUrl: appDlcData.header_image } : {}),
      ...(price?.verified ? { price, priceSource: 'Steam App Details', priceCheckedAt: nowChecked } : {}),
      ...(individualPriceResult.checkedIds.has(id) ? { detailsCheckedAt: nowChecked } : {}),
    }
  })

  const nextGames = (state.games || []).map(row => Number(row.appId) === gameId ? {
    ...row,
    imageUrl: appData.header_image || preferredSteamImage(row.imageUrl, imageUrlFor(details.items.get(gameId), gameId, 'game'), gameId),
    storeUrl: `https://store.steampowered.com/app/${gameId}/`,
    catalogueFetchedAt: nowChecked,
    catalogueSource: 'Steam StoreBrowse + App Details',
    dlcCount: merged.filter(item => Number(item.parentAppId) === gameId).length,
  } : row)
  const nextWatchlist = (state.watchlist || []).map(entry => {
    const match = merged.find(row => Number(row.appId) === Number(entry.appId) && Number(row.parentAppId) === gameId)
    if (!match) return entry
    return {
      ...entry,
      name: match.name || entry.name,
      gameName: match.gameName || entry.gameName,
      imageUrl: match.imageUrl || entry.imageUrl,
      storeUrl: match.storeUrl || `https://store.steampowered.com/app/${Number(entry.appId)}/`,
      currentPrice: match.price?.verified ? match.price : entry.currentPrice,
    }
  })
  const next = { ...state, games: nextGames, dlc: merged, watchlist: nextWatchlist, ...(ownershipSnapshot ? { ownershipLastCheckedAt: ownershipSnapshot.checkedAt, ownershipSource: 'Steam Dynamic Store + StoreBrowse', ownershipStatus: 'partial', ownershipNote: 'Steam’s owned-AppID list is non-exhaustive; unlisted DLC stays Unverified unless StoreBrowse explicitly confirms Not owned.' } : { ownershipStatus: 'fallback', ownershipNote: 'Steam owned-AppID data was unavailable; StoreBrowse ownership flags were used where explicitly returned.' }) }
  await saveState(next)
  return {
    state: next,
    added: newRows.length,
    total: merged.filter(row => Number(row.parentAppId) === gameId).length,
    discovered: discoveredIds.length,
    individualPricesChecked: individualPriceResult.checked,
    pricesVerified: merged.filter(row => Number(row.parentAppId) === gameId && row.price?.verified).length,
  }
}

function validDiscordWebhook(value) {
  try {
    const url = new URL(String(value || '').trim())
    return url.protocol === 'https:' && url.hostname === 'discord.com'
      && /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/.test(url.pathname)
  } catch { return false }
}

async function sendDiscord(message) {
  const state = await getState()
  if (!state.discordEnabled || !validDiscordWebhook(state.discordWebhook)) return false
  const payload = typeof message === 'string'
    ? { content: message.slice(0, 1900) }
    : message
  const response = await sgi.fetch(state.discordWebhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: 15000,
  })
  if (!response.ok) throw new Error(`Discord webhook returned ${response.status}`)
  return true
}

async function scanLibrary({ mode, selectedGameIds, excludedGameIds, countryCode } = {}) {
  scanCancelled = false
  await setScanProgress('library', 'Loading your Steam library…')
  await sgi.ui.setRunning(true)
  try {
    let previousState = await getState()
    const region = await ensureSteamStoreRegion()
    countryCode = region.countryCode
    previousState = await getState()
    const storeCurrency = region.currency || (previousState.storeRegionCurrencyCountryCode === countryCode ? previousState.storeRegionCurrency : null) || await getStoreCurrencyForRegion(countryCode)
    if (storeCurrency) {
      previousState = { ...previousState, storeRegionCurrency: storeCurrency, storeRegionCurrencyCountryCode: countryCode }
      await saveState(previousState)
    }
    const liveGames = normalizeLibraryGames(await sgi.games.list())
    const allGames = liveGames.length ? liveGames : normalizeLibraryGames(previousState.games || [])
    const selected = new Set((selectedGameIds || []).map(Number))
    const excluded = new Set((excludedGameIds || []).map(Number))
    const scanMode = mode || (await getState()).mode
    const games = scanMode === 'manual'
      ? allGames.filter(game => selected.has(Number(game.appId)))
      : allGames.filter(game => !excluded.has(Number(game.appId)))

    if (!games.length) {
      const message = scanMode === 'manual'
        ? 'Choose at least one game in Manual selection before scanning.'
        : 'SGI returned no games. Refresh the Games page in Steam Game Idler, then use Refresh games here.'
      return { ok: false, message }
    }

    const gameIds = games.map(game => Number(game.appId))
    const gameById = new Map(games.map(game => [Number(game.appId), game]))
    const previousDlcByKey = new Map((previousState.dlc || []).map(item => [`${Number(item.parentAppId)}:${Number(item.appId)}`, item]))
    const uniqueRows = new Map()
    const itemDetails = new Map()
    const priceDetails = new Map()
    let ownershipSnapshot = null
    let ticketResults = new Map()
    let publishQueue = Promise.resolve()
    const publishPartial = (phase, detail) => {
      const operation = publishQueue.then(async () => {
      const partialRows = [...uniqueRows.values()].map(row => {
        const appId = Number(row.appId), parentAppId = Number(row.parentAppId)
        const item = itemDetails.get(appId), previous = previousDlcByKey.get(`${parentAppId}:${appId}`) || null
        const price = getPriceInfo(item, countryCode, priceDetails.get(appId) || null, storeCurrency)
        const assets = storeAssetsFor(item)
        const hasArtwork = Boolean(assets.asset_url_format && (assets.header || assets.header_2x || assets.main_capsule || assets.capsule))
        const ownership = ownershipFor(item, appId, ownershipSnapshot, ticketResults)
        return {
          ...previous, appId, parentAppId,
          gameName: gameById.get(parentAppId)?.name || previous?.gameName || `Game ${parentAppId}`,
          name: item?.name || previous?.name || `DLC ${appId}`,
          imageUrl: (hasArtwork ? imageUrlFor(item, appId, 'dlc') : null) || previous?.imageUrl || imageUrlFor(item, appId, 'dlc'),
          storeUrl: storeUrlFor(appId, item) || previous?.storeUrl,
          releaseDate: asNumber(item?.release?.steam_release_date ?? item?.release_date) ?? previous?.releaseDate ?? null,
          comingSoon: Boolean(item?.release?.is_coming_soon || item?.is_coming_soon || previous?.comingSoon),
          ...mergeOwnership(ownership, previous),
          price: price.verified ? price : (previous?.price?.verified ? previous.price : price),
          catalogueStatus: 'current', checkedAt: Date.now(),
        }
      })
      const partialByKey = new Map(partialRows.map(item => [`${item.parentAppId}:${item.appId}`, item]))
      const scannedScopeIds = new Set(gameIds)
      const merged = (previousState.dlc || []).map(item => {
        const key = `${item.parentAppId}:${item.appId}`
        if (partialByKey.has(key)) return partialByKey.get(key)
        if (ownershipSnapshot && scannedScopeIds.has(Number(item.parentAppId))) {
          const freshItem = itemDetails.get(Number(item.appId)) || null
          return { ...item, ...mergeOwnership(ownershipFor(freshItem, item.appId, ownershipSnapshot, ticketResults), item) }
        }
        return item
      })
      for (const item of partialRows) if (!previousDlcByKey.has(`${item.parentAppId}:${item.appId}`)) merged.push(item)
      const partialState = { ...previousState, mode: scanMode, selectedGameIds: selectedGameIds || previousState.selectedGameIds,
        excludedGameIds: excludedGameIds || previousState.excludedGameIds, countryCode: countryCode || previousState.countryCode || null,
        ...(ownershipSnapshot ? { ownershipLastCheckedAt: ownershipSnapshot.checkedAt, ownershipSource: 'Steam Dynamic Store + StoreBrowse + ownership tickets', ownershipStatus: 'checked', ownershipNote: 'Ownership checked against Steam account data and individual ownership tickets where needed.' } : {}),
        games: games.map(game => {
          const old = (previousState.games || []).find(row => Number(row.appId) === Number(game.appId)) || {}
          const id = Number(game.appId)
          const storeItem = itemDetails.get(id)
          return { ...old, ...game, imageUrl: preferredSteamImage(old.imageUrl, imageUrlFor(storeItem, id, 'game'), id) }
        }),
        dlc: merged.sort((a, b) => String(a.gameName).localeCompare(String(b.gameName)) || String(a.name).localeCompare(String(b.name))), scanError: null }
      await saveState(partialState)
      await setScanProgress(phase, detail, partialRows.length, uniqueRows.size || games.length)
      })
      publishQueue = operation.catch(() => {})
      return operation
    }

    await saveState({ ...previousState, games: games.map(game => ({ ...(previousState.games || []).find(old => Number(old.appId) === Number(game.appId)), ...game })) })
    await setScanProgress('catalogue', `Discovering DLC across ${games.length} games…`, 0, games.length)
    checkScanCancelled()
    const previouslyKnownGameIds = new Set((previousState.dlc || []).map(item => Number(item.parentAppId)))
    const ownershipPromise = fetchOwnedAppIds().catch(error => {
      console.warn('Steam Library Watch: signed-in owned-AppID list unavailable; using StoreBrowse ownership flags:', error.message)
      return null
    })
    const storeResult = await getDlcForGames(games, countryCode, previouslyKnownGameIds, async (batchRows, completed, total) => {
      checkScanCancelled()
      for (const row of batchRows) uniqueRows.set(`${row.parentAppId}:${row.appId}`, row)
      await publishPartial('catalogue', `Discovered ${uniqueRows.size} DLC entries so far · checked ${completed}/${total} games. Results are appearing below.`)
    })
    for (const row of storeResult.rows) if (games.some(game => Number(game.appId) === Number(row.parentAppId))) uniqueRows.set(`${row.parentAppId}:${row.appId}`, row)
    ownershipSnapshot = await ownershipPromise
    if (ownershipSnapshot) {
      await publishPartial('ownership', `Steam ownership data loaded · ${ownershipSnapshot.count.toLocaleString()} positive AppID matches. Checking explicit StoreBrowse flags too…`)
    } else {
      await publishPartial('ownership', 'Steam owned-AppID list unavailable · checking StoreBrowse ownership flags where available…')
    }
    const dlcRows = [...uniqueRows.values()]
    await publishPartial('details', `Found ${dlcRows.length} DLC entries. Loading names, artwork and ownership…`)
    checkScanCancelled()
    const dlcIds = [...new Set(dlcRows.map(row => Number(row.appId)))]
    const ticketCandidates = dlcIds.filter(id => ownershipFor(null, id, ownershipSnapshot).status === 'unknown')
    await checkIndividualOwnership(ticketCandidates, async (done, total) => {
      checkScanCancelled()
      await publishPartial('ownership', `Checking DLC ownership individually · ${done}/${total} complete.`)
    }, ticketResults)
    const cachedOwnershipIds = (previousState.dlc || [])
      .filter(item => gameIds.includes(Number(item.parentAppId)))
      .map(item => Number(item.appId))
    const ownershipDetailIds = [...new Set([...dlcIds, ...cachedOwnershipIds])]
    await setScanProgress('details', `Loading details for ${ownershipDetailIds.length} current and cached DLC entries…`, 0, ownershipDetailIds.length)
    const scanPriceInterval = priceRefreshIntervalMs(previousState)
    const priceCacheFresh = scanPriceInterval > 0 && Number(previousState.lastPriceCheckAt) > 0 && (Date.now() - Number(previousState.lastPriceCheckAt)) < scanPriceInterval
    const details = await getDlcDetails(dlcIds, gameIds, countryCode, {
      onItems: async (batchItems, completed, total) => {
        checkScanCancelled()
        for (const [id, item] of batchItems) itemDetails.set(id, item)
        await publishPartial('details', `Loaded ${itemDetails.size}/${ownershipDetailIds.length + gameIds.length} detail records · ${uniqueRows.size} DLC discovered. Results are updating live.`)
      },
      onPrices: async (batchPrices, completed, total) => {
        checkScanCancelled()
        for (const [id, price] of batchPrices) priceDetails.set(id, price)
        await publishPartial('prices', `Received price data for ${priceDetails.size}/${dlcIds.length} DLC entries · ${uniqueRows.size} discovered. Still checking the rest…`)
      },
    }, { skipPrices: priceCacheFresh, detailIds: ownershipDetailIds })
    checkScanCancelled()
    await publishQueue
    const missingGameArtworkIds = games.filter(game => {
      const id = Number(game.appId)
      const previous = previousState.games?.find(row => Number(row.appId) === id)
      return !imageUrlFor(details.items.get(id), id, 'game') && (!previous?.imageUrl || isGenericSteamImage(previous.imageUrl, id))
    }).map(game => Number(game.appId))
    const gameArtworkFallbacks = await getAppDetailsBatch(missingGameArtworkIds, countryCode, 'basic')
    const now = Date.now()
    const currentDlc = dlcRows.map(row => {
      const appId = Number(row.appId)
      const parentAppId = Number(row.parentAppId)
      const item = details.items.get(appId)
      const previous = previousDlcByKey.get(`${parentAppId}:${appId}`) || null
      const price = getPriceInfo(item, countryCode, details.prices.get(appId) || null, storeCurrency)
      const assets = storeAssetsFor(item)
      const hasStoreArtwork = Boolean(assets.asset_url_format && (assets.header || assets.header_2x || assets.main_capsule || assets.capsule))
      const ownership = ownershipFor(item, appId, ownershipSnapshot, ticketResults)
      return {
        ...previous,
        appId,
        parentAppId,
        gameName: gameById.get(parentAppId)?.name || previous?.gameName || `Game ${parentAppId}`,
        name: item?.name || previous?.name || `DLC ${appId}`,
        imageUrl: (hasStoreArtwork ? imageUrlFor(item, appId, 'dlc') : null) || previous?.imageUrl || imageUrlFor(item, appId, 'dlc'),
        storeUrl: storeUrlFor(appId, item) || previous?.storeUrl,
        releaseDate: asNumber(item?.release?.steam_release_date ?? item?.release_date) ?? previous?.releaseDate ?? null,
        comingSoon: Boolean(item?.release?.is_coming_soon || item?.is_coming_soon || previous?.comingSoon),
        ...mergeOwnership(ownership, previous),
        price: price.verified ? price : (previous?.price?.verified ? previous.price : price),
        catalogueStatus: 'current',
        checkedAt: now,
      }
    })

    const scannedGameIds = new Set(gameIds)
    const currentKeys = new Set(currentDlc.map(item => `${item.parentAppId}:${item.appId}`))
    const cachedRows = (previousState.dlc || [])
      .filter(item => scannedGameIds.has(Number(item.parentAppId)) && !currentKeys.has(`${item.parentAppId}:${item.appId}`))
      .map(item => {
        if (!ownershipSnapshot) return { ...item, catalogueStatus: 'cached', lastSeenAt: item.lastSeenAt || item.checkedAt || null }
        return { ...item, ...mergeOwnership(ownershipFor(details.items.get(Number(item.appId)) || null, item.appId, ownershipSnapshot, ticketResults), item), catalogueStatus: 'cached', lastSeenAt: item.lastSeenAt || item.checkedAt || null }
      })
    const dlc = [...currentDlc, ...cachedRows]
      .sort((a, b) => a.gameName.localeCompare(b.gameName) || a.name.localeCompare(b.name))

    const previousGamesById = new Map((previousState.games || []).map(game => [Number(game.appId), game]))
    const gameItems = games.map(game => {
      const appId = Number(game.appId)
      const item = details.items.get(appId)
      const previousGame = previousGamesById.get(appId) || {}
      const gameDlc = dlc.filter(row => Number(row.parentAppId) === appId)
      return {
        ...previousGame,
        appId,
        name: game.name,
        imageUrl: preferredSteamImage(previousGame.imageUrl, imageUrlFor(item, appId, 'game') || gameArtworkFallbacks.get(appId)?.header_image, appId),
        storeUrl: storeUrlFor(appId, item) || previousGame.storeUrl,
        dlcCount: gameDlc.length,
        ownedCount: gameDlc.filter(row => row.ownership === 'owned').length,
        missingCount: gameDlc.filter(row => row.ownership === 'missing').length,
        unknownCount: gameDlc.filter(row => row.ownership === 'unknown').length,
      }
    }).sort((a, b) => a.name.localeCompare(b.name))

    const previousById = new Map((previousState.dlc || []).map(item => [Number(item.appId), item]))
    const watchlist = (previousState.watchlist || []).map(entry => {
      const latest = currentDlc.find(item => Number(item.appId) === Number(entry.appId))
      if (!latest) return entry
      const previous = previousById.get(Number(entry.appId))
      return { ...entry, name: latest.name, gameName: latest.gameName, imageUrl: latest.imageUrl, storeUrl: latest.storeUrl,
        currentPrice: latest.price?.verified ? latest.price : (previous?.price || entry.currentPrice), lastCheckedAt: now }
    })
    const next = {
      ...previousState,
      mode: scanMode,
      selectedGameIds: selectedGameIds || previousState.selectedGameIds,
      excludedGameIds: excludedGameIds || previousState.excludedGameIds,
      countryCode: countryCode || previousState.countryCode || null,
      games: gameItems,
      dlc,
      watchlist,
      lastScanAt: now,
      lastPriceCheckAt: priceCacheFresh ? previousState.lastPriceCheckAt : now,
      ...(ownershipSnapshot ? { ownershipLastCheckedAt: ownershipSnapshot.checkedAt, ownershipSource: 'Steam Dynamic Store + StoreBrowse + ownership tickets', ownershipStatus: 'checked', ownershipNote: 'Ownership checked against Steam account data and individual ownership tickets where needed.' } : { ownershipStatus: 'fallback', ownershipNote: 'Steam owned-AppID data was unavailable. StoreBrowse ownership flags were used where explicitly returned.' }),
      scanError: null,
    }
    await saveState(next)
    await sgi.storage.set('dlc-watcher-scan-progress', { active: false, phase: 'complete', detail: `Finished: ${games.length} games and ${currentDlc.length} DLC entries.`, completed: games.length, total: games.length, updatedAt: Date.now() })
    return {
      ok: true,
      state: next,
      warnings: storeResult.warnings,
      summary: {
        gamesScanned: games.length,
        dlcFound: currentDlc.length,
        cached: cachedRows.length,
        owned: dlc.filter(item => item.ownership === 'owned').length,
        missing: dlc.filter(item => item.ownership === 'missing').length,
        free: dlc.filter(item => item.price?.free).length,
        unknown: dlc.filter(item => item.ownership === 'unknown').length,
        pricesVerified: currentDlc.filter(item => item.price?.verified).length,
      },
    }
  } catch (error) {
    await sgi.storage.set('dlc-watcher-scan-progress', { active: false, phase: 'error', detail: error.message, updatedAt: Date.now() })
    const state = await getState()
    await saveState({ ...state, scanError: error.message })
    throw error
  } finally {
    await sgi.ui.setRunning(false)
  }
}

async function refreshOwnership() {
  const region = await ensureSteamStoreRegion()
  await sgi.ui.setRunning(true)
  try {
    const state = await getState()
    const dlcIds = [...new Set((state.dlc || []).map(item => Number(item.appId)).filter(id => Number.isSafeInteger(id) && id > 0))]
    const [ownershipSnapshot, items] = await Promise.all([
      fetchOwnedAppIds().catch(error => {
        console.warn('Steam Library Watch ownership list unavailable; using StoreBrowse flags:', error.message)
        return null
      }),
      getStoreItems(dlcIds, region.countryCode),
    ])

    const unresolvedIds = (state.dlc || []).filter(item => {
      const id = Number(item.appId)
      const fresh = ownershipFor(items.get(id) || null, id, ownershipSnapshot)
      return fresh.status === 'unknown'
    }).map(item => Number(item.appId))
    const ticketResults = await checkIndividualOwnership(unresolvedIds, async (done, total) => {
      await sgi.storage.set('dlc-watcher-scan-progress', { active: true, phase: 'ownership', detail: `Checking individual DLC ownership · ${done}/${total}`, completed: done, total, updatedAt: Date.now() })
    })
    const dlc = (state.dlc || []).map(item => {
      const id = Number(item.appId)
      const freshItem = items.get(id) || null
      return {
        ...item,
        ...mergeOwnership(ownershipFor(freshItem, id, ownershipSnapshot, ticketResults), item),
      }
    })
    const games = (state.games || []).map(game => {
      const rows = dlc.filter(item => Number(item.parentAppId) === Number(game.appId))
      return {
        ...game,
        dlcCount: rows.length,
        ownedCount: rows.filter(item => item.ownership === 'owned').length,
        missingCount: rows.filter(item => item.ownership === 'missing').length,
        unknownCount: rows.filter(item => item.ownership === 'unknown').length,
      }
    })
    const checkedAt = Date.now()
    const next = {
      ...state,
      dlc,
      games,
      ownershipLastCheckedAt: checkedAt,
      ownershipSource: ownershipSnapshot ? 'Steam Dynamic Store + StoreBrowse + ownership tickets' : 'Steam StoreBrowse + ownership tickets',
      ownershipStatus: ownershipSnapshot ? 'partial' : 'fallback',
      ownershipNote: ownershipSnapshot
        ? 'Ownership checked using Steam Dynamic Store, StoreBrowse and individual ownership tickets where needed.'
        : 'Ownership checked using StoreBrowse and individual Steam ownership tickets where needed.',
    }
    await saveState(next)
    return {
      state: next,
      summary: {
        checked: dlc.length,
        owned: dlc.filter(item => item.ownership === 'owned').length,
        missing: dlc.filter(item => item.ownership === 'missing').length,
        unknown: dlc.filter(item => item.ownership === 'unknown').length,
      },
    }
  } finally {
    await sgi.ui.setRunning(false)
  }
}


function trackedItemType(entry) {
  if (entry?.itemType === 'game' || entry?.itemType === 'dlc') return entry.itemType
  return entry?.parentAppId ? 'dlc' : 'game'
}

function mergePriceHistory(existing, incoming) {
  const map = new Map()
  for (const row of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const cents = asNumber(row?.cents)
    const date = String(row?.date || '').slice(0, 10)
    if (!date || cents === null || cents < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    const currency = String(row.currency || '').toUpperCase() || null
    const countryCode = validCountryCode(row.countryCode) ? String(row.countryCode).toUpperCase() : null
    const key = `${countryCode || 'region-unknown'}:${currency || 'currency-unknown'}:${date}:${cents}`
    const previous = map.get(key)
    const next = {
      date,
      at: asNumber(row.at) ?? Date.parse(`${date}T12:00:00Z`),
      cents,
      currency,
      countryCode,
      source: row.source || 'Steam Store snapshot',
    }
    if (!previous || (next.source && next.source.includes('Open-SteamDB'))) map.set(key, next)
  }
  return [...map.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0)).slice(-MAX_LOCAL_PRICE_HISTORY)
}

function appendLocalPriceHistory(existing, price, at = Date.now(), countryCode = price?.countryCode || null) {
  if (!price?.verified || asNumber(price.cents) === null) return Array.isArray(existing) ? existing : []
  const date = new Date(at).toISOString().slice(0, 10)
  const cents = Number(price.cents)
  const currency = String(price.currency || '').toUpperCase() || null
  const region = validCountryCode(countryCode) ? String(countryCode).toUpperCase() : null
  const current = Array.isArray(existing) ? [...existing] : []
  const sameRegion = current.filter(row => row.countryCode === region && row.currency === currency)
  const last = sameRegion[sameRegion.length - 1]
  // Keep one unchanged daily observation, and preserve every observed price change.
  if (!last || last.date !== date || Number(last.cents) !== cents) {
    current.push({ date, at, cents, currency, countryCode: region, source: 'Steam Store snapshot' })
  }
  return mergePriceHistory([], current)
}

function normalizeOpenSteamDBHistory(payload, displayCurrency, countryCode) {
  const rows = []
  const dateKeys = ['date', 'timestamp', 'time', 'recorded_at', 'changed_at', 'at', 'day']
  const priceKeys = ['price', 'final', 'final_price', 'finalPrice', 'price_cents', 'final_cents', 'price_final', 'new_price', 'newPrice', 'new_final', 'newFinal', 'end_price', 'endPrice', 'price_after', 'priceAfter', 'to', 'new', 'amount', 'value']
  const candidateArrays = []
  const candidateRows = []
  const walk = (value, depth = 0) => {
    if (depth > 4 || value == null) return
    if (Array.isArray(value)) {
      if (value.length && value.some(item => item && typeof item === 'object')) candidateArrays.push(value)
      for (const item of value) if (item && typeof item === 'object') walk(item, depth + 1)
      return
    }
    if (typeof value === 'object') {
      candidateRows.push(value)
      for (const [key, child] of Object.entries(value)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(key) && (typeof child === 'number' || typeof child === 'string' || (child && typeof child === 'object'))) {
          if (child && typeof child === 'object') candidateRows.push({ date: key, ...child })
          else candidateRows.push({ date: key, price: child })
        }
        if (Array.isArray(child)) candidateArrays.push(child)
        if (child && typeof child === 'object') walk(child, depth + 1)
      }
    }
  }
  walk(payload)
  const candidates = [...new Set(candidateArrays)]
  const rowsToRead = [...candidateRows]
  for (const array of candidates) rowsToRead.push(...array)
  const seenRows = new Set()
  for (const row of rowsToRead) {
      if (row && typeof row === 'object') {
        const signature = JSON.stringify(row)
        if (seenRows.has(signature)) continue
        seenRows.add(signature)
      }
      if (!row || typeof row !== 'object') continue
      let rawDate = null
      let rawPrice = null
      if (Array.isArray(row)) {
        rawDate = row[0]
        rawPrice = row[1]
      } else {
        for (const key of dateKeys) if (row[key] !== undefined && row[key] !== null) { rawDate = row[key]; break }
        for (const key of priceKeys) if (row[key] !== undefined && row[key] !== null) { rawPrice = row[key]; break }
      }
      if (rawPrice && typeof rawPrice === 'object') {
        rawPrice = rawPrice.final ?? rawPrice.price ?? rawPrice.amount ?? rawPrice.to ?? rawPrice.new_price ?? rawPrice.newPrice ?? rawPrice.new_final ?? null
      }
      const numeric = asNumber(rawPrice)
      if (numeric === null || numeric < 0 || rawDate === null) continue
      let date
      let at
      if (typeof rawDate === 'number' || /^\d{10,13}$/.test(String(rawDate))) {
        const stamp = Number(rawDate)
        at = stamp < 1e12 ? stamp * 1000 : stamp
        date = new Date(at).toISOString().slice(0, 10)
      } else {
        const parsed = Date.parse(String(rawDate))
        if (!Number.isFinite(parsed)) continue
        date = new Date(parsed).toISOString().slice(0, 10)
        at = String(rawDate).trim().length <= 10 ? Date.parse(`${date}T12:00:00Z`) : parsed
      }
      rows.push({ date, at, cents: Math.round(numeric), currency: displayCurrency, countryCode: validCountryCode(countryCode) ? countryCode : null, source: 'Open-SteamDB (Steam prices)' })
  }
  return mergePriceHistory([], rows)
}

async function fetchOpenSteamDBHistory(appId, archiveCurrencyValue, countryCode, displayCurrencyValue) {
  const currency = String(archiveCurrencyValue || '').toUpperCase()
  const displayCurrency = String(displayCurrencyValue || currency || '').toUpperCase()
  const supported = new Set(['AED','AUD','BRL','CAD','CHF','CLP','CNY','COP','CRC','EUR','GBP','HKD','IDR','ILS','INR','JPY','KRW','KWD','KZT','MXN','MYR','NOK','NZD','PEN','PHP','PLN','QAR','RUB','SAR','SGD','THB','TWD','UAH','USD','USD_CIS','USD_LATAM','USD_MENA','USD_SASIA','UYU','VND','ZAR'])
  if (!currency || !supported.has(currency)) throw new Error(`Historical prices are not available for ${currency || countryCode} in the Steam price archive.`)
  const id = Number(appId)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('A valid Steam AppID is required for price history.')

  const request = async () => {
    const wait = Math.max(0, openSteamDbNextAt - Date.now())
    if (wait) await sleep(wait)
    openSteamDbNextAt = Date.now() + OPEN_STEAMDB_MIN_GAP_MS

    const url = `${OPEN_STEAMDB_PROXY_URL}/${id}?currency=${encodeURIComponent(currency)}`
    let response
    try {
      response = await sgi.fetch(url, {
        timeoutMs: 20000,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${OPEN_STEAMDB_PROXY_TOKEN}`,
        },
      })
    } catch (error) {
      error.code = error.code || 'open_steamdb_network_error'
      throw error
    }
    const payload = await response.json().catch(() => null)

    if (response.status === 404) {
      if (!payload || typeof payload !== 'object') throw new Error('Open-SteamDB returned an unreadable 404 response.')
      return { rows: [], status: 'not_tracked' }
    }
    if (response.status === 429) {
      const retrySeconds = Math.max(10, Number(payload?.retry_after || response.headers?.get?.('Retry-After') || 60))
      openSteamDbNextAt = Math.max(openSteamDbNextAt, Date.now() + retrySeconds * 1000)
      const error = new Error(`Open-SteamDB rate limit reached. Automatic history import will retry after ${Math.ceil(retrySeconds)} seconds.`)
      error.code = 'open_steamdb_rate_limited'
      throw error
    }
    if (response.status === 502 || response.status === 503) {
      const detail = String(payload?.error || payload?.message || '').trim()
      const error = new Error(detail ? `Open-SteamDB proxy/upstream is temporarily unavailable: ${detail}` : 'Open-SteamDB proxy/upstream is temporarily unavailable. Automatic history import will retry later.')
      error.code = 'open_steamdb_temporarily_unavailable'
      throw error
    }
    if (response.status === 401) throw new Error('The Steam Library Watch price-history service rejected its built-in access token. The service owner needs to update PROXY_ACCESS_TOKEN in Vercel to match this plugin release and redeploy.')
    if (!response.ok) throw new Error(`Open-SteamDB proxy history request returned HTTP ${response.status}`)
    if (!payload || typeof payload !== 'object') throw new Error('Open-SteamDB returned an unexpected response.')

    const rows = normalizeOpenSteamDBHistory(payload, displayCurrency, countryCode)
    if (!rows.length) return { rows: [], status: 'unsupported_response' }
    return { rows, status: 'ok' }
  }
  const result = openSteamDbQueue.then(request, request)
  openSteamDbQueue = result.catch(() => {})
  return result
}

async function addTrackedEntries(entries) {
  const state = await getState()
  const byId = new Map((state.watchlist || []).map(entry => [Number(entry.appId), entry]))
  let added = 0
  for (const incoming of entries) {
    const appId = Number(incoming?.appId)
    if (!Number.isSafeInteger(appId) || appId <= 0) continue
    const previous = byId.get(appId)
    if (previous) {
      const existingType = previous.itemType === 'dlc' || previous.parentAppId ? 'dlc' : (incoming.itemType || trackedItemType(previous))
      const merged = { ...previous, ...incoming, itemType: existingType }
      const incomingImage = incoming.imageUrl && !isGenericSteamImage(incoming.imageUrl, appId) ? incoming.imageUrl : null
      const previousImage = previous.imageUrl && !isGenericSteamImage(previous.imageUrl, appId) ? previous.imageUrl : null
      merged.imageUrl = incomingImage || previousImage || null
      byId.set(appId, merged)
      continue
    }
    byId.set(appId, {
      appId,
      itemType: incoming.itemType === 'dlc' ? 'dlc' : 'game',
      source: incoming.source || 'manual',
      name: incoming.name || `Steam App ${appId}`,
      gameName: incoming.gameName || null,
      parentAppId: incoming.parentAppId || null,
      storeUrl: storeUrlFor(appId),
      imageUrl: incoming.imageUrl || null,
      currentPrice: incoming.currentPrice || null,
      priceHistory: Array.isArray(incoming.priceHistory) ? incoming.priceHistory : [],
      alerts: true,
      addedAt: Date.now(),
      lastCheckedAt: incoming.lastCheckedAt || null,
      historyApiCheckedAt: null,
    })
    added++
  }
  const next = { ...state, watchlist: [...byId.values()].sort((a, b) => String(a.name).localeCompare(String(b.name))) }
  await saveState(next)
  if (added) queueAutomaticHistoryImport(true).catch(error => console.warn('Steam Library Watch automatic history import failed:', error.message))
  return { state: next, added, total: next.watchlist.length }
}

async function getIndividualNameDetails(appIds, countryCode, limit = 150) {
  const ids = [...new Set((appIds || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, limit)
  const details = new Map()
  let nextIndex = 0
  const worker = async () => {
    while (true) {
      const index = nextIndex++
      if (index >= ids.length) return
      const id = ids[index]
      try {
        const data = await getAppDetails(id, countryCode, 'basic')
        if (data && (data.name || data.header_image)) details.set(id, data)
      } catch (error) {
        console.warn(`Steam Library Watch individual name lookup failed for ${id}:`, error.message)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, ids.length) }, () => worker()))
  return details
}

async function makeImportedTrackerEntries(appIds, source, region, suppliedNames = new Map()) {
  const ids = [...new Set(appIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
  if (!ids.length) return []
  const [items, priceOverviews] = await Promise.all([
    getStoreItems(ids, region.countryCode).catch(error => {
      console.warn('Steam Library Watch StoreBrowse enrichment failed during import:', error.message)
      return new Map()
    }),
    getPriceOverviews(ids, region.countryCode).catch(error => {
      console.warn('Steam Library Watch price enrichment failed during import:', error.message)
      return new Map()
    }),
  ])
  const missingDetails = ids.filter(id => !items.get(id)?.name)
  // App Details is a best-effort metadata fallback. Its failure must not cancel
  // an otherwise valid library or wishlist import.
  const fallbacks = missingDetails.length ? await getAppDetailsBatch(missingDetails.slice(0, 100), region.countryCode, 'basic') : new Map()
  const stillMissingNames = missingDetails.filter(id => !(items.get(id)?.name || items.get(id)?.basic_info?.name || fallbacks.get(id)?.name))
  const individualNames = stillMissingNames.length ? await getIndividualNameDetails(stillMissingNames, region.countryCode, 150) : new Map()
  for (const [id, data] of individualNames) if (!fallbacks.has(id)) fallbacks.set(id, data)

  // A batched App Details response can omit price_overview for individual apps.
  // Retry those IDs individually in bounded groups so imports get the same
  // price lookup path as a manual item or a later price refresh.
  const currency = region.currency || await getStoreCurrencyForRegion(region.countryCode)
  const priceDetails = new Map()
  const missingPriceIds = ids.filter(appId => {
    const appData = fallbacks.get(appId)
    const item = items.get(appId)
    return !getPriceInfo({ ...(item || {}), is_free: item?.is_free === true || appData?.is_free === true },
      region.countryCode, priceOverviews.get(appId) || appData?.price_overview || null, currency).verified
  })
  for (const batch of chunks(missingPriceIds, 25)) {
    const retry = await getIndividualAppDetails(batch, region.countryCode, batch.length)
    for (const [appId, overview] of retry.prices) priceDetails.set(appId, overview)
    for (const [appId, details] of retry.details) {
      if (!fallbacks.has(appId)) fallbacks.set(appId, details)
    }
  }

  const now = Date.now()
  return ids.map(appId => {
    const item = items.get(appId)
    const appData = fallbacks.get(appId)
    const priceSourceItem = { ...(item || {}), is_free: item?.is_free === true || appData?.is_free === true }
    const price = getPriceInfo(priceSourceItem, region.countryCode,
      priceOverviews.get(appId) || appData?.price_overview || priceDetails.get(appId) || null, currency)
    const entry = {
      appId,
      itemType: 'game',
      source,
      name: item?.name || item?.basic_info?.name || appData?.name || suppliedNames.get(appId) || `AppID ${appId} (name unavailable)`,
      imageUrl: imageUrlFor(item, appId, 'game') || appData?.header_image || null,
      lastPriceStatus: price.verified ? 'verified' : 'unavailable',
      lastCheckedAt: now,
    }
    if (price.verified) {
      entry.currentPrice = price
      entry.priceHistory = appendLocalPriceHistory([], price, now, region.countryCode)
    }
    return entry
  })
}

async function importLibraryGames() {
  let liveGames = []
  let liveError = null
  try { liveGames = normalizeLibraryGames(await sgi.games.list()) }
  catch (error) { liveError = error }
  const savedState = await getState()
  const games = liveGames.length ? liveGames : normalizeLibraryGames(savedState.games || [])
  if (!games.length) {
    const extra = liveError?.message ? ` (${liveError.message})` : ''
    throw new Error(`SGI hasn't provided a usable library list yet. Refresh the main Games page in SGI, then retry.${extra}`)
  }
  const region = await ensureSteamStoreRegion()
  const names = new Map(games.map(game => [Number(game.appId), game.name]))
  const entries = await makeImportedTrackerEntries(games.map(game => game.appId), 'library', region, names)
  return addTrackedEntries(entries)
}

async function importWishlistGames() {
  const region = await ensureSteamStoreRegion()
  const wishlist = await fetchSteamWishlistIds()
  const ids = [...wishlist.ids]
  if (!ids.length) throw new Error('Your Steam wishlist is empty. No games were added.')
  const entries = await makeImportedTrackerEntries(ids, 'wishlist', region)
  return addTrackedEntries(entries)
}

async function addManualTrackedApp(appIdValue) {
  const appId = Number(appIdValue)
  if (!Number.isSafeInteger(appId) || appId <= 0) throw new Error('Enter a valid numeric Steam AppID.')
  const region = await ensureSteamStoreRegion()

  let storeItem = null
  let appData = null
  let appDetailsError = null
  try { storeItem = (await getStoreItems([appId], region.countryCode)).get(appId) || null }
  catch (error) { console.warn('Steam Library Watch StoreBrowse lookup failed:', error.message) }

  const storeTypeRaw = storeItem?.type ?? storeItem?.type_
  const storeTypeValue = Number(storeTypeRaw)
  const storeTypeText = String(storeTypeRaw || '').toLowerCase()
  const storeBrowseType = storeTypeText === 'game' ? 'game'
    : storeTypeText === 'dlc' ? 'dlc'
    : storeTypeValue === 0 ? 'game' : storeTypeValue === 4 ? 'dlc' : null
  // StoreBrowse is the primary metadata source. Only use App Details when it
  // cannot identify the item; App Details can legitimately return success:false
  // for some otherwise visible Steam store items.
  if (!storeItem?.name || !storeBrowseType) {
    try { appData = await getAppDetails(appId, region.countryCode, null) }
    catch (error) { appDetailsError = error }
  }

  const appDetailsType = String(appData?.type || '').toLowerCase()
  const resolvedType = ['game', 'dlc'].includes(appDetailsType) ? appDetailsType : storeBrowseType
  const name = storeItem?.name || storeItem?.basic_info?.name || appData?.name || null
  if (!name || !resolvedType) {
    const reason = appDetailsError?.message ? ` App Details: ${appDetailsError.message}` : ''
    throw new Error(`Steam couldn't verify AppID ${appId} as a store game or DLC. Check the AppID and confirm the item has a visible Steam Store page.${reason}`)
  }

  let overview = appData?.price_overview || null
  if (!overview) {
    try { overview = (await getPriceOverviews([appId], region.countryCode)).get(appId) || null }
    catch (error) { console.warn(`Steam Library Watch price lookup failed for ${appId}:`, error.message) }
  }
  const currency = region.currency || await getStoreCurrencyForRegion(region.countryCode)
  const price = getPriceInfo({ ...(storeItem || {}), is_free: storeItem?.is_free === true || appData?.is_free === true }, region.countryCode, overview, currency)
  const now = Date.now()
  const entry = {
    appId,
    itemType: resolvedType,
    source: 'manual',
    name,
    imageUrl: imageUrlFor(storeItem, appId, resolvedType === 'game' ? 'game' : 'header') || appData?.header_image || null,
  }
  if (price.verified) {
    entry.currentPrice = price
    entry.priceHistory = appendLocalPriceHistory([], price, now, region.countryCode)
    entry.lastCheckedAt = now
  }
  const result = await addTrackedEntries([entry])
  return { ...result, item: result.state.watchlist.find(row => Number(row.appId) === appId) }
}

async function loadPriceHistory(appIdValue) {
  const appId = Number(appIdValue)
  const region = await ensureSteamStoreRegion()
  const state = await getState()
  const entry = (state.watchlist || []).find(row => Number(row.appId) === appId)
  if (!entry) throw new Error('This AppID is not in your watchlist.')
  let currency = String(entry.currentPrice?.countryCode === region.countryCode ? entry.currentPrice?.currency || '' : '').toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency) && state.storeRegionCurrencyCountryCode === region.countryCode) {
    currency = String(state.storeRegionCurrency || '').toUpperCase()
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    const currencyFromSteam = await getStoreCurrencyForRegion(region.countryCode)
    currency = String(currencyFromSteam || '').toUpperCase()
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    const priceRows = await getPriceOverviews([appId], region.countryCode)
    currency = String(priceRows.get(appId)?.currency || '').toUpperCase()
  }
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Steam has not returned a verified currency for this region yet. Run Check prices and automatic history import will retry.')
  const archiveCurrency = archiveCurrencyForRegion(region.countryCode, currency)
  const historyKey = `${region.countryCode}:${currency}:${archiveCurrency}`
  const age = Date.now() - Number(entry.historyApiCheckedAt || 0)
  if (entry.historyApiCheckedKey === historyKey && entry.historyApiCheckedAt && age < OPEN_STEAMDB_HISTORY_TTL_MS) {
    const rows = (entry.priceHistory || []).filter(row => row.countryCode === region.countryCode && row.currency === currency)
    return { state, rows, cached: true, status: entry.historyApiStatus || 'cached' }
  }
  const result = await fetchOpenSteamDBHistory(appId, archiveCurrency, region.countryCode, currency)
  const existingForOtherRegions = (entry.priceHistory || []).filter(row => row.countryCode !== region.countryCode || row.currency !== currency)
  const currentRegionRows = (entry.priceHistory || []).filter(row => row.countryCode === region.countryCode && row.currency === currency)
  const mergedRegionRows = mergePriceHistory(currentRegionRows, result.rows)
  const merged = mergePriceHistory(existingForOtherRegions, mergedRegionRows)
  const nextEntry = {
    ...entry,
    priceHistory: merged,
    historyApiCheckedAt: Date.now(),
    historyApiCheckedKey: historyKey,
    historyApiStatus: result.status,
    historySource: result.status === 'ok' ? 'Open-SteamDB (Steam prices) + local Steam snapshots' : 'Local Steam snapshots',
  }
  const next = { ...state, storeRegionCurrency: state.countryCode === region.countryCode ? currency : state.storeRegionCurrency, watchlist: state.watchlist.map(row => Number(row.appId) === appId ? nextEntry : row) }
  await saveState(next)
  return { state: next, rows: mergedRegionRows, cached: false, status: result.status, imported: result.rows.length }
}

async function performWatchlistPriceUpdate({ notifyOnDrop = true } = {}) {
  const region = await ensureSteamStoreRegion()
  const state = await getState()
  if (!state.watchlist.length) return { state, checked: 0, withPrice: 0, drops: 0 }
  const countryCode = region.countryCode
  let storeCurrency = region.currency || await getStoreCurrencyForRegion(countryCode)
  await sgi.ui.setRunning(true)
  try {
    const ids = state.watchlist.map(item => Number(item.appId)).filter(id => Number.isSafeInteger(id) && id > 0)
    const details = await getDlcDetails(ids, [], countryCode)
    if (!storeCurrency) storeCurrency = [...details.prices.values()].map(row => String(row?.currency || '').toUpperCase()).find(value => /^[A-Z]{3}$/.test(value)) || null
    const missingPriceIds = state.watchlist.filter(entry => {
      const id = Number(entry.appId)
      const item = details.items.get(id)
      return !getPriceInfo(item, countryCode, details.prices.get(id) || null, storeCurrency).verified
    }).map(entry => Number(entry.appId))
    const individualDetails = await getIndividualAppDetails(missingPriceIds, countryCode, missingPriceIds.length)
    if (!storeCurrency) storeCurrency = [...individualDetails.prices.values()].map(row => String(row?.currency || '').toUpperCase()).find(value => /^[A-Z]{3}$/.test(value)) || null
    let drops = 0
    let withPrice = 0
    const now = Date.now()
    const watchlist = []
    for (const entry of state.watchlist) {
      const appId = Number(entry.appId)
      const item = details.items.get(appId)
      const appData = individualDetails.details.get(appId)
      const overview = details.prices.get(appId) || individualDetails.prices.get(appId) || null
      const price = getPriceInfo(item || { is_free: appData?.is_free }, countryCode, overview, storeCurrency)
      if (!price.verified) {
        watchlist.push({ ...entry, itemType: trackedItemType(entry), lastPriceStatus: 'unavailable', detailsCheckedAt: individualDetails.checkedIds.has(appId) ? now : entry.detailsCheckedAt, lastCheckedAt: now })
        continue
      }
      withPrice++
      const previousCents = asNumber(entry.currentPrice?.cents)
      const samePriceRegion = entry.currentPrice?.currency === price.currency
        && String(entry.currentPrice?.countryCode || '') === String(countryCode)
      const dropped = samePriceRegion && price.cents !== null && previousCents !== null && price.cents < previousCents
      if (dropped) {
        drops++
        if (notifyOnDrop && entry.alerts !== false) {
          const itemName = entry.name || `Steam App ${appId}`
          const from = entry.currentPrice?.formatted || 'Previous price unavailable'
          const to = price.formatted || (price.free ? 'Free' : 'New price unavailable')
          const discountPercent = previousCents > 0 && price.cents !== null
            ? Math.max(0, Math.round((1 - price.cents / previousCents) * 100))
            : null
          const storeUrl = `https://store.steampowered.com/app/${appId}/`
          const itemTypeLabel = trackedItemType(entry) === 'game' ? 'Game' : 'DLC'
          const alert = `${itemName}: ${from} → ${to}`
          await sgi.notify('Steam price drop', alert)
          await sendDiscord({
            embeds: [{
              title: 'Price drop detected',
              url: storeUrl,
              description: `**[${itemName}](${storeUrl})** is now cheaper on the Steam Store.`,
              color: 0x75C995,
              fields: [
                { name: 'Previous price', value: `~~${from}~~`, inline: true },
                { name: 'Current price', value: `**${to}**`, inline: true },
                ...(discountPercent !== null ? [{ name: 'Price drop', value: `**${discountPercent}%**`, inline: true }] : []),
                { name: 'Type', value: itemTypeLabel, inline: true },
                { name: 'Region', value: String(countryCode), inline: true },
              ],
              footer: { text: 'Steam Library Watch • Price alert' },
              timestamp: new Date(now).toISOString(),
            }],
          }).catch(error => console.warn('Steam Library Watch Discord notification failed:', error.message))
        }
      }
      const updatedName = appData?.name || item?.name || item?.basic_info?.name || entry.name
      const updatedImage = appData?.header_image || preferredSteamImage(entry.imageUrl, imageUrlFor(item, appId, trackedItemType(entry) === 'game' ? 'game' : 'header'), appId)
      const priceHistory = appendLocalPriceHistory(entry.priceHistory, price, now, countryCode)
      watchlist.push({
        ...entry,
        itemType: trackedItemType(entry),
        name: updatedName,
        imageUrl: updatedImage || null,
        currentPrice: price,
        priceHistory,
        lowestPriceCents: priceHistory.filter(row => row.countryCode === countryCode && row.currency === price.currency).reduce((min, row) => min === null || row.cents < min ? row.cents : min, null),
        priceRegion: countryCode,
        lastPriceStatus: 'verified',
        detailsCheckedAt: individualDetails.checkedIds.has(appId) ? now : entry.detailsCheckedAt,
        lastCheckedAt: now,
      })
    }
    const returnedCurrency = watchlist.find(entry => entry.currentPrice?.countryCode === countryCode && /^[A-Z]{3}$/.test(String(entry.currentPrice?.currency || '')))?.currentPrice?.currency || storeCurrency || (state.storeRegionCurrencyCountryCode === countryCode ? state.storeRegionCurrency : null) || null
    const next = { ...state, watchlist, countryCode, storeRegionCurrency: returnedCurrency, storeRegionCurrencyCountryCode: returnedCurrency ? countryCode : state.storeRegionCurrencyCountryCode, lastPriceCheckAt: now, lastPriceCheckRegion: countryCode, nextPriceCheckAt: null }
    await saveState(next)
    queueAutomaticHistoryImport(true).catch(error => console.warn('Steam Library Watch automatic history import failed:', error.message))
    return { state: next, checked: ids.length, withPrice, drops }
  } finally {
    await sgi.ui.setRunning(false)
  }
}

async function updateWatchlistPrices(options = {}) {
  if (priceCheckPromise) return priceCheckPromise
  priceCheckPromise = performWatchlistPriceUpdate(options)
  try { return await priceCheckPromise }
  finally { priceCheckPromise = null }
}

async function scheduleAutoPriceChecks({ resetDeadline = false } = {}) {
  if (autoPriceCheckTimer) clearTimeout(autoPriceCheckTimer)
  autoPriceCheckTimer = null
  const state = await getState()
  const intervalMs = priceRefreshIntervalMs(state)
  if (!intervalMs) {
    if (state.nextPriceCheckAt) await saveState({ ...state, nextPriceCheckAt: null })
    return
  }

  let nextAt = resetDeadline ? Date.now() + intervalMs : Number(state.nextPriceCheckAt || 0)
  if (!nextAt) nextAt = Number(state.lastPriceCheckAt || 0) > 0
    ? Number(state.lastPriceCheckAt) + intervalMs
    : Date.now() + intervalMs
  if (nextAt < Date.now() - intervalMs) nextAt = Date.now() + 1000
  if (Number(state.nextPriceCheckAt || 0) !== nextAt) {
    await saveState({ ...state, nextPriceCheckAt: nextAt })
  }

  autoPriceCheckTimer = setTimeout(async () => {
    let succeeded = false
    try {
      await updateWatchlistPrices({ notifyOnDrop: true })
      succeeded = true
    } catch (error) {
      console.warn('Steam Library Watch automatic Steam price check failed:', error.message)
    }
    const latest = await getState()
    const nextInterval = priceRefreshIntervalMs(latest)
    if (nextInterval) {
      const delay = succeeded ? nextInterval : Math.min(nextInterval, 15 * 60 * 1000)
      await saveState({ ...latest, nextPriceCheckAt: Date.now() + delay })
    }
    await scheduleAutoPriceChecks()
  }, Math.max(1000, Math.min(2147483647, nextAt - Date.now())))
}

function queueAutomaticHistoryImport(forcePass = false) {
  if (automaticHistoryImportPromise) {
    if (forcePass) automaticHistoryImportRequested = true
    return automaticHistoryImportPromise
  }
  automaticHistoryImportRequested = true

  automaticHistoryImportPromise = (async () => {
    while (automaticHistoryImportRequested) {
      automaticHistoryImportRequested = false
      const state = await getState()
      const entries = [...(state.watchlist || [])]
      for (const entry of entries) {
        const appId = Number(entry.appId)
        if (!Number.isSafeInteger(appId) || appId <= 0) continue
        try {
          await loadPriceHistory(appId)
        } catch (error) {
          console.warn(`Steam Library Watch could not import history for ${appId}:`, error.message)
          if (error.code === 'open_steamdb_rate_limited') {
            // The request queue already observes retry_after; pause before the next item.
            await sleep(Math.max(10000, openSteamDbNextAt - Date.now()))
          } else if (error.code === 'open_steamdb_network_error' || error.code === 'open_steamdb_temporarily_unavailable') {
            automaticHistoryRetryDelayMs = /anonymous_suspended/i.test(error.message)
              ? OPEN_STEAMDB_HISTORY_TTL_MS
              : 15 * 60 * 1000
            break
          }
        }
      }
    }
  })().finally(() => {
    automaticHistoryImportPromise = null
    scheduleAutomaticHistoryImport(automaticHistoryRetryDelayMs)
    automaticHistoryRetryDelayMs = OPEN_STEAMDB_HISTORY_TTL_MS
    if (automaticHistoryImportRequested) {
      queueAutomaticHistoryImport().catch(error => console.warn('Steam Library Watch automatic history import failed:', error.message))
    }
  })
  return automaticHistoryImportPromise
}

function scheduleAutomaticHistoryImport(delayMs = OPEN_STEAMDB_HISTORY_TTL_MS) {
  if (automaticHistoryImportTimer) clearTimeout(automaticHistoryImportTimer)
  automaticHistoryImportTimer = setTimeout(async () => {
    try { await queueAutomaticHistoryImport() }
    catch (error) { console.warn('Steam Library Watch scheduled history import failed:', error.message) }
    scheduleAutomaticHistoryImport()
  }, Math.max(60 * 1000, Number(delayMs) || OPEN_STEAMDB_HISTORY_TTL_MS))
}

sgi.ui.handle('get-state', async () => {
  try { await ensureSteamStoreRegion() } catch { /* page still loads; Settings explains how to fix region detection */ }
  return getState()
})
function normalizeLibraryGames(raw) {
  const candidates = Array.isArray(raw) ? raw
    : Array.isArray(raw?.games) ? raw.games
    : Array.isArray(raw?.items) ? raw.items
    : Array.isArray(raw?.data) ? raw.data
    : []
  const normalized = []
  const seen = new Set()
  for (const game of candidates) {
    const appId = Number(game?.appId ?? game?.appid ?? game?.app_id ?? game?.id)
    const name = String(game?.name ?? game?.title ?? game?.gameName ?? '').trim()
    if (!Number.isSafeInteger(appId) || appId <= 0 || !name || seen.has(appId)) continue
    seen.add(appId)
    normalized.push({
      appId,
      name,
      playtimeMinutes: Number(game?.playtimeMinutes ?? game?.playtime_forever ?? game?.playtime ?? 0) || 0,
      lastPlayed: game?.lastPlayed ?? game?.rtime_last_played ?? null,
    })
  }
  return normalized.sort((a, b) => a.name.localeCompare(b.name))
}

sgi.ui.handle('get-library', async () => {
  const live = normalizeLibraryGames(await sgi.games.list())
  if (live.length) return live
  // A previous successful scan is a useful fallback if SGI's live list is
  // temporarily empty while its library is refreshing.
  const saved = await getState()
  return normalizeLibraryGames(saved.games || [])
})
sgi.ui.handle('scan', async data => scanLibrary(data || {}))
sgi.ui.handle('scan-progress', async () => sgi.storage.get('dlc-watcher-scan-progress', { active: false, phase: 'idle', detail: 'Ready.' }))
sgi.ui.handle('scan-state', async () => getState())
sgi.ui.handle('cancel-scan', async () => { scanCancelled = true; return { ok: true } })
sgi.ui.handle('load-game-dlc', async data => loadGameCatalogue(data || {}))
sgi.ui.handle('refresh-ownership', async () => refreshOwnership())
sgi.ui.handle('save-preferences', async data => {
  if (data.discordEnabled === true && !validDiscordWebhook(data.discordWebhook)) {
    throw new Error('Enter a valid Discord webhook URL before enabling Discord notifications.')
  }
  const state = await getState()
  const regionMode = data.regionMode === 'manual' ? 'manual' : 'auto'
  const countryCode = String(data.countryCode || state.countryCode || '').toUpperCase().slice(0, 2)
  if (regionMode === 'manual' && !validCountryCode(countryCode)) throw new Error('Choose a valid two-letter Steam store country.')
  const refreshHours = Number(data.priceRefreshHours ?? DEFAULT_PRICE_REFRESH_HOURS)
  if (!PRICE_REFRESH_OPTIONS.includes(refreshHours)) throw new Error('Choose a supported automatic price refresh interval.')
  const next = {
    ...state,
    mode: data.mode === 'manual' ? 'manual' : 'automatic',
    selectedGameIds: (data.selectedGameIds || []).map(Number),
    excludedGameIds: (data.excludedGameIds || []).map(Number),
    regionMode,
    countryCode: regionMode === 'manual' ? countryCode : state.countryCode,
    storeRegionVerified: regionMode === 'auto' ? state.storeRegionVerified : false,
    storeRegionCurrency: regionMode === 'manual' ? (state.regionMode === 'manual' && state.countryCode === countryCode ? state.storeRegionCurrency : null) : state.storeRegionCurrency,
    storeRegionCurrencyCountryCode: regionMode === 'manual' ? (state.regionMode === 'manual' && state.countryCode === countryCode ? state.storeRegionCurrencyCountryCode : null) : state.storeRegionCurrencyCountryCode,
    regionDetectionError: regionMode === 'manual' ? null : state.regionDetectionError,
    priceRefreshHours: refreshHours,
    discordEnabled: data.discordEnabled === true,
    discordWebhook: String(data.discordWebhook || '').trim(),
  }
  await saveState(next)
  if (regionMode === 'auto') {
    try { await ensureSteamStoreRegion({ force: true }) } catch { /* surfaced in Settings state */ }
  } else {
    try { await ensureSteamStoreRegion() } catch { /* currency lookup is best effort for a manual region */ }
  }
  await scheduleAutoPriceChecks({ resetDeadline: true })
  queueAutomaticHistoryImport(true).catch(error => console.warn('Steam Library Watch automatic history import failed:', error.message))
  return getState()
})
sgi.ui.handle('add-watchlist', async data => {
  const state = await getState()
  const item = state.dlc.find(row => Number(row.appId) === Number(data.appId))
  if (!item) throw new Error('Scan your library before adding DLC to the watchlist.')
  if (state.watchlist.some(row => Number(row.appId) === Number(item.appId))) return state
  const next = {
    ...state,
    watchlist: [...state.watchlist, {
      appId: item.appId,
      itemType: 'dlc',
      source: 'dlc-checker',
      parentAppId: item.parentAppId,
      gameName: item.gameName,
      name: item.name,
      storeUrl: item.storeUrl,
      imageUrl: item.imageUrl || null,
      currentPrice: item.price,
      priceHistory: item.price?.verified ? appendLocalPriceHistory([], item.price, Date.now(), item.price.countryCode || state.countryCode) : [],
      alerts: true,
      addedAt: Date.now(),
      lastCheckedAt: Date.now(),
    }],
  }
  await saveState(next)
  queueAutomaticHistoryImport(true).catch(error => console.warn('Steam Library Watch automatic history import failed:', error.message))
  return next
})
sgi.ui.handle('remove-watchlist', async data => {
  const state = await getState()
  const next = { ...state, watchlist: state.watchlist.filter(row => Number(row.appId) !== Number(data.appId)) }
  await saveState(next)
  return next
})
sgi.ui.handle('toggle-alert', async data => {
  const state = await getState()
  const next = {
    ...state,
    watchlist: state.watchlist.map(row => Number(row.appId) === Number(data.appId) ? { ...row, alerts: data.enabled === true } : row),
  }
  await saveState(next)
  return next
})
sgi.ui.handle('test-discord', async () => {
  const state = await getState()
  if (!state.discordEnabled || !validDiscordWebhook(state.discordWebhook)) throw new Error('Save a valid Discord webhook and enable notifications first.')
  await sendDiscord('Steam Library Watch is connected. Discord notifications are working.')
  return { ok: true }
})
sgi.ui.handle('import-library-games', async () => importLibraryGames())
sgi.ui.handle('import-wishlist-games', async () => importWishlistGames())
sgi.ui.handle('add-manual-appid', async data => addManualTrackedApp(data?.appId))
sgi.ui.handle('load-price-history', async data => loadPriceHistory(data?.appId))
sgi.ui.handle('refresh-prices', async () => {
  const result = await updateWatchlistPrices({ notifyOnDrop: false })
  await scheduleAutoPriceChecks({ resetDeadline: true })
  return result
})
sgi.ui.handle('refresh-region', async () => {
  await ensureSteamStoreRegion({ force: true })
  queueAutomaticHistoryImport(true).catch(error => console.warn('Steam Library Watch automatic history import failed:', error.message))
  return getState()
})

scheduleAutoPriceChecks().catch(error => console.warn('Steam Library Watch could not schedule automatic price checks:', error.message))
queueAutomaticHistoryImport().catch(error => console.warn('Steam Library Watch initial history import failed:', error.message))
scheduleAutomaticHistoryImport()

console.log('Steam Library Watch started')
