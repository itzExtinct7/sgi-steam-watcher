await sgi.ready

const $ = selector => document.querySelector(selector)
let state = null
let library = []
let activeTab = 'overview'
let toastTimer = null
let scanStartedAt = 0
let scanElapsedTimer = null
let scanInProgress = false
let scanProgressPoll = null
let scanStateSnapshot = ''
let scanPollBusy = false
const expandedGames = new Set()
const loadingGames = new Set()
const expandedTrackedItems = new Set()
const trackerChartRanges = new Map()

const statusText = { owned: 'Owned', missing: 'Not owned' }

function toast(message, duration = 3200) {
  const element = $('#toast')
  element.textContent = message
  element.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => element.classList.remove('show'), duration)
}

function dateText(value) {
  if (!value) return 'Not scanned yet'
  return `Last scanned ${new Date(value).toLocaleString()}`
}

function priceText(price) {
  if (!price) return 'Price unavailable'
  if (price.free) return 'Free'
  if (price.formatted) return price.formatted
  if (price.cents !== null && price.cents !== undefined) return `${(Number(price.cents) / 100).toFixed(2)} ${price.currency || ''}`.trim()
  return 'Price unavailable'
}

function statusPill(item) {
  const status = item.ownership
  if (status !== 'owned' && status !== 'missing') return null
  const pill = document.createElement('span')
  pill.className = `dw-pill ${status}`
  pill.textContent = statusText[status]
  pill.title = item.ownershipSource ? `Ownership result: ${item.ownershipSource}` : 'Ownership reported by Steam'
  return pill
}

function steamHeaderFallback(appId) {
  const id = Number(appId)
  return Number.isSafeInteger(id) && id > 0
    ? `https://cdn.akamai.steamstatic.com/steam/apps/${id}/header.jpg`
    : null
}

function addImage(container, src, alt, className, fallbackText = '', fallbackUrl = null) {
  const primary = String(src || '').trim()
  const fallback = String(fallbackUrl || '').trim()
  if (!primary && !fallback) {
    if (fallbackText) container.textContent = fallbackText
    return
  }
  const image = document.createElement('img')
  image.className = className || ''
  image.alt = alt || ''
  image.loading = 'lazy'
  image.referrerPolicy = 'no-referrer'
  let triedFallback = false
  image.addEventListener('error', () => {
    if (!triedFallback && fallback && fallback !== primary) {
      triedFallback = true
      image.src = fallback
      return
    }
    image.remove()
    if (fallbackText) container.textContent = fallbackText
  })
  image.src = primary || fallback
  container.append(image)
}

function makePriceHistorySparkline(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return null
  const values = rows.map(row => Number(row.cents)).filter(Number.isFinite)
  if (values.length < 2) return null
  const min = Math.min(...values)
  const max = Math.max(...values)
  const range = Math.max(1, max - min)
  const width = 360
  const height = 42
  const points = values.map((value, index) => {
    const x = values.length === 1 ? width / 2 : 4 + (index / (values.length - 1)) * (width - 8)
    const y = height - 4 - ((value - min) / range) * (height - 8)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  }).join(' ')
  const wrap = document.createElement('div')
  wrap.className = 'dw-history-wrap'
  const label = document.createElement('span')
  label.className = 'dw-history-label'
  label.textContent = 'Steam price history'
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', `Steam price history from ${rows[0].date} to ${rows[rows.length - 1].date}`)
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline')
  line.setAttribute('points', points)
  line.setAttribute('fill', 'none')
  line.setAttribute('stroke', 'currentColor')
  line.setAttribute('stroke-width', '2')
  line.setAttribute('stroke-linecap', 'round')
  line.setAttribute('stroke-linejoin', 'round')
  svg.append(line)
  const dates = document.createElement('div')
  dates.className = 'dw-history-dates'
  dates.textContent = `${rows[0].date} — ${rows[rows.length - 1].date}`
  wrap.append(label, svg, dates)
  return wrap
}

function makeDlcRow(item, options = {}) {
  const row = document.createElement('article')
  row.className = 'dw-dlc-row'

  const artwork = document.createElement('div')
  artwork.className = 'dw-dlc-art'
  addImage(artwork, item.imageUrl, '', '', 'DLC', steamHeaderFallback(item.appId))

  const main = document.createElement('div')
  main.className = 'dw-dlc-main'
  const title = document.createElement('div')
  title.className = 'dw-dlc-title'
  title.textContent = item.name || `DLC ${item.appId}`
  const subtitle = document.createElement('div')
  subtitle.className = 'dw-dlc-subtitle'
  const itemType = item.itemType || (item.parentAppId ? 'dlc' : 'game')
  const sourceLabel = item.source === 'wishlist' ? 'Steam wishlist' : item.source === 'library' ? 'SGI library' : item.source === 'manual' ? 'Manually added' : item.source === 'dlc-checker' ? 'DLC library' : 'Steam'
  subtitle.textContent = options.watchlisted
    ? (itemType === 'dlc' ? `${item.gameName || 'Steam DLC'} · ${sourceLabel}` : `Steam game · ${sourceLabel}`)
    : (item.gameName || 'Steam game')
  const chips = document.createElement('div')
  chips.className = 'dw-dlc-chips'
  if (options.showOwnership !== false && ['owned', 'missing'].includes(item.ownership)) chips.append(statusPill(item))
  if (item.price?.free) {
    const free = document.createElement('span')
    free.className = 'dw-pill free'
    free.textContent = 'Free DLC'
    chips.append(free)
  }
  if (item.price?.discount > 0) {
    const discount = document.createElement('span')
    discount.className = 'dw-pill discount'
    discount.textContent = `-${item.price.discount}%`
    chips.append(discount)
  }
  if (options.watchlisted) {
    const kind = document.createElement('span')
    kind.className = 'dw-pill tracker-kind'
    kind.textContent = (item.itemType || (item.parentAppId ? 'dlc' : 'game')) === 'dlc' ? 'DLC' : 'GAME'
    chips.append(kind)
  }
  if (item.catalogueStatus === 'cached') {
    const cached = document.createElement('span')
    cached.className = 'dw-pill cached'
    cached.textContent = 'Not returned this scan'
    chips.append(cached)
  }
  main.append(title, subtitle, chips)

  const right = document.createElement('div')
  right.className = 'dw-dlc-right'
  const price = document.createElement('div')
  price.className = 'dw-price'
  price.textContent = priceText(item.price || item.currentPrice)
  const priceHint = document.createElement('span')
  priceHint.className = 'dw-price-hint'
  const priceValue = item.price || item.currentPrice
  priceHint.textContent = priceValue?.verified ? 'Steam Store price' : 'Price unavailable'
  const history = Array.isArray(item.priceHistory) ? item.priceHistory : []
  if (history.length) {
    const lowest = history.reduce((min, row) => min === null || Number(row.cents) < min ? Number(row.cents) : min, null)
    const historyHint = document.createElement('span')
    historyHint.className = 'dw-price-hint'
    historyHint.textContent = `Lowest recorded ${lowest === null ? '—' : priceText({ cents: lowest, currency: priceValue?.currency })} · ${history.length} points`
    right.append(price, priceHint, historyHint)
  } else {
    right.append(price, priceHint)
  }

  const actions = document.createElement('div')
  actions.className = 'dw-dlc-actions'
  if (options.watchlisted) {
    const alertButton = document.createElement('button')
    alertButton.className = 'dw-action'
    alertButton.textContent = item.alerts === false ? 'Alerts off' : 'Alerts on'
    alertButton.addEventListener('click', async () => {
      try {
        state = await sgi.background.call('toggle-alert', { appId: item.appId, enabled: item.alerts === false })
        render()
      } catch (error) { toast(error.message) }
    })
    const removeButton = document.createElement('button')
    removeButton.className = 'dw-action danger'
    removeButton.textContent = 'Remove'
    removeButton.addEventListener('click', async () => {
      try {
        state = await sgi.background.call('remove-watchlist', { appId: item.appId })
        render()
        toast('Removed from watchlist')
      } catch (error) { toast(error.message) }
    })
    actions.append(alertButton, removeButton)
  } else {
    const watchButton = document.createElement('button')
    watchButton.className = 'dw-action primary'
    const exists = state.watchlist.some(entry => Number(entry.appId) === Number(item.appId))
    watchButton.textContent = exists ? 'Watching' : 'Add to watchlist'
    watchButton.disabled = exists
    watchButton.addEventListener('click', async () => {
      try {
        state = await sgi.background.call('add-watchlist', { appId: item.appId })
        render()
        toast('Added to watchlist')
      } catch (error) { toast(error.message) }
    })
    const openButton = document.createElement('button')
    openButton.className = 'dw-action'
    openButton.textContent = 'Store page'
    openButton.addEventListener('click', () => sgi.openLink(item.storeUrl || `https://store.steampowered.com/app/${item.appId}/`))
    actions.append(watchButton, openButton)
  }

  row.append(artwork, main, right, actions)
  if (options.watchlisted) {
    const chart = makePriceHistorySparkline(item.priceHistory)
    if (chart) row.append(chart)
  }
  return row
}

function renderOverview() {
  const dlc = state.dlc || []
  const games = state.games || []
  $('#stat-games').textContent = games.length || '0'
  $('#stat-dlc').textContent = dlc.length
  $('#stat-missing').textContent = dlc.filter(item => item.ownership === 'missing').length
  $('#stat-free').textContent = dlc.filter(item => item.price?.free).length
  $('#scan-meta').textContent = dateText(state.lastScanAt)
  $('#overview-status').textContent = state.lastScanAt
    ? `${games.length} games · ${dlc.length} DLC entries`
    : 'Ready to scan your Steam library'
  const recent = [...dlc].sort((a, b) => Number(b.checkedAt || 0) - Number(a.checkedAt || 0)).slice(0, 6)
  const list = $('#recent-list')
  list.replaceChildren(...recent.map(item => makeDlcRow(item)))
  $('#empty-overview').hidden = dlc.length > 0
  list.hidden = dlc.length === 0
}

function gameGroupsForLibrary() {
  const dlcByGame = new Map()
  for (const item of state.dlc || []) {
    const key = Number(item.parentAppId)
    if (!dlcByGame.has(key)) dlcByGame.set(key, [])
    dlcByGame.get(key).push(item)
  }
  const sourceGames = (state.games || []).length
    ? state.games
    : [...dlcByGame.entries()].map(([appId, items]) => ({ appId, name: items[0]?.gameName || `Game ${appId}` }))
  return sourceGames.map(game => ({
    ...game,
    appId: Number(game.appId),
    items: dlcByGame.get(Number(game.appId)) || [],
  }))
}

function matchesDlcFilter(item, filter) {
  if (filter === 'all') return true
  if (filter === 'missing') return item.ownership === 'missing'
  if (filter === 'owned') return item.ownership === 'owned'
  if (filter === 'free') return item.price?.free === true
  if (filter === 'priced') return item.price?.verified === true
  if (filter === 'unpriced') return item.price?.verified !== true
  return true
}

function renderGameCard(game, visibleItems, query, filter) {
  const card = document.createElement('article')
  card.className = 'dw-game-card'
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'dw-game-toggle'
  const contentId = `dw-game-content-${game.appId}`
  const isOpen = expandedGames.has(game.appId)
  toggle.setAttribute('aria-expanded', String(isOpen))
  toggle.setAttribute('aria-controls', contentId)

  const cover = document.createElement('div')
  cover.className = 'dw-game-cover'
  addImage(cover, game.imageUrl, '', '', 'STEAM', steamHeaderFallback(game.appId))

  const details = document.createElement('div')
  details.className = 'dw-game-details'
  const name = document.createElement('div')
  name.className = 'dw-game-name'
  name.textContent = game.name || `Game ${game.appId}`
  const subtitle = document.createElement('div')
  subtitle.className = 'dw-game-subtitle'
  const allItems = game.items || []
  const owned = allItems.filter(item => item.ownership === 'owned').length
  const missing = allItems.filter(item => item.ownership === 'missing').length
  subtitle.textContent = `${allItems.length} DLC · ${owned} owned · ${missing} not owned`
  details.append(name, subtitle)

  const count = document.createElement('span')
  count.className = 'dw-game-count'
  count.textContent = `${visibleItems.length} shown`
  const chevron = document.createElement('span')
  chevron.className = `dw-chevron${isOpen ? ' open' : ''}`
  chevron.textContent = '⌄'
  toggle.append(cover, details, count, chevron)
  toggle.addEventListener('click', () => {
    if (expandedGames.has(game.appId)) {
      expandedGames.delete(game.appId)
    } else {
      expandedGames.add(game.appId)
      if (!game.catalogueFetchedAt || Date.now() - Number(game.catalogueFetchedAt) > 24 * 60 * 60 * 1000) {
        refreshGameCatalogue(game.appId, false)
      }
    }
    renderLibrary()
  })

  const content = document.createElement('div')
  content.className = 'dw-game-content'
  content.id = contentId
  content.hidden = !isOpen
  const contentHeader = document.createElement('div')
  contentHeader.className = 'dw-game-content-heading'
  const heading = document.createElement('span')
  heading.textContent = filter === 'all' ? 'All downloadable content' : 'Filtered downloadable content'
  const headerActions = document.createElement('div')
  headerActions.className = 'dw-game-header-actions'
  const refreshButton = document.createElement('button')
  refreshButton.className = 'dw-text-button'
  refreshButton.textContent = loadingGames.has(game.appId) ? 'Refreshing…' : 'Refresh DLC & prices'
  refreshButton.disabled = loadingGames.has(game.appId)
  refreshButton.addEventListener('click', event => {
    event.stopPropagation()
    refreshGameCatalogue(game.appId, true)
  })
  const openStore = document.createElement('button')
  openStore.className = 'dw-text-button'
  openStore.textContent = 'Open game page ↗'
  openStore.addEventListener('click', event => {
    event.stopPropagation()
    sgi.openLink(game.storeUrl || `https://store.steampowered.com/app/${game.appId}/`)
  })
  headerActions.append(refreshButton, openStore)
  contentHeader.append(heading, headerActions)
  content.append(contentHeader)
  if (loadingGames.has(game.appId)) {
    const loading = document.createElement('div')
    loading.className = 'dw-game-empty'
    loading.textContent = 'Checking Steam for additional DLC entries…'
    content.append(loading)
  }
  if (visibleItems.length) {
    const items = document.createElement('div')
    items.className = 'dw-game-dlc-list'
    for (const item of visibleItems) items.append(makeDlcRow(item))
    content.append(items)
  } else if (!loadingGames.has(game.appId)) {
    const empty = document.createElement('div')
    empty.className = 'dw-game-empty'
    empty.textContent = allItems.length ? 'No DLC matches this filter.' : 'No DLC was returned for this game yet.'
    content.append(empty)
  }
  card.append(toggle, content)
  return card
}

async function refreshGameCatalogue(appId, force = false) {
  const id = Number(appId)
  if (!id || loadingGames.has(id)) return
  loadingGames.add(id)
  renderLibrary()
  try {
    const result = await sgi.background.call('load-game-dlc', { appId: id, force })
    state = result.state
    if (result.unchanged) return
    render()
    const added = Number(result.added || 0)
    toast(added ? `Found ${added} additional DLC · ${result.pricesVerified || 0} prices verified.` : `DLC list checked · ${result.total || 0} entries · ${result.pricesVerified || 0} prices verified.`, 5200)
  } catch (error) {
    toast(`Couldn't refresh this game's DLC: ${error.message}`, 5200)
  } finally {
    loadingGames.delete(id)
    renderLibrary()
  }
}

function renderLibrary() {
  const query = $('#search-dlc').value.trim().toLowerCase()
  const filter = $('#dlc-filter').value
  const games = gameGroupsForLibrary()
  const groups = []
  for (const game of games) {
    const gameMatches = !query || String(game.name || '').toLowerCase().includes(query)
    const filteredItems = game.items.filter(item => {
      const textMatches = !query || gameMatches || `${item.name} ${item.gameName}`.toLowerCase().includes(query)
      return textMatches && matchesDlcFilter(item, filter)
    })
    const shouldShowGame = filteredItems.length > 0 || (gameMatches && filter === 'all' && game.items.length === 0)
    if (shouldShowGame) groups.push({ game, items: filteredItems })
  }
  $('#library-game-count').textContent = games.length
  $('#library-count').textContent = `${groups.length} game${groups.length === 1 ? '' : 's'}`
  const allDlc = state.dlc || []
  const owned = allDlc.filter(item => item.ownership === 'owned').length
  const missing = allDlc.filter(item => item.ownership === 'missing').length
  const ownershipNote = state.ownershipLastCheckedAt
    ? ` · checked ${new Date(state.ownershipLastCheckedAt).toLocaleTimeString()}`
    : state.ownershipStatus === 'fallback' ? ' · Steam account list unavailable; using StoreBrowse where possible' : ''
  $('#library-summary').textContent = `${allDlc.length} DLC entries  ·  ${owned} owned  ·  ${missing} not owned${ownershipNote}`
  $('#library-summary').title = 'Only ownership results explicitly confirmed by Steam are labelled. No label is shown when Steam does not provide a definite answer.'
  const list = $('#library-list')
  list.replaceChildren(...groups.map(({ game, items }) => renderGameCard(game, items, query, filter)))
  $('#empty-library').hidden = games.length > 0
  if (games.length > 0 && groups.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'dw-empty compact'
    const heading = document.createElement('h3')
    heading.textContent = 'No matching games or DLC'
    const copy = document.createElement('p')
    copy.textContent = 'Try a different search or change the DLC filter.'
    empty.append(heading, copy)
    list.append(empty)
  }
}

function trackerItemType(item) {
  return item.itemType === 'dlc' || item.parentAppId ? 'dlc' : 'game'
}

function trackerSourceText(source) {
  return ({ library: 'SGI library', wishlist: 'Steam wishlist', manual: 'Manual AppID', 'dlc-checker': 'DLC library' })[source] || 'Steam'
}

function formatTrackerCents(cents, currency) {
  if (!Number.isFinite(Number(cents)) || !currency) return '—'
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(Number(cents) / 100)
  } catch {
    return `${(Number(cents) / 100).toFixed(2)} ${currency}`
  }
}

function itemPriceIsCurrentRegion(item) {
  const country = String(state?.countryCode || '').toUpperCase()
  return Boolean(country) && String(item.currentPrice?.countryCode || item.priceRegion || '').toUpperCase() === country
}

function getCurrentRegionHistory(item) {
  const country = String(state?.countryCode || '').toUpperCase()
  const priceCountry = String(item.currentPrice?.countryCode || item.priceRegion || '').toUpperCase()
  const currency = String((priceCountry === country ? item.currentPrice?.currency : '') || (country ? state?.storeRegionCurrency : '') || '').toUpperCase()
  if (!country || !currency) return []
  return (Array.isArray(item.priceHistory) ? item.priceHistory : [])
    .filter(row => String(row.countryCode || '').toUpperCase() === country && String(row.currency || '').toUpperCase() === currency)
    .sort((a, b) => Number(a.at || Date.parse(a.date || 0)) - Number(b.at || Date.parse(b.date || 0)))
}

function svgNode(name, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}

function makePriceChart(rows, currency, range, appId) {
  const wrap = document.createElement('div')
  wrap.className = 'dw-price-chart-wrap'
  const now = Date.now()
  const ranges = { '30d': 30, '90d': 90, '1y': 365, all: Infinity }
  const days = ranges[range] ?? Infinity
  const filtered = days === Infinity ? rows : rows.filter(row => Number(row.at || Date.parse(row.date)) >= now - days * 86400000)
  if (filtered.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'dw-chart-empty'
    empty.textContent = rows.length === 0
      ? 'No price history recorded for this Steam region yet. Check prices to start building your history.'
      : 'No records in this range yet. Try a wider range or keep tracking prices.'
    wrap.append(empty)
    return wrap
  }

  const width = 760, height = 220, left = 58, right = 14, top = 16, bottom = 34
  const values = filtered.map(row => Number(row.cents)).filter(Number.isFinite)
  const min = Math.min(...values), max = Math.max(...values)
  const spread = Math.max(100, max - min)
  const low = Math.max(0, min - spread * .12), high = max + spread * .12
  const times = filtered.map(row => Number(row.at || Date.parse(row.date)))
  const firstTime = times[0], lastTime = times[times.length - 1]
  const x = index => left + (lastTime === firstTime ? .5 : (times[index] - firstTime) / (lastTime - firstTime)) * (width - left - right)
  const y = value => top + ((high - value) / Math.max(1, high - low)) * (height - top - bottom)
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `Steam price history chart for AppID ${appId}` })

  for (let i = 0; i <= 4; i++) {
    const value = low + (high - low) * (i / 4)
    const yy = y(value)
    svg.append(svgNode('line', { x1: left, y1: yy, x2: width - right, y2: yy, class: 'dw-chart-grid' }))
    const label = svgNode('text', { x: left - 9, y: yy + 4, 'text-anchor': 'end', class: 'dw-chart-axis' })
    label.textContent = formatTrackerCents(value, currency)
    svg.append(label)
  }

  const points = filtered.map((row, index) => `${x(index).toFixed(1)},${y(Number(row.cents)).toFixed(1)}`).join(' ')
  if (filtered.length > 1) {
    const areaPoints = `${left},${height - bottom} ${points} ${width - right},${height - bottom}`
    svg.append(svgNode('polygon', { points: areaPoints, class: 'dw-chart-area' }))
    svg.append(svgNode('polyline', { points, class: 'dw-chart-line' }))
  }
  filtered.forEach((row, index) => {
    const dot = svgNode('circle', { cx: x(index), cy: y(Number(row.cents)), r: filtered.length > 70 ? 2.2 : 3.3, class: 'dw-chart-dot' })
    const title = svgNode('title')
    title.textContent = `${row.date}: ${formatTrackerCents(row.cents, currency)} · ${row.source || 'Steam price record'}`
    dot.append(title)
    svg.append(dot)
  })

  const firstDate = svgNode('text', { x: left, y: height - 9, class: 'dw-chart-date' })
  firstDate.textContent = filtered[0].date
  const lastDate = svgNode('text', { x: width - right, y: height - 9, 'text-anchor': 'end', class: 'dw-chart-date' })
  lastDate.textContent = filtered[filtered.length - 1].date
  svg.append(firstDate, lastDate)
  wrap.append(svg)

  const sources = [...new Set(filtered.map(row => String(row.source || 'Steam price record').includes('Open-SteamDB') ? 'Open-SteamDB archive' : 'Local Steam Store snapshots'))]
  const note = document.createElement('div')
  note.className = 'dw-chart-source-note'
  note.textContent = `${filtered.length} points · ${sources.join(' + ')}. Archive coverage varies; local snapshots start when this tracker checks the item.`
  wrap.append(note)
  return wrap
}

function makeTrackerCard(item) {
  const id = Number(item.appId)
  const type = trackerItemType(item)
  const open = expandedTrackedItems.has(id)
  const storedPrice = item.currentPrice || null
  const storedPriceCountry = String(storedPrice?.countryCode || item.priceRegion || '').toUpperCase()
  const price = storedPrice && Boolean(state.countryCode) && storedPriceCountry === String(state.countryCode).toUpperCase() ? storedPrice : null
  const currency = String(price?.currency || state.storeRegionCurrency || '').toUpperCase()
  const rows = getCurrentRegionHistory(item)
  const values = rows.map(row => Number(row.cents)).filter(Number.isFinite)
  const lowest = values.length ? Math.min(...values) : null
  const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null

  const card = document.createElement('article')
  card.className = `dw-price-card${open ? ' expanded' : ''}`
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'dw-price-card-toggle'
  toggle.setAttribute('aria-expanded', String(open))
  const artwork = document.createElement('div')
  artwork.className = 'dw-price-art'
  addImage(artwork, item.imageUrl, '', '', type === 'dlc' ? 'DLC' : 'STEAM', steamHeaderFallback(item.appId))

  const details = document.createElement('div')
  details.className = 'dw-price-card-details'
  const name = document.createElement('strong')
  name.className = 'dw-price-card-name'
  name.textContent = item.name || `Steam App ${id}`
  const meta = document.createElement('span')
  meta.className = 'dw-price-card-meta'
  meta.textContent = `${type === 'dlc' ? 'DLC' : 'GAME'} · ${trackerSourceText(item.source)} · AppID ${id}`
  details.append(name, meta)

  const priceBlock = document.createElement('div')
  priceBlock.className = 'dw-price-card-current'
  const current = document.createElement('strong')
  current.textContent = priceText(price)
  const priceMeta = document.createElement('span')
  priceMeta.textContent = price?.verified && item.lastPriceStatus !== 'unavailable' ? (price.discount > 0 ? `${price.discount}% off on Steam` : 'Steam Store price') : price?.verified ? 'Last verified price · latest check unavailable' : 'Price not verified yet'
  priceBlock.append(current, priceMeta)

  const chevron = document.createElement('span')
  chevron.className = `dw-price-chevron${open ? ' open' : ''}`
  chevron.textContent = '⌄'
  toggle.append(artwork, details, priceBlock, chevron)
  toggle.addEventListener('click', () => {
    if (expandedTrackedItems.has(id)) expandedTrackedItems.delete(id)
    else expandedTrackedItems.add(id)
    renderWatchlist()
  })
  card.append(toggle)
  if (!open) return card

  const body = document.createElement('div')
  body.className = 'dw-price-card-body'
  const chartHeader = document.createElement('div')
  chartHeader.className = 'dw-chart-heading'
  const chartTitle = document.createElement('div')
  const title = document.createElement('strong')
  title.textContent = 'Price history'
  const subtitle = document.createElement('span')
  subtitle.textContent = `${state.countryCode || 'Region unavailable'} · ${currency || 'Currency unavailable'}`
  chartTitle.append(title, subtitle)
  const ranges = document.createElement('div')
  ranges.className = 'dw-chart-ranges'
  const selectedRange = trackerChartRanges.get(id) || 'all'
  for (const [value, label] of [['30d', '30D'], ['90d', '90D'], ['1y', '1Y'], ['all', 'All']]) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = value === selectedRange ? 'active' : ''
    button.textContent = label
    button.addEventListener('click', () => { trackerChartRanges.set(id, value); renderWatchlist() })
    ranges.append(button)
  }
  chartHeader.append(chartTitle, ranges)

  const stats = document.createElement('div')
  stats.className = 'dw-price-history-stats'
  const statValues = [
    ['Current', priceText(price)],
    ['Lowest recorded', lowest === null ? '—' : formatTrackerCents(lowest, currency)],
    ['Average recorded', average === null ? '—' : formatTrackerCents(average, currency)],
    ['Recorded points', String(rows.length)],
  ]
  for (const [labelText, valueText] of statValues) {
    const box = document.createElement('div')
    box.className = 'dw-history-stat'
    const label = document.createElement('span')
    label.textContent = labelText
    const value = document.createElement('strong')
    value.textContent = valueText
    box.append(label, value)
    stats.append(box)
  }
  const chart = makePriceChart(rows, currency, selectedRange, id)
  const actions = document.createElement('div')
  actions.className = 'dw-price-card-actions'

  const alerts = document.createElement('button')
  alerts.type = 'button'
  alerts.className = 'dw-action'
  alerts.textContent = item.alerts === false ? 'Alerts off' : 'Price-drop alerts on'
  alerts.addEventListener('click', async () => {
    try { state = await sgi.background.call('toggle-alert', { appId: id, enabled: item.alerts === false }); renderWatchlist() }
    catch (error) { toast(error.message) }
  })
  const store = document.createElement('button')
  store.type = 'button'
  store.className = 'dw-action'
  store.textContent = 'Open Steam Store ↗'
  store.addEventListener('click', () => sgi.openLink(item.storeUrl || `https://store.steampowered.com/app/${id}/`))
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'dw-action danger'
  remove.textContent = 'Remove'
  remove.addEventListener('click', async () => {
    try { state = await sgi.background.call('remove-watchlist', { appId: id }); expandedTrackedItems.delete(id); renderWatchlist(); toast('Removed from watchlist') }
    catch (error) { toast(error.message) }
  })
  actions.append(alerts, store, remove)
  body.append(chartHeader, stats, chart, actions)
  const checked = item.lastPriceStatus === 'unavailable' ? price?.checkedAt : (item.lastCheckedAt || price?.checkedAt)
  const footer = document.createElement('div')
  footer.className = 'dw-price-card-footer'
  footer.textContent = checked ? `${item.lastPriceStatus === 'unavailable' ? 'Last successful price record' : 'Last checked'} ${new Date(checked).toLocaleString()} · Steam Store only` : 'No successful price check yet · Steam Store'
  body.append(footer)
  card.append(body)
  return card
}

function renderWatchlist() {
  const items = state.watchlist || []
  const games = items.filter(item => trackerItemType(item) === 'game').length
  const dlc = items.length - games
  const deals = items.filter(item => itemPriceIsCurrentRegion(item) && Number(item.currentPrice?.discount || 0) > 0).length
  const historyReady = items.filter(item => getCurrentRegionHistory(item).length >= 2).length
  const total = $('#tracker-total')
  if (total) total.textContent = `${items.length} tracked item${items.length === 1 ? '' : 's'}`
  $('#watch-count').textContent = items.length
  $('#tracker-summary').textContent = `${items.length} tracked · ${games} games · ${dlc} DLC`
  $('#tracker-games').textContent = games
  $('#tracker-dlc').textContent = dlc
  $('#tracker-deals').textContent = deals
  $('#tracker-history-count').textContent = historyReady
  const interval = Number(state.priceRefreshHours ?? 4)
  $('#tracker-next-check').textContent = interval === 0 ? 'Manual only' : state.nextPriceCheckAt ? `In ${formatRemainingTime(state.nextPriceCheckAt)}` : `Every ${interval} hour${interval === 1 ? '' : 's'}`
  $('#tracker-last-check').textContent = state.lastPriceCheckAt ? `Last check ${new Date(state.lastPriceCheckAt).toLocaleString()}` : 'No price check yet'
  const regionLabel = $('#price-region-label')
  if (regionLabel) {
    const currency = state.storeRegionCurrency || items.find(item => itemPriceIsCurrentRegion(item) && item.currentPrice?.currency)?.currentPrice?.currency || ''
    const status = state.regionMode === 'manual' ? 'Manual fallback' : state.storeRegionVerified ? 'Steam account region' : state.regionDetectionError ? 'Region not verified' : 'Detecting Steam Store region…'
    regionLabel.textContent = `${status} · ${state.countryCode || '—'}${currency ? ` · ${currency}` : ''}`
  }
  const empty = $('#empty-watchlist')
  empty.hidden = items.length > 0
  const list = $('#watchlist-list')
  const query = ($('#tracker-search')?.value || '').trim().toLowerCase()
  const type = $('#tracker-type-filter')?.value || 'all'
  const source = $('#tracker-source-filter')?.value || 'all'
  const sort = $('#tracker-sort')?.value || 'recent'
  let visible = items.filter(item => {
    const text = `${item.name || ''} ${item.appId} ${item.itemType || ''} ${item.gameName || ''}`.toLowerCase()
    return (!query || text.includes(query)) && (type === 'all' || trackerItemType(item) === type) && (source === 'all' || item.source === source)
  })
  visible = [...visible]
  if (sort === 'name') visible.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
  else if (sort === 'price-low') visible.sort((a, b) => { const current = item => itemPriceIsCurrentRegion(item) ? Number(item.currentPrice?.cents ?? Infinity) : Infinity; return current(a) - current(b) })
  else if (sort === 'discount') visible.sort((a, b) => { const discount = item => itemPriceIsCurrentRegion(item) ? Number(item.currentPrice?.discount || 0) : 0; return discount(b) - discount(a) })
  else if (sort === 'lowest') visible.sort((a, b) => {
    const low = item => { const rows = getCurrentRegionHistory(item); return rows.length ? Math.min(...rows.map(row => Number(row.cents))) : Infinity }
    return low(a) - low(b)
  })
  else visible.sort((a, b) => Number(b.lastCheckedAt || b.addedAt || 0) - Number(a.lastCheckedAt || a.addedAt || 0))
  list.replaceChildren(...visible.map(makeTrackerCard))
  $('#tracker-visible-count').textContent = `${visible.length} shown`
  $('#tracker-no-results').hidden = items.length === 0 || visible.length > 0
  const meta = $('#price-meta')
  if (meta) {
    const region = state.countryCode ? `${state.countryCode}${state.storeRegionCurrency ? ` / ${state.storeRegionCurrency}` : ''}` : 'not yet verified'
    meta.textContent = `Current prices come from Steam Store (${region}). Recent Open-SteamDB records sync automatically when available; the no-key API only exposes a limited recent window. Local snapshots keep building over time, so the chart is not a complete lifetime record.`
  }
}

function formatRemainingTime(timestamp) {
  const seconds = Math.max(0, Math.ceil((Number(timestamp) - Date.now()) / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`
}

function normalizeGames(raw) {
  const rows = Array.isArray(raw) ? raw
    : Array.isArray(raw?.games) ? raw.games
    : Array.isArray(raw?.items) ? raw.items
    : Array.isArray(raw?.data) ? raw.data : []
  const seen = new Set()
  return rows.map(game => {
    const appId = Number(game?.appId ?? game?.appid ?? game?.app_id ?? game?.id)
    const name = String(game?.name ?? game?.title ?? game?.gameName ?? '').trim()
    if (!Number.isSafeInteger(appId) || appId <= 0 || !name || seen.has(appId)) return null
    seen.add(appId)
    return { ...game, appId, name }
  }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name))
}

async function refreshLibraryGames(showMessage = true) {
  const status = $('#library-load-status')
  const button = $('#refresh-games')
  if (button) { button.disabled = true; button.textContent = 'Refreshing…' }
  if (status) status.textContent = 'Loading your Steam library…'
  try {
    const live = normalizeGames(await sgi.background.call('get-library'))
    if (live.length) library = live
    else if (!library.length && Array.isArray(state?.games)) library = normalizeGames(state.games)
    if (status) status.textContent = library.length ? `${library.length} games loaded` : 'No games returned by SGI. Refresh the main Games page in SGI and try again.'
    renderGamePicker()
    renderLibrary()
    if (showMessage) toast(library.length ? `Loaded ${library.length} games` : 'SGI has not returned any games yet.')
  } catch (error) {
    if (status) status.textContent = `Couldn't load games: ${error.message}`
    if (showMessage) toast(`Couldn't load games: ${error.message}`, 5000)
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Refresh games' }
  }
}

function setScanProgress(active) {
  const panel = $('#scan-progress')
  const button = $('#scan-button')
  if (!panel) return
  if (active) {
    const ownershipButton = $('#refresh-ownership')
    if (ownershipButton) ownershipButton.disabled = true
    scanStartedAt = Date.now()
    panel.hidden = false
    $('#scan-progress-title').textContent = 'Scanning your library…'
    $('#scan-progress-detail').textContent = 'Discovering DLC and checking Steam data. Requests are deliberately paced to avoid Steam rate limits.'
    const update = () => {
      const seconds = Math.floor((Date.now() - scanStartedAt) / 1000)
      $('#scan-elapsed').textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
    }
    update()
    clearInterval(scanElapsedTimer)
    scanElapsedTimer = setInterval(update, 1000)
    scanStateSnapshot = JSON.stringify(state || {})
    scanPollBusy = false
    clearInterval(scanProgressPoll)
    scanProgressPoll = setInterval(async () => {
      if (scanPollBusy) return
      scanPollBusy = true
      try {
        const [progress, latestState] = await Promise.all([
          sgi.background.call('scan-progress'),
          sgi.background.call('scan-state'),
        ])
        if (progress?.detail) $('#scan-progress-detail').textContent = progress.detail
        const labels = { library: 'Loading library…', catalogue: 'Discovering DLC · showing results as they arrive…', ownership: 'Checking Steam account ownership…', details: 'Loading DLC details · updating results…', prices: 'Checking prices · results remain available…', complete: 'Scan complete', error: 'Scan stopped' }
        if (progress?.phase && labels[progress.phase]) $('#scan-progress-title').textContent = labels[progress.phase]
        if (latestState) {
          const snapshot = JSON.stringify(latestState)
          if (snapshot !== scanStateSnapshot) {
            scanStateSnapshot = snapshot
            state = latestState
            render()
          }
        }
      } catch {} finally { scanPollBusy = false }
    }, 1200)
    if (button) { button.disabled = true; button.textContent = 'Scanning…' }
  } else {
    clearInterval(scanElapsedTimer)
    clearInterval(scanProgressPoll)
    scanProgressPoll = null
    scanElapsedTimer = null
    panel.hidden = true
    const ownershipButton = $('#refresh-ownership')
    if (ownershipButton) ownershipButton.disabled = false
    if (button) { button.disabled = false; button.textContent = 'Scan library' }
  }
}

function renderGamePicker() {
  const query = $('#game-search').value.trim().toLowerCase()
  const selected = new Set((state.selectedGameIds || []).map(Number))
  const visible = library.filter(game => !query || String(game.name || '').toLowerCase().includes(query))
  const picker = $('#game-picker')
  picker.replaceChildren()
  for (const game of visible) {
    const label = document.createElement('label')
    label.className = 'dw-game-option'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = selected.has(Number(game.appId))
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selected.add(Number(game.appId))
      else selected.delete(Number(game.appId))
      state.selectedGameIds = [...selected]
      $('#selected-count').textContent = `${selected.size} selected`
    })
    const name = document.createElement('span')
    name.textContent = game.name
    label.append(checkbox, name)
    picker.append(label)
  }
  if (!visible.length) {
    const empty = document.createElement('div')
    empty.className = 'dw-game-option'
    empty.textContent = library.length ? 'No games match your search.' : 'Your game list is not ready yet. Refresh the Games page in SGI and try again.'
    picker.append(empty)
  }
  $('#selected-count').textContent = `${selected.size} selected`
}

function renderSettings() {
  $('#scan-mode').value = state.mode || 'automatic'
  $('#region-mode').value = state.regionMode || 'auto'
  if (state.countryCode) {
    const select = $('#country-code')
    if (![...select.options].some(option => option.value === state.countryCode)) {
      const option = document.createElement('option')
      option.value = state.countryCode
      option.textContent = `Current Steam country (${state.countryCode})`
      select.append(option)
    }
    select.value = state.countryCode
  }
  $('#manual-region-wrap').hidden = $('#region-mode').value !== 'manual'
  $('#price-refresh-hours').value = String(state.priceRefreshHours ?? 4)
  $('#discord-enabled').checked = state.discordEnabled === true
  $('#discord-webhook').value = state.discordWebhook || ''
  $('#manual-picker-wrap').hidden = $('#scan-mode').value !== 'manual'
  const regionButton = $('#refresh-region')
  if (regionButton) regionButton.hidden = $('#region-mode').value === 'manual'
  const regionStatus = $('#steam-region-status')
  if (regionStatus) {
    if (state.regionMode === 'manual') regionStatus.textContent = `Manual fallback selected · ${state.countryCode || 'No country selected'}${state.storeRegionCurrency ? ` · ${state.storeRegionCurrency}` : ''}`
    else if (state.storeRegionVerified && state.countryCode) regionStatus.textContent = `Detected from signed-in Steam Store · ${state.countryCode}${state.storeRegionCurrency ? ` · ${state.storeRegionCurrency}` : ''}${state.regionDetectionError ? ' · using last verified region' : ''}`
    else regionStatus.textContent = state.regionDetectionError ? `Couldn't verify region: ${state.regionDetectionError}` : 'Detecting signed-in Steam Store region…'
  }
  renderGamePicker()
}

function showTab(tab) {
  activeTab = tab
  for (const button of document.querySelectorAll('.dw-tab')) button.classList.toggle('active', button.dataset.tab === tab)
  for (const name of ['overview', 'library', 'watchlist', 'settings']) $(`#${name}-panel`).hidden = name !== tab
  if (tab === 'library') renderLibrary()
  if (tab === 'watchlist') renderWatchlist()
  if (tab === 'settings') renderSettings()
}

function render() {
  renderOverview()
  renderLibrary()
  renderWatchlist()
  renderSettings()
  showTab(activeTab)
}

async function scan() {
  if (scanInProgress) return
  scanInProgress = true
  setScanProgress(true)
  try {
    if (!library.length) {
      await refreshLibraryGames(false)
      if (!library.length) { toast('No games are available yet. Refresh the Games page in SGI, then click Refresh games here.', 6000); return }
    }
    const preferences = {
      mode: state.mode || 'automatic',
      selectedGameIds: state.selectedGameIds || [],
      excludedGameIds: state.excludedGameIds || [],
      countryCode: state.countryCode || null,
    }
    const result = await sgi.background.call('scan', preferences)
    if (!result.ok) {
      toast(result.message)
      return
    }
    state = result.state
    render()
    const summary = result.summary
    const cachedText = summary.cached ? ` · ${summary.cached} kept from earlier scans` : ''
    const priceText = ` · ${summary.pricesVerified}/${summary.dlcFound} prices verified`
    toast(`Scan complete · ${summary.dlcFound} DLC across ${summary.gamesScanned} games${cachedText}${priceText}`, 6500)
    if (result.warnings?.length) console.warn('Steam Library Watch catalogue warnings:', result.warnings)
  } catch (error) {
    const detail = String(error.message || error)
    if (detail.includes('Steam result 80')) toast('Steam temporarily disabled this DLC lookup. Try again later.', 5200)
    else toast(`Scan failed: ${detail}`, 5200)
  } finally {
    scanInProgress = false
    setScanProgress(false)
  }
}

for (const button of document.querySelectorAll('.dw-tab')) button.addEventListener('click', () => showTab(button.dataset.tab))
for (const button of document.querySelectorAll('[data-go]')) button.addEventListener('click', () => showTab(button.dataset.go))
$('#scan-button').addEventListener('click', scan)
$('#cancel-scan')?.addEventListener('click', async () => {
  const button = $('#cancel-scan')
  button.disabled = true
  button.textContent = 'Stopping after current request…'
  try { await sgi.background.call('cancel-scan') } catch (error) { toast(`Couldn't cancel scan: ${error.message}`) }
})
$('#refresh-games')?.addEventListener('click', () => refreshLibraryGames(true))
$('#refresh-ownership')?.addEventListener('click', async () => {
  const button = $('#refresh-ownership')
  if (!button) return
  button.disabled = true
  button.textContent = 'Checking ownership…'
  try {
    const result = await sgi.background.call('refresh-ownership')
    state = result.state
    render()
    const counts = result.summary
    toast(`Ownership refreshed · ${counts.owned} owned · ${counts.missing} not owned`, 6500)
  } catch (error) {
    toast(`Ownership refresh failed: ${error.message}`, 6000)
  } finally {
    button.disabled = false
    button.textContent = 'Refresh ownership'
  }
})
$('#empty-scan').addEventListener('click', scan)
$('#library-scan').addEventListener('click', scan)
$('#search-dlc').addEventListener('input', renderLibrary)
$('#dlc-filter').addEventListener('change', renderLibrary)
$('#game-search').addEventListener('input', renderGamePicker)
$('#scan-mode').addEventListener('change', () => { $('#manual-picker-wrap').hidden = $('#scan-mode').value !== 'manual' })
$('#select-all').addEventListener('click', () => {
  const query = $('#game-search').value.trim().toLowerCase()
  const visible = library.filter(game => !query || String(game.name || '').toLowerCase().includes(query))
  const selected = new Set((state.selectedGameIds || []).map(Number))
  for (const game of visible) selected.add(Number(game.appId))
  state.selectedGameIds = [...selected]
  renderGamePicker()
})

async function saveSettings() {
  state = await sgi.background.call('save-preferences', {
    mode: $('#scan-mode').value,
    selectedGameIds: state.selectedGameIds || [],
    excludedGameIds: state.excludedGameIds || [],
    regionMode: $('#region-mode').value,
    countryCode: $('#country-code').value,
    priceRefreshHours: Number($('#price-refresh-hours').value),
    discordEnabled: $('#discord-enabled').checked,
    discordWebhook: $('#discord-webhook').value.trim(),
  })
}

$('#save-settings').addEventListener('click', async () => {
  try {
    await saveSettings()
    toast('Settings saved')
    render()
  } catch (error) { toast(error.message) }
})
$('#test-discord').addEventListener('click', async () => {
  const button = $('#test-discord')
  button.disabled = true
  try {
    await saveSettings()
    await sgi.background.call('test-discord')
    toast('Test message sent to Discord')
  } catch (error) { toast(error.message) }
  finally { button.disabled = false }
})
$('#refresh-prices').addEventListener('click', async () => {
  const button = $('#refresh-prices')
  button.textContent = 'Checking…'
  button.disabled = true
  try {
    const result = await sgi.background.call('refresh-prices')
    state = result.state
    renderWatchlist()
    toast(`Checked ${result.checked} tracked items · ${result.withPrice} prices verified · ${result.drops} drops`, 5200)
  } catch (error) { toast(`Price check failed: ${error.message}`) }
  finally { button.textContent = 'Check prices'; button.disabled = false }
})

async function runTrackerImport(buttonId, actionName, loadingText, successPrefix) {
  const button = $(`#${buttonId}`)
  if (!button) return
  const original = button.textContent
  button.disabled = true
  button.textContent = loadingText
  try {
    const result = await sgi.background.call(actionName)
    state = result.state
    renderWatchlist()
    toast(`${successPrefix}: ${result.added} added · ${result.total} tracked`, 5200)
  } catch (error) { toast(error.message, 6000) }
  finally { button.disabled = false; button.textContent = original }
}

$('#tracker-search')?.addEventListener('input', renderWatchlist)
$('#tracker-type-filter')?.addEventListener('change', renderWatchlist)
$('#tracker-source-filter')?.addEventListener('change', renderWatchlist)
$('#tracker-sort')?.addEventListener('change', renderWatchlist)
$('#region-mode')?.addEventListener('change', () => { $('#manual-region-wrap').hidden = $('#region-mode').value !== 'manual'; const refresh = $('#refresh-region'); if (refresh) refresh.hidden = $('#region-mode').value === 'manual' })
$('#refresh-region')?.addEventListener('click', async () => {
  const button = $('#refresh-region')
  button.disabled = true
  button.textContent = 'Checking…'
  try { state = await sgi.background.call('refresh-region'); render(); toast(`Steam Store region: ${state.countryCode || 'not detected'}`) }
  catch (error) { state = await sgi.background.call('get-state'); renderSettings(); toast(error.message, 6500) }
  finally { button.disabled = false; button.textContent = 'Detect again' }
})
$('#import-library-games')?.addEventListener('click', () => runTrackerImport('import-library-games', 'import-library-games', 'Importing…', 'Library import complete'))
$('#import-wishlist-games')?.addEventListener('click', () => runTrackerImport('import-wishlist-games', 'import-wishlist-games', 'Importing…', 'Wishlist import complete'))
$('#add-manual-appid')?.addEventListener('click', async () => {
  const input = $('#manual-appid')
  const button = $('#add-manual-appid')
  const appId = input.value.trim()
  if (!appId) { toast('Enter a Steam AppID first.'); return }
  button.disabled = true
  button.textContent = 'Adding…'
  try {
    const result = await sgi.background.call('add-manual-appid', { appId })
    state = result.state
    input.value = ''
    renderWatchlist()
    toast(`${result.item?.name || `App ${appId}`} added to Watchlist`)
  } catch (error) { toast(error.message, 6000) }
  finally { button.disabled = false; button.textContent = 'Add' }
})
$('#manual-appid')?.addEventListener('keydown', event => { if (event.key === 'Enter') $('#add-manual-appid')?.click() })

try {
  ;[state, library] = await Promise.all([
    sgi.background.call('get-state'),
    sgi.background.call('get-library'),
  ])
  library = normalizeGames(library)
  if (!library.length && Array.isArray(state.games)) library = normalizeGames(state.games)
  render()
  const status = $('#library-load-status')
  if (status) status.textContent = library.length ? `${library.length} games loaded` : 'No games returned by SGI. Refresh the main Games page, then click Refresh games.'
} catch (error) {
  toast(`Couldn't load Steam Library Watch: ${error.message}`)
}

setInterval(async () => {
  if (!state || activeTab !== 'watchlist') return
  try {
    const latest = await sgi.background.call('get-state')
    const stamp = items => (items || []).map(item => [
      item.appId, item.historyApiCheckedAt || 0, item.historyApiStatus || '',
      item.lastCheckedAt || 0, item.priceHistory?.length || 0,
      item.currentPrice?.cents ?? '', item.currentPrice?.checkedAt || 0,
    ].join(':')).join('|')
    const changed = stamp(latest.watchlist) !== stamp(state.watchlist)
    state = latest
    if (changed) renderWatchlist()
    const interval = Number(state.priceRefreshHours ?? 4)
    $('#tracker-next-check').textContent = interval === 0 ? 'Manual only' : state.nextPriceCheckAt ? `In ${formatRemainingTime(state.nextPriceCheckAt)}` : `Every ${interval} hour${interval === 1 ? '' : 's'}`
  } catch { /* keep the last rendered data if the background is restarting */ }
}, 30000)

sgi.on('language-changed', render)
